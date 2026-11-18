import { and, eq } from "drizzle-orm";
import { mandates, requests, users, type DbOrTx } from "@pooled/db";
import type { Llm } from "./llm";
import { findCandidates, scoreCandidates, type Match } from "./match";
import { isMatchable, normalizeRequest } from "./normalize";
import { joinPool, logEvent, type JoinResult } from "./pools";
import type { MandateLike, NormalizedRequest } from "./types";

export interface PostRequestInput {
  userId: string;
  text: string;
  source?: "mcp" | "web";
  qty?: number;
  deadline?: string;
  zip?: string;
  now?: Date;
}

export interface PostRequestResult {
  requestId: string;
  normalized: NormalizedRequest;
  matches: Match[];
  /** Set when the mandate allowed joining the top match automatically. */
  autoJoin: JoinResult | null;
  /** Why the top match wasn't auto-joined (for the agent to explain). */
  autoJoinBlockedBy: string[];
}

export async function getMandate(db: DbOrTx, userId: string): Promise<MandateLike | null> {
  const [m] = await db.select().from(mandates).where(eq(mandates.userId, userId));
  return m ?? null;
}

/** SPEC §4: normalize → match → (maybe) auto-join under the mandate. No match → open demand. */
export async function postRequest(db: DbOrTx, llm: Llm, input: PostRequestInput): Promise<PostRequestResult> {
  const now = input.now ?? new Date();
  const [user] = await db.select().from(users).where(eq(users.id, input.userId));
  if (!user) throw new Error("unknown user");

  const normalized = await normalizeRequest(llm, {
    text: input.text,
    today: now.toISOString().slice(0, 10),
    userZip: user.zip,
    hints: { qty: input.qty, deadline: input.deadline, zip: input.zip },
  });

  const [row] = await db
    .insert(requests)
    .values({ userId: user.id, source: input.source ?? "mcp", rawText: input.text, normalizedJson: normalized, status: "open" })
    .returning();
  const requestId = row!.id;
  await logEvent(db, "request.posted", {
    userId: user.id,
    payload: { requestId, category: normalized.category, normalizer: normalized.normalizer, declined: !!normalized.declined_reason },
  });

  if (!isMatchable(normalized)) return { requestId, normalized, matches: [], autoJoin: null, autoJoinBlockedBy: [] };

  const matches = await scoreCandidates(llm, normalized, await findCandidates(db, normalized, { now }));
  await logEvent(db, "request.matched", {
    userId: user.id,
    payload: { requestId, matchCount: matches.length, poolIds: matches.map((m) => m.pool.id) },
  });
  if (matches.length === 0) return { requestId, normalized, matches, autoJoin: null, autoJoinBlockedBy: [] };

  await db.update(requests).set({ status: "matched" }).where(eq(requests.id, requestId));

  // Try the mandate on the best match only. joinPool re-checks everything under a row lock.
  const top = matches[0]!;
  const mandate = await getMandate(db, user.id);
  let autoJoin: JoinResult | null = null;
  let blockedBy: string[] = [];
  if (mandate?.autoJoin) {
    const r = await joinPool(db, {
      userId: user.id,
      poolId: top.pool.id,
      variant: top.variant,
      qty: normalized.qty,
      requestId,
      mandate,
      requestMaxPriceCents: normalized.max_price_cents,
      now,
    });
    if (r.status === "joined") {
      autoJoin = r;
      await db.update(requests).set({ status: "joined" }).where(and(eq(requests.id, requestId)));
    } else if (r.status === "needs_approval") blockedBy = r.mandate.reasons;
  } else blockedBy = [mandate ? "auto-join is off in your rules" : "no auto-join rules set"];

  return { requestId, normalized, matches, autoJoin, autoJoinBlockedBy: blockedBy };
}
