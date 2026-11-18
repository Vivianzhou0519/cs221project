import { and, eq, inArray, lte, or, sql, type SQL } from "drizzle-orm";
import {
  codes,
  events,
  memberships,
  offers,
  pools,
  tiers,
  type DbOrTx,
  type Membership,
  type Pool,
} from "@pooled/db";
import { buildApproval, termsStillApproved, type ApprovalRecord } from "./approval";
import { checkMandate, type MandateCheck } from "./mandate";
import { priceAt, sortTiers, tierReached, type TierLike } from "./pricing";
import type { MandateLike, PoolView } from "./types";

// ---------- events ----------

export async function logEvent(
  db: DbOrTx,
  type: string,
  opts: { userId?: string | null; poolId?: string | null; payload?: unknown } = {},
) {
  await db.insert(events).values({
    type,
    userId: opts.userId ?? null,
    poolId: opts.poolId ?? null,
    payloadJson: opts.payload ?? null,
  });
}

// ---------- reading pools ----------

/** Load pools as PoolViews (effective tiers + live buyer count). */
export async function loadPoolViews(db: DbOrTx, where?: SQL): Promise<PoolView[]> {
  const rows = await db
    .select({ pool: pools, offer: offers })
    .from(pools)
    .leftJoin(offers, eq(pools.offerId, offers.id))
    .where(where);
  if (rows.length === 0) return [];

  const poolIds = rows.map((r) => r.pool.id);
  const offerIds = rows.map((r) => r.pool.offerId).filter((x): x is string => !!x);
  const tierRows = await db
    .select()
    .from(tiers)
    .where(or(inArray(tiers.poolId, poolIds), offerIds.length ? inArray(tiers.offerId, offerIds) : sql`false`));
  const counts = await db
    .select({ poolId: memberships.poolId, n: sql<number>`count(*)::int` })
    .from(memberships)
    // `succeeded` members (code issued / card captured) still count after the pool closes.
    .where(and(inArray(memberships.poolId, poolIds), inArray(memberships.status, ["joined", "succeeded"])))
    .groupBy(memberships.poolId);
  const countBy = new Map(counts.map((c) => [c.poolId, c.n]));

  return rows.map(({ pool, offer }) => {
    const own = tierRows.filter((t) => t.poolId === pool.id);
    const fromOffer = tierRows.filter((t) => t.offerId && t.offerId === pool.offerId && !t.poolId);
    const effective = (own.length ? own : fromOffer).map((t) => ({ minBuyers: t.minBuyers, priceCents: t.priceCents }));
    return {
      id: pool.id,
      title: pool.title,
      description: offer?.description ?? null,
      mode: pool.mode,
      category: pool.category,
      location: pool.location,
      status: pool.status,
      minBuyers: pool.minBuyers,
      maxBuyers: pool.maxBuyers,
      cutoffAt: pool.cutoffAt,
      termsVersion: pool.termsVersion,
      finalPriceCents: pool.finalPriceCents,
      shareSlug: pool.shareSlug,
      offerId: pool.offerId,
      listPriceCents: offer?.listPriceCents ?? null,
      shipRegions: offer?.shipRegions ?? [],
      productUrl: offer?.productUrl ?? null,
      imageUrl: offer?.imageUrl ?? null,
      tiers: effective.length ? sortTiers(effective) : [{ minBuyers: pool.minBuyers, priceCents: offer?.listPriceCents ?? 0 }],
      buyers: countBy.get(pool.id) ?? 0,
    };
  });
}

export async function loadPoolView(db: DbOrTx, poolIdOrSlug: string): Promise<PoolView | null> {
  const isUuid = /^[0-9a-f-]{36}$/i.test(poolIdOrSlug);
  const [view] = await loadPoolViews(db, isUuid ? eq(pools.id, poolIdOrSlug) : eq(pools.shareSlug, poolIdOrSlug));
  return view ?? null;
}

// ---------- join ----------

export type JoinResult =
  | { status: "joined"; membership: Membership; joinedVia: "auto" | "approved" | "web"; pool: PoolView; approval: ApprovalRecord }
  | { status: "already_joined"; membership: Membership; pool: PoolView }
  | {
      status: "needs_approval";
      pool: PoolView;
      approval: ApprovalRecord;
      approvalHash: string;
      summary: string;
      mandate: MandateCheck;
      /** True when the caller sent a hash that no longer matches the current terms. */
      staleApproval: boolean;
    }
  | { status: "error"; code: string; message: string };

export interface JoinInput {
  userId: string;
  poolId: string;
  variant?: Record<string, unknown> | null;
  qty?: number;
  requestId?: string | null;
  /** Hash from a previous needs_approval response, sent only after the user said yes. */
  approvalHash?: string | null;
  mandate?: MandateLike | null;
  /** See checkMandate: undefined = no request, null = request without a max price. */
  requestMaxPriceCents?: number | null;
  /** Web joins are explicit clicks on the pool page — the click is the approval. */
  via?: "web";
  now?: Date;
}

/**
 * Join a pool. Joins only if (a) the user's mandate allows it, (b) the caller presents the
 * approval hash for the *current* terms, or (c) it's an explicit web click. Otherwise returns
 * needs_approval with the summary + hash for the agent to show the user.
 */
export async function joinPool(db: DbOrTx, input: JoinInput): Promise<JoinResult> {
  const now = input.now ?? new Date();
  const qty = input.qty ?? 1;
  if (!Number.isInteger(qty) || qty < 1 || qty > 20) return { status: "error", code: "bad_qty", message: "qty must be 1-20" };

  return db.transaction(async (tx) => {
    // Lock the pool row so concurrent joins can't overshoot max_buyers.
    const [locked] = await tx.select().from(pools).where(eq(pools.id, input.poolId)).for("update");
    if (!locked) return { status: "error", code: "not_found", message: "No pool with that id." } as const;
    const pool = (await loadPoolView(tx, locked.id))!;

    if (pool.status !== "open" || pool.cutoffAt <= now)
      return { status: "error", code: "closed", message: "This pool is no longer accepting joins." } as const;
    if (pool.mode === "local")
      return {
        status: "error",
        code: "local_not_available",
        message: "Local pools (card authorization) aren't available yet.",
      } as const;

    const [existing] = await tx
      .select()
      .from(memberships)
      .where(
        and(
          eq(memberships.poolId, pool.id),
          eq(memberships.userId, input.userId),
          inArray(memberships.status, ["joined", "paused", "succeeded"]),
        ),
      );
    if (existing && existing.status !== "paused") return { status: "already_joined", membership: existing, pool } as const;
    if (!existing && pool.maxBuyers != null && pool.buyers >= pool.maxBuyers)
      return { status: "error", code: "full", message: "This pool is full." } as const;

    const { record, hash, summary } = buildApproval(pool, { variant: input.variant, qty });
    const mandate = checkMandate(input.mandate, { pool, requestMaxPriceCents: input.requestMaxPriceCents, now });

    let via: "auto" | "approved" | "web";
    if (input.via === "web") via = "web";
    else if (input.approvalHash && input.approvalHash === hash) via = "approved";
    else if (mandate.ok && !input.approvalHash) via = "auto";
    else
      return {
        status: "needs_approval",
        pool,
        approval: record,
        approvalHash: hash,
        summary,
        mandate,
        staleApproval: !!input.approvalHash,
      } as const;

    const values = {
      requestId: input.requestId ?? existing?.requestId ?? null,
      qty,
      variantJson: record.variant,
      maxPriceCents: record.max_price_cents,
      approvalJson: record,
      approvalHash: hash,
      joinedVia: via,
      status: "joined" as const,
      updatedAt: now,
    };
    const [membership] = existing
      ? await tx.update(memberships).set(values).where(eq(memberships.id, existing.id)).returning()
      : await tx.insert(memberships).values({ ...values, poolId: pool.id, userId: input.userId }).returning();

    await logEvent(tx, existing ? "membership.reapproved" : "membership.joined", {
      userId: input.userId,
      poolId: pool.id,
      payload: { membershipId: membership!.id, via, approvalHash: hash, qty },
    });
    const after = (await loadPoolView(tx, pool.id))!;
    return { status: "joined", membership: membership!, joinedVia: via, pool: after, approval: record } as const;
  });
}

// ---------- leave ----------

export type LeaveResult =
  | { status: "left"; membership: Membership }
  | { status: "error"; code: string; message: string };

export async function leavePool(
  db: DbOrTx,
  input: { userId: string; membershipId: string; payments?: Payments; now?: Date },
): Promise<LeaveResult> {
  const now = input.now ?? new Date();
  return db.transaction(async (tx) => {
    const [m] = await tx
      .select()
      .from(memberships)
      .where(and(eq(memberships.id, input.membershipId), eq(memberships.userId, input.userId)))
      .for("update");
    if (!m) return { status: "error", code: "not_found", message: "No membership with that id." } as const;
    const [pool] = await tx.select().from(pools).where(eq(pools.id, m.poolId)).for("update");
    if (!["joined", "paused"].includes(m.status))
      return { status: "error", code: "not_active", message: `Membership is ${m.status}.` } as const;
    if (pool!.status !== "open" || pool!.cutoffAt <= now)
      return { status: "error", code: "past_cutoff", message: "The cutoff has passed; you can't leave now." } as const;
    if (m.stripePaymentIntentId) await (input.payments ?? noPayments).cancel(m.stripePaymentIntentId, `cancel:${m.id}`);
    const [updated] = await tx
      .update(memberships)
      .set({ status: "left", updatedAt: now })
      .where(eq(memberships.id, m.id))
      .returning();
    await logEvent(tx, "membership.left", { userId: input.userId, poolId: m.poolId, payload: { membershipId: m.id } });
    return { status: "left", membership: updated! } as const;
  });
}

// ---------- payments seam (Stripe arrives in M2) ----------

export interface Payments {
  capture(paymentIntentId: string, amountCents: number, idempotencyKey: string): Promise<void>;
  cancel(paymentIntentId: string, idempotencyKey: string): Promise<void>;
}

export const noPayments: Payments = {
  async capture() {
    throw new Error("Payments are not configured (Stripe lands in M2)");
  },
  async cancel() {
    throw new Error("Payments are not configured (Stripe lands in M2)");
  },
};

// ---------- close (cron) ----------

export interface CloseOutcome {
  poolId: string;
  title: string;
  outcome: "succeeded" | "failed" | "waiting_for_codes";
  buyers: number;
  finalPriceCents: number | null;
  codesAssigned: number;
}

/**
 * Close every pool whose cutoff has passed (plus any left mid-close). Idempotent: each step
 * is guarded by the current status, codes are only handed to memberships without one, and a
 * second run over the same pools does nothing.
 */
export async function closeDuePools(
  db: DbOrTx,
  opts: { now?: Date; payments?: Payments } = {},
): Promise<CloseOutcome[]> {
  const now = opts.now ?? new Date();
  const due = await db
    .select({ id: pools.id })
    .from(pools)
    .where(or(and(eq(pools.status, "open"), lte(pools.cutoffAt, now)), eq(pools.status, "closing")));
  const out: CloseOutcome[] = [];
  for (const { id } of due) {
    const r = await closePool(db, id, { now, payments: opts.payments ?? noPayments });
    if (r) out.push(r);
  }
  return out;
}

async function closePool(db: DbOrTx, poolId: string, opts: { now: Date; payments: Payments }): Promise<CloseOutcome | null> {
  return db.transaction(async (tx) => {
    const [p] = await tx.select().from(pools).where(eq(pools.id, poolId)).for("update");
    if (!p) return null;
    if (p.status === "open") {
      if (p.cutoffAt > opts.now) return null;
      await tx.update(pools).set({ status: "closing" }).where(and(eq(pools.id, p.id), eq(pools.status, "open")));
      await logEvent(tx, "pool.closing", { poolId: p.id });
    } else if (p.status !== "closing") return null; // already closed: no-op

    const view = (await loadPoolView(tx, p.id))!;

    // Paused members never re-approved the new terms: they're out.
    await tx
      .update(memberships)
      .set({ status: "failed", updatedAt: opts.now })
      .where(and(eq(memberships.poolId, p.id), eq(memberships.status, "paused")));

    const active = await tx
      .select()
      .from(memberships)
      .where(and(eq(memberships.poolId, p.id), inArray(memberships.status, ["joined", "succeeded"])));
    const buyers = active.length;

    if (buyers < p.minBuyers) {
      for (const m of active) {
        if (m.stripePaymentIntentId) await opts.payments.cancel(m.stripePaymentIntentId, `cancel:${m.id}`);
      }
      await tx
        .update(memberships)
        .set({ status: "failed", updatedAt: opts.now })
        .where(and(eq(memberships.poolId, p.id), eq(memberships.status, "joined")));
      await tx.update(pools).set({ status: "failed", closedAt: opts.now }).where(eq(pools.id, p.id));
      await logEvent(tx, "pool.failed", { poolId: p.id, payload: { buyers, minBuyers: p.minBuyers } });
      return { poolId: p.id, title: p.title, outcome: "failed", buyers, finalPriceCents: null, codesAssigned: 0 };
    }

    const finalPrice = priceAt(view.tiers, buyers);
    await tx.update(pools).set({ finalPriceCents: finalPrice }).where(eq(pools.id, p.id));
    let assigned = 0;

    if (p.mode === "code") {
      const reached = await findTierRow(tx, p, view.tiers, buyers);
      for (const m of active.filter((m) => m.status === "joined" && !m.code)) {
        const code = await assignCode(tx, p.offerId!, reached, m.id);
        if (!code) {
          await logEvent(tx, "codes.short", { poolId: p.id, payload: { membershipId: m.id } });
          continue;
        }
        await tx.update(memberships).set({ code, status: "succeeded", updatedAt: opts.now }).where(eq(memberships.id, m.id));
        await logEvent(tx, "code.assigned", { userId: m.userId, poolId: p.id, payload: { membershipId: m.id } });
        assigned++;
      }
      const [{ waiting }] = (await tx
        .select({ waiting: sql<number>`count(*)::int` })
        .from(memberships)
        .where(and(eq(memberships.poolId, p.id), eq(memberships.status, "joined")))) as [{ waiting: number }];
      if (waiting > 0) {
        // Not enough codes uploaded: stay in `closing`, the next run retries after the merchant uploads more.
        return { poolId: p.id, title: p.title, outcome: "waiting_for_codes", buyers, finalPriceCents: finalPrice, codesAssigned: assigned };
      }
    } else {
      for (const m of active.filter((m) => m.status === "joined")) {
        if (!m.stripePaymentIntentId) continue;
        await opts.payments.capture(m.stripePaymentIntentId, finalPrice * m.qty, `capture:${m.id}`);
        await tx.update(memberships).set({ status: "succeeded", updatedAt: opts.now }).where(eq(memberships.id, m.id));
      }
    }

    await tx.update(pools).set({ status: "succeeded", closedAt: opts.now }).where(eq(pools.id, p.id));
    await logEvent(tx, "pool.succeeded", { poolId: p.id, payload: { buyers, finalPriceCents: finalPrice } });
    return { poolId: p.id, title: p.title, outcome: "succeeded", buyers, finalPriceCents: finalPrice, codesAssigned: assigned };
  });
}

async function findTierRow(tx: DbOrTx, p: Pool, effective: TierLike[], buyers: number) {
  const reached = tierReached(effective, buyers);
  if (!reached) return null;
  const rows = await tx
    .select()
    .from(tiers)
    .where(
      and(
        or(eq(tiers.poolId, p.id), p.offerId ? eq(tiers.offerId, p.offerId) : sql`false`),
        eq(tiers.minBuyers, reached.minBuyers),
      ),
    );
  return rows[0]?.id ?? null;
}

/** Atomically claim one unassigned code: the reached tier's codes first, then untiered ones. */
async function assignCode(tx: DbOrTx, offerId: string, tierId: string | null, membershipId: string): Promise<string | null> {
  const rows = await tx.execute<{ code: string }>(sql`
    update ${codes} set assigned_membership_id = ${membershipId}
    where id = (
      select id from ${codes}
      where offer_id = ${offerId} and assigned_membership_id is null
        and (tier_id is null ${tierId ? sql`or tier_id = ${tierId}` : sql``})
      order by tier_id nulls last
      limit 1
      for update skip locked
    )
    returning code`);
  return rows[0]?.code ?? null;
}

// ---------- terms changes ----------

/**
 * Change a pool's price tiers and/or cutoff (SPEC §4.4). Bumps terms_version and pauses every
 * membership whose approval no longer covers the new terms; they must re-approve to count.
 */
export async function updatePoolTerms(
  db: DbOrTx,
  poolId: string,
  change: { tiers?: TierLike[]; cutoffAt?: Date },
): Promise<{ paused: number }> {
  return db.transaction(async (tx) => {
    const [p] = await tx.select().from(pools).where(eq(pools.id, poolId)).for("update");
    if (!p) throw new Error("pool not found");
    if (change.tiers) {
      sortTiers(change.tiers);
      await tx.delete(tiers).where(eq(tiers.poolId, poolId));
      await tx.insert(tiers).values(change.tiers.map((t) => ({ poolId, minBuyers: t.minBuyers, priceCents: t.priceCents })));
    }
    await tx
      .update(pools)
      .set({ termsVersion: p.termsVersion + 1, ...(change.cutoffAt ? { cutoffAt: change.cutoffAt } : {}) })
      .where(eq(pools.id, poolId));

    const view = (await loadPoolView(tx, poolId))!;
    const active = await tx
      .select()
      .from(memberships)
      .where(and(eq(memberships.poolId, poolId), eq(memberships.status, "joined")));
    let paused = 0;
    for (const m of active) {
      if (termsStillApproved(m.approvalJson as ApprovalRecord, view)) continue;
      await tx.update(memberships).set({ status: "paused", updatedAt: new Date() }).where(eq(memberships.id, m.id));
      await logEvent(tx, "membership.paused", { userId: m.userId, poolId, payload: { membershipId: m.id } });
      paused++;
    }
    await logEvent(tx, "pool.terms_changed", { poolId, payload: { change, paused } });
    return { paused };
  });
}
