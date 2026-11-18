import type { TierLike } from "./pricing";

/** A pool joined with its effective tiers, offer info and live buyer count. */
export interface PoolView {
  id: string;
  title: string;
  description: string | null;
  mode: "code" | "local";
  category: string;
  location: string | null;
  status: string;
  minBuyers: number;
  maxBuyers: number | null;
  cutoffAt: Date;
  termsVersion: number;
  /** Set once a pool succeeds. */
  finalPriceCents: number | null;
  shareSlug: string;
  offerId: string | null;
  listPriceCents: number | null;
  shipRegions: string[];
  productUrl: string | null;
  imageUrl: string | null;
  tiers: TierLike[];
  /** Members with status `joined` (paused members don't count until they re-approve). */
  buyers: number;
}

/** SPEC §4.1 normalized request. snake_case because it is returned to agents verbatim. */
export interface NormalizedRequest {
  category: string | null;
  item: string | null;
  attributes: Record<string, string | number | boolean>;
  max_price_cents: number | null;
  qty: number;
  deadline: string | null; // YYYY-MM-DD
  location_zip: string | null;
  flexibility: string | null;
  confidence: number;
  questions: string[];
  /** Set when the request is in a category Pooled won't serve (SPEC §10). */
  declined_reason: string | null;
  /** "claude-haiku-5-5" or "stub" — which normalizer produced this. */
  normalizer: string;
}

export interface MandateLike {
  categories: string[];
  maxPriceCents: number | null;
  minSavingsPct: number;
  maxWaitDays: number | null;
  autoJoin: boolean;
}
