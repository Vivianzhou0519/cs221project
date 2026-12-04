import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { eq } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { events, runs, users } from "@pooled/db";
import {
  closeDueRuns,
  combinedOrder,
  createApiKey,
  joinRun,
  loadRun,
  normalizeItems,
  remindDueRuns,
  reportTotal,
  splitEvenly,
  startRun,
  type Email,
  type Notifier,
} from "@pooled/core";
import { createRunServer } from "../apps/server/src/run-tools";
import { createApp } from "../apps/server/src/http";
import { closeTestDb, resetDb, testDb } from "./helpers";

const db = testDb();
const NOW = new Date("2026-12-04T20:00:00Z");
const HOUR = 3_600_000;

class Outbox implements Notifier {
  sent: Email[] = [];
  live = false;
  async send(m: Email) {
    this.sent.push(m);
  }
  to(email: string) {
    return this.sent.filter((m) => m.to === email);
  }
}

let outbox: Outbox;
let ana: string, ben: string, cam: string;

async function mkUser(email: string, name: string, extra: Partial<typeof users.$inferInsert> = {}) {
  const [u] = await db.insert(users).values({ email, name, building: "Wilbur Hall", ...extra }).returning();
  return u!.id;
}

async function join(userId: string, ref: string, items: { name: string; qty: number; note?: string }[]) {
  const ask = await joinRun(db, { userId, runRef: ref, items, now: NOW, notify: outbox });
  if (ask.status !== "needs_approval") throw new Error(`expected needs_approval, got ${ask.status}`);
  return joinRun(db, { userId, runRef: ref, items, approvalHash: ask.approvalHash, now: NOW, notify: outbox });
}

beforeEach(async () => {
  await resetDb(db);
  outbox = new Outbox();
  ana = await mkUser("ana@stanford.edu", "Ana", { venmo: "@ana-k" });
  ben = await mkUser("ben@stanford.edu", "Ben");
  cam = await mkUser("cam@stanford.edu", "Cam");
});
afterAll(closeTestDb);

async function newRun(cutoffHours = 3) {
  const r = await startRun(db, { userId: ana, store: "Safeway", cutoffAt: new Date(NOW.getTime() + cutoffHours * HOUR), now: NOW });
  if (r.status !== "created") throw new Error(r.message);
  return r.run;
}

describe("pure helpers", () => {
  it("merges duplicate items and keeps quantities", () => {
    expect(normalizeItems([{ name: "Oat milk", qty: 1 }, { name: " oat  MILK ", qty: 2, note: "unsweetened" }, { name: "Eggs", qty: 1 }])).toEqual([
      { name: "Eggs", qty: 1, note: null },
      { name: "Oat milk", qty: 3, note: "unsweetened" },
    ]);
  });
  it("splits fees to the cent", () => {
    expect(splitEvenly(1000, 3)).toEqual([334, 333, 333]);
    expect(splitEvenly(999, 3).reduce((a, b) => a + b)).toBe(999);
  });
});

describe("grocery runs", () => {
  it("starts a run with the organizer as its first member, and validates the cutoff", async () => {
    const run = await newRun();
    expect(run).toMatchObject({ store: "Safeway", building: "Wilbur Hall", status: "open" });
    expect(run.members.map((m) => m.userId)).toEqual([ana]);
    const tooSoon = await startRun(db, { userId: ana, store: "Safeway", cutoffAt: new Date(NOW.getTime() + 60_000), now: NOW });
    expect(tooSoon).toMatchObject({ status: "error", code: "cutoff_too_soon" });
  });

  it("joining needs the approval hash for the exact items; changed items need a new approval", async () => {
    const run = await newRun();
    const ask = await joinRun(db, { userId: ben, runRef: run.slug, items: [{ name: "Eggs", qty: 1 }], now: NOW });
    expect(ask.status).toBe("needs_approval");
    if (ask.status !== "needs_approval") return;
    expect(ask.summary).toMatch(/organized by Ana.*Venmo @ana-k/s);
    expect((await loadRun(db, run.id))!.members).toHaveLength(1);

    const stale = await joinRun(db, { userId: ben, runRef: run.slug, items: [{ name: "Eggs", qty: 2 }], approvalHash: ask.approvalHash, now: NOW });
    expect(stale).toMatchObject({ status: "needs_approval", staleApproval: true });

    const yes = await joinRun(db, { userId: ben, runRef: run.slug, items: [{ name: "Eggs", qty: 1 }], approvalHash: ask.approvalHash, now: NOW, notify: outbox });
    expect(yes).toMatchObject({ status: "joined", updated: false });
    expect(outbox.to("ben@stanford.edu")[0]!.subject).toMatch(/You're in/);
  });

  it("combines everyone's items into one list", async () => {
    const run = await newRun();
    await join(ana, run.slug, [{ name: "Eggs", qty: 1 }]);
    await join(ben, run.slug, [{ name: "eggs", qty: 2 }, { name: "La Croix lime 12-pack", qty: 1 }]);
    const lines = combinedOrder((await loadRun(db, run.id))!);
    expect(lines.map((l) => [l.line_id, l.name, l.total_qty])).toEqual([
      ["L1", "Eggs", 3],
      ["L2", "La Croix lime 12-pack", 1],
    ]);
    expect(lines[0]!.wanted_by.map((w) => w.member)).toEqual(["Ana", "Ben"]);
  });

  it("cancels at the cutoff without enough people, and emails them", async () => {
    const run = await newRun();
    await join(ana, run.slug, [{ name: "Eggs", qty: 1 }]);
    const out = await closeDueRuns(db, { now: new Date(NOW.getTime() + 4 * HOUR), notify: outbox });
    expect(out).toEqual([expect.objectContaining({ outcome: "canceled", members: 1 })]);
    expect(outbox.to("ana@stanford.edu").at(-1)!.subject).toMatch(/Not enough people/);
  });

  it("closes with enough people, emails the organizer the list, and is idempotent", async () => {
    const run = await newRun();
    await join(ana, run.slug, [{ name: "Eggs", qty: 1 }]);
    await join(ben, run.slug, [{ name: "Oat milk", qty: 2 }]);
    const later = new Date(NOW.getTime() + 4 * HOUR);
    expect(await closeDueRuns(db, { now: later, notify: outbox })).toEqual([expect.objectContaining({ outcome: "closed", members: 2 })]);
    expect(await closeDueRuns(db, { now: later, notify: outbox })).toEqual([]);
    const toAna = outbox.to("ana@stanford.edu").at(-1)!;
    expect(toAna.subject).toMatch(/Time to order/);
    expect(toAna.text).toContain("2 × Oat milk");
    expect((await joinRun(db, { userId: cam, runRef: run.slug, items: [{ name: "x", qty: 1 }], now: later })).status).toBe("error");
  });

  it("reminds once, about an hour before the cutoff", async () => {
    const run = await newRun(1);
    await join(ana, run.slug, [{ name: "Eggs", qty: 1 }]);
    expect(await remindDueRuns(db, { now: NOW, notify: outbox })).toBe(1);
    expect(await remindDueRuns(db, { now: NOW, notify: outbox })).toBe(0);
    expect(outbox.to("ana@stanford.edu").at(-1)!.subject).toMatch(/Closing soon/);
  });

  it("settles: items at their prices plus an equal share of fees; members are emailed what they owe", async () => {
    const run = await newRun();
    await join(ana, run.slug, [{ name: "Eggs", qty: 1 }]);
    await join(ben, run.slug, [{ name: "Eggs", qty: 1 }, { name: "Oat milk", qty: 2 }]);
    await join(cam, run.slug, [{ name: "Oat milk", qty: 1 }]);
    await closeDueRuns(db, { now: new Date(NOW.getTime() + 4 * HOUR), notify: outbox });
    const notOrganizer = await reportTotal(db, { userId: ben, runRef: run.slug, linePrices: [], feesCents: 0, now: NOW });
    expect(notOrganizer).toMatchObject({ code: "not_organizer" });

    const r = await reportTotal(db, {
      userId: ana,
      runRef: run.slug,
      linePrices: [
        { line_id: "L1", unit_price_cents: 499 }, // Eggs
        { line_id: "L2", unit_price_cents: 550 }, // Oat milk
      ],
      feesCents: 1200,
      now: NOW,
      notify: outbox,
    });
    expect(r.status).toBe("settled");
    if (r.status !== "settled") return;
    expect(r.settlements.map((s) => [s.member, s.items_cents, s.fees_share_cents, s.total_cents])).toEqual([
      ["Ana", 499, 400, 899],
      ["Ben", 499 + 1100, 400, 1999],
      ["Cam", 550, 400, 950],
    ]);
    expect(outbox.to("ben@stanford.edu").at(-1)!).toMatchObject({ subject: expect.stringMatching(/You owe Ana \$19\.99/) });
    expect(outbox.to("ben@stanford.edu").at(-1)!.text).toContain("Venmo @ana-k");
    expect(outbox.to("ana@stanford.edu").filter((m) => /You owe/.test(m.subject))).toHaveLength(0);
    expect((await db.select().from(runs).where(eq(runs.id, run.id)))[0]!.status).toBe("settled");
  });
});

describe("MCP run tools", () => {
  async function client(userId: string) {
    const server = createRunServer({ db, userId, notify: outbox, publicUrl: "https://pooled.test", now: () => NOW });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const c = new Client({ name: "test", version: "0" });
    await Promise.all([server.connect(a), c.connect(b)]);
    return async (name: string, args: Record<string, unknown> = {}) => {
      const r = (await c.callTool({ name, arguments: args })) as { content: { text: string }[] };
      return JSON.parse(r.content[0]!.text);
    };
  }

  it("start → join with approval → organizer gets the combined order", async () => {
    const asAna = await client(ana);
    const asBen = await client(ben);
    const started = await asAna("start_run", { store: "Trader Joe's", closes_at: new Date(NOW.getTime() + 3 * HOUR).toISOString() });
    expect(started).toMatchObject({ status: "created", run: { store: "Trader Joe's", building: "Wilbur Hall", you_are_organizer: true } });
    const slug = started.run.run;

    expect((await asBen("find_runs")).runs.map((r: { run: string }) => r.run)).toEqual([slug]);
    const ask = await asBen("join_run", { run: slug, items: [{ name: "Mandarin chicken", qty: 2 }] });
    expect(ask.status).toBe("needs_approval");
    const yes = await asBen("join_run", { run: slug, items: [{ name: "Mandarin chicken", qty: 2 }], approval_hash: ask.approval_hash });
    expect(yes).toMatchObject({ status: "joined", run: { members: 2, status_page: `https://pooled.test/r/${slug}` } });

    expect(await asBen("get_combined_order", { run: slug })).toMatchObject({ code: "not_organizer" });
    expect(await asAna("get_combined_order", { run: slug })).toMatchObject({ status: "preview", lines: [{ line_id: "L1", total_qty: 2 }] });
    expect((await db.select().from(events).where(eq(events.type, "mcp.call"))).length).toBeGreaterThan(0);
  });
});

describe("HTTP app", () => {
  let server: Server;
  let base: string;
  beforeEach(async () => {
    server = createServer(createApp({ db, notify: outbox, now: () => NOW }));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return () => new Promise<void>((r) => server.close(() => r()));
  });

  it("serves the sign-up page and gives a working connector link", async () => {
    expect(await (await fetch(`${base}/`)).text()).toContain("Get my link");
    const res = await fetch(`${base}/signup`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ email: "TA@Stanford.edu", name: "Taylor", building: "Toyon Hall", venmo: "taylor-t" }),
    });
    const html = await res.text();
    const link = html.match(/(http:\/\/127\.0\.0\.1:\d+\/mcp\/pk_[A-Za-z0-9_-]+)/)?.[1];
    expect(link).toBeTruthy();
    const [ta] = await db.select().from(users).where(eq(users.email, "ta@stanford.edu"));
    expect(ta).toMatchObject({ name: "Taylor", building: "Toyon Hall", venmo: "@taylor-t" });
    expect(outbox.to("ta@stanford.edu")[0]!.text).toContain(link!);

    const c = new Client({ name: "test", version: "0" });
    await c.connect(new StreamableHTTPClientTransport(new URL(link!)));
    const tools = (await c.listTools()).tools.map((t) => t.name).sort();
    expect(tools).toEqual(["cancel_run", "find_runs", "get_combined_order", "join_run", "leave_run", "my_runs", "report_total", "start_run", "update_profile"]);
    const mine = (await c.callTool({ name: "my_runs", arguments: {} })) as { content: { text: string }[] };
    expect(JSON.parse(mine.content[0]!.text).profile).toMatchObject({ name: "Taylor", building: "Toyon Hall" });
    await c.close();
  });

  it("rejects a bad link and shows a run's public status page", async () => {
    expect((await fetch(`${base}/mcp/pk_notarealkey123`, { method: "POST", body: "{}" })).status).toBe(401);
    const run = await newRun();
    const html = await (await fetch(`${base}/r/${run.slug}`)).text();
    expect(html).toContain("Safeway run");
    expect(html).toContain("1 of 2+ people");
    expect(html).not.toContain("ana@stanford.edu");
    const key = await createApiKey(db, ana);
    expect((await fetch(`${base}/mcp/${key}`, { method: "GET" })).status).toBe(405);
  });
});
