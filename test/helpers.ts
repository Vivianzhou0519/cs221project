import { createDb, type Db } from "@pooled/db";
import type { Llm, LlmNormalizeOutput, MatchScore, NormalizedRequest, PoolView } from "@pooled/core";
import { resetDb, seed } from "../apps/server/src/scripts/seed";

export const NOW = new Date("2026-11-20T18:00:00Z");
export const DAY = 86_400_000;

let handle: ReturnType<typeof createDb> | null = null;
export function testDb(): Db {
  if (!process.env.DATABASE_URL?.includes("pooled_test")) throw new Error("tests must run against pooled_test");
  handle ??= createDb();
  return handle.db;
}
export async function closeTestDb() {
  await handle?.close();
  handle = null;
}
export { resetDb, seed };

/** Deterministic LLM for tests: canned normalize output, fit by exact category. */
export class FakeLlm implements Llm {
  readonly name = "fake";
  calls = { normalize: 0, score: 0 };
  constructor(
    public normalizeOut: Partial<LlmNormalizeOutput> = {},
    public scoreFn?: (req: NormalizedRequest, c: PoolView[]) => MatchScore[],
  ) {}
  async normalize(): Promise<LlmNormalizeOutput> {
    this.calls.normalize++;
    return {
      category: "home.furniture.desk",
      item: "standing desk",
      attributes: [],
      max_price_cents: 40_000,
      qty: 1,
      deadline: "2026-12-04",
      location_zip: null,
      flexibility: "can wait 2 weeks",
      confidence: 0.9,
      questions: [],
      ...this.normalizeOut,
    };
  }
  async score(req: NormalizedRequest, candidates: PoolView[]): Promise<MatchScore[]> {
    this.calls.score++;
    if (this.scoreFn) return this.scoreFn(req, candidates);
    return candidates.map((p) => ({ pool_id: p.id, fit: p.category === req.category ? 0.9 : 0.2, reason: "fake", variant: null }));
  }
}

export function pool(overrides: Partial<PoolView> = {}): PoolView {
  return {
    id: "00000000-0000-0000-0000-000000000001",
    title: "Desk",
    description: null,
    mode: "code",
    category: "home.furniture.desk",
    location: null,
    status: "open",
    minBuyers: 5,
    maxBuyers: null,
    cutoffAt: new Date(NOW.getTime() + 10 * DAY),
    termsVersion: 1,
    finalPriceCents: null,
    shareSlug: "desk",
    offerId: null,
    listPriceCents: 49_900,
    shipRegions: ["US"],
    productUrl: null,
    imageUrl: null,
    tiers: [
      { minBuyers: 5, priceCents: 39_900 },
      { minBuyers: 20, priceCents: 34_900 },
    ],
    buyers: 4,
    ...overrides,
  };
}
