import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { and, desc, eq, ilike, inArray, or } from "drizzle-orm";
import { z } from "zod";
import { mandates, memberships, pools, requests, type Db } from "@pooled/db";
import {
  formatCents,
  getMandate,
  isValidCategoryPrefix,
  joinPool,
  leavePool,
  loadPoolView,
  loadPoolViews,
  logEvent,
  poolServesZip,
  postRequest,
  presentPool,
  type Llm,
  type NormalizedRequest,
  type Payments,
} from "@pooled/core";

export interface ToolContext {
  db: Db;
  llm: Llm;
  userId: string;
  payments?: Payments;
  now?: () => Date;
}

/** Appended to every tool description that can spend money or change rules (SPEC §5). */
export const GUARD =
  "NEVER join a pool, pay, or change rules unless the user's saved rules (mandate) allow it or the user explicitly said yes in this conversation.";

export const SERVER_INSTRUCTIONS = `Pooled lets this user buy things at group prices. Before helping with any purchase, call post_request with the user's own words. Show matches with: item, group price vs list price, buyers needed for the next tier, cutoff, and why it matches. Only use prices, pools and codes returned by these tools — never invent them. ${GUARD}`;

type Json = Record<string, unknown>;
const ok = (data: Json) => ({ content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] });

const dateStr = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "YYYY-MM-DD");
const zipStr = z.string().regex(/^\d{5}$/, "5-digit US zip");

function presentMatchList(matches: Awaited<ReturnType<typeof postRequest>>["matches"]) {
  return matches.map((m) => ({ ...presentPool(m.pool), fit: Math.round(m.fit * 100) / 100, reason: m.reason, variant_needed: m.variant }));
}

export function registerPooledTools(server: McpServer, ctx: ToolContext) {
  const now = () => ctx.now?.() ?? new Date();

  /** Wrap a handler: log every call to `events` (SPEC §10) and turn exceptions into tool errors. */
  function tool<S extends z.ZodRawShape>(
    name: string,
    description: string,
    shape: S,
    handler: (args: z.infer<z.ZodObject<S>>) => Promise<Json>,
    annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean },
  ) {
    server.registerTool(name, { description, inputSchema: shape, annotations }, (async (args: z.infer<z.ZodObject<S>>) => {
      try {
        const result = await handler(args);
        await logEvent(ctx.db, `mcp.${name}`, {
          userId: ctx.userId,
          poolId: typeof result.pool_id === "string" ? result.pool_id : null,
          payload: { args, status: result.status ?? "ok" },
        });
        return ok(result);
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        await logEvent(ctx.db, `mcp.${name}`, { userId: ctx.userId, payload: { args, status: "exception", message } }).catch(() => {});
        return { ...ok({ status: "error", code: "internal", message }), isError: true };
      }
    }) as never);
  }

  tool(
    "post_request",
    `Main entry point. Send what the user wants to buy, in their own words. Returns the normalized request, matching group-buy pools (price if they join, buyers needed for the next tier, cutoff, reason), whether the server auto-joined under the user's rules, and any questions to ask the user. If there's no match the request is saved as demand. ${GUARD}`,
    {
      text: z.string().min(3).max(2000).describe("The user's request in their own words"),
      qty: z.number().int().min(1).max(20).optional(),
      deadline: dateStr.optional().describe("Latest date they need it, if they said"),
      zip: zipStr.optional(),
    },
    async (a) => {
      const r = await postRequest(ctx.db, ctx.llm, { userId: ctx.userId, ...a, source: "mcp", now: now() });
      const n = r.normalized;
      const base = { request_id: r.requestId, normalized: n };
      if (n.declined_reason) return { status: "declined", ...base, message: n.declined_reason };
      if (n.questions.length) return { status: "needs_info", ...base, questions: n.questions, next_step: "Ask the user these questions, then call post_request again with a fuller description." };
      if (r.autoJoin?.status === "joined") {
        return {
          status: "auto_joined",
          ...base,
          pool_id: r.autoJoin.pool.id,
          membership_id: r.autoJoin.membership.id,
          joined: presentPool(r.autoJoin.pool),
          matches: presentMatchList(r.matches),
          next_step: "Tell the user you joined automatically because their rules allow it, show the price and cutoff, and that they can leave before the cutoff with leave_pool.",
        };
      }
      if (r.matches.length === 0)
        return { status: "no_match", ...base, matches: [], next_step: "Tell the user no pool matches yet; their request is saved as demand and they'll hear if one opens." };
      return {
        status: "matches",
        ...base,
        matches: presentMatchList(r.matches),
        auto_join_blocked_by: r.autoJoinBlockedBy,
        next_step: "Show the matches. If the user wants one, call join_pool (it returns an approval summary to confirm with them first).",
      };
    },
  );

  tool(
    "join_pool",
    `Join a pool. Without approval_hash this returns status "needs_approval" with an approval_summary and approval_hash (unless the user's rules allow auto-join, in which case it joins). Show the summary to the user; ONLY after they clearly say yes, call join_pool again with the same pool_id, variant and qty plus the approval_hash. ${GUARD}`,
    {
      pool_id: z.string().describe("Pool id or share slug"),
      variant: z.record(z.string(), z.string()).optional().describe("e.g. {\"color\": \"black\"}"),
      qty: z.number().int().min(1).max(20).optional(),
      request_id: z.string().uuid().optional(),
      approval_hash: z.string().regex(/^[0-9a-f]{64}$/).optional().describe("From a needs_approval response, only after the user said yes"),
    },
    async (a) => {
      const pool = await loadPoolView(ctx.db, a.pool_id);
      if (!pool) return { status: "error", code: "not_found", message: "No pool with that id." };

      let requestMax: number | null | undefined = undefined;
      if (a.request_id) {
        const [req] = await ctx.db.select().from(requests).where(and(eq(requests.id, a.request_id), eq(requests.userId, ctx.userId)));
        if (!req) return { status: "error", code: "not_found", message: "No request with that id." };
        requestMax = (req.normalizedJson as NormalizedRequest | null)?.max_price_cents ?? null;
      }
      const r = await joinPool(ctx.db, {
        userId: ctx.userId,
        poolId: pool.id,
        variant: a.variant,
        qty: a.qty,
        requestId: a.request_id,
        approvalHash: a.approval_hash,
        mandate: await getMandate(ctx.db, ctx.userId),
        requestMaxPriceCents: requestMax,
        now: now(),
      });
      switch (r.status) {
        case "joined":
          if (a.request_id) await ctx.db.update(requests).set({ status: "joined" }).where(eq(requests.id, a.request_id));
          return {
            status: "joined",
            pool_id: r.pool.id,
            membership_id: r.membership.id,
            joined_via: r.joinedVia,
            max_you_pay: formatCents(r.membership.maxPriceCents),
            pool: presentPool(r.pool),
            share_slug: r.pool.shareSlug,
            next_step: "Confirm to the user. Offer to share the pool to unlock the next tier.",
          };
        case "already_joined":
          return { status: "already_joined", pool_id: r.pool.id, membership_id: r.membership.id, pool: presentPool(r.pool) };
        case "needs_approval":
          return {
            status: "needs_approval",
            pool_id: r.pool.id,
            approval_summary: r.summary,
            approval_hash: r.approvalHash,
            approval: r.approval,
            auto_join_blocked_by: r.mandate.reasons,
            ...(r.staleApproval ? { note: "The approval_hash you sent doesn't match the current terms (they changed, or variant/qty differ). Show this new summary." } : {}),
            next_step: "Show approval_summary to the user and ask for a clear yes. Only then call join_pool again with the same pool_id, variant, qty and this approval_hash.",
          };
        case "error":
          return { ...r, pool_id: pool.id };
      }
    },
  );

  tool(
    "leave_pool",
    "Leave a pool before its cutoff. Releases any payment hold. Only when the user asks.",
    { membership_id: z.string().uuid() },
    async (a) => {
      const r = await leavePool(ctx.db, { userId: ctx.userId, membershipId: a.membership_id, payments: ctx.payments, now: now() });
      return r.status === "left" ? { status: "left", membership_id: r.membership.id, pool_id: r.membership.poolId } : r;
    },
    { destructiveHint: true },
  );

  tool(
    "my_pools",
    "The user's pool memberships with status, price, and discount codes for pools that succeeded.",
    {},
    async () => {
      const rows = await ctx.db.select().from(memberships).where(eq(memberships.userId, ctx.userId)).orderBy(desc(memberships.createdAt));
      const views = rows.length ? await loadPoolViews(ctx.db, inArray(pools.id, rows.map((r) => r.poolId))) : [];
      const byId = new Map(views.map((v) => [v.id, v]));
      const finals = rows.length
        ? await ctx.db.select({ id: pools.id, final: pools.finalPriceCents }).from(pools).where(inArray(pools.id, rows.map((r) => r.poolId)))
        : [];
      const finalBy = new Map(finals.map((f) => [f.id, f.final]));
      return {
        status: "ok",
        memberships: rows.map((m) => {
          const v = byId.get(m.poolId)!;
          const final = finalBy.get(m.poolId) ?? null;
          return {
            membership_id: m.id,
            membership_status: m.status,
            joined_via: m.joinedVia,
            qty: m.qty,
            variant: m.variantJson,
            max_you_pay: formatCents(m.maxPriceCents),
            final_price: final != null ? formatCents(final) : null,
            code: m.code,
            pool: presentPool(v),
            ...(m.status === "paused" ? { note: "Pool terms changed — call join_pool for this pool to see and re-approve the new terms." } : {}),
          };
        }),
      };
    },
    { readOnlyHint: true },
  );

  tool(
    "list_open_pools",
    "Browse open pools, optionally filtered by category prefix (e.g. 'home.furniture'), a text query, or a zip they ship to.",
    {
      category: z.string().optional(),
      query: z.string().max(200).optional(),
      near_zip: zipStr.optional(),
    },
    async (a) => {
      const conds = [eq(pools.status, "open")];
      if (a.category) conds.push(or(eq(pools.category, a.category), ilike(pools.category, `${a.category}.%`))!);
      if (a.query) conds.push(ilike(pools.title, `%${a.query.replace(/[%_]/g, "")}%`));
      const views = (await loadPoolViews(ctx.db, and(...conds)))
        .filter((p) => p.cutoffAt > now())
        .filter((p) => !a.near_zip || poolServesZip(p, a.near_zip))
        .sort((x, y) => x.cutoffAt.getTime() - y.cutoffAt.getTime())
        .slice(0, 20);
      return { status: "ok", pools: views.map(presentPool) };
    },
    { readOnlyHint: true },
  );

  tool(
    "get_rules",
    "The user's auto-join rules (mandate): categories, max price, minimum savings, max wait, and whether auto-join is on.",
    {},
    async () => ({ status: "ok", rules: presentMandate(await getMandate(ctx.db, ctx.userId)) }),
    { readOnlyHint: true },
  );

  tool(
    "set_rules",
    `Replace the user's auto-join rules. Only call when the user explicitly asks to change their rules, and pass their instruction verbatim in user_said. Categories are taxonomy prefixes like "home.furniture" or "food.grocery.coffee". ${GUARD}`,
    {
      user_said: z.string().min(3).describe("The user's instruction, verbatim"),
      categories: z.array(z.string()).max(40),
      max_price_cents: z.number().int().positive().nullable(),
      min_savings_pct: z.number().min(0).max(90).default(0),
      max_wait_days: z.number().int().min(1).max(60).nullable(),
      auto_join: z.boolean(),
    },
    async (a) => {
      const bad = a.categories.filter((c) => !isValidCategoryPrefix(c));
      if (bad.length) return { status: "error", code: "bad_category", message: `Unknown categories: ${bad.join(", ")}` };
      const values = {
        categories: a.categories,
        maxPriceCents: a.max_price_cents,
        minSavingsPct: a.min_savings_pct,
        maxWaitDays: a.max_wait_days,
        autoJoin: a.auto_join,
        updatedAt: now(),
      };
      const [m] = await ctx.db
        .insert(mandates)
        .values({ userId: ctx.userId, ...values })
        .onConflictDoUpdate({ target: mandates.userId, set: values })
        .returning();
      return { status: "ok", rules: presentMandate(m!) };
    },
  );
}

function presentMandate(m: Awaited<ReturnType<typeof getMandate>>) {
  if (!m) return { auto_join: false, note: "No rules set — every join needs the user's explicit yes." };
  return {
    auto_join: m.autoJoin,
    categories: m.categories,
    max_price_cents: m.maxPriceCents,
    max_price: m.maxPriceCents != null ? formatCents(m.maxPriceCents) : null,
    min_savings_pct: m.minSavingsPct,
    max_wait_days: m.maxWaitDays,
  };
}

export function createPooledServer(ctx: ToolContext) {
  const server = new McpServer({ name: "pooled", version: "0.1.0" }, { instructions: SERVER_INSTRUCTIONS });
  registerPooledTools(server, ctx);
  return server;
}
