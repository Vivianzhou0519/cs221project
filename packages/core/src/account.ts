/**
 * Deleting an account. Personal details are erased and every connector link stops working.
 * Open runs are dealt with first (left, or canceled with everyone told). In runs that already
 * closed, the membership stays as an anonymous "Deleted user" so other people's totals still
 * add up. A run the user organizes that has closed but isn't settled blocks deletion: people
 * are waiting on that order.
 */
import { randomBytes } from "node:crypto";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { apiKeys, mandates, requests, runMembers, runs, users, type DbOrTx } from "@pooled/db";
import { logEvent } from "./pools";
import { cancelRun, displayName, loadRun, type Notifier, type RunView } from "./runs";

export interface DeletionPreview {
  name: string;
  email: string;
  /** Open runs the user will be removed from. */
  leaves: { run: string; store: string; building: string }[];
  /** Open runs the user organizes; they'll be canceled and members emailed. */
  cancels: { run: string; store: string; building: string; others: number }[];
  /** Closed-but-unsettled runs the user organizes: deletion is blocked until they're settled. */
  blockers: { run: string; store: string; building: string }[];
  /** Closed or settled runs where the user stays as "Deleted user". */
  kept: number;
}

async function userRuns(db: DbOrTx, userId: string): Promise<RunView[]> {
  const organized = await db.select({ id: runs.id }).from(runs).where(eq(runs.organizerUserId, userId));
  const joined = await db
    .select({ id: runMembers.runId })
    .from(runMembers)
    .where(and(eq(runMembers.userId, userId), eq(runMembers.status, "joined")));
  const ids = [...new Set([...organized, ...joined].map((r) => r.id))];
  return (await Promise.all(ids.map((id) => loadRun(db, id)))).filter((r): r is RunView => !!r);
}

export async function previewDeletion(db: DbOrTx, userId: string): Promise<DeletionPreview | null> {
  const [user] = await db.select().from(users).where(eq(users.id, userId));
  if (!user) return null;
  const all = await userRuns(db, userId);
  const brief = (r: RunView) => ({ run: r.slug, store: r.store, building: r.building });
  const mine = (r: RunView) => r.organizerUserId === userId;
  return {
    name: displayName(user),
    email: user.email,
    leaves: all.filter((r) => r.status === "open" && !mine(r) && r.members.some((m) => m.userId === userId)).map(brief),
    cancels: all
      .filter((r) => r.status === "open" && mine(r))
      .map((r) => ({ ...brief(r), others: r.members.filter((m) => m.userId !== userId).length })),
    blockers: all.filter((r) => r.status === "closed" && mine(r)).map(brief),
    kept: all.filter((r) => r.status === "closed" || r.status === "settled").filter((r) => !(r.status === "closed" && mine(r))).length,
  };
}

export async function deleteAccount(
  db: DbOrTx,
  input: { userId: string; now: Date; notify?: Notifier },
): Promise<{ status: "deleted"; preview: DeletionPreview } | { status: "error"; code: string; message: string }> {
  const preview = await previewDeletion(db, input.userId);
  if (!preview) return { status: "error", code: "no_user", message: "This account doesn't exist." };
  if (preview.blockers.length)
    return {
      status: "error",
      code: "unsettled_run",
      message: `You're organizing ${preview.blockers.map((b) => `the ${b.store} run (${b.run})`).join(" and ")}, which has closed but isn't settled. People are waiting on that order: report the total first, then delete your account.`,
    };

  // Open runs first: cancel the ones they organize (members are emailed), leave the rest.
  for (const c of preview.cancels) await cancelRun(db, { userId: input.userId, runRef: c.run, now: input.now, notify: input.notify });
  const openRunIds = (await db.select({ id: runs.id }).from(runs).where(eq(runs.status, "open"))).map((r) => r.id);
  if (openRunIds.length)
    await db
      .update(runMembers)
      .set({ status: "left", updatedAt: input.now })
      .where(and(eq(runMembers.userId, input.userId), eq(runMembers.status, "joined"), inArray(runMembers.runId, openRunIds)));

  // Last email to the real address, before it's erased.
  try {
    await input.notify?.send({
      to: preview.email,
      subject: "Your Pooled account was deleted",
      text:
        `Hi ${preview.name},\n\nYour Pooled account has been deleted. Your email, name, address and Venmo are erased, and your Claude connector link no longer works. ` +
        `You can remove the Pooled connector from Claude under Customize → Connectors.\n\n` +
        (preview.cancels.length ? `Runs you organized that were still open have been canceled, and everyone in them was told.\n\n` : "") +
        `If you change your mind, you can sign up again anytime.`,
    });
  } catch (e) {
    console.error("[pooled] deletion email failed:", e);
  }

  await db.update(apiKeys).set({ revokedAt: input.now }).where(and(eq(apiKeys.userId, input.userId), isNull(apiKeys.revokedAt)));
  await db.delete(mandates).where(eq(mandates.userId, input.userId));
  await db.delete(requests).where(eq(requests.userId, input.userId));
  await db
    .update(users)
    .set({
      email: `deleted-${randomBytes(9).toString("hex")}@deleted.invalid`,
      name: "Deleted user",
      verifiedAt: null,
      zip: null,
      building: null,
      venmo: null,
      address: null,
      placeId: null,
      lat: null,
      lng: null,
      notifyNearby: false,
      unsubscribeToken: null,
    })
    .where(eq(users.id, input.userId));
  await logEvent(db, "account.deleted", { userId: input.userId, payload: { canceled: preview.cancels.length, left: preview.leaves.length } });
  return { status: "deleted", preview };
}

/** Plain-English list of what deleting will do, for Claude and the confirm page. */
export function describeDeletion(p: DeletionPreview): string[] {
  const out = ["Your email, name, address and Venmo are erased, and your Claude connector link stops working."];
  if (p.leaves.length) out.push(`You'll be removed from ${p.leaves.length} open run${p.leaves.length === 1 ? "" : "s"}: ${p.leaves.map((l) => `${l.store} (${l.building})`).join(", ")}.`);
  if (p.cancels.length)
    out.push(
      `${p.cancels.length === 1 ? "The open run you organize" : `The ${p.cancels.length} open runs you organize`} will be canceled, and everyone in ${p.cancels.length === 1 ? "it" : "them"} is emailed: ${p.cancels.map((c) => `${c.store} (${c.building}, ${c.others} other${c.others === 1 ? "" : "s"})`).join(", ")}.`,
    );
  if (p.kept) out.push(`In ${p.kept} past run${p.kept === 1 ? "" : "s"}, you'll show as "Deleted user" so other people's totals still add up.`);
  out.push("This can't be undone, but you can sign up again later.");
  return out;
}
