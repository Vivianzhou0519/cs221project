import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { eq, like } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { events, memberships } from "@pooled/db";
import { closeDuePools } from "@pooled/core";
import { createPooledServer, GUARD } from "../apps/server/src/tools";
import { closeTestDb, FakeLlm, NOW, seed, testDb } from "./helpers";

const db = testDb();
let client: Client;
let demo: string;

beforeEach(async () => {
  demo = (await seed(db, { now: NOW })).demoUserId;
  const server = createPooledServer({ db, llm: new FakeLlm(), userId: demo, now: () => NOW });
  const [a, b] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
});
afterEach(() => client.close());
afterAll(closeTestDb);

async function call(name: string, args: Record<string, unknown> = {}) {
  const r = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
  return JSON.parse(r.content[0]!.text);
}

describe("MCP tools (SPEC §5)", () => {
  it("lists the M0 tools, and money-moving tools carry the guard sentence", async () => {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(["get_rules", "join_pool", "leave_pool", "list_open_pools", "my_pools", "post_request", "set_rules"]);
    for (const n of ["post_request", "join_pool", "set_rules"]) expect(tools.find((t) => t.name === n)!.description).toContain(GUARD);
  });

  it("acceptance: request → match → ask → yes → joined", async () => {
    const post = await call("post_request", { text: "I need a standing desk under $400, can wait 2 weeks" });
    expect(post.status).toBe("matches");
    const m = post.matches[0];
    expect(m).toMatchObject({ share_slug: "lumen-desk", price_if_you_join: "$399", list_price: "$499", progress: "1 more to unlock $399" });

    const ask = await call("join_pool", { pool_id: m.pool_id, request_id: post.request_id });
    expect(ask.status).toBe("needs_approval");
    expect(ask.approval_summary).toMatch(/at most \$399/);
    expect(await db.select().from(memberships).where(eq(memberships.userId, demo))).toHaveLength(0);

    const yes = await call("join_pool", { pool_id: m.pool_id, request_id: post.request_id, approval_hash: ask.approval_hash });
    expect(yes).toMatchObject({ status: "joined", joined_via: "approved" });
    expect(yes.pool.progress).toMatch(/15 more to unlock \$349|5 more to unlock \$369/);
  });

  it("after a pool succeeds, it still reports its buyers and the outcome (not 'N more to unlock')", async () => {
    const ask = await call("join_pool", { pool_id: "lumen-desk" });
    await call("join_pool", { pool_id: "lumen-desk", approval_hash: ask.approval_hash });
    await closeDuePools(db, { now: new Date(NOW.getTime() + 30 * 86_400_000) });
    const mine = await call("my_pools");
    expect(mine.memberships[0].pool).toMatchObject({ status: "succeeded", buyers: 5, final_price: "$399", progress: "Succeeded with 5 buyers — group price $399" });
  });

  it("join_pool accepts a share slug", async () => {
    expect((await call("join_pool", { pool_id: "lumen-desk" })).status).toBe("needs_approval");
  });

  it("set_rules validates categories; then post_request auto-joins", async () => {
    const bad = await call("set_rules", { user_said: "auto-join guns", categories: ["weapons"], max_price_cents: 1000, max_wait_days: 7, auto_join: true });
    expect(bad).toMatchObject({ status: "error", code: "bad_category" });

    const rules = await call("set_rules", {
      user_said: "auto-join furniture under $450 if I save 10%",
      categories: ["home.furniture"],
      max_price_cents: 45_000,
      min_savings_pct: 10,
      max_wait_days: 14,
      auto_join: true,
    });
    expect(rules.rules).toMatchObject({ auto_join: true, max_price: "$450" });

    const post = await call("post_request", { text: "I need a standing desk under $400, can wait 2 weeks" });
    expect(post.status).toBe("auto_joined");
    expect(post.joined.buyers).toBe(5);
    const mine = await call("my_pools");
    expect(mine.memberships[0]).toMatchObject({ membership_status: "joined", joined_via: "auto" });
  });

  it("logs every tool call to events (SPEC §10)", async () => {
    await call("list_open_pools", {});
    await call("get_rules");
    const rows = await db.select().from(events).where(like(events.type, "mcp.%"));
    expect(rows.map((r) => r.type)).toEqual(expect.arrayContaining(["mcp.list_open_pools", "mcp.get_rules"]));
    expect(rows.every((r) => r.userId === demo)).toBe(true);
  });

  it("list_open_pools filters by zip shipping", async () => {
    const nyc = await call("list_open_pools", { near_zip: "10001" });
    expect(nyc.pools.map((p: { share_slug: string }) => p.share_slug)).not.toContain("ridgeline-5lb");
    const sf = await call("list_open_pools", { near_zip: "94110", category: "food" });
    expect(sf.pools.map((p: { share_slug: string }) => p.share_slug)).toEqual(["ridgeline-5lb"]);
  });
});
