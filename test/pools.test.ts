import { and, eq } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { codes, mandates, memberships, pools, users } from "@pooled/db";
import {
  closeDuePools,
  joinPool,
  leavePool,
  loadPoolView,
  postRequest,
  updatePoolTerms,
  type MandateLike,
  type Payments,
} from "@pooled/core";
import { closeTestDb, DAY, FakeLlm, NOW, seed, testDb } from "./helpers";

const db = testDb();
let demo: string;
let desk: string;
let headphones: string;
let coffee: string;
const AFTER_CUTOFF = new Date(NOW.getTime() + 30 * DAY);

beforeEach(async () => {
  const s = await seed(db, { now: NOW });
  demo = s.demoUserId;
  const id = (slug: string) => s.pools.find((p) => p.slug === slug)!.poolId;
  desk = id("lumen-desk");
  headphones = id("quietwave-700");
  coffee = id("ridgeline-5lb");
});
afterAll(closeTestDb);

async function newUser(email: string) {
  const [u] = await db.insert(users).values({ email, zip: "94305" }).returning();
  return u!.id;
}

const autoMandate: MandateLike = { categories: ["home"], maxPriceCents: 45_000, minSavingsPct: 10, maxWaitDays: 14, autoJoin: true };

describe("joining", () => {
  it("without approval or mandate → needs_approval, nothing written", async () => {
    const r = await joinPool(db, { userId: demo, poolId: desk, now: NOW });
    expect(r.status).toBe("needs_approval");
    expect(await db.select().from(memberships).where(eq(memberships.userId, demo))).toHaveLength(0);
  });

  it("with the approval hash → joined, approval stored", async () => {
    const ask = await joinPool(db, { userId: demo, poolId: desk, now: NOW });
    if (ask.status !== "needs_approval") throw new Error();
    const r = await joinPool(db, { userId: demo, poolId: desk, approvalHash: ask.approvalHash, now: NOW });
    expect(r.status).toBe("joined");
    if (r.status !== "joined") return;
    expect(r.joinedVia).toBe("approved");
    expect(r.membership.approvalHash).toBe(ask.approvalHash);
    expect(r.membership.maxPriceCents).toBe(39_900);
    expect(r.pool.buyers).toBe(5);
  });

  it("a hash for different qty/variant is refused (staleApproval)", async () => {
    const ask = await joinPool(db, { userId: demo, poolId: desk, qty: 1, now: NOW });
    if (ask.status !== "needs_approval") throw new Error();
    const r = await joinPool(db, { userId: demo, poolId: desk, qty: 2, approvalHash: ask.approvalHash, now: NOW });
    expect(r.status).toBe("needs_approval");
    if (r.status === "needs_approval") expect(r.staleApproval).toBe(true);
  });

  it("mandate allows → auto-join in one call", async () => {
    const r = await joinPool(db, { userId: demo, poolId: desk, mandate: autoMandate, now: NOW });
    expect(r.status === "joined" && r.joinedVia).toBe("auto");
  });

  it("joining twice → already_joined", async () => {
    await joinPool(db, { userId: demo, poolId: desk, mandate: autoMandate, now: NOW });
    const r = await joinPool(db, { userId: demo, poolId: desk, mandate: autoMandate, now: NOW });
    expect(r.status).toBe("already_joined");
  });

  it("refuses after cutoff and when full", async () => {
    expect((await joinPool(db, { userId: demo, poolId: desk, mandate: autoMandate, now: AFTER_CUTOFF })).status).toBe("error");
    await db.update(pools).set({ maxBuyers: 4 }).where(eq(pools.id, desk));
    const r = await joinPool(db, { userId: demo, poolId: desk, mandate: autoMandate, now: NOW });
    expect(r.status === "error" && r.code).toBe("full");
  });

  it("concurrent joins never exceed max_buyers", async () => {
    await db.update(pools).set({ maxBuyers: 6 }).where(eq(pools.id, desk));
    const ids = await Promise.all(Array.from({ length: 6 }, (_, i) => newUser(`race${i}@stanford.edu`)));
    const results = await Promise.all(ids.map((userId) => joinPool(db, { userId, poolId: desk, via: "web", now: NOW })));
    expect(results.filter((r) => r.status === "joined")).toHaveLength(2);
    expect((await loadPoolView(db, desk))!.buyers).toBe(6);
  });

  it("leave before cutoff works; after cutoff is refused", async () => {
    const j = await joinPool(db, { userId: demo, poolId: desk, mandate: autoMandate, now: NOW });
    if (j.status !== "joined") throw new Error();
    expect((await leavePool(db, { userId: demo, membershipId: j.membership.id, now: NOW })).status).toBe("left");
    const j2 = await joinPool(db, { userId: demo, poolId: headphones, via: "web", now: NOW });
    if (j2.status !== "joined") throw new Error();
    const late = await leavePool(db, { userId: demo, membershipId: j2.membership.id, now: AFTER_CUTOFF });
    expect(late.status === "error" && late.code).toBe("past_cutoff");
  });
});

describe("closing (SPEC §3)", () => {
  it("≥ min → succeeded, one unique code per member; second run is a no-op", async () => {
    await joinPool(db, { userId: demo, poolId: desk, via: "web", now: NOW }); // 5/5
    const first = await closeDuePools(db, { now: AFTER_CUTOFF });
    const deskOutcome = first.find((r) => r.poolId === desk)!;
    expect(deskOutcome).toMatchObject({ outcome: "succeeded", buyers: 5, finalPriceCents: 39_900, codesAssigned: 5 });

    const ms = await db.select().from(memberships).where(eq(memberships.poolId, desk));
    const assigned = ms.map((m) => m.code);
    expect(new Set(assigned).size).toBe(5);
    expect(ms.every((m) => m.status === "succeeded")).toBe(true);

    const second = await closeDuePools(db, { now: AFTER_CUTOFF });
    expect(second).toEqual([]);
    const after = await db.select().from(memberships).where(eq(memberships.poolId, desk));
    expect(after.map((m) => m.code).sort()).toEqual([...assigned].sort());
    const used = await db.select().from(codes).where(eq(codes.offerId, (await loadPoolView(db, desk))!.offerId!));
    expect(used.filter((c) => c.assignedMembershipId)).toHaveLength(5);
  });

  it("< min → failed, nobody gets a code", async () => {
    const r = await closeDuePools(db, { now: AFTER_CUTOFF });
    expect(r.find((x) => x.poolId === headphones)).toMatchObject({ outcome: "failed", buyers: 3 });
    const ms = await db.select().from(memberships).where(eq(memberships.poolId, headphones));
    expect(ms.every((m) => m.status === "failed" && m.code === null)).toBe(true);
  });

  it("not yet due → untouched", async () => {
    const r = await closeDuePools(db, { now: NOW });
    expect(r).toEqual([]);
    expect((await loadPoolView(db, desk))!.status).toBe("open");
  });

  it("too few codes → waits in `closing`, finishes after more are uploaded", async () => {
    await joinPool(db, { userId: demo, poolId: desk, via: "web", now: NOW });
    const offerId = (await loadPoolView(db, desk))!.offerId!;
    await db.delete(codes).where(eq(codes.offerId, offerId));
    await db.insert(codes).values([{ offerId, code: "ONLY-1" }, { offerId, code: "ONLY-2" }]);

    const r1 = await closeDuePools(db, { now: AFTER_CUTOFF });
    expect(r1.find((x) => x.poolId === desk)).toMatchObject({ outcome: "waiting_for_codes", codesAssigned: 2 });
    expect((await loadPoolView(db, desk))!.status).toBe("closing");

    await db.insert(codes).values(["A", "B", "C"].map((c) => ({ offerId, code: `MORE-${c}` })));
    const r2 = await closeDuePools(db, { now: AFTER_CUTOFF });
    expect(r2.find((x) => x.poolId === desk)).toMatchObject({ outcome: "succeeded", codesAssigned: 3 });
    const ms = await db.select().from(memberships).where(eq(memberships.poolId, desk));
    expect(new Set(ms.map((m) => m.code)).size).toBe(5);
  });

  it("local pools capture the final price once / cancel holds on failure", async () => {
    const calls: string[] = [];
    const payments: Payments = {
      async capture(pi, amount, key) { calls.push(`capture ${pi} ${amount} ${key}`); },
      async cancel(pi, key) { calls.push(`cancel ${pi} ${key}`); },
    };
    // Turn the coffee pool (6 seeded members) into a local pool with card holds.
    await db.update(pools).set({ mode: "local" }).where(eq(pools.id, coffee));
    const ms = await db.select().from(memberships).where(eq(memberships.poolId, coffee));
    for (const [i, m] of ms.entries()) await db.update(memberships).set({ stripePaymentIntentId: `pi_${i}` }).where(eq(memberships.id, m.id));

    await closeDuePools(db, { now: AFTER_CUTOFF, payments }); // 6 < 8 → fail
    expect(calls.filter((c) => c.startsWith("cancel"))).toHaveLength(6);
    expect(calls.some((c) => c.startsWith("capture"))).toBe(false);
    await closeDuePools(db, { now: AFTER_CUTOFF, payments });
    expect(calls).toHaveLength(6); // idempotent
  });
});

describe("terms changes (SPEC §4.4)", () => {
  it("price rise above approved max pauses members; they don't count until re-approval", async () => {
    await joinPool(db, { userId: demo, poolId: desk, via: "web", now: NOW });
    const { paused } = await updatePoolTerms(db, desk, { tiers: [{ minBuyers: 5, priceCents: 42_900 }] });
    expect(paused).toBe(5);
    expect((await loadPoolView(db, desk))!.buyers).toBe(0);

    const ask = await joinPool(db, { userId: demo, poolId: desk, now: NOW });
    if (ask.status !== "needs_approval") throw new Error(ask.status);
    expect(ask.approval.max_price_cents).toBe(42_900);
    const back = await joinPool(db, { userId: demo, poolId: desk, approvalHash: ask.approvalHash, now: NOW });
    expect(back.status).toBe("joined");
    expect((await loadPoolView(db, desk))!.buyers).toBe(1);
  });

  it("a price drop keeps everyone joined", async () => {
    const { paused } = await updatePoolTerms(db, desk, { tiers: [{ minBuyers: 5, priceCents: 37_900 }] });
    expect(paused).toBe(0);
  });

  it("paused members at cutoff are dropped, not charged", async () => {
    await updatePoolTerms(db, coffee, { cutoffAt: new Date(NOW.getTime() + 6 * DAY) });
    await closeDuePools(db, { now: AFTER_CUTOFF });
    const ms = await db.select().from(memberships).where(eq(memberships.poolId, coffee));
    expect(ms.every((m) => m.status === "failed")).toBe(true);
  });
});

describe("postRequest (SPEC §4)", () => {
  const text = "I need a standing desk under $400, can wait 2 weeks";

  it("matches the desk pool and does not auto-join without a mandate", async () => {
    const r = await postRequest(db, new FakeLlm(), { userId: demo, text, now: NOW });
    expect(r.matches.map((m) => m.pool.shareSlug)).toEqual(["lumen-desk"]);
    expect(r.matches[0]!.progress.label).toBe("1 more to unlock $399");
    expect(r.autoJoin).toBeNull();
  });

  it("auto-joins the top match when the mandate allows", async () => {
    await db.update(mandates).set({ categories: ["home.furniture"], maxPriceCents: 45_000, maxWaitDays: 14, autoJoin: true }).where(eq(mandates.userId, demo));
    const r = await postRequest(db, new FakeLlm(), { userId: demo, text, now: NOW });
    expect(r.autoJoin?.status).toBe("joined");
  });

  it("deadline before cutoff, price too high, or wrong zip → no candidates (open demand)", async () => {
    const early = await postRequest(db, new FakeLlm({ deadline: "2026-11-25" }), { userId: demo, text, now: NOW });
    expect(early.matches).toEqual([]);
    const cheap = await postRequest(db, new FakeLlm({ max_price_cents: 30_000 }), { userId: demo, text, now: NOW });
    expect(cheap.matches).toEqual([]);
    const nyc = await postRequest(db, new FakeLlm({ category: "food.grocery.coffee", item: "coffee", max_price_cents: 9_000, location_zip: "10001" }), { userId: demo, text: "coffee beans", now: NOW });
    expect(nyc.matches).toEqual([]);
    const sf = await postRequest(db, new FakeLlm({ category: "food.grocery.coffee", item: "coffee", max_price_cents: 9_000, location_zip: "94110" }), { userId: demo, text: "coffee beans", now: NOW });
    expect(sf.matches.map((m) => m.pool.shareSlug)).toEqual(["ridgeline-5lb"]);
  });

  it("low LLM fit is filtered out", async () => {
    const llm = new FakeLlm({}, (_r, c) => c.map((p) => ({ pool_id: p.id, fit: 0.3, reason: "not a desk", variant: null })));
    const r = await postRequest(db, llm, { userId: demo, text, now: NOW });
    expect(r.matches).toEqual([]);
  });

  it("needs-info requests skip matching entirely", async () => {
    const llm = new FakeLlm({ category: null, item: null, confidence: 0.2, questions: ["What are you buying?"] });
    const r = await postRequest(db, llm, { userId: demo, text: "something nice", now: NOW });
    expect(r.normalized.questions).toEqual(["What are you buying?"]);
    expect(llm.calls.score).toBe(0);
  });
});
