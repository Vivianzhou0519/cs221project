import { and, eq, gt, like, lte, or } from "drizzle-orm";
import { pools, type DbOrTx } from "@pooled/db";
import type { Llm } from "./llm";
import { loadPoolViews } from "./pools";
import { formatCents, priceAt, savingsPct, shipsTo, tierProgress, type TierProgress } from "./pricing";
import { branchOf } from "./taxonomy";
import type { NormalizedRequest, PoolView } from "./types";

export const MAX_CANDIDATES = 10;
export const MIN_FIT = 0.5;

export interface Match {
  pool: PoolView;
  fit: number;
  reason: string;
  variant: Record<string, string> | null;
  progress: TierProgress;
  savingsPct: number;
}

/** True if the pool is reachable for this zip: offer ships there, or (local) it's the same place. */
export function poolServesZip(pool: PoolView, zip: string | null): boolean {
  if (pool.mode === "local") return !!zip && !!pool.location?.includes(zip);
  return shipsTo(pool.shipRegions, zip);
}

/** SPEC §4.2 step 1 — hard filters. Cheap; runs before any LLM call. */
export async function findCandidates(
  db: DbOrTx,
  req: NormalizedRequest,
  opts: { now?: Date } = {},
): Promise<PoolView[]> {
  if (!req.category) return [];
  const now = opts.now ?? new Date();
  const branch = branchOf(req.category);
  const conds = [
    eq(pools.status, "open"),
    gt(pools.cutoffAt, now),
    or(eq(pools.category, branch), like(pools.category, `${branch}.%`)),
  ];
  if (req.deadline) conds.push(lte(pools.cutoffAt, new Date(`${req.deadline}T23:59:59.999Z`)));
  const views = await loadPoolViews(db, and(...conds));

  return views
    .filter((p) => p.maxBuyers == null || p.buyers < p.maxBuyers)
    .filter((p) => poolServesZip(p, req.location_zip))
    .filter((p) => {
      if (req.max_price_cents == null) return true;
      const prog = tierProgress(p.tiers, p.buyers);
      const next = prog.nextTier?.priceCents ?? Infinity;
      return Math.min(prog.priceIfYouJoinCents, next) <= req.max_price_cents;
    })
    .sort((a, b) => Number(b.category === req.category) - Number(a.category === req.category) || b.buyers - a.buyers)
    .slice(0, MAX_CANDIDATES);
}

/** SPEC §4.2 steps 2–3 — LLM fit score, then rank. */
export async function scoreCandidates(llm: Llm, req: NormalizedRequest, candidates: PoolView[]): Promise<Match[]> {
  if (candidates.length === 0) return [];
  const scores = await llm.score(req, candidates);
  const byId = new Map(candidates.map((c) => [c.id, c]));
  return scores
    .filter((s) => s.fit >= MIN_FIT && byId.has(s.pool_id))
    .map((s) => {
      const pool = byId.get(s.pool_id)!;
      const progress = tierProgress(pool.tiers, pool.buyers);
      return {
        pool,
        fit: s.fit,
        reason: s.reason,
        variant: s.variant,
        progress,
        savingsPct: pool.listPriceCents ? savingsPct(pool.listPriceCents, progress.priceIfYouJoinCents) : 0,
      };
    })
    .sort((a, b) => b.fit - a.fit || b.savingsPct - a.savingsPct);
}

/** For pools no longer open, progress describes the outcome instead of "N more to unlock". */
function closedLabel(pool: PoolView & { finalPriceCents?: number | null }): string | null {
  switch (pool.status) {
    case "open":
      return null;
    case "closing":
      return `Closed with ${pool.buyers} buyers — finalizing`;
    case "succeeded":
    case "fulfilled":
      return `Succeeded with ${pool.buyers} buyers — group price ${formatCents(pool.finalPriceCents ?? priceAt(pool.tiers, pool.buyers))}`;
    case "failed":
      return `Didn't reach ${pool.minBuyers} buyers by the cutoff — nobody pays`;
    default:
      return `Pool ${pool.status}`;
  }
}

/** Agent-facing shape for a pool (cents + formatted strings). */
export function presentPool(pool: PoolView) {
  const prog = tierProgress(pool.tiers, pool.buyers);
  return {
    pool_id: pool.id,
    title: pool.title,
    description: pool.description,
    mode: pool.mode,
    category: pool.category,
    status: pool.status,
    share_slug: pool.shareSlug,
    product_url: pool.productUrl,
    list_price_cents: pool.listPriceCents,
    list_price: pool.listPriceCents ? formatCents(pool.listPriceCents) : null,
    price_if_you_join_cents: prog.priceIfYouJoinCents,
    price_if_you_join: formatCents(prog.priceIfYouJoinCents),
    max_you_pay_cents: prog.worstCasePriceCents,
    max_you_pay: formatCents(prog.worstCasePriceCents),
    savings_pct: pool.listPriceCents ? savingsPct(pool.listPriceCents, prog.priceIfYouJoinCents) : null,
    buyers: pool.buyers,
    min_buyers: pool.minBuyers,
    unlocked: prog.unlocked,
    final_price_cents: pool.finalPriceCents,
    final_price: pool.finalPriceCents != null ? formatCents(pool.finalPriceCents) : null,
    next_tier: prog.nextTier
      ? { ...prog.nextTier, price: formatCents(prog.nextTier.priceCents) }
      : null,
    progress: closedLabel(pool) ?? prog.label,
    tiers: pool.tiers.map((t) => ({ min_buyers: t.minBuyers, price_cents: t.priceCents, price: formatCents(t.priceCents) })),
    cutoff_at: pool.cutoffAt.toISOString(),
  };
}
