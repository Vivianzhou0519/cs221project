/**
 * Pooled MCP server over stdio (M0). Acts as the user who owns POOLED_API_KEY.
 * M1 adds the Streamable HTTP transport with per-request Bearer auth, reusing tools.ts.
 * Never write to stdout here — it's the MCP channel. Logs go to stderr.
 */
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createDb, loadEnv } from "@pooled/db";
import { createLlm, userForApiKey } from "@pooled/core";
import { createPooledServer } from "./tools";

loadEnv();
const { db, close } = createDb();
const user = await userForApiKey(db, process.env.POOLED_API_KEY);
if (!user) {
  console.error("[pooled] POOLED_API_KEY is missing or invalid. Run `npm run seed` (dev) or create a key on the web.");
  await close();
  process.exit(1);
}
const server = createPooledServer({ db, llm: createLlm(), userId: user.id });
await server.connect(new StdioServerTransport());
console.error(`[pooled] MCP server ready (stdio) as ${user.email}`);

const shutdown = async () => {
  await server.close().catch(() => {});
  await close();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
