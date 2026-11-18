import { describe, expect, it } from "vitest";
import {
  BANNED_TERMS,
  branchOf,
  buildApproval,
  canonicalJson,
  checkMandate,
  containsBannedTerm,
  isUnder,
  isValidCategoryPrefix,
  priceAt,
  savingsPct,
  shipsTo,
  TAXONOMY,
  termsStillApproved,
  tierProgress,
  worstCasePrice,
  type MandateLike,
} from "@pooled/core";
import { DAY, NOW, pool } from "./helpers";

const T = [
  { minBuyers: 5, priceCents: 40_00 },
  { minBuyers: 20, priceCents: 34_00 },
];

describe("pricing", () => {
  it("price below the first tier is the first tier's (target) price", () => {
    expect(priceAt(T, 0)).toBe(4000);
    expect(priceAt(T, 4)).toBe(4000);
  });
  it("highest tier reached wins", () => {
    expect(priceAt(T, 5)).toBe(4000);
    expect(priceAt(T, 19)).toBe(4000);
    expect(priceAt(T, 20)).toBe(3400);
    expect(priceAt(T, 500)).toBe(3400);
  });
  it("ignores tier input order", () => {
    expect(priceAt([...T].reverse(), 20)).toBe(3400);
    expect(worstCasePrice([...T].reverse())).toBe(4000);
  });
  it("4/5 buyers → '1 more to unlock $40'", () => {
    const p = tierProgress(T, 4);
    expect(p.label).toBe("1 more to unlock $40");
    expect(p.unlocked).toBe(false);
    expect(p.nextTier).toEqual({ minBuyers: 5, priceCents: 4000, buyersNeeded: 1 });
    expect(p.priceIfYouJoinCents).toBe(4000);
  });
  it("past the last tier → best price label, no next tier", () => {
    const p = tierProgress(T, 25);
    expect(p.nextTier).toBeNull();
    expect(p.label).toMatch(/best price \$34 unlocked/);
  });
  it("savings and shipping", () => {
    expect(savingsPct(49_900, 39_900)).toBe(20);
    expect(shipsTo(["US"], null)).toBe(true);
    expect(shipsTo(["94", "95"], "94305")).toBe(true);
    expect(shipsTo(["94", "95"], "10001")).toBe(false);
    expect(shipsTo(["94"], null)).toBe(false);
  });
  it("rejects a pool with no tiers", () => {
    expect(() => priceAt([], 1)).toThrow();
  });
});

describe("taxonomy", () => {
  it("has ~40 unique 3-level leaves", () => {
    const ids = TAXONOMY.map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.length).toBeGreaterThanOrEqual(40);
    for (const id of ids) expect(id.split(".")).toHaveLength(3);
  });
  it("contains no banned categories (SPEC §10)", () => {
    for (const c of TAXONOMY) {
      const text = `${c.id} ${c.label} ${c.keywords.join(" ")}`.replace(/\./g, " ");
      expect(containsBannedTerm(text), c.id).toBeNull();
    }
  });
  it("flags banned requests but not innocent lookalikes", () => {
    expect(containsBannedTerm("cheap vape pens")).toBe("vape");
    expect(containsBannedTerm("a case of wine")).toBe("wine");
    expect(containsBannedTerm("bulk sparkling water")).toBeNull();
    expect(containsBannedTerm("a gunmetal grey desk lamp")).toBeNull();
    expect(BANNED_TERMS.length).toBeGreaterThan(10);
  });
  it("branch and prefix helpers", () => {
    expect(branchOf("home.furniture.desk")).toBe("home.furniture");
    expect(isUnder("home.furniture.desk", "home")).toBe(true);
    expect(isUnder("home.furniture.desk", "home.furn")).toBe(false);
    expect(isValidCategoryPrefix("home.furniture")).toBe(true);
    expect(isValidCategoryPrefix("weapons")).toBe(false);
  });
});

describe("mandate (SPEC §4.3)", () => {
  const good: MandateLike = { categories: ["home.furniture"], maxPriceCents: 45_000, minSavingsPct: 10, maxWaitDays: 14, autoJoin: true };
  const ctx = { pool: pool(), requestMaxPriceCents: 40_000, now: NOW };

  it("passes when every rule holds", () => {
    expect(checkMandate(good, ctx)).toEqual({ ok: true, reasons: [] });
  });
  it.each([
    ["no mandate", null, ctx, /no auto-join rules/],
    ["auto_join off", { ...good, autoJoin: false }, ctx, /auto-join is off/],
    ["category not allowed", { ...good, categories: ["electronics"] }, ctx, /not in your auto-join categories/],
    ["mandate has no max price", { ...good, maxPriceCents: null }, ctx, /no max price/],
    ["above mandate max", { ...good, maxPriceCents: 39_000 }, ctx, /above your rules' max/],
    ["above request max", good, { ...ctx, requestMaxPriceCents: 39_000 }, /above your request's max/],
    ["request has no max", good, { ...ctx, requestMaxPriceCents: null }, /request has no max/],
    ["savings too small", { ...good, minSavingsPct: 25 }, ctx, /savings 20% is below/],
    ["cutoff too far", { ...good, maxWaitDays: 7 }, ctx, /more than 7 days away/],
    ["local pool", good, { ...ctx, pool: pool({ mode: "local" }) }, /local pools/],
  ] as const)("blocks: %s", (_n, mandate, c, re) => {
    const r = checkMandate(mandate as MandateLike | null, c as typeof ctx);
    expect(r.ok).toBe(false);
    expect(r.reasons.join("; ")).toMatch(re);
  });
  it("uses the worst-case price, not a currently-unlocked lower tier", () => {
    // 25 buyers → $349 unlocked today, but members may leave: the most you can pay is $399.
    const r = checkMandate({ ...good, maxPriceCents: 36_000 }, { ...ctx, pool: pool({ buyers: 25 }) });
    expect(r.ok).toBe(false);
  });
  it("direct join (no request) skips the request-max rule", () => {
    expect(checkMandate(good, { pool: pool(), now: NOW }).ok).toBe(true);
  });
});

describe("approval record (SPEC §4.4)", () => {
  it("hash is stable across key order and variant formatting", () => {
    const a = buildApproval(pool(), { variant: { Color: " black " }, qty: 1 });
    const b = buildApproval(pool(), { variant: { color: "black" }, qty: 1 });
    expect(a.hash).toBe(b.hash);
    expect(canonicalJson({ b: 1, a: { d: 2, c: 3 } })).toBe('{"a":{"c":3,"d":2},"b":1}');
  });
  it("hash changes with qty, variant, price, cutoff or terms version", () => {
    const base = buildApproval(pool(), { qty: 1 }).hash;
    expect(buildApproval(pool(), { qty: 2 }).hash).not.toBe(base);
    expect(buildApproval(pool(), { qty: 1, variant: { color: "white" } }).hash).not.toBe(base);
    expect(buildApproval(pool({ tiers: [{ minBuyers: 5, priceCents: 41_000 }] }), { qty: 1 }).hash).not.toBe(base);
    expect(buildApproval(pool({ cutoffAt: new Date(NOW.getTime() + 11 * DAY) }), {}).hash).not.toBe(base);
    expect(buildApproval(pool({ termsVersion: 2 }), {}).hash).not.toBe(base);
  });
  it("records the worst-case price and a readable summary", () => {
    const { record, summary } = buildApproval(pool(), {});
    expect(record.max_price_cents).toBe(39_900);
    expect(summary).toMatch(/at most \$399 each, less \(down to \$349\)/);
  });
  it("termsStillApproved: price drop OK, price rise or new cutoff not", () => {
    const { record } = buildApproval(pool(), {});
    expect(termsStillApproved(record, pool({ tiers: [{ minBuyers: 5, priceCents: 37_000 }] }))).toBe(true);
    expect(termsStillApproved(record, pool({ tiers: [{ minBuyers: 5, priceCents: 42_000 }] }))).toBe(false);
    expect(termsStillApproved(record, pool({ cutoffAt: new Date(NOW.getTime() + 12 * DAY) }))).toBe(false);
  });
});
