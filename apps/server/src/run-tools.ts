/**
 * MCP tools for grocery runs — what the hosted Pooled connector exposes to Claude.
 * Identity comes from the connector URL (one secret link per user), see http.ts.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { users, type Db } from "@pooled/db";
import {
  cancelRun,
  combinedOrder,
  displayName,
  findOpenRuns,
  formatCents,
  formatWhen,
  joinRun,
  leaveRun,
  loadRun,
  logEvent,
  myRuns,
  reportTotal,
  startRun,
  type Notifier,
  type RunView,
} from "@pooled/core";

export interface RunToolContext {
  db: Db;
  userId: string;
  notify?: Notifier;
  publicUrl?: string;
  now?: () => Date;
}

export const RUN_GUARD =
  "NEVER join, start, cancel or settle a run unless the user explicitly said yes to it in this conversation.";

export const RUN_INSTRUCTIONS = `Pooled runs shared grocery orders ("runs"): people in the same building put their items into ONE Instacart order and split the delivery fee, service fee, tax and tip.

When the user wants groceries or household items:
1. Call my_runs and find_runs (their building is the default) to see open runs.
2. If a run fits, call join_run with their items. It returns needs_approval with a summary: show the summary as written, and only after a clear yes call join_run again with the same items and the approval_hash. To change items later, call join_run again with the full new list.
3. If no run fits, offer to start one with start_run (ask which store and when it should close). The person who starts a run is the organizer: they place the Instacart order and pay up front, and the others pay them back.

Placing the order (organizer, after the run closes, or when they say "place my Pooled order"):
1. Call get_combined_order.
2. If the Instacart connector is available, use it to add every line (name, total_qty) to the user's Instacart cart at the run's store. If it isn't, show the list so they can add the items themselves.
3. Never check out for them: they review and pay on Instacart.
4. After checkout, get each line's unit price and the total of delivery fee + service fee + tax + tip (from the Instacart cart or by asking), then call report_total. Pooled emails everyone what they owe.

Only use runs, items, prices and amounts returned by these tools; never invent them. ${RUN_GUARD}`;

type Json = Record<string, unknown>;
const ok = (data: Json) => ({ content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] });

const itemSchema = z.object({
  name: z.string().min(1).max(120).describe("What to buy, as specific as the user said (e.g. 'Oatly oat milk, 64 oz')"),
  qty: z.number().int().min(1).max(50).default(1),
  note: z.string().max(200).optional().describe("Optional preference, e.g. 'any brand' or 'unsweetened'"),
});

export function presentRun(run: RunView, userId: string, publicUrl?: string) {
  const me = run.members.find((m) => m.userId === userId);
  const isOrganizer = run.organizerUserId === userId;
  const next =
    run.status === "open"
      ? `Open until ${formatWhen(run.cutoffAt)}. Needs ${run.minMembers} people; has ${run.members.length}.`
      : run.status === "closed"
        ? isOrganizer
          ? "Closed. You're the organizer: call get_combined_order and place the Instacart order, then report_total."
          : `Closed. ${displayName(run.organizer)} is placing the order; you'll get an email with what you owe.`
        : run.status === "settled"
          ? "Ordered and settled."
          : "Canceled. No order, nobody owes anything.";
  return {
    run: run.slug,
    store: run.store,
    building: run.building,
    status: run.status,
    closes_at: run.cutoffAt.toISOString(),
    closes: formatWhen(run.cutoffAt),
    organizer: displayName(run.organizer),
    organizer_venmo: run.organizer.venmo,
    members: run.members.length,
    min_members: run.minMembers,
    note: run.note,
    you_are_organizer: isOrganizer,
    you_are_in: !!me,
    your_items: me?.items ?? [],
    ...(me?.shareCents != null ? { you_owe: isOrganizer ? null : formatCents(me.shareCents), your_total: formatCents(me.shareCents) } : {}),
    status_page: publicUrl ? `${publicUrl}/r/${run.slug}` : null,
    next,
  };
}

export function registerRunTools(server: McpServer, ctx: RunToolContext) {
  const now = () => ctx.now?.() ?? new Date();

  function tool<S extends z.ZodRawShape>(
    name: string,
    description: string,
    shape: S,
    handler: (args: z.infer<z.ZodObject<S>>) => Promise<Json>,
    annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean },
  ) {
    server.registerTool(name, { description, inputSchema: shape, annotations }, (async (args: z.infer<z.ZodObject<S>>) => {
      try {
        const out = await handler(args);
        await logEvent(ctx.db, "mcp.call", { userId: ctx.userId, payload: { tool: name, status: out.status } }).catch(() => {});
        return ok(out);
      } catch (e) {
        console.error(`[pooled] ${name} failed:`, e);
        return { ...ok({ status: "error", code: "internal", message: "Something went wrong on the Pooled server." }), isError: true };
      }
    }) as never);
  }

  const user = async () => (await ctx.db.select().from(users).where(eq(users.id, ctx.userId)))[0]!;

  tool(
    "find_runs",
    "List open grocery runs, by default for the user's building. Use before join_run or start_run.",
    { building: z.string().max(100).optional().describe("Building or dorm; defaults to the user's") },
    async (a) => {
      const u = await user();
      const building = a.building ?? u.building;
      const list = await findOpenRuns(ctx.db, { building, now: now() });
      return {
        status: "ok",
        building: building ?? null,
        runs: list.map((r) => presentRun(r, ctx.userId, ctx.publicUrl)),
        ...(list.length ? {} : { note: "No open runs here. Offer to start one with start_run." }),
      };
    },
    { readOnlyHint: true },
  );

  tool(
    "start_run",
    `Start a grocery run. The user becomes the organizer: when it closes they place one Instacart order for everyone, pay up front, and get paid back. Confirm the store, building and closing time with the user first. ${RUN_GUARD}`,
    {
      store: z.string().min(1).max(60).describe("Store to order from on Instacart, e.g. Safeway, Costco, Trader Joe's"),
      closes_at: z.string().datetime({ offset: true }).describe("When the run closes, ISO 8601 with timezone offset (e.g. 2026-12-05T18:00:00-08:00)"),
      building: z.string().max(100).optional().describe("Delivery building/dorm; defaults to the user's"),
      note: z.string().max(300).optional().describe("Anything members should know, e.g. 'pickup in the lounge'"),
    },
    async (a) => {
      const r = await startRun(ctx.db, { userId: ctx.userId, store: a.store, building: a.building, cutoffAt: new Date(a.closes_at), note: a.note, now: now() });
      if (r.status !== "created") return r;
      return {
        status: "created",
        run: presentRun(r.run, ctx.userId, ctx.publicUrl),
        next: "Add the organizer's own items with join_run, and share the status page link with neighbors.",
      };
    },
  );

  tool(
    "join_run",
    `Join a grocery run with the user's items, or replace their item list in a run they're already in. The first call returns needs_approval with a summary to show the user; after their explicit yes, call again with the same items and approval_hash. ${RUN_GUARD}`,
    {
      run: z.string().min(1).describe("Run code (e.g. 'wilbur-safeway-3f9a') or id"),
      items: z.array(itemSchema).min(1).max(40),
      approval_hash: z.string().optional().describe("From the previous needs_approval response, only after the user said yes"),
    },
    async (a) => {
      const r = await joinRun(ctx.db, {
        userId: ctx.userId,
        runRef: a.run,
        items: a.items.map((i) => ({ name: i.name, qty: i.qty, note: i.note ?? null })),
        approvalHash: a.approval_hash,
        now: now(),
        notify: ctx.notify,
        publicUrl: ctx.publicUrl,
      });
      if (r.status === "needs_approval")
        return {
          status: "needs_approval",
          approval_summary: r.summary,
          approval_hash: r.approvalHash,
          items: r.items,
          ...(r.staleApproval ? { note: "The terms or items changed since the user approved. Show this new summary and ask again." } : {}),
        };
      if (r.status === "joined") return { status: r.updated ? "updated" : "joined", your_items: r.items, run: presentRun(r.run, ctx.userId, ctx.publicUrl) };
      return r;
    },
  );

  tool(
    "leave_run",
    "Leave a run before it closes (members only; organizers use cancel_run).",
    { run: z.string().min(1) },
    async (a) => {
      const r = await leaveRun(ctx.db, { userId: ctx.userId, runRef: a.run, now: now() });
      return r.status === "left" ? { status: "left", run: presentRun(r.run, ctx.userId, ctx.publicUrl) } : r;
    },
    { destructiveHint: true },
  );

  tool(
    "cancel_run",
    `Cancel a run the user organizes, before it closes. Everyone in it gets an email. ${RUN_GUARD}`,
    { run: z.string().min(1) },
    async (a) => {
      const r = await cancelRun(ctx.db, { userId: ctx.userId, runRef: a.run, now: now(), notify: ctx.notify });
      return r.status === "canceled" ? { status: "canceled", run: presentRun(r.run, ctx.userId, ctx.publicUrl) } : r;
    },
    { destructiveHint: true },
  );

  tool(
    "my_runs",
    "The user's runs (organized or joined), newest first, with their items, status, and what they owe once settled.",
    {},
    async () => {
      const u = await user();
      const list = await myRuns(ctx.db, ctx.userId);
      return {
        status: "ok",
        profile: { name: displayName(u), email: u.email, building: u.building, venmo: u.venmo },
        runs: list.map((r) => presentRun(r, ctx.userId, ctx.publicUrl)),
      };
    },
    { readOnlyHint: true },
  );

  tool(
    "get_combined_order",
    "For the organizer: everyone's items merged into one shopping list (line_id, name, total_qty, notes, who wants what). After the run closes, add every line to the user's Instacart cart at the run's store with the Instacart connector.",
    { run: z.string().min(1) },
    async (a) => {
      const run = await loadRun(ctx.db, a.run);
      if (!run) return { status: "error", code: "not_found", message: "No grocery run with that id or code." };
      if (run.organizerUserId !== ctx.userId) return { status: "error", code: "not_organizer", message: "Only the organizer can see the combined order." };
      const lines = combinedOrder(run);
      const base = { run: presentRun(run, ctx.userId, ctx.publicUrl), store: run.store, deliver_to: run.building, lines };
      if (run.status === "open")
        return { status: "preview", ...base, note: `Still open until ${formatWhen(run.cutoffAt)}; people can still add items. Place the order after it closes.` };
      if (run.status === "canceled") return { status: "error", code: "canceled", message: "This run was canceled." };
      return {
        status: "ok",
        ...base,
        instructions:
          `Use the Instacart connector to add each line (name, total_qty) to the user's cart at ${run.store}. ` +
          "Pick the closest match for vague items and tell the user which product you chose. Do not check out. " +
          "After the user checks out, call report_total with each line's unit price and the total fees + tax + tip.",
      };
    },
    { readOnlyHint: true },
  );

  tool(
    "report_total",
    `For the organizer, after checking out on Instacart: report each line's unit price (cents) and the total of delivery fee + service fee + tax + tip (cents). Pooled works out each person's share (their items + an equal share of the fees) and emails them. ${RUN_GUARD}`,
    {
      run: z.string().min(1),
      line_prices: z.array(z.object({ line_id: z.string(), unit_price_cents: z.number().int().min(0).max(100_000) })).max(80),
      fees_cents: z.number().int().min(0).max(100_000).describe("Delivery fee + service fee + tax + tip, in cents"),
    },
    async (a) => {
      const r = await reportTotal(ctx.db, { userId: ctx.userId, runRef: a.run, linePrices: a.line_prices, feesCents: a.fees_cents, now: now(), notify: ctx.notify });
      if (r.status !== "settled") return r;
      return {
        status: "settled",
        settlements: r.settlements.map((s) => ({
          member: s.member,
          is_organizer: s.is_organizer,
          items: formatCents(s.items_cents),
          fees_share: formatCents(s.fees_share_cents),
          total: formatCents(s.total_cents),
        })),
        ...(r.unpriced.length ? { warning: `No price given for: ${r.unpriced.join(", ")} (counted as $0).` } : {}),
        note: "Everyone except the organizer has been emailed what they owe.",
      };
    },
  );

  tool(
    "update_profile",
    "Update the user's display name, building/dorm, or Venmo handle (shown to members so they can pay the organizer back).",
    {
      name: z.string().min(1).max(60).optional(),
      building: z.string().min(1).max(100).optional(),
      venmo: z.string().regex(/^@?[A-Za-z0-9_-]{2,30}$/).optional(),
    },
    async (a) => {
      const set: Partial<{ name: string; building: string; venmo: string }> = {};
      if (a.name) set.name = a.name;
      if (a.building) set.building = a.building;
      if (a.venmo) set.venmo = a.venmo.startsWith("@") ? a.venmo : `@${a.venmo}`;
      if (Object.keys(set).length) await ctx.db.update(users).set(set).where(eq(users.id, ctx.userId));
      const u = await user();
      return { status: "ok", profile: { name: displayName(u), building: u.building, venmo: u.venmo } };
    },
  );
}

export function createRunServer(ctx: RunToolContext) {
  const server = new McpServer({ name: "pooled", version: "0.2.0" }, { instructions: RUN_INSTRUCTIONS });
  registerRunTools(server, ctx);
  return server;
}
