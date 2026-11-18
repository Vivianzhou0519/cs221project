# Pooled

Group buying for AI agents. A user's agent posts what they want to buy, Pooled matches it into a pool, and when the pool reaches its minimum by the cutoff, every member gets the group price. The full spec is in [SPEC.md](SPEC.md).

**Status: M0 (core loop, local).** The MCP server runs over stdio. There are no web pages, email, Stripe or hosting yet; those come in M1 and M2.

## Setup

Needs Node 20.12+ and a local Postgres (`brew services start postgresql@16`).

```bash
npm install            # .npmrc sets legacy-peer-deps (works around an npm 11 resolver bug)
cp .env.example .env   # add ANTHROPIC_API_KEY or OPENROUTER_API_KEY for real normalization/matching
npm run db:setup       # creates `pooled` + `pooled_test` and runs migrations
npm run seed           # demo user + 3 pools; writes POOLED_API_KEY into .env
```

Without `ANTHROPIC_API_KEY` or `OPENROUTER_API_KEY`, the server uses a keyword **stub** in place of `claude-haiku-5-5`. It works for a demo but is weak at telling similar products apart. Every result says which normalizer produced it (`normalized.normalizer`).

## Try it

```bash
npm run smoke          # end-to-end over real MCP stdio: request → match → approve → join → close → code
npm test               # 62 tests: pricing, mandates, approvals, state machine, closing, MCP tools
npm run eval -- --stub # eval baseline offline; `npm run eval` uses the real model (needs the key)
npm run close          # the cron job, run once (`-- --force <slug>` moves that pool's cutoff to now first)
```

**In Claude Code:** open this folder. `.mcp.json` registers the `pooled` server, which reads `POOLED_API_KEY` from `.env`. Then ask: *"I need a standing desk under $400, can wait 2 weeks."* To also use the skill, copy `skills/pooled/` into `~/.claude/skills/`.

**Claude Desktop:** add the following under `mcpServers`:
```json
"pooled": { "command": "/ABS/PATH/pooled/node_modules/.bin/tsx", "args": ["/ABS/PATH/pooled/apps/server/src/stdio.ts"] }
```

## Layout

```
apps/server/src/tools.ts      MCP tools (shared by stdio now, Streamable HTTP in M1)
apps/server/src/stdio.ts      stdio entry; identity = POOLED_API_KEY
apps/server/src/scripts/      seed, close (cron), smoke
packages/core/src/            taxonomy, pricing, mandate, approval, llm, normalize, match, pools (state machine), requests
packages/db/src/schema.ts     Drizzle schema; migrations in packages/db/migrations
skills/pooled/SKILL.md        Claude skill
evals/                        normalize.jsonl (60), match.jsonl (20), run.ts
test/                         vitest (runs against pooled_test)
```

## Decisions beyond the spec

- **Two-step approval tokens.** `join_pool` without a hash returns `needs_approval`, a summary and an `approval_hash` (SHA-256 of the canonical approval record). The agent can join only by sending back the hash for the *current* terms, or when the mandate allows auto-join. If the hash is stale or made up, the server re-asks.
- **Worst-case pricing for approvals and mandates.** Members can leave before the cutoff, so a price that's unlocked today isn't guaranteed. Approvals record the first tier's price as `max_price_cents` ("at most $399, less if more join"), and mandate checks use that same price. Nobody is ever charged more than they approved.
- **`paused` membership status** (spec §4.4). If terms change above a member's approval, the member is paused and stops counting toward the minimum. They have to re-approve through `join_pool`. Members still paused at the cutoff are dropped and not charged.
- **Tier overrides per pool.** Tiers can belong to a pool (`tiers.pool_id`) as well as an offer. Pool tiers win, which is how `updatePoolTerms` changes one pool's terms.
- **Running out of codes.** If a code pool succeeds but the merchant hasn't uploaded enough codes, the pool stays `closing` and the next cron run finishes it. A `codes.short` event is logged.
- `set_rules` requires `user_said`, the user's instruction verbatim, so it's recorded in the events log.
