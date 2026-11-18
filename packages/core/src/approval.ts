import { createHash } from "node:crypto";
import { formatCents, worstCasePrice } from "./pricing";
import type { PoolView } from "./types";

/** Bump when the user-facing terms of joining a pool change. Part of every approval record. */
export const TERMS_VERSION = "pooled-terms-2026-11-18";

export type Variant = Record<string, string> | null;

/** What the user agreed to (SPEC §4.4). Keys are snake_case and hashed canonically. */
export interface ApprovalRecord {
  pool_id: string;
  offer_title: string;
  mode: "code" | "local";
  variant: Variant;
  qty: number;
  max_price_cents: number;
  cutoff_at: string;
  pool_terms_version: number;
  terms_version: string;
}

/** JSON with object keys sorted at every level, so equal records always hash equally. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

export function hashApproval(record: ApprovalRecord): string {
  return createHash("sha256").update(canonicalJson(record)).digest("hex");
}

export function normalizeVariant(variant: Record<string, unknown> | null | undefined): Variant {
  if (!variant || Object.keys(variant).length === 0) return null;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(variant)) out[k.trim().toLowerCase()] = String(v).trim();
  return out;
}

export function buildApproval(
  pool: PoolView,
  opts: { variant?: Record<string, unknown> | null; qty?: number },
): { record: ApprovalRecord; hash: string; summary: string } {
  const record: ApprovalRecord = {
    pool_id: pool.id,
    offer_title: pool.title,
    mode: pool.mode,
    variant: normalizeVariant(opts.variant),
    qty: opts.qty ?? 1,
    max_price_cents: worstCasePrice(pool.tiers),
    cutoff_at: pool.cutoffAt.toISOString(),
    pool_terms_version: pool.termsVersion,
    terms_version: TERMS_VERSION,
  };
  return { record, hash: hashApproval(record), summary: approvalSummary(record, pool) };
}

export function approvalSummary(r: ApprovalRecord, pool: PoolView): string {
  const variant = r.variant ? ` (${Object.entries(r.variant).map(([k, v]) => `${k}: ${v}`).join(", ")})` : "";
  const best = Math.min(...pool.tiers.map((t) => t.priceCents));
  const priceLine =
    best < r.max_price_cents
      ? `You pay at most ${formatCents(r.max_price_cents)} each, less (down to ${formatCents(best)}) if more people join.`
      : `You pay ${formatCents(r.max_price_cents)} each.`;
  const how =
    r.mode === "code"
      ? "If the pool reaches its minimum by the cutoff you get a discount code and buy on the merchant's site; if not, nothing happens."
      : "Your card is authorized now and charged only if the pool reaches its minimum by the cutoff.";
  return `Join "${r.offer_title}"${variant} × ${r.qty}. ${priceLine} Cutoff ${r.cutoff_at}. ${how} You can leave any time before the cutoff.`;
}

/**
 * Does an existing approval still cover the pool's current terms? (SPEC §4.4)
 * False if the worst-case price rose above what was approved or the cutoff moved.
 */
export function termsStillApproved(approval: ApprovalRecord, pool: PoolView): boolean {
  return (
    worstCasePrice(pool.tiers) <= approval.max_price_cents &&
    approval.cutoff_at === pool.cutoffAt.toISOString() &&
    approval.mode === pool.mode
  );
}
