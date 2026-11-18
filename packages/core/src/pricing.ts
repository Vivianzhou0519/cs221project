/** Price-tier math (SPEC §3, §13). Pure functions; all money in integer cents. */

export interface TierLike {
  minBuyers: number;
  priceCents: number;
}

export function sortTiers<T extends TierLike>(tiers: readonly T[]): T[] {
  if (tiers.length === 0) throw new Error("a pool needs at least one price tier");
  return [...tiers].sort((a, b) => a.minBuyers - b.minBuyers);
}

/** The tier reached with `n` buyers, or null if below the first tier. */
export function tierReached<T extends TierLike>(tiers: readonly T[], n: number): T | null {
  let reached: T | null = null;
  for (const t of sortTiers(tiers)) if (t.minBuyers <= n) reached = t;
  return reached;
}

/**
 * Price with `n` buyers: the highest tier reached, or — below the first tier — the first
 * tier's price (the price the pool is working toward).
 */
export function priceAt(tiers: readonly TierLike[], n: number): number {
  return (tierReached(tiers, n) ?? sortTiers(tiers)[0]!).priceCents;
}

/**
 * The most a member can pay if the pool succeeds: the first tier's price. Members can
 * leave before cutoff, so a price unlocked today is not guaranteed — approvals and mandate
 * checks use this ceiling so nobody is ever charged more than they agreed to.
 */
export function worstCasePrice(tiers: readonly TierLike[]): number {
  return sortTiers(tiers)[0]!.priceCents;
}

export function savingsPct(listPriceCents: number, priceCents: number): number {
  if (listPriceCents <= 0) return 0;
  return Math.round(((listPriceCents - priceCents) / listPriceCents) * 1000) / 10;
}

export function formatCents(cents: number): string {
  const dollars = cents / 100;
  return Number.isInteger(dollars) ? `$${dollars.toLocaleString("en-US")}` : `$${dollars.toFixed(2)}`;
}

export interface TierProgress {
  buyers: number;
  minBuyers: number;
  unlocked: boolean;
  currentPriceCents: number;
  priceIfYouJoinCents: number;
  worstCasePriceCents: number;
  nextTier: { minBuyers: number; priceCents: number; buyersNeeded: number } | null;
  /** e.g. "1 more to unlock $399" or "20 buyers — best price unlocked". */
  label: string;
}

export function tierProgress(tiers: readonly TierLike[], buyers: number): TierProgress {
  const sorted = sortTiers(tiers);
  const first = sorted[0]!;
  const next = sorted.find((t) => t.minBuyers > buyers) ?? null;
  const unlocked = buyers >= first.minBuyers;
  const label = next
    ? `${next.minBuyers - buyers} more to unlock ${formatCents(next.priceCents)}`
    : `${buyers} buyers — best price ${formatCents(priceAt(sorted, buyers))} unlocked`;
  return {
    buyers,
    minBuyers: first.minBuyers,
    unlocked,
    currentPriceCents: priceAt(sorted, buyers),
    priceIfYouJoinCents: priceAt(sorted, buyers + 1),
    worstCasePriceCents: first.priceCents,
    nextTier: next ? { minBuyers: next.minBuyers, priceCents: next.priceCents, buyersNeeded: next.minBuyers - buyers } : null,
    label,
  };
}

/** Zip-prefix shipping check. "US" ships everywhere. Unknown zip → only nationwide offers match. */
export function shipsTo(regions: readonly string[], zip: string | null | undefined): boolean {
  if (regions.includes("US")) return true;
  if (!zip) return false;
  return regions.some((r) => zip.startsWith(r));
}
