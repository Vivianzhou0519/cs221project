/**
 * Sample data for /demo/* pages: a made-up Safeway run for Wilbur Hall, rendered with the real
 * page templates. Nothing here touches the database or sends email.
 */
import type { RunItem, RunView } from "@pooled/core";

type Member = RunView["members"][number];

function user(id: string, name: string, venmo: string | null = null) {
  return {
    id,
    email: `${name.toLowerCase()}@example.com`,
    name,
    verifiedAt: null,
    zip: null,
    building: "Wilbur Hall",
    venmo,
    address: null,
    placeId: null,
    lat: null,
    lng: null,
    notifyNearby: false,
    unsubscribeToken: null,
    createdAt: new Date(),
  } satisfies Member["user"];
}

function member(u: ReturnType<typeof user>, items: RunItem[], shareCents: number | null, paid: boolean): Member {
  return {
    id: `m-${u.id}`,
    runId: "demo",
    userId: u.id,
    itemsJson: items,
    items,
    approvalHash: null,
    status: "joined",
    shareCents,
    paidAt: paid ? new Date() : null,
    createdAt: new Date(),
    updatedAt: new Date(),
    user: u,
  };
}

/** `settled` = after checkout (prices, fees, who owes what); `open` = still taking items. */
export function demoRun(state: "open" | "settled", now = new Date()): RunView {
  const ana = user("ana", "Ana", "@ana-k");
  const ben = user("ben", "Ben");
  const cam = user("cam", "Cam");
  const dee = user("dee", "Dee");
  const settled = state === "settled";
  const cutoff = new Date(now.getTime() + (settled ? -26 : 5) * 3_600_000);
  return {
    id: "demo",
    slug: "demo",
    store: "Safeway",
    service: "instacart",
    building: "Wilbur Hall",
    address: null,
    lat: null,
    lng: null,
    note: settled ? null : "Pickup in the Wilbur lounge.",
    cutoffAt: cutoff,
    minMembers: 2,
    status: settled ? "settled" : "open",
    organizerUserId: ana.id,
    // Line ids follow combinedOrder's alphabetical order: Eggs, La Croix, Oatly.
    feesCents: settled ? 1600 : null,
    linePricesJson: settled
      ? [
          { line_id: "L1", unit_price_cents: 499 },
          { line_id: "L2", unit_price_cents: 649 },
          { line_id: "L3", unit_price_cents: 550 },
        ]
      : null,
    reminderSentAt: null,
    totalsToken: "demo",
    closedAt: settled ? cutoff : null,
    settledAt: settled ? new Date(cutoff.getTime() + 3_600_000) : null,
    createdAt: new Date(cutoff.getTime() - 24 * 3_600_000),
    organizer: ana,
    members: [
      member(ana, [{ name: "Eggs, large dozen", qty: 1, note: null }], settled ? 899 : null, false),
      member(ben, [{ name: "Eggs, large dozen", qty: 1, note: null }, { name: "Oatly oat milk, 64 oz", qty: 2, note: "unsweetened" }], settled ? 1999 : null, true),
      member(cam, [{ name: "Oatly oat milk, 64 oz", qty: 1, note: null }], settled ? 950 : null, false),
      member(dee, [{ name: "La Croix lime 12-pack", qty: 2, note: null }], settled ? 1698 : null, false),
    ],
  };
}
