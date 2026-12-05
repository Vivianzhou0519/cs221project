import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { eq } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { apiKeys, events, runMembers, runs, users } from "@pooled/db";
import {
  closeDueRuns,
  combinedOrder,
  createApiKey,
  distanceMeters,
  findOpenRuns,
  deleteAccount,
  joinRun,
  loadRun,
  markPaid,
  previewDeletion,
  normalizeItems,
  remindDueRuns,
  reportTotal,
  splitEvenly,
  startRun,
  type Email,
  type Notifier,
} from "@pooled/core";
import { createRunServer } from "../apps/server/src/run-tools";
import { createApp } from "../apps/server/src/http";
import { closeTestDb, resetDb, testDb } from "./helpers";

const db = testDb();
const NOW = new Date("2026-12-04T20:00:00Z");
const HOUR = 3_600_000;

class Outbox implements Notifier {
  sent: Email[] = [];
  live = false;
  async send(m: Email) {
    this.sent.push(m);
  }
  to(email: string) {
    return this.sent.filter((m) => m.to === email);
  }
}

let outbox: Outbox;
let ana: string, ben: string, cam: string;

async function mkUser(email: string, name: string, extra: Partial<typeof users.$inferInsert> = {}) {
  const [u] = await db.insert(users).values({ email, name, building: "Wilbur Hall", ...extra }).returning();
  return u!.id;
}

async function join(userId: string, ref: string, items: { name: string; qty: number; note?: string }[]) {
  const ask = await joinRun(db, { userId, runRef: ref, items, now: NOW, notify: outbox });
  if (ask.status !== "needs_approval") throw new Error(`expected needs_approval, got ${ask.status}`);
  return joinRun(db, { userId, runRef: ref, items, approvalHash: ask.approvalHash, now: NOW, notify: outbox });
}

beforeEach(async () => {
  await resetDb(db);
  outbox = new Outbox();
  ana = await mkUser("ana@stanford.edu", "Ana", { venmo: "@ana-k" });
  ben = await mkUser("ben@stanford.edu", "Ben");
  cam = await mkUser("cam@stanford.edu", "Cam");
});
afterAll(closeTestDb);

async function newRun(cutoffHours = 3) {
  const r = await startRun(db, { userId: ana, store: "Safeway", cutoffAt: new Date(NOW.getTime() + cutoffHours * HOUR), now: NOW });
  if (r.status !== "created") throw new Error(r.message);
  return r.run;
}

describe("pure helpers", () => {
  it("merges duplicate items and keeps quantities", () => {
    expect(normalizeItems([{ name: "Oat milk", qty: 1 }, { name: " oat  MILK ", qty: 2, note: "unsweetened" }, { name: "Eggs", qty: 1 }])).toEqual([
      { name: "Eggs", qty: 1, note: null },
      { name: "Oat milk", qty: 3, note: "unsweetened" },
    ]);
  });
  it("splits fees to the cent", () => {
    expect(splitEvenly(1000, 3)).toEqual([334, 333, 333]);
    expect(splitEvenly(999, 3).reduce((a, b) => a + b)).toBe(999);
  });
});

describe("grocery runs", () => {
  it("starts a run with the organizer as its first member, and validates the cutoff", async () => {
    const run = await newRun();
    expect(run).toMatchObject({ store: "Safeway", building: "Wilbur Hall", status: "open" });
    expect(run.members.map((m) => m.userId)).toEqual([ana]);
    const tooSoon = await startRun(db, { userId: ana, store: "Safeway", cutoffAt: new Date(NOW.getTime() + 60_000), now: NOW });
    expect(tooSoon).toMatchObject({ status: "error", code: "cutoff_too_soon" });
  });

  it("joining needs the approval hash for the exact items; changed items need a new approval", async () => {
    const run = await newRun();
    const ask = await joinRun(db, { userId: ben, runRef: run.slug, items: [{ name: "Eggs", qty: 1 }], now: NOW });
    expect(ask.status).toBe("needs_approval");
    if (ask.status !== "needs_approval") return;
    expect(ask.summary).toMatch(/organized by Ana.*Venmo @ana-k/s);
    expect((await loadRun(db, run.id))!.members).toHaveLength(1);

    const stale = await joinRun(db, { userId: ben, runRef: run.slug, items: [{ name: "Eggs", qty: 2 }], approvalHash: ask.approvalHash, now: NOW });
    expect(stale).toMatchObject({ status: "needs_approval", staleApproval: true });

    const yes = await joinRun(db, { userId: ben, runRef: run.slug, items: [{ name: "Eggs", qty: 1 }], approvalHash: ask.approvalHash, now: NOW, notify: outbox });
    expect(yes).toMatchObject({ status: "joined", updated: false });
    expect(outbox.to("ben@stanford.edu")[0]!.subject).toMatch(/You're in/);
  });

  it("combines everyone's items into one list", async () => {
    const run = await newRun();
    await join(ana, run.slug, [{ name: "Eggs", qty: 1 }]);
    await join(ben, run.slug, [{ name: "eggs", qty: 2 }, { name: "La Croix lime 12-pack", qty: 1 }]);
    const lines = combinedOrder((await loadRun(db, run.id))!);
    expect(lines.map((l) => [l.line_id, l.name, l.total_qty])).toEqual([
      ["L1", "Eggs", 3],
      ["L2", "La Croix lime 12-pack", 1],
    ]);
    expect(lines[0]!.wanted_by.map((w) => w.member)).toEqual(["Ana", "Ben"]);
  });

  it("cancels at the cutoff without enough people, and emails them", async () => {
    const run = await newRun();
    await join(ana, run.slug, [{ name: "Eggs", qty: 1 }]);
    const out = await closeDueRuns(db, { now: new Date(NOW.getTime() + 4 * HOUR), notify: outbox });
    expect(out).toEqual([expect.objectContaining({ outcome: "canceled", members: 1 })]);
    expect(outbox.to("ana@stanford.edu").at(-1)!.subject).toMatch(/Not enough people/);
  });

  it("closes with enough people, emails the organizer the list, and is idempotent", async () => {
    const run = await newRun();
    await join(ana, run.slug, [{ name: "Eggs", qty: 1 }]);
    await join(ben, run.slug, [{ name: "Oat milk", qty: 2 }]);
    const later = new Date(NOW.getTime() + 4 * HOUR);
    expect(await closeDueRuns(db, { now: later, notify: outbox })).toEqual([expect.objectContaining({ outcome: "closed", members: 2 })]);
    expect(await closeDueRuns(db, { now: later, notify: outbox })).toEqual([]);
    const toAna = outbox.to("ana@stanford.edu").at(-1)!;
    expect(toAna.subject).toMatch(/Time to order/);
    expect(toAna.text).toContain("2 × Oat milk");
    expect((await joinRun(db, { userId: cam, runRef: run.slug, items: [{ name: "x", qty: 1 }], now: later })).status).toBe("error");
  });

  it("reminds once, about an hour before the cutoff", async () => {
    const run = await newRun(1);
    await join(ana, run.slug, [{ name: "Eggs", qty: 1 }]);
    expect(await remindDueRuns(db, { now: NOW, notify: outbox })).toBe(1);
    expect(await remindDueRuns(db, { now: NOW, notify: outbox })).toBe(0);
    expect(outbox.to("ana@stanford.edu").at(-1)!.subject).toMatch(/Closing soon/);
  });

  it("settles: items at their prices plus an equal share of fees; members are emailed what they owe", async () => {
    const run = await newRun();
    await join(ana, run.slug, [{ name: "Eggs", qty: 1 }]);
    await join(ben, run.slug, [{ name: "Eggs", qty: 1 }, { name: "Oat milk", qty: 2 }]);
    await join(cam, run.slug, [{ name: "Oat milk", qty: 1 }]);
    await closeDueRuns(db, { now: new Date(NOW.getTime() + 4 * HOUR), notify: outbox });
    const notOrganizer = await reportTotal(db, { userId: ben, runRef: run.slug, linePrices: [], feesCents: 0, now: NOW });
    expect(notOrganizer).toMatchObject({ code: "not_organizer" });

    const r = await reportTotal(db, {
      userId: ana,
      runRef: run.slug,
      linePrices: [
        { line_id: "L1", unit_price_cents: 499 }, // Eggs
        { line_id: "L2", unit_price_cents: 550 }, // Oat milk
      ],
      feesCents: 1200,
      now: NOW,
      notify: outbox,
    });
    expect(r.status).toBe("settled");
    if (r.status !== "settled") return;
    expect(r.settlements.map((s) => [s.member, s.items_cents, s.fees_share_cents, s.total_cents])).toEqual([
      ["Ana", 499, 400, 899],
      ["Ben", 499 + 1100, 400, 1999],
      ["Cam", 550, 400, 950],
    ]);
    expect(outbox.to("ben@stanford.edu").at(-1)!).toMatchObject({ subject: expect.stringMatching(/You owe Ana \$19\.99/) });
    expect(outbox.to("ben@stanford.edu").at(-1)!.text).toContain("Venmo @ana-k");
    expect(outbox.to("ana@stanford.edu").filter((m) => /You owe/.test(m.subject))).toHaveLength(0);
    expect((await db.select().from(runs).where(eq(runs.id, run.id)))[0]!.status).toBe("settled");
  });
});

describe("matching by distance", () => {
  // Real-ish Stanford points: Wilbur Hall, Stern Hall (~250 m away), and Palo Alto downtown (~3 km).
  const WILBUR = { lat: 37.4241, lng: -122.1626 };
  const STERN = { lat: 37.4248, lng: -122.1653 };
  const DOWNTOWN = { lat: 37.4443, lng: -122.1611 };

  it("measures distance", () => {
    const d = distanceMeters(WILBUR, STERN);
    expect(d).toBeGreaterThan(150);
    expect(d).toBeLessThan(350);
    expect(distanceMeters(WILBUR, DOWNTOWN)).toBeGreaterThan(2000);
  });

  it("finds runs within the radius, closest first, using the organizer's address", async () => {
    await db.update(users).set({ address: "Wilbur Hall, Stanford, CA", ...WILBUR }).where(eq(users.id, ana));
    const run = await newRun();
    expect(run).toMatchObject({ lat: WILBUR.lat, lng: WILBUR.lng, address: "Wilbur Hall, Stanford, CA" });

    const near = await findOpenRuns(db, { near: STERN, now: NOW });
    expect(near.map((r) => r.slug)).toEqual([run.slug]);
    expect(near[0]!.distanceM).toBeGreaterThan(150);
    expect(await findOpenRuns(db, { near: DOWNTOWN, now: NOW })).toEqual([]);
    expect((await findOpenRuns(db, { near: DOWNTOWN, radiusM: 5000, now: NOW })).map((r) => r.slug)).toEqual([run.slug]);
  });
});

describe("telling neighbors about a new run", () => {
  const WILBUR = { lat: 37.4241, lng: -122.1626 };
  const STERN = { lat: 37.4248, lng: -122.1653 };
  const DOWNTOWN = { lat: 37.4443, lng: -122.1611 };

  it("emails nearby people who haven't opted out, not the organizer or far-away people", async () => {
    await db.update(users).set(WILBUR).where(eq(users.id, ana));
    await db.update(users).set(STERN).where(eq(users.id, ben));
    await db.update(users).set(DOWNTOWN).where(eq(users.id, cam));
    const optedOut = await mkUser("dee@stanford.edu", "Dee", { ...STERN, notifyNearby: false });
    const sameBuildingNoAddress = await mkUser("eve@stanford.edu", "Eve");

    const r = await startRun(db, { userId: ana, store: "Safeway", cutoffAt: new Date(NOW.getTime() + 3 * HOUR), now: NOW, notify: outbox, publicUrl: "https://pooled.test" });
    expect(r.status).toBe("created");
    if (r.status !== "created") return;
    expect(r.neighborsNotified).toBe(2);
    expect(outbox.sent.map((m) => m.to).sort()).toEqual(["ben@stanford.edu", "eve@stanford.edu"]);

    const toBen = outbox.to("ben@stanford.edu")[0]!;
    expect(toBen.subject).toBe("Ana started a Safeway run near you");
    expect(toBen.text).toMatch(/about \d+ m from you/);
    expect(toBen.text).toContain(`Join Pooled run ${r.run.slug}`);
    const token = toBen.text.match(/unsubscribe\/([A-Za-z0-9_-]+)/)![1]!;
    expect((await db.select().from(users).where(eq(users.id, ben)))[0]!.unsubscribeToken).toBe(token);
    void optedOut;
    void sameBuildingNoAddress;
  });
});

describe("deleting an account", () => {
  it("cancels open runs they organize, leaves the rest, keeps past runs anonymous, and erases their details", async () => {
    // Ben's open run that Ana joined, and Ana's own open run that Cam joined.
    const bens = await startRun(db, { userId: ben, store: "Costco", cutoffAt: new Date(NOW.getTime() + 3 * HOUR), now: NOW });
    if (bens.status !== "created") throw new Error("setup");
    await join(ana, bens.run.slug, [{ name: "Rice", qty: 1 }]);
    const anas = await newRun();
    await join(cam, anas.slug, [{ name: "Eggs", qty: 1 }]);
    const key = await createApiKey(db, ana);

    const preview = (await previewDeletion(db, ana))!;
    expect(preview.leaves.map((l) => l.run)).toEqual([bens.run.slug]);
    expect(preview.cancels).toEqual([expect.objectContaining({ run: anas.slug, others: 1 })]);

    const r = await deleteAccount(db, { userId: ana, now: NOW, notify: outbox });
    expect(r.status).toBe("deleted");
    expect(outbox.to("ana@stanford.edu").at(-1)!.subject).toBe("Your Pooled account was deleted");
    expect(outbox.to("cam@stanford.edu").at(-1)!.subject).toMatch(/^Canceled/);

    const [gone] = await db.select().from(users).where(eq(users.id, ana));
    expect(gone).toMatchObject({ name: "Deleted user", venmo: null, address: null, lat: null, building: null, notifyNearby: false });
    expect(gone!.email).toMatch(/@deleted\.invalid$/);
    expect((await db.select().from(apiKeys).where(eq(apiKeys.userId, ana))).every((k) => k.revokedAt)).toBe(true);
    expect((await loadRun(db, anas.id))!.status).toBe("canceled");
    expect((await loadRun(db, bens.run.id))!.members.map((m) => m.userId)).toEqual([ben]);
    void key;
  });

  it("refuses while they organize a closed run that isn't settled yet", async () => {
    const run = await newRun();
    await join(ana, run.slug, [{ name: "Eggs", qty: 1 }]);
    await join(ben, run.slug, [{ name: "Milk", qty: 1 }]);
    await closeDueRuns(db, { now: new Date(NOW.getTime() + 4 * HOUR), notify: outbox });
    expect(await deleteAccount(db, { userId: ana, now: NOW })).toMatchObject({ status: "error", code: "unsettled_run" });
    expect((await db.select().from(users).where(eq(users.id, ana)))[0]!.name).toBe("Ana");
    void runMembers;
  });
});

describe("MCP run tools", () => {
  async function client(userId: string) {
    const server = createRunServer({ db, userId, notify: outbox, publicUrl: "https://pooled.test", now: () => NOW });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const c = new Client({ name: "test", version: "0" });
    await Promise.all([server.connect(a), c.connect(b)]);
    return async (name: string, args: Record<string, unknown> = {}) => {
      const r = (await c.callTool({ name, arguments: args })) as { content: { text: string }[] };
      return JSON.parse(r.content[0]!.text);
    };
  }

  it("start → join with approval → organizer gets the combined order", async () => {
    const asAna = await client(ana);
    const asBen = await client(ben);
    const started = await asAna("start_run", { store: "Trader Joe's", closes_at: new Date(NOW.getTime() + 3 * HOUR).toISOString() });
    expect(started).toMatchObject({ status: "created", run: { store: "Trader Joe's", building: "Wilbur Hall", you_are_organizer: true } });
    const slug = started.run.run;

    expect((await asBen("find_runs")).runs.map((r: { run: string }) => r.run)).toEqual([slug]);
    const ask = await asBen("join_run", { run: slug, items: [{ name: "Mandarin chicken", qty: 2 }] });
    expect(ask.status).toBe("needs_approval");
    const yes = await asBen("join_run", { run: slug, items: [{ name: "Mandarin chicken", qty: 2 }], approval_hash: ask.approval_hash });
    expect(yes).toMatchObject({ status: "joined", run: { members: 2, status_page: `https://pooled.test/r/${slug}` } });

    expect(await asBen("get_combined_order", { run: slug })).toMatchObject({ code: "not_organizer" });
    expect(await asAna("get_combined_order", { run: slug })).toMatchObject({ status: "preview", lines: [{ line_id: "L1", total_qty: 2 }] });
    expect((await db.select().from(events).where(eq(events.type, "mcp.call"))).length).toBeGreaterThan(0);
  });

  it("supports other services: an Uber Eats run says so everywhere and tells Claude its connector can't fill a cart", async () => {
    const asAna = await client(ana);
    const asBen = await client(ben);
    const started = await asAna("start_run", { service: "uber_eats", store: "Sweetgreen", closes_at: new Date(NOW.getTime() + 3 * HOUR).toISOString() });
    expect(started).toMatchObject({ status: "created", run: { service: "Uber Eats", store: "Sweetgreen" } });
    const slug = started.run.run;

    const ask = await asBen("join_run", { run: slug, items: [{ name: "Harvest bowl", qty: 1 }] });
    expect(ask.approval_summary).toContain("one Uber Eats order");
    await asBen("join_run", { run: slug, items: [{ name: "Harvest bowl", qty: 1 }], approval_hash: ask.approval_hash });
    await asAna("join_run", { run: slug, items: [{ name: "Kale caesar", qty: 1 }], approval_hash: (await asAna("join_run", { run: slug, items: [{ name: "Kale caesar", qty: 1 }] })).approval_hash });

    await closeDueRuns(db, { now: new Date(NOW.getTime() + 4 * HOUR), notify: outbox });
    expect(outbox.to("ana@stanford.edu").at(-1)!.text).toContain("can't fill a cart");
    const order = await asAna("get_combined_order", { run: slug });
    expect(order.instructions).toContain("can only search");
  });
});

describe("HTTP app", () => {
  let server: Server;
  let base: string;
  beforeEach(async () => {
    server = createServer(createApp({ db, notify: outbox, now: () => NOW }));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return () => new Promise<void>((r) => server.close(() => r()));
  });

  it("serves the sign-up page and gives a working connector link", async () => {
    expect(await (await fetch(`${base}/`)).text()).toContain("Get my link");
    const res = await fetch(`${base}/signup`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ email: "TA@Stanford.edu", name: "Taylor", building: "Toyon Hall", venmo: "taylor-t" }),
    });
    const html = await res.text();
    const link = html.match(/(http:\/\/127\.0\.0\.1:\d+\/mcp\/pk_[A-Za-z0-9_-]+)/)?.[1];
    expect(link).toBeTruthy();
    const [ta] = await db.select().from(users).where(eq(users.email, "ta@stanford.edu"));
    expect(ta).toMatchObject({ name: "Taylor", building: "Toyon Hall", venmo: "@taylor-t" });
    expect(outbox.to("ta@stanford.edu")[0]!.text).toContain(link!);

    const c = new Client({ name: "test", version: "0" });
    await c.connect(new StreamableHTTPClientTransport(new URL(link!)));
    const tools = (await c.listTools()).tools.map((t) => t.name).sort();
    expect(tools).toEqual(["cancel_run", "delete_account", "find_runs", "get_combined_order", "join_run", "leave_run", "mark_paid", "my_runs", "report_total", "start_run", "update_profile"]);
    const mine = (await c.callTool({ name: "my_runs", arguments: {} })) as { content: { text: string }[] };
    expect(JSON.parse(mine.content[0]!.text).profile).toMatchObject({ name: "Taylor", building: "Toyon Hall" });
    await c.close();
  });

  it("requires every field, including Venmo", async () => {
    const res = await fetch(`${base}/signup`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ email: "novenmo@stanford.edu", name: "Ola", building: "Toyon Hall" }),
    });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("Please add your Venmo handle");
    expect(await db.select().from(users).where(eq(users.email, "novenmo@stanford.edu"))).toHaveLength(0);
    expect(await (await fetch(`${base}/`)).text()).toMatch(/name="venmo" required/);
  });

  it("after sign-up, gives a one-line Claude prompt pointing at a private setup page", async () => {
    const home = await (await fetch(`${base}/`)).text();
    expect(home).toContain("Copy one line into Claude");
    expect(home).toContain("Neighbors hear about it");

    const html = await (
      await fetch(`${base}/signup`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ email: "new@stanford.edu", name: "Nia", building: "Toyon Hall", venmo: "nia-n" }),
      })
    ).text();
    expect(html).toContain("You're getting started");
    const setupUrl = html.match(/(http:\/\/127\.0\.0\.1:\d+\/setup\/pk_[A-Za-z0-9_-]+)/)?.[1];
    expect(setupUrl).toBeTruthy();
    expect(html).toContain(`Help me set up Pooled, a shared grocery delivery service. My setup page: ${setupUrl}`);
    expect(outbox.to("new@stanford.edu")[0]!.text).toContain(setupUrl!);

    const setup = await fetch(setupUrl!);
    expect(setup.headers.get("x-robots-tag")).toContain("noindex");
    const page = await setup.text();
    expect(page).toContain("Setup page for Nia");
    expect(page).toContain(setupUrl!.replace("/setup/", "/mcp/"));
    expect(page).toContain("claude mcp add --transport http pooled");
    expect(page).toContain("Pooled runs shared delivery orders");
    expect((await fetch(`${base}/setup/pk_notarealkey123`)).status).toBe(404);
  });

  it("stores the exact address and coordinates picked from the address lookup", async () => {
    await fetch(`${base}/signup`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ email: "dee@stanford.edu", name: "Dee", building: "Wilbur Hall", venmo: "dee-d", address: "658 Escondido Rd, Stanford, CA 94305, USA", lat: "37.4241", lng: "-122.1626", place_id: "ChIJtest" }),
    });
    const [dee] = await db.select().from(users).where(eq(users.email, "dee@stanford.edu"));
    expect(dee).toMatchObject({ building: "Wilbur Hall", address: "658 Escondido Rd, Stanford, CA 94305, USA", lat: 37.4241, lng: -122.1626, placeId: "ChIJtest" });
  });

  it("saves the neighbor-email choice at sign-up, and the unsubscribe link turns it off", async () => {
    const signup = (email: string, extra: Record<string, string>) =>
      fetch(`${base}/signup`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ email, name: "X", building: "Wilbur Hall", venmo: "x-x", ...extra }),
      });
    await signup("yes@stanford.edu", { notify_nearby: "1" });
    await signup("no@stanford.edu", {});
    const get = async (email: string) => (await db.select().from(users).where(eq(users.email, email)))[0]!;
    expect((await get("yes@stanford.edu")).notifyNearby).toBe(true);
    expect((await get("no@stanford.edu")).notifyNearby).toBe(false);

    await db.update(users).set({ unsubscribeToken: "tok_abcdefghijkl" }).where(eq(users.email, "yes@stanford.edu"));
    const page = await fetch(`${base}/unsubscribe/tok_abcdefghijkl`);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("No more neighbor emails");
    expect((await get("yes@stanford.edu")).notifyNearby).toBe(false);
    expect((await fetch(`${base}/unsubscribe/tok_notarealtoken`)).status).toBe(404);
  });

  it("only loads the Google address lookup when a key is configured", async () => {
    expect(await (await fetch(`${base}/`)).text()).not.toContain("maps.googleapis.com");
    const withKey = createServer(createApp({ db, notify: outbox, mapsKey: "test-key", now: () => NOW }));
    await new Promise<void>((r) => withKey.listen(0, "127.0.0.1", r));
    const html = await (await fetch(`http://127.0.0.1:${(withKey.address() as AddressInfo).port}/`)).text();
    await new Promise<void>((r) => withKey.close(() => r()));
    expect(html).toContain("maps.googleapis.com/maps/api/js?key=test-key");
    expect(html).toContain("Address <span>");
  });

  it("shows a run's private totals page: items before checkout, then who owes what and who has paid", async () => {
    const run = await newRun();
    await join(ana, run.slug, [{ name: "Eggs", qty: 1 }]);
    await join(ben, run.slug, [{ name: "Eggs", qty: 1 }, { name: "Oat milk", qty: 2 }]);
    await join(cam, run.slug, [{ name: "Oat milk", qty: 1 }]);
    const url = `${base}/t/${run.totalsToken}`;
    let html = await (await fetch(url)).text();
    expect(html).toContain("Who's in");
    expect(html).toContain("2 × Oat milk");
    expect(html).toContain("appear here after Ana checks out");

    await closeDueRuns(db, { now: new Date(NOW.getTime() + 4 * HOUR), notify: outbox, publicUrl: "https://pooled.test" });
    expect(outbox.to("ana@stanford.edu").at(-1)!.text).toContain(`https://pooled.test/t/${run.totalsToken}`);
    await reportTotal(db, { userId: ana, runRef: run.slug, linePrices: [{ line_id: "L1", unit_price_cents: 499 }, { line_id: "L2", unit_price_cents: 550 }], feesCents: 1200, now: NOW, notify: outbox, publicUrl: "https://pooled.test" });
    expect(outbox.to("ben@stanford.edu").at(-1)!.text).toContain(`/t/${run.totalsToken}`);
    expect(await markPaid(db, { userId: ben, runRef: run.slug, member: "Cam", paid: true, now: NOW })).toMatchObject({ code: "not_organizer" });
    expect(await markPaid(db, { userId: ana, runRef: run.slug, member: "ben", paid: true, now: NOW })).toMatchObject({ status: "ok", member: "Ben" });

    html = await (await fetch(url)).text();
    expect(html).toContain("Who owes what");
    expect(html).toContain("$38.48"); // 4.99 + 15.99 + 5.50 = 26.48 groceries + 12.00 fees
    expect(html).toContain("$4.00");
    expect(html).toMatch(/Ben[\s\S]*\$19\.99[\s\S]*Paid Ana/);
    expect(html).toMatch(/Cam[\s\S]*\$9\.50[\s\S]*Owes Ana/);
    expect(html).not.toContain("@stanford.edu");
    expect((await fetch(`${base}/t/not-a-real-totals-token`)).status).toBe(404);
  });

  it("lets someone delete their account from their setup page, after confirming", async () => {
    const key = await createApiKey(db, ben);
    const page = await (await fetch(`${base}/setup/${key}/delete`)).text();
    expect(page).toContain("What happens");
    expect(page).toContain("Your email, name, address and Venmo are erased");
    const done = await fetch(`${base}/setup/${key}/delete`, { method: "POST" });
    expect(done.status).toBe(200);
    expect(await done.text()).toContain("Your account is deleted");
    expect((await fetch(`${base}/mcp/${key}`, { method: "POST", body: "{}" })).status).toBe(401);
    expect((await fetch(`${base}/setup/${key}`)).status).toBe(404);
  });

  it("rejects a bad link and shows a run's public status page", async () => {
    expect((await fetch(`${base}/mcp/pk_notarealkey123`, { method: "POST", body: "{}" })).status).toBe(401);
    const run = await newRun();
    const html = await (await fetch(`${base}/r/${run.slug}`)).text();
    expect(html).toContain("Safeway run");
    expect(html).toContain("1 of 2+ people");
    expect(html).not.toContain("ana@stanford.edu");
    const key = await createApiKey(db, ana);
    expect((await fetch(`${base}/mcp/${key}`, { method: "GET" })).status).toBe(405);
  });

  it("serves the background video with byte ranges, and the logo", async () => {
    const full = await fetch(`${base}/static/pool.mp4`, { method: "HEAD" });
    expect(full.headers.get("content-type")).toBe("video/mp4");
    const size = Number(full.headers.get("content-length"));
    const part = await fetch(`${base}/static/pool.mp4`, { headers: { Range: "bytes=0-99" } });
    expect(part.status).toBe(206);
    expect(part.headers.get("content-range")).toBe(`bytes 0-99/${size}`);
    expect((await part.arrayBuffer()).byteLength).toBe(100);
    expect((await fetch(`${base}/static/logo.svg`)).headers.get("content-type")).toBe("image/svg+xml");
    expect((await fetch(`${base}/static/../package.json`)).status).toBe(404);
  });
});
