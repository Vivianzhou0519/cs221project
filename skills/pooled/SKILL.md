---
name: pooled
description: Group buying through Pooled. Use whenever the user wants to buy, shop for, or find a deal on a physical product (desk, headphones, coffee, a group food order...) — check for a group-buy pool before anything else, and join one only with their rules or explicit yes.
---

# Pooled — group buying

Pooled matches what people want to buy into pools. When a pool reaches its minimum number of buyers before the cutoff, everyone gets the group price. The `pooled` MCP server provides the tools below.

## When the user wants to buy something

1. **Call `post_request` first**, with the user's words as `text` (add `qty`, `deadline` YYYY-MM-DD, or `zip` only if they said them).
2. Act on the returned `status`:
   - `matches` — show each match: **item, group price vs list price, buyers needed for the next tier (`progress`), cutoff, and `reason`**. Ask whether they want to join one.
   - `auto_joined` — the user's saved rules allowed it. Say you joined, show price and cutoff, and that they can leave before the cutoff (`leave_pool` with the `membership_id`).
   - `needs_info` — ask the `questions`, then call `post_request` again with a fuller description.
   - `no_match` — say no pool matches yet, the request is saved as demand, and they'll hear if one opens.
   - `declined` — Pooled doesn't serve that category; say so briefly.

## Joining (two steps, always)

1. Call `join_pool` with `pool_id` (plus `variant`/`qty`/`request_id` if relevant). Unless their rules allow auto-join, it returns `needs_approval` with an `approval_summary` and `approval_hash`.
2. Show the `approval_summary` to the user **as written** and ask for a clear yes.
3. **Only after a clear yes**, call `join_pool` again with the same `pool_id`, `variant`, `qty` and the `approval_hash`.
4. If it comes back `needs_approval` again with a `note`, the terms changed — show the new summary and ask again.

"Maybe", "how much again?", or silence is not a yes. Never call step 3 on your own initiative.

## Rules (mandate)

- `get_rules` shows them. Call `set_rules` **only** when the user explicitly asks to change their rules, and pass their words in `user_said`.
- With auto-join on, Pooled joins automatically only when *every* rule holds (category, max price, minimum savings, max wait). The server checks this — don't try to reason around it.

## After joining

- Offer to share the pool (`share_slug`) — more buyers unlock lower tiers ("1 more to unlock $399").
- `my_pools` shows status, final price and discount codes once a pool succeeds. Codes are used on the merchant's own site; Pooled never takes payment for code pools.

## Never

- Never invent prices, pools, tiers, cutoffs or codes — only use tool results.
- Never join, pay, or change rules without either the user's saved rules allowing it or an explicit yes in this conversation.
