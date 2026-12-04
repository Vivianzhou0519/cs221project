/**
 * Grocery runs: one shared grocery order for one building, from one store.
 *
 * People add their items before the cutoff (each join needs the user's explicit approval of
 * the exact terms, same idea as pools). At the cutoff the run closes; the organizer's Claude
 * fetches the combined list and fills an Instacart cart with Claude's Instacart connector.
 * After checkout the organizer reports prices and fees, and Pooled tells everyone what they
 * owe. Pooled never touches money: the organizer pays Instacart, others pay the organizer back.
 */
import { createHash, randomBytes } from "node:crypto";
import { and, desc, eq, gt, ilike, isNull, lte, sql } from "drizzle-orm";
import { runMembers, runs, users, type DbOrTx, type Run, type RunMember, type User } from "@pooled/db";
import { canonicalJson } from "./approval";
import { logEvent } from "./pools";
import { formatCents } from "./pricing";

export const RUN_TERMS_VERSION = "pooled-runs-2026-12-04";
export const MIN_CUTOFF_MINUTES = 15;
export const MAX_CUTOFF_DAYS = 7;
export const REMINDER_MINUTES = 60;

export interface RunItem {
  name: string;
  qty: number;
  note?: string | null;
}

// ---------- notifications ----------

export interface Email {
  to: string;
  subject: string;
  text: string;
}
export interface Notifier {
  send(msg: Email): Promise<void>;
}
export const noNotifier: Notifier = { async send() {} };

async function sendAll(notify: Notifier | undefined, msgs: Email[]) {
  for (const m of msgs) {
    try {
      await (notify ?? noNotifier).send(m);
    } catch (e) {
      console.error(`[pooled] email to ${m.to} failed:`, e);
    }
  }
}

// ---------- small helpers ----------

export function itemKey(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9%]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Trim, drop empties, and merge items with the same name (quantities add up). */
export function normalizeItems(items: RunItem[]): RunItem[] {
  const out = new Map<string, RunItem>();
  for (const raw of items) {
    const name = raw.name.trim().replace(/\s+/g, " ");
    const key = itemKey(name);
    if (!key) continue;
    const note = raw.note?.trim() || null;
    const prev = out.get(key);
    if (prev) {
      prev.qty += raw.qty;
      if (note) prev.note = prev.note ? `${prev.note}; ${note}` : note;
    } else out.set(key, { name, qty: raw.qty, note });
  }
  return [...out.values()].sort((a, b) => itemKey(a.name).localeCompare(itemKey(b.name)));
}

export function displayName(u: Pick<User, "name" | "email">): string {
  return u.name?.trim() || u.email.split("@")[0]!;
}

const WHEN = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Los_Angeles",
  weekday: "short",
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
  timeZoneName: "short",
});
export function formatWhen(d: Date): string {
  return WHEN.format(d);
}

function slugify(s: string) {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 24);
}

function itemsText(items: RunItem[]) {
  return items.map((i) => `${i.qty} × ${i.name}${i.note ? ` (${i.note})` : ""}`).join(", ");
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ---------- reading ----------

export interface RunView extends Run {
  organizer: User;
  members: (RunMember & { user: User; items: RunItem[] })[];
}

export async function loadRun(db: DbOrTx, ref: string): Promise<RunView | null> {
  const where = UUID.test(ref) ? eq(runs.id, ref) : eq(runs.slug, ref.trim().toLowerCase());
  const [row] = await db.select({ run: runs, organizer: users }).from(runs).innerJoin(users, eq(runs.organizerUserId, users.id)).where(where);
  if (!row) return null;
  const members = await db
    .select({ m: runMembers, user: users })
    .from(runMembers)
    .innerJoin(users, eq(runMembers.userId, users.id))
    .where(and(eq(runMembers.runId, row.run.id), eq(runMembers.status, "joined")))
    .orderBy(runMembers.createdAt);
  return {
    ...row.run,
    organizer: row.organizer,
    members: members.map(({ m, user }) => ({ ...m, user, items: (m.itemsJson as RunItem[]) ?? [] })),
  };
}

export async function findOpenRuns(db: DbOrTx, opts: { building?: string | null; now: Date }): Promise<RunView[]> {
  const conds = [eq(runs.status, "open"), gt(runs.cutoffAt, opts.now)];
  if (opts.building?.trim()) conds.push(ilike(runs.building, `%${opts.building.trim().replace(/[%_]/g, "")}%`));
  const rows = await db.select({ id: runs.id }).from(runs).where(and(...conds)).orderBy(runs.cutoffAt).limit(20);
  return (await Promise.all(rows.map((r) => loadRun(db, r.id)))).filter((r): r is RunView => !!r);
}

export async function myRuns(db: DbOrTx, userId: string): Promise<RunView[]> {
  const rows = await db
    .selectDistinct({ id: runs.id, createdAt: runs.createdAt })
    .from(runs)
    .leftJoin(runMembers, and(eq(runMembers.runId, runs.id), eq(runMembers.status, "joined")))
    .where(sql`${runs.organizerUserId} = ${userId} or ${runMembers.userId} = ${userId}`)
    .orderBy(desc(runs.createdAt))
    .limit(20);
  return (await Promise.all(rows.map((r) => loadRun(db, r.id)))).filter((r): r is RunView => !!r);
}

// ---------- combined order ----------

export interface OrderLine {
  line_id: string;
  name: string;
  total_qty: number;
  notes: string[];
  wanted_by: { member: string; qty: number; note: string | null }[];
}

/** Everyone's items merged by name. Line ids are stable once the run is closed. */
export function combinedOrder(run: RunView): OrderLine[] {
  const byKey = new Map<string, Omit<OrderLine, "line_id">>();
  for (const m of run.members) {
    for (const it of m.items) {
      const key = itemKey(it.name);
      const line = byKey.get(key) ?? { name: it.name, total_qty: 0, notes: [], wanted_by: [] };
      line.total_qty += it.qty;
      if (it.note) line.notes.push(it.note);
      line.wanted_by.push({ member: displayName(m.user), qty: it.qty, note: it.note ?? null });
      byKey.set(key, line);
    }
  }
  return [...byKey.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, l], i) => ({ line_id: `L${i + 1}`, ...l }));
}

export function lineIdFor(run: RunView, name: string): string | undefined {
  const key = itemKey(name);
  return combinedOrder(run).find((l) => itemKey(l.name) === key)?.line_id;
}

// ---------- approval ----------

export function runApproval(run: RunView, user: User, items: RunItem[]) {
  const organizer = displayName(run.organizer);
  const record = {
    run_id: run.id,
    store: run.store,
    building: run.building,
    cutoff_at: run.cutoffAt.toISOString(),
    organizer,
    organizer_venmo: run.organizer.venmo ?? null,
    items,
    terms_version: RUN_TERMS_VERSION,
  };
  const hash = createHash("sha256").update(canonicalJson(record)).digest("hex");
  const isOrganizer = run.organizerUserId === user.id;
  const venmo = run.organizer.venmo ? ` (Venmo ${run.organizer.venmo})` : "";
  const summary = isOrganizer
    ? `Add your own items to the ${run.store} run you organize for ${run.building}: ${itemsText(items)}. ` +
      `It closes ${formatWhen(run.cutoffAt)}; then you place one Instacart order for everyone, pay for it, and the others pay you back.`
    : `Join the ${run.store} grocery run for ${run.building}, organized by ${organizer}. Your items: ${itemsText(items)}. ` +
      `It closes ${formatWhen(run.cutoffAt)}. Then ${organizer} places one Instacart order for everyone and pays up front. ` +
      `You pay ${organizer} back for your items plus an equal share of the delivery fee, service fee, tax and tip${venmo}. ` +
      `Prices are whatever Instacart charges at checkout. You can change or remove your items any time before the cutoff.`;
  return { record, hash, summary };
}

// ---------- writes ----------

type Err = { status: "error"; code: string; message: string };
const err = (code: string, message: string): Err => ({ status: "error", code, message });

export async function startRun(
  db: DbOrTx,
  input: { userId: string; store: string; building?: string | null; cutoffAt: Date; note?: string | null; now: Date },
): Promise<{ status: "created"; run: RunView } | Err> {
  const [user] = await db.select().from(users).where(eq(users.id, input.userId));
  if (!user) return err("no_user", "Unknown user.");
  const building = input.building?.trim() || user.building;
  if (!building) return err("needs_building", "Which building or dorm should this run deliver to? Pass building.");
  const store = input.store.trim();
  if (!store) return err("needs_store", "Which store? (e.g. Safeway, Costco, Trader Joe's)");
  const minMs = MIN_CUTOFF_MINUTES * 60_000;
  if (input.cutoffAt.getTime() < input.now.getTime() + minMs)
    return err("cutoff_too_soon", `The cutoff must be at least ${MIN_CUTOFF_MINUTES} minutes from now.`);
  if (input.cutoffAt.getTime() > input.now.getTime() + MAX_CUTOFF_DAYS * 86_400_000)
    return err("cutoff_too_late", `The cutoff must be within ${MAX_CUTOFF_DAYS} days.`);

  const slug = `${slugify(building)}-${slugify(store)}-${randomBytes(2).toString("hex")}`;
  const [run] = await db
    .insert(runs)
    .values({ slug, store, building, note: input.note?.trim() || null, cutoffAt: input.cutoffAt, organizerUserId: user.id })
    .returning();
  // The organizer is always a member (their item list can start empty).
  await db.insert(runMembers).values({ runId: run!.id, userId: user.id, itemsJson: [] });
  if (!user.building) await db.update(users).set({ building }).where(eq(users.id, user.id));
  await logEvent(db, "run.created", { userId: user.id, payload: { runId: run!.id, slug, store, building } });
  return { status: "created", run: (await loadRun(db, run!.id))! };
}

export type JoinRunResult =
  | { status: "needs_approval"; run: RunView; approvalHash: string; summary: string; staleApproval: boolean; items: RunItem[] }
  | { status: "joined"; run: RunView; items: RunItem[]; updated: boolean }
  | Err;

export async function joinRun(
  db: DbOrTx,
  input: { userId: string; runRef: string; items: RunItem[]; approvalHash?: string | null; now: Date; notify?: Notifier; publicUrl?: string },
): Promise<JoinRunResult> {
  const items = normalizeItems(input.items);
  if (items.length === 0) return err("no_items", "Add at least one item.");
  const result = await db.transaction(async (tx) => {
    const found = await loadRun(tx, input.runRef);
    if (!found) return err("not_found", "No grocery run with that id or code.");
    await tx.select({ id: runs.id }).from(runs).where(eq(runs.id, found.id)).for("update");
    const run = (await loadRun(tx, found.id))!;
    if (run.status !== "open" || run.cutoffAt <= input.now) return err("closed", "This run is closed and no longer takes items.");
    const [user] = await tx.select().from(users).where(eq(users.id, input.userId));
    if (!user) return err("no_user", "Unknown user.");

    const { hash, summary } = runApproval(run, user, items);
    if (input.approvalHash !== hash)
      return { status: "needs_approval", run, approvalHash: hash, summary, staleApproval: !!input.approvalHash, items } as const;

    const existing = run.members.find((m) => m.userId === user.id);
    if (existing)
      await tx.update(runMembers).set({ itemsJson: items, approvalHash: hash, updatedAt: input.now }).where(eq(runMembers.id, existing.id));
    else await tx.insert(runMembers).values({ runId: run.id, userId: user.id, itemsJson: items, approvalHash: hash });
    await logEvent(tx, existing ? "run.items_updated" : "run.joined", {
      userId: user.id,
      payload: { runId: run.id, items: items.length, approvalHash: hash },
    });
    return { status: "joined", run: (await loadRun(tx, run.id))!, items, updated: !!existing, user } as const;
  });
  if (result.status === "joined") {
    const { user, ...rest } = result;
    const r = rest.run;
    await sendAll(input.notify, [
      {
        to: user.email,
        subject: `${rest.updated ? "Updated" : "You're in"}: ${r.store} run for ${r.building}`,
        text:
          `Your items: ${itemsText(items)}.\n\n` +
          `The run closes ${formatWhen(r.cutoffAt)}. ${r.members.length} ${r.members.length === 1 ? "person is" : "people are"} in so far. ` +
          `${displayName(r.organizer)} will place one Instacart order for everyone, and you'll get an email with what you owe.\n\n` +
          (input.publicUrl ? `Invite people in ${r.building}: ${input.publicUrl}/r/${r.slug}\n` : ""),
      },
    ]);
    return rest;
  }
  return result;
}

export async function leaveRun(db: DbOrTx, input: { userId: string; runRef: string; now: Date }): Promise<{ status: "left"; run: RunView } | Err> {
  const run = await loadRun(db, input.runRef);
  if (!run) return err("not_found", "No grocery run with that id or code.");
  if (run.status !== "open" || run.cutoffAt <= input.now) return err("closed", "This run already closed; you can't leave it now.");
  if (run.organizerUserId === input.userId)
    return err("organizer", "You're the organizer. To call the whole run off, use cancel_run (everyone gets an email).");
  const mine = run.members.find((m) => m.userId === input.userId);
  if (!mine) return err("not_member", "You're not in this run.");
  await db.update(runMembers).set({ status: "left", updatedAt: input.now }).where(eq(runMembers.id, mine.id));
  await logEvent(db, "run.left", { userId: input.userId, payload: { runId: run.id } });
  return { status: "left", run: (await loadRun(db, run.id))! };
}

export async function cancelRun(
  db: DbOrTx,
  input: { userId: string; runRef: string; now: Date; notify?: Notifier },
): Promise<{ status: "canceled"; run: RunView } | Err> {
  const run = await loadRun(db, input.runRef);
  if (!run) return err("not_found", "No grocery run with that id or code.");
  if (run.organizerUserId !== input.userId) return err("not_organizer", "Only the organizer can cancel a run.");
  if (run.status !== "open") return err("closed", `This run is already ${run.status}.`);
  await db.update(runs).set({ status: "canceled", closedAt: input.now }).where(and(eq(runs.id, run.id), eq(runs.status, "open")));
  await logEvent(db, "run.canceled", { userId: input.userId, payload: { runId: run.id, by: "organizer" } });
  await sendAll(
    input.notify,
    run.members
      .filter((m) => m.userId !== run.organizerUserId)
      .map((m) => ({
        to: m.user.email,
        subject: `Canceled: ${run.store} run for ${run.building}`,
        text: `${displayName(run.organizer)} canceled this grocery run, so no order will be placed and you owe nothing.`,
      })),
  );
  return { status: "canceled", run: (await loadRun(db, run.id))! };
}

// ---------- scheduled jobs ----------

export interface RunCloseOutcome {
  runId: string;
  slug: string;
  outcome: "closed" | "canceled";
  members: number;
}

/** Close every open run whose cutoff has passed. Safe to run any number of times. */
export async function closeDueRuns(db: DbOrTx, opts: { now: Date; notify?: Notifier; publicUrl?: string }): Promise<RunCloseOutcome[]> {
  const due = await db.select({ id: runs.id }).from(runs).where(and(eq(runs.status, "open"), lte(runs.cutoffAt, opts.now)));
  const out: RunCloseOutcome[] = [];
  for (const { id } of due) {
    const r = await db.transaction(async (tx) => {
      const [locked] = await tx.select().from(runs).where(eq(runs.id, id)).for("update");
      if (!locked || locked.status !== "open") return null;
      const run = (await loadRun(tx, id))!;
      const withItems = run.members.filter((m) => m.items.length > 0);
      const enough = run.members.length >= run.minMembers && withItems.length > 0;
      await tx.update(runs).set({ status: enough ? "closed" : "canceled", closedAt: opts.now }).where(eq(runs.id, id));
      await logEvent(tx, enough ? "run.closed" : "run.canceled", { payload: { runId: id, members: run.members.length, by: "cutoff" } });
      return { run, enough };
    });
    if (!r) continue;
    const { run, enough } = r;
    out.push({ runId: run.id, slug: run.slug, outcome: enough ? "closed" : "canceled", members: run.members.length });
    const org = displayName(run.organizer);
    if (!enough) {
      await sendAll(
        opts.notify,
        run.members.map((m) => ({
          to: m.user.email,
          subject: `Not enough people: ${run.store} run for ${run.building}`,
          text: `The run closed with ${run.members.length} ${run.members.length === 1 ? "person" : "people"} (it needed ${run.minMembers}), so no order will be placed and nobody owes anything.`,
        })),
      );
      continue;
    }
    const lines = combinedOrder(run);
    const list = lines.map((l) => `- ${l.total_qty} × ${l.name}${l.notes.length ? ` (${l.notes.join("; ")})` : ""}`).join("\n");
    await sendAll(opts.notify, [
      {
        to: run.organizer.email,
        subject: `Time to order: ${run.store} run for ${run.building}`,
        text:
          `Your run closed with ${run.members.length} people. The combined list:\n\n${list}\n\n` +
          `To order: open Claude (with the Pooled and Instacart connectors on) and say "place my Pooled order for run ${run.slug}". ` +
          `Claude will fill your Instacart cart at ${run.store}; you review it and check out on Instacart.\n` +
          `After checkout, tell Claude the item prices and the total fees + tip + tax so Pooled can work out what everyone owes you.`,
      },
      ...run.members
        .filter((m) => m.userId !== run.organizerUserId && m.items.length > 0)
        .map((m) => ({
          to: m.user.email,
          subject: `Closed: ${run.store} run for ${run.building}`,
          text:
            `The run closed with ${run.members.length} people. ${org} is placing one Instacart order that includes your items: ${itemsText(m.items)}.\n\n` +
            `You'll get another email with exactly what you owe ${org} once they've checked out.`,
        })),
    ]);
  }
  return out;
}

/** Email members once when a run is less than an hour from its cutoff. */
export async function remindDueRuns(db: DbOrTx, opts: { now: Date; notify?: Notifier; publicUrl?: string }): Promise<number> {
  const soon = new Date(opts.now.getTime() + REMINDER_MINUTES * 60_000);
  const due = await db
    .update(runs)
    .set({ reminderSentAt: opts.now })
    .where(and(eq(runs.status, "open"), isNull(runs.reminderSentAt), gt(runs.cutoffAt, opts.now), lte(runs.cutoffAt, soon)))
    .returning({ id: runs.id });
  for (const { id } of due) {
    const run = (await loadRun(db, id))!;
    const short = run.members.length < run.minMembers;
    await sendAll(
      opts.notify,
      run.members.map((m) => ({
        to: m.user.email,
        subject: `Closing soon: ${run.store} run for ${run.building}`,
        text:
          `The run closes ${formatWhen(run.cutoffAt)}. ${run.members.length} ${run.members.length === 1 ? "person is" : "people are"} in` +
          `${short ? `, and it needs ${run.minMembers} to go ahead` : ""}.\n\n` +
          (opts.publicUrl ? `Know someone in ${run.building} who needs groceries? Send them ${opts.publicUrl}/r/${run.slug}\n` : ""),
      })),
    );
  }
  return due.length;
}

// ---------- settling up ----------

export interface Settlement {
  member: string;
  is_organizer: boolean;
  items_cents: number;
  fees_share_cents: number;
  total_cents: number;
}

/** Split `total` into `n` integer parts that differ by at most a cent and add up exactly. */
export function splitEvenly(total: number, n: number): number[] {
  const base = Math.floor(total / n);
  const extra = total - base * n;
  return Array.from({ length: n }, (_, i) => base + (i < extra ? 1 : 0));
}

export async function reportTotal(
  db: DbOrTx,
  input: {
    userId: string;
    runRef: string;
    linePrices: { line_id: string; unit_price_cents: number }[];
    feesCents: number;
    now: Date;
    notify?: Notifier;
  },
): Promise<{ status: "settled"; run: RunView; settlements: Settlement[]; unpriced: string[] } | Err> {
  const run = await loadRun(db, input.runRef);
  if (!run) return err("not_found", "No grocery run with that id or code.");
  if (run.organizerUserId !== input.userId) return err("not_organizer", "Only the organizer reports the total.");
  if (run.status === "open") return err("still_open", "This run hasn't closed yet; report the total after you check out.");
  if (run.status === "canceled") return err("canceled", "This run was canceled.");

  const lines = combinedOrder(run);
  const prices = new Map(input.linePrices.map((p) => [p.line_id, p.unit_price_cents]));
  const unknown = input.linePrices.filter((p) => !lines.some((l) => l.line_id === p.line_id)).map((p) => p.line_id);
  if (unknown.length) return err("unknown_lines", `Unknown line ids: ${unknown.join(", ")}. Use the ids from get_combined_order.`);
  const unpriced = lines.filter((l) => !prices.has(l.line_id)).map((l) => l.name);
  const keyToLine = new Map(lines.map((l) => [itemKey(l.name), l.line_id]));

  const people = run.members.filter((m) => m.items.length > 0 || m.userId === run.organizerUserId);
  const feeShares = splitEvenly(input.feesCents, people.length);
  const settlements: Settlement[] = [];
  for (const [i, m] of people.entries()) {
    const itemsCents = m.items.reduce((s, it) => s + it.qty * (prices.get(keyToLine.get(itemKey(it.name))!) ?? 0), 0);
    const total = itemsCents + feeShares[i]!;
    settlements.push({ member: displayName(m.user), is_organizer: m.userId === run.organizerUserId, items_cents: itemsCents, fees_share_cents: feeShares[i]!, total_cents: total });
    await db.update(runMembers).set({ shareCents: total, updatedAt: input.now }).where(eq(runMembers.id, m.id));
  }
  await db
    .update(runs)
    .set({ status: "settled", settledAt: input.now, feesCents: input.feesCents, linePricesJson: input.linePrices })
    .where(eq(runs.id, run.id));
  await logEvent(db, "run.settled", { userId: input.userId, payload: { runId: run.id, feesCents: input.feesCents, unpriced } });

  const org = displayName(run.organizer);
  const pay = run.organizer.venmo ? `Venmo ${run.organizer.venmo}` : `Pay ${org} back (${run.organizer.email})`;
  await sendAll(
    input.notify,
    people
      .map((m, i) => ({ m, s: settlements[i]! }))
      .filter(({ m }) => m.userId !== run.organizerUserId)
      .map(({ m, s }) => ({
        to: m.user.email,
        subject: `You owe ${org} ${formatCents(s.total_cents)}: ${run.store} run`,
        text:
          `${org} placed the order. Your share is ${formatCents(s.total_cents)}: ` +
          `${formatCents(s.items_cents)} for your items (${itemsText(m.items)}) plus ${formatCents(s.fees_share_cents)} as your equal share of fees, tax and tip.\n\n` +
          `${pay}.`,
      })),
  );
  return { status: "settled", run: (await loadRun(db, run.id))!, settlements, unpriced };
}
