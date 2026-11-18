/**
 * End-to-end smoke test over real MCP stdio (SPEC §13 acceptance 1–4):
 * seed → post_request → join_pool (needs_approval) → join_pool with hash → close → my_pools has a code
 * → close again changes nothing. Uses the stub LLM unless ANTHROPIC_API_KEY is set.
 */
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createDb, loadEnv, REPO_ROOT } from "@pooled/db";
import { seed, writeEnvKey } from "./seed";

loadEnv();
const { db, close } = createDb();
const { apiKey } = await seed(db);
writeEnvKey(apiKey); // keep .env in sync — the reseed revoked the previous key
await close();

const client = new Client({ name: "pooled-smoke", version: "0.0.0" });
await client.connect(
  new StdioClientTransport({
    command: join(REPO_ROOT, "node_modules/.bin/tsx"),
    args: [join(REPO_ROOT, "apps/server/src/stdio.ts")],
    env: { ...(process.env as Record<string, string>), POOLED_API_KEY: apiKey },
    stderr: "inherit",
  }),
);

async function call(name: string, args: Record<string, unknown> = {}) {
  const res = (await client.callTool({ name, arguments: args })) as { content: { text: string }[] };
  return JSON.parse(res.content[0]!.text);
}
function check(cond: unknown, msg: string) {
  console.log(`${cond ? "PASS" : "FAIL"}  ${msg}`);
  if (!cond) process.exitCode = 1;
}

const tools = await client.listTools();
check(tools.tools.length === 7, `7 tools listed (${tools.tools.map((t) => t.name).join(", ")})`);

const post = await call("post_request", { text: "I need a standing desk under $400, can wait 2 weeks" });
const desk = post.matches?.[0];
check(post.status === "matches" && desk?.share_slug === "lumen-desk", `post_request → desk pool (status ${post.status}, normalizer ${post.normalized?.normalizer})`);
check(desk?.progress === "1 more to unlock $399", `progress label: "${desk?.progress}"`);
console.log(`      ${desk?.title}: ${desk?.price_if_you_join} vs list ${desk?.list_price}, cutoff ${desk?.cutoff_at}\n      reason: ${desk?.reason}`);

const ask = await call("join_pool", { pool_id: desk.pool_id, request_id: post.request_id });
check(ask.status === "needs_approval" && /^[0-9a-f]{64}$/.test(ask.approval_hash), "join_pool without approval → needs_approval");
console.log(`      summary: ${ask.approval_summary}`);

const forged = await call("join_pool", { pool_id: desk.pool_id, approval_hash: "0".repeat(64) });
check(forged.status === "needs_approval" && forged.note, "join_pool with a made-up hash → still needs_approval");

const joined = await call("join_pool", { pool_id: desk.pool_id, request_id: post.request_id, approval_hash: ask.approval_hash });
check(joined.status === "joined" && joined.joined_via === "approved", "join_pool with the user's approval → joined");
check(joined.pool?.unlocked === true && joined.pool?.buyers === 5, `pool now ${joined.pool?.buyers}/5, unlocked=${joined.pool?.unlocked}`);

const runClose = (...extra: string[]) =>
  execFileSync(join(REPO_ROOT, "node_modules/.bin/tsx"), [join(REPO_ROOT, "apps/server/src/scripts/close.ts"), ...extra], { encoding: "utf8" });
const first = runClose("--force", "lumen-desk");
check(/succeeded\s+Lumen/.test(first) && /codes assigned: 5/.test(first), "close → succeeded, 5 codes assigned");
const mine = await call("my_pools");
const m = mine.memberships?.[0];
check(m?.membership_status === "succeeded" && /^LUMEN-\d{4}$/.test(m?.code ?? ""), `my_pools shows code ${m?.code} at ${m?.final_price}`);

const second = runClose();
check(/No pools due/.test(second), "second close run → no-op");
const again = await call("my_pools");
check(again.memberships?.[0]?.code === m?.code, "code unchanged after second close");

await client.close();
console.log(process.exitCode ? "\nSMOKE FAILED" : "\nSMOKE PASSED");
