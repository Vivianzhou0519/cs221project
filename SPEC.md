# MVP SPEC — Pooled (working name): group buying for AI agents

> Any personal agent sends what its user wants to buy. We match requests into pools. When a pool hits its minimum, everyone gets the group price.
> Target: working system with real users by **Dec 4, 2026**.

---

## 0. Scope

**In**
- Remote MCP server + Claude skill, so agents can post requests and join pools.
- Web pages, so people without agents can join a pool by link.
- Two pool modes:
  - **Code pools:** a merchant offers group price tiers. When the pool succeeds, each buyer gets a discount code and buys on the merchant's site. The merchant ships. We never touch the money.
  - **Local pools:** one shared order or delivery to one place (e.g. a building). We hold cards with Stripe and charge only if the pool succeeds.
- AI request normalization + matching.
- User rules ("mandates") enforced on the server.
- Merchant portal to create offers and see combined demand.
- Event logging for the user study.

**Out (for now)**
- Automated checkout on merchant sites.
- Shopify / POS integrations (codes are uploaded by hand).
- Agent-platform partnerships (Instinct, Muse). We start with user-installed skills.
- Payouts to merchants through Stripe Connect (done by hand for local pools).

---

## 1. Stack

- TypeScript, Node 20+
- HTTP: Hono
- MCP: `@modelcontextprotocol/sdk`, Streamable HTTP transport, Bearer API key auth
- DB: Postgres (Neon) + Drizzle ORM
- LLM: Anthropic SDK — `claude-haiku-5-5` for normalizing and scoring, structured JSON output
- Payments: `stripe` Node SDK (local pools only)
- Email: Resend (magic links, pool results)
- Web: server-rendered pages (Hono JSX) or a small Next.js app
- Cron: every 5 min, close pools whose cutoff has passed
- Hosting: Render or Fly.io

Repo layout:
```
/apps/server     Hono API + MCP endpoint + cron
/apps/web        pool pages, merchant portal, admin
/packages/core   domain logic: matching, mandates, pool state machine, pricing
/packages/db     Drizzle schema + migrations
/skills/pooled   SKILL.md for Claude
/evals           request-normalization and matching eval sets
```

---

## 2. Data model

- `users` (id, email, name, verified_at, zip, created_at)
- `api_keys` (id, user_id, key_hash, label, created_at, revoked_at)
- `mandates` (id, user_id, categories[], max_price_cents, min_savings_pct, max_wait_days, auto_join bool, updated_at)
- `merchants` (id, name, email, website, verified bool)
- `offers` (id, merchant_id, title, description, category, product_url, image_url, list_price_cents, ship_regions[], mode: 'code'|'local', created_at)
- `tiers` (id, offer_id, min_buyers, price_cents) — e.g. 5 → $40, 20 → $34
- `pools` (id, offer_id nullable, mode, title, category, location nullable, min_buyers, max_buyers nullable, cutoff_at, status, created_by_user_id nullable, share_slug)
- `requests` (id, user_id, source: 'mcp'|'web', raw_text, normalized_json, status: 'open'|'matched'|'joined'|'expired', created_at)
- `memberships` (id, pool_id, user_id, request_id nullable, qty, variant_json, max_price_cents, approval_json, approval_hash, joined_via: 'auto'|'approved'|'web', status: 'joined'|'left'|'succeeded'|'failed', stripe_payment_intent_id nullable, code nullable)
- `codes` (id, offer_id, tier_id nullable, code, assigned_membership_id nullable)
- `events` (id, user_id nullable, pool_id nullable, type, payload_json, ts)

Money is always integer cents. Times are stored in UTC.

---

## 3. Pool state machine

```
draft → open → closing → succeeded → fulfilled
                      ↘ failed
open → canceled (by admin/merchant)
```

- **open:** accepts joins until `cutoff_at` or `max_buyers`.
- **closing:** the cron job locks it at cutoff.
- **succeeded:** member count ≥ `min_buyers`. The final price = the highest tier reached.
  - Code pool → assign one code per membership, email it, and return it through MCP.
  - Local pool → capture each Stripe PaymentIntent for the final price (capture amount ≤ the authorized amount).
- **failed:** below minimum → cancel all PaymentIntents (local) and notify. Nobody pays.
- **fulfilled:** an admin marks a local pool delivered; code pools are marked fulfilled when codes go out.

All transitions are idempotent. Running the close job twice must not double-charge or double-assign codes.

---

## 4. Request → pool (the AI core)

### 4.1 Normalize
Input: raw text + optional user context (zip, mandate).
LLM output (validated with zod):
```json
{
  "category": "home.furniture.desk",
  "item": "standing desk",
  "attributes": {"width_in": ">=48", "electric": true},
  "max_price_cents": 40000,
  "qty": 1,
  "deadline": "2026-12-02",
  "location_zip": "94305",
  "flexibility": "can wait 2 weeks",
  "confidence": 0.86,
  "questions": []
}
```
- Category comes from a fixed taxonomy in `/packages/core/taxonomy.ts` (about 40 leaf categories to start).
- If confidence < 0.6 or required fields are missing → return `questions` for the agent to ask the user.

### 4.2 Match
1. **Hard filter** open pools: same category branch, ships to the user's zip (or the same location for local pools), cutoff before the user's deadline, current or next tier price ≤ max price.
2. **LLM score** the top ≤ 10 candidates against the request: fit 0–1 + a one-line reason + variant needed.
3. Return ranked matches with: current price, next tier, buyers needed for the next tier, cutoff, reason.
4. No match → keep the request as **open demand**. It shows in combined form in the merchant portal ("14 open requests for standing desks under $400 near 94305").

### 4.3 Mandate check (enforced in code, never only in the prompt)
Auto-join only if ALL of these hold:
- category is in `mandate.categories`
- price at the current tier ≤ `mandate.max_price_cents` and ≤ `request.max_price_cents`
- savings vs. list price ≥ `mandate.min_savings_pct`
- cutoff ≤ now + `mandate.max_wait_days`
- `mandate.auto_join = true`

Otherwise → return `needs_approval` with a summary for the agent to show the user.

### 4.4 Approval record
Every join stores `approval_json` = {offer title, variant, qty, max price, cutoff, mode, terms version} plus its SHA-256 `approval_hash`. If the pool's terms change after a join (price above the approved max, a new cutoff, a different variant), the membership is paused until the user approves again.

### 4.5 Evals
- `/evals/normalize.jsonl`: 60+ real request phrases → expected category and fields. Target ≥ 90% category accuracy.
- `/evals/match.jsonl`: request + candidate pools → expected best pool or "none". Target ≥ 85%.
- `npm run eval` prints the scores.

---

## 5. MCP tools

All tools need `Authorization: Bearer <api_key>`. Return plain JSON with money in cents plus a formatted string.

| Tool | Input | Output | Notes |
|---|---|---|---|
| `get_rules` | – | the mandate | |
| `set_rules` | categories, max_price, min_savings_pct, max_wait_days, auto_join | the mandate | Only with explicit user instruction |
| `post_request` | text, qty?, deadline?, zip? | request_id, normalized, matches[], auto_joined?, questions[] | Main entry point |
| `list_open_pools` | category?, query?, near_zip? | pools[] with current tier and cutoff | Browsing |
| `join_pool` | pool_id, variant?, qty?, request_id? | membership, approval summary, payment_url? | Needs explicit user approval unless the mandate allows it |
| `leave_pool` | membership_id | status | Before cutoff only; releases any hold |
| `my_pools` | – | memberships with status, price, code | |
| `create_pool` | title, category, location, min_buyers, cutoff, tiers? | pool + share link | Local pools started by users |

Every tool description must tell the agent: **never join, pay or change rules without either a matching mandate or an explicit yes from the user in this conversation.**

For local pools, `join_pool` returns a Stripe Checkout link (manual capture). The membership counts once the authorization succeeds (webhook).

---

## 6. Claude skill (`/skills/pooled/SKILL.md`)

Tell the agent to:
1. Before helping with any purchase, call `post_request` with the user's words.
2. If there are matches, show: item, group price vs. list price, buyers needed for the next tier, cutoff, and the reason it matches.
3. If the server auto-joined (mandate), say so and how to leave.
4. If it `needs_approval`, ask the user and call `join_pool` only after a clear yes.
5. If there are no matches, say the request is saved as demand and they'll be told if a pool opens.
6. Offer to share the pool link to unlock the next tier.
7. Never invent prices, pools or codes. Only use tool results.

Package the skill + MCP config so setup is: get an API key on the web, paste one config.

---

## 7. Web pages

- **Sign up / sign in:** email magic link (Stanford emails only for the MVP) → API key page with copyable MCP config.
- **Rules page:** edit the mandate.
- **Pool page `/p/:slug`:** title, image, price tiers with a progress bar (buyers so far, next tier), cutoff countdown, Join button.
  - Code pool → join with email.
  - Local pool → Stripe Checkout with manual capture.
  - Share button.
- **My pools:** status, final price, codes.
- **Merchant portal:**
  - Create an offer (product, list price, tiers, min buyers, cutoff, mode).
  - Upload codes as CSV, one per row (optionally per tier).
  - See pool progress.
  - **Demand view:** open requests grouped by category, price band and location (counts only, no personal data).
- **Admin:** all pools, force close or cancel, mark fulfilled, view events.

---

## 8. Payments (local pools only)

- Join → Stripe Checkout Session, `mode: payment`, `payment_intent_data.capture_method: manual`, amount = the user's max price for the pool.
- Webhook `checkout.session.completed` → membership `joined`, store `payment_intent`.
- Close succeeded → `paymentIntents.capture(id, {amount_to_capture: final_price})`.
- Close failed or leave → `paymentIntents.cancel(id)`.
- Card authorizations expire in about 7 days → local pool cutoffs must be ≤ 5 days after the first join. Enforce this when the pool is created.
- Idempotency keys on every Stripe write. Verify webhook signatures.

---

## 9. Notifications

Email through Resend:
- Joined (with the approval summary)
- Tier unlocked (the price dropped)
- 2 hours before cutoff, if the pool is below its minimum (share nudge)
- Succeeded (code or charge confirmation) / Failed (no charge)

---

## 10. Privacy and safety

- Collect the minimum: email, zip, requests, memberships.
- Merchants only see combined counts; they get buyer emails only for succeeded pools they fulfill (local).
- Users can delete their account and all their requests.
- API keys are hashed. Rate limit 60 req/min per key.
- No alcohol, tobacco, weapons, or medical categories in the taxonomy.
- Log every MCP call (tool, user, pool, result) to `events`.

---

## 11. Metrics (from `events`)

- Requests posted; % matched to a pool; % auto-joined vs. approved
- Pool fill rate (succeeded / closed)
- Average savings per buyer = list price − final price
- Shares per pool; joins that came from shared links
- Repeat users (joined 2+ pools)
- Time from request to joined
- Eval scores (normalize, match)

A simple `/admin/metrics` page with these numbers.

---

## 12. Build order

**M0 — Core loop, local (Nov 18–20)**
- DB schema, taxonomy, pool state machine, tier pricing
- `post_request` normalize + match, `join_pool`, `my_pools` over MCP (stdio is fine)
- Seed 3 offers by hand in the DB
- Skill v1
- Demo: a request in Claude matches a pool and joins after a yes

**M1 — Hosted + web (Nov 21–25)**
- Remote MCP over HTTP with API keys, magic-link signup, rules page
- Pool pages with share links, cron close job, code assignment, emails
- Merchant portal: create offer, upload codes

**M2 — Local pools + demand (Nov 26–29)**
- Stripe manual-capture flow + webhooks
- `create_pool` for local pools
- Merchant demand view
- Eval sets + `npm run eval`

**M3 — Live study (Nov 30–Dec 3)**
- Real merchants' offers live, Stanford users onboarded
- Metrics page, bug fixes
- Freeze Dec 3

---

## 13. Acceptance criteria

- In Claude: "I need a standing desk under $400, can wait 2 weeks" → returns a matching pool with group price, next tier and cutoff.
- With a mandate that allows it, the agent auto-joins; without one, it asks first and joins only after "yes".
- A pool at 4/5 buyers shows "1 more to unlock $X" on its page and in MCP results.
- At cutoff: ≥ min → each member gets a unique code (code pool) or is charged the final tier price (local pool); < min → no one is charged and everyone is told.
- Running the close job twice changes nothing the second time.
- Changing a pool's price above a member's approved max pauses that membership.
- Merchant demand view shows counts only, no emails.
- `npm run eval` reports ≥ 90% normalize accuracy and ≥ 85% match accuracy.
