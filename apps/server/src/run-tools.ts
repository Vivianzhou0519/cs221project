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
  markPaid,
  NEARBY_METERS,
  previewDeletion,
  deleteAccount,
  describeDeletion,
  serviceOf,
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

export const RUN_INSTRUCTIONS = `Pooled runs shared delivery orders ("runs"): people in the same building put their items into ONE order (Instacart, Shipt, Uber Eats or another store) and split the delivery fee, service fee, tax and tip.

When the user wants groceries or household items:
1. Call my_runs and find_runs (it searches near the user's address by default) to see open runs.
2. If a run fits, call join_run with their items. It returns needs_approval with a summary: show the summary as written, and only after a clear yes call join_run again with the same items and the approval_hash. To change items later, call join_run again with the full new list.
3. If no run fits, offer to start one with start_run (ask which service and store, and when it should close). The person who starts a run is the organizer: they place the order and pay up front, and the others pay them back.

Placing the order (organizer, after the run closes, or when they say "place my Pooled order"):
1. Call get_combined_order.
2. Follow the instructions get_combined_order returns for the run's service. For Instacart or Shipt, use that connector (if it's on) to add every line (name, total_qty) to the user's cart at the run's store; Uber Eats' connector can only search, so help them find the items and they add them in the app. If a connector isn't available, show the list so they can add the items themselves.
3. Never check out for them: they review and pay on the service themselves.
4. After checkout, get each line's unit price and the total of delivery fee + service fee + tax + tip (from the cart or receipt, or by asking), then call report_total. Pooled emails everyone what they owe, with a link to the run's totals page.
5. When people pay the organizer back, call mark_paid so the totals page shows it.

Each run has a private totals page (totals_page in run results) showing everyone's items and, once settled, who owes what. Share it only with people in the run.

If the user asks to leave Pooled or delete their account, call delete_account without confirm, show what will happen, and only call it again with confirm: true after a clear yes.

Only use runs, items, prices and amounts returned by these tools; never invent them. ${RUN_GUARD}`;

type Json = Record<string, unknown>;
const ok = (data: Json) => ({ content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] });

const itemSchema = z.object({
  name: z.string().min(1).max(120).describe("What to buy, as specific as the user said (e.g. 'Oatly oat milk, 64 oz')"),
  qty: z.number().int().min(1).max(50).default(1),
  note: z.string().max(200).optional().describe("Optional preference, e.g. 'any brand' or 'unsweetened'"),
});

/** What Claude should do with the combined list, given what the run's service's connector can do. */
function orderingFor(run: RunView): string {
  const svc = serviceOf(run);
  if (svc.buildsCart) return `Use the ${svc.connector} connector to add each line (name, total_qty) to the user's ${svc.label} cart at ${run.store}.`;
  if (svc.connector)
    return `The ${svc.connector} connector can only search, not fill a cart: use it to find ${run.store} and each item, then give the user the list to add in the ${svc.label} app themselves.`;
  return `Give the user this list to order from ${run.store} themselves.`;
}

export function presentRun(run: RunView, userId: string, publicUrl?: string) {
  const me = run.members.find((m) => m.userId === userId);
  const isOrganizer = run.organizerUserId === userId;
  const next =
    run.status === "open"
      ? `Open until ${formatWhen(run.cutoffAt)}. Needs ${run.minMembers} people; has ${run.members.length}.`
      : run.status === "closed"
        ? isOrganizer
          ? "Closed. You're the organizer: call get_combined_order and place the order, then report_total."
          : `Closed. ${displayName(run.organizer)} is placing the order; you'll get an email with what you owe.`
        : run.status === "settled"
          ? "Ordered and settled."
          : "Canceled. No order, nobody owes anything.";
  return {
    run: run.slug,
    store: run.store,
    service: serviceOf(run).label,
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
    // Private page with everyone's items and, once settled, who owes what. Only for people in the run.
    totals_page: publicUrl && run.totalsToken && (me || isOrganizer) ? `${publicUrl}/t/${run.totalsToken}` : null,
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
    "List open grocery runs near the user (within about 400 m of their address, closest first), or for a named building. Use before join_run or start_run.",
    {
      building: z.string().max(100).optional().describe("Only to search a different building by name; omit to search near the user's own address"),
      radius_m: z.number().int().min(50).max(5000).optional().describe("Search radius in meters (default 400)"),
    },
    async (a) => {
      const u = await user();
      const near = !a.building && u.lat != null && u.lng != null ? { lat: u.lat, lng: u.lng } : null;
      const building = a.building ?? u.building;
      const list = await findOpenRuns(ctx.db, { near, radiusM: a.radius_m, building, now: now() });
      return {
        status: "ok",
        searched: near ? `within ${a.radius_m ?? NEARBY_METERS} m of ${u.building ?? "the user's address"}` : `building "${building ?? ""}"`,
        runs: list.map((r) => ({ ...presentRun(r, ctx.userId, ctx.publicUrl), distance_m: r.distanceM })),
        ...(list.length ? {} : { note: "No open runs nearby. Offer to start one with start_run." }),
      };
    },
    { readOnlyHint: true },
  );

  tool(
    "start_run",
    `Start a run. The user becomes the organizer: when it closes they place one order for everyone (on Instacart, Shipt, Uber Eats or another store), pay up front, and get paid back. Pooled also emails people who live nearby (and haven't opted out) that the run is open and when it closes. Confirm the store, building and closing time with the user first. ${RUN_GUARD}`,
    {
      service: z.enum(["instacart", "shipt", "uber_eats", "other"]).default("instacart").describe("Where the order is placed. Instacart and Shipt: Claude can fill the cart. Uber Eats: Claude can only search, the organizer adds items in the app. other: any store, ordered by hand."),
      store: z.string().min(1).max(60).describe("Store or restaurant, e.g. Safeway, Costco, Trader Joe's, or a restaurant for Uber Eats"),
      closes_at: z.string().datetime({ offset: true }).describe("When the run closes, ISO 8601 with timezone offset (e.g. 2026-12-05T18:00:00-08:00)"),
      building: z.string().max(100).optional().describe("Delivery building/dorm; defaults to the user's"),
      note: z.string().max(300).optional().describe("Anything members should know, e.g. 'pickup in the lounge'"),
    },
    async (a) => {
      const r = await startRun(ctx.db, {
        userId: ctx.userId,
        store: a.store,
        service: a.service,
        building: a.building,
        cutoffAt: new Date(a.closes_at),
        note: a.note,
        now: now(),
        notify: ctx.notify,
        publicUrl: ctx.publicUrl,
      });
      if (r.status !== "created") return r;
      return {
        status: "created",
        run: presentRun(r.run, ctx.userId, ctx.publicUrl),
        neighbors_emailed: r.neighborsNotified,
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
        profile: { name: displayName(u), email: u.email, building: u.building, venmo: u.venmo, nearby_emails: u.notifyNearby },
        runs: list.map((r) => presentRun(r, ctx.userId, ctx.publicUrl)),
      };
    },
    { readOnlyHint: true },
  );

  tool(
    "get_combined_order",
    "For the organizer: everyone's items merged into one shopping list (line_id, name, total_qty, notes, who wants what). After the run closes, place the order on the run's service following the returned instructions (for Instacart or Shipt, add every line to the user's Instacart cart at the run's store with the Instacart connector.",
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
          `${orderingFor(run)} ` +
          "Pick the closest match for vague items and tell the user which product you chose. Do not check out. " +
          "After the user checks out, call report_total with each line's unit price and the total fees + tax + tip.",
      };
    },
    { readOnlyHint: true },
  );

  tool(
    "report_total",
    `For the organizer, after checking out: report each line's unit price (cents) and the total of delivery fee + service fee + tax + tip (cents). Pooled works out each person's share (their items + an equal share of the fees) and emails them. ${RUN_GUARD}`,
    {
      run: z.string().min(1),
      line_prices: z.array(z.object({ line_id: z.string(), unit_price_cents: z.number().int().min(0).max(100_000) })).max(80),
      fees_cents: z.number().int().min(0).max(100_000).describe("Delivery fee + service fee + tax + tip, in cents"),
    },
    async (a) => {
      const r = await reportTotal(ctx.db, {
        userId: ctx.userId,
        runRef: a.run,
        linePrices: a.line_prices,
        feesCents: a.fees_cents,
        now: now(),
        notify: ctx.notify,
        publicUrl: ctx.publicUrl,
      });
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
        note: "Everyone except the organizer has been emailed what they owe, with a link to the totals page.",
        totals_page: presentRun(r.run, ctx.userId, ctx.publicUrl).totals_page,
      };
    },
  );

  tool(
    "mark_paid",
    "For the organizer, after settling: mark a member as having paid them back (or undo it with paid=false). Shows on the run's totals page.",
    {
      run: z.string().min(1),
      member: z.string().min(1).max(100).describe("The member's first name as shown in the run"),
      paid: z.boolean().default(true),
    },
    async (a) => {
      const r = await markPaid(ctx.db, { userId: ctx.userId, runRef: a.run, member: a.member, paid: a.paid, now: now() });
      if (r.status !== "ok") return r;
      const unpaid = r.run.members.filter((m) => m.userId !== r.run.organizerUserId && m.items.length && !m.paidAt).map((m) => displayName(m.user));
      return {
        status: "ok",
        member: r.member,
        paid: r.paid,
        still_unpaid: unpaid,
        totals_page: presentRun(r.run, ctx.userId, ctx.publicUrl).totals_page,
      };
    },
  );

  tool(
    "update_profile",
    "Update the user's display name, building/dorm, Venmo handle (shown to members so they can pay the organizer back), or whether they get emails when a neighbor starts a run nearby.",
    {
      name: z.string().min(1).max(60).optional(),
      building: z.string().min(1).max(100).optional(),
      venmo: z.string().regex(/^@?[A-Za-z0-9_-]{2,30}$/).optional(),
      nearby_emails: z.boolean().optional().describe("true = email me when a neighbor starts a run nearby"),
    },
    async (a) => {
      const set: Partial<{ name: string; building: string; venmo: string; address: null; placeId: null; lat: null; lng: null; notifyNearby: boolean }> = {};
      if (a.name) set.name = a.name;
      if (a.nearby_emails !== undefined) set.notifyNearby = a.nearby_emails;
      // A typed building name can't be located, so drop the old exact address with it.
      if (a.building) Object.assign(set, { building: a.building, address: null, placeId: null, lat: null, lng: null });
      if (a.venmo) set.venmo = a.venmo.startsWith("@") ? a.venmo : `@${a.venmo}`;
      if (Object.keys(set).length) await ctx.db.update(users).set(set).where(eq(users.id, ctx.userId));
      const u = await user();
      return { status: "ok", profile: { name: displayName(u), building: u.building, venmo: u.venmo, nearby_emails: u.notifyNearby } };
    },
  );

  tool(
    "delete_account",
    `Delete the user's Pooled account. Call without confirm first: it returns what will happen (runs left or canceled, data erased). Show that to the user, and only after their explicit yes call again with confirm: true. ${RUN_GUARD} Never delete an account unless the user asked to in this conversation.`,
    { confirm: z.boolean().optional().describe("true only after the user explicitly confirmed deleting their account") },
    async (a) => {
      const preview = await previewDeletion(ctx.db, ctx.userId);
      if (!preview) return { status: "error", code: "no_user", message: "This account doesn't exist." };
      if (preview.blockers.length && !a.confirm)
        return {
          status: "blocked",
          message: `You're organizing a run that has closed but isn't settled (${preview.blockers.map((b) => `${b.store}, ${b.run}`).join("; ")}). Report the total first, then delete your account.`,
        };
      if (!a.confirm) return { status: "needs_confirmation", what_happens: describeDeletion(preview) };
      const r = await deleteAccount(ctx.db, { userId: ctx.userId, now: now(), notify: ctx.notify });
      if (r.status !== "deleted") return r;
      return {
        status: "deleted",
        note: "The account is deleted and this connector link no longer works. Suggest the user remove the Pooled connector under Customize → Connectors.",
      };
    },
    { destructiveHint: true },
  );
}

export function createRunServer(ctx: RunToolContext) {
  const server = new McpServer({ name: "pooled", version: "0.2.0" }, { instructions: RUN_INSTRUCTIONS });
  registerRunTools(server, ctx);
  return server;
}
