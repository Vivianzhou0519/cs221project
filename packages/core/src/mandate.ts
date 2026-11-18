import { savingsPct, worstCasePrice } from "./pricing";
import { isUnder } from "./taxonomy";
import type { MandateLike, PoolView } from "./types";

const DAY_MS = 86_400_000;

export interface MandateCheck {
  ok: boolean;
  reasons: string[];
}

/**
 * SPEC §4.3: auto-join only if every rule holds. Enforced here, in code — never only in a prompt.
 * Prices use the worst-case (first-tier) price: the most the user could actually pay.
 *
 * `requestMaxPriceCents`: `undefined` = no request involved (direct join_pool);
 * `null` = the request didn't state a max, which blocks auto-join.
 */
export function checkMandate(
  mandate: MandateLike | null | undefined,
  ctx: { pool: PoolView; requestMaxPriceCents?: number | null; now: Date },
): MandateCheck {
  const reasons: string[] = [];
  if (!mandate) return { ok: false, reasons: ["no auto-join rules set"] };
  if (!mandate.autoJoin) reasons.push("auto-join is off in your rules");
  const { pool, now } = ctx;
  if (pool.mode === "local") reasons.push("local pools need you to authorize payment yourself");

  if (!mandate.categories.some((c) => isUnder(pool.category, c)))
    reasons.push(`category ${pool.category} is not in your auto-join categories`);

  const price = worstCasePrice(pool.tiers);
  if (mandate.maxPriceCents == null) reasons.push("your rules have no max price");
  else if (price > mandate.maxPriceCents) reasons.push("price is above your rules' max price");

  if (ctx.requestMaxPriceCents === null) reasons.push("your request has no max price");
  else if (ctx.requestMaxPriceCents !== undefined && price > ctx.requestMaxPriceCents)
    reasons.push("price is above your request's max price");

  const savings = pool.listPriceCents ? savingsPct(pool.listPriceCents, price) : 0;
  if (savings < mandate.minSavingsPct)
    reasons.push(`savings ${savings}% is below your minimum ${mandate.minSavingsPct}%`);

  if (mandate.maxWaitDays != null && pool.cutoffAt.getTime() > now.getTime() + mandate.maxWaitDays * DAY_MS)
    reasons.push(`cutoff is more than ${mandate.maxWaitDays} days away`);

  return { ok: reasons.length === 0, reasons };
}
