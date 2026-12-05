import { sql } from "drizzle-orm";
import {
  boolean,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  real,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

// Money is always integer cents. Every timestamp is timestamptz (stored UTC).
const ts = (name: string) => timestamp(name, { withTimezone: true });
const createdAt = () => ts("created_at").notNull().defaultNow();

export const poolMode = pgEnum("pool_mode", ["code", "local"]);
export const poolStatus = pgEnum("pool_status", [
  "draft",
  "open",
  "closing",
  "succeeded",
  "failed",
  "fulfilled",
  "canceled",
]);
export const requestSource = pgEnum("request_source", ["mcp", "web"]);
export const requestStatus = pgEnum("request_status", ["open", "matched", "joined", "expired"]);
export const joinedVia = pgEnum("joined_via", ["auto", "approved", "web"]);
// `paused` (not in the original list) = pool terms changed after the user approved (SPEC §4.4).
export const membershipStatus = pgEnum("membership_status", [
  "joined",
  "paused",
  "left",
  "succeeded",
  "failed",
]);

export const users = pgTable("users", {
  id: uuid("id").primaryKey().defaultRandom(),
  email: text("email").notNull().unique(),
  name: text("name"),
  verifiedAt: ts("verified_at"),
  zip: text("zip"),
  // Grocery runs: where the user lives (dorm/building) and how others pay them back.
  building: text("building"),
  venmo: text("venmo"),
  // Exact delivery address from Google Places, used to find neighbors. Never shown publicly.
  address: text("address"),
  placeId: text("place_id"),
  lat: doublePrecision("lat"),
  lng: doublePrecision("lng"),
  // "A neighbor started a run near you" emails, with a per-user one-click unsubscribe token.
  notifyNearby: boolean("notify_nearby").notNull().default(true),
  unsubscribeToken: text("unsubscribe_token").unique(),
  createdAt: createdAt(),
});

export const apiKeys = pgTable("api_keys", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  keyHash: text("key_hash").notNull().unique(),
  label: text("label"),
  createdAt: createdAt(),
  revokedAt: ts("revoked_at"),
});

export const mandates = pgTable("mandates", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id")
    .notNull()
    .unique()
    .references(() => users.id, { onDelete: "cascade" }),
  categories: text("categories").array().notNull().default(sql`'{}'::text[]`),
  maxPriceCents: integer("max_price_cents"),
  minSavingsPct: real("min_savings_pct").notNull().default(0),
  maxWaitDays: integer("max_wait_days"),
  autoJoin: boolean("auto_join").notNull().default(false),
  updatedAt: ts("updated_at").notNull().defaultNow(),
});

export const merchants = pgTable("merchants", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull(),
  email: text("email").notNull(),
  website: text("website"),
  verified: boolean("verified").notNull().default(false),
});

export const offers = pgTable("offers", {
  id: uuid("id").primaryKey().defaultRandom(),
  merchantId: uuid("merchant_id")
    .notNull()
    .references(() => merchants.id),
  title: text("title").notNull(),
  description: text("description"),
  category: text("category").notNull(),
  productUrl: text("product_url"),
  imageUrl: text("image_url"),
  listPriceCents: integer("list_price_cents").notNull(),
  // Zip prefixes ("94", "943") or "US" for nationwide.
  shipRegions: text("ship_regions").array().notNull().default(sql`'{US}'::text[]`),
  mode: poolMode("mode").notNull(),
  createdAt: createdAt(),
});

export const pools = pgTable(
  "pools",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    offerId: uuid("offer_id").references(() => offers.id),
    mode: poolMode("mode").notNull(),
    title: text("title").notNull(),
    category: text("category").notNull(),
    location: text("location"),
    minBuyers: integer("min_buyers").notNull(),
    maxBuyers: integer("max_buyers"),
    cutoffAt: ts("cutoff_at").notNull(),
    status: poolStatus("status").notNull().default("open"),
    createdByUserId: uuid("created_by_user_id").references(() => users.id),
    shareSlug: text("share_slug").notNull(),
    // Bumped whenever price tiers or cutoff change; part of every approval record.
    termsVersion: integer("terms_version").notNull().default(1),
    finalPriceCents: integer("final_price_cents"),
    closedAt: ts("closed_at"),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("pools_share_slug_uq").on(t.shareSlug),
    index("pools_status_cutoff_idx").on(t.status, t.cutoffAt),
  ],
);

// Tiers hang off an offer. A pool may override them with its own rows (local pools,
// or a merchant changing terms for one pool) — pool rows win when present.
export const tiers = pgTable(
  "tiers",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    offerId: uuid("offer_id").references(() => offers.id, { onDelete: "cascade" }),
    poolId: uuid("pool_id").references(() => pools.id, { onDelete: "cascade" }),
    minBuyers: integer("min_buyers").notNull(),
    priceCents: integer("price_cents").notNull(),
  },
  (t) => [index("tiers_offer_idx").on(t.offerId), index("tiers_pool_idx").on(t.poolId)],
);

export const requests = pgTable("requests", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  source: requestSource("source").notNull(),
  rawText: text("raw_text").notNull(),
  normalizedJson: jsonb("normalized_json"),
  status: requestStatus("status").notNull().default("open"),
  createdAt: createdAt(),
});

export const memberships = pgTable(
  "memberships",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    poolId: uuid("pool_id")
      .notNull()
      .references(() => pools.id),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    requestId: uuid("request_id").references(() => requests.id, { onDelete: "set null" }),
    qty: integer("qty").notNull().default(1),
    variantJson: jsonb("variant_json"),
    maxPriceCents: integer("max_price_cents").notNull(),
    approvalJson: jsonb("approval_json").notNull(),
    approvalHash: text("approval_hash").notNull(),
    joinedVia: joinedVia("joined_via").notNull(),
    status: membershipStatus("status").notNull().default("joined"),
    stripePaymentIntentId: text("stripe_payment_intent_id"),
    code: text("code"),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    // One active membership per user per pool.
    uniqueIndex("memberships_active_uq")
      .on(t.poolId, t.userId)
      .where(sql`${t.status} in ('joined', 'paused', 'succeeded')`),
    index("memberships_user_idx").on(t.userId),
  ],
);

export const codes = pgTable(
  "codes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    offerId: uuid("offer_id")
      .notNull()
      .references(() => offers.id, { onDelete: "cascade" }),
    tierId: uuid("tier_id").references(() => tiers.id, { onDelete: "set null" }),
    code: text("code").notNull(),
    // Unique: a code can never be handed to two memberships.
    assignedMembershipId: uuid("assigned_membership_id")
      .unique()
      .references(() => memberships.id),
  },
  (t) => [uniqueIndex("codes_offer_code_uq").on(t.offerId, t.code)],
);

export const events = pgTable(
  "events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id").references(() => users.id, { onDelete: "set null" }),
    poolId: uuid("pool_id").references(() => pools.id, { onDelete: "set null" }),
    type: text("type").notNull(),
    payloadJson: jsonb("payload_json"),
    ts: ts("ts").notNull().defaultNow(),
  },
  (t) => [index("events_type_ts_idx").on(t.type, t.ts)],
);

// ---------- grocery runs ----------
// A run = one shared grocery order for one building, from one store, with one organizer who
// checks out (on Instacart, via Claude's Instacart connector) and is paid back by the others.
export const runStatus = pgEnum("run_status", ["open", "closed", "canceled", "settled"]);
export const runMemberStatus = pgEnum("run_member_status", ["joined", "left"]);

export const runs = pgTable(
  "runs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    slug: text("slug").notNull(),
    store: text("store").notNull(),
    // Where the order is placed: instacart | shipt | uber_eats | other (see SERVICES in core).
    service: text("service").notNull().default("instacart"),
    building: text("building").notNull(),
    // Delivery point (the organizer's address); members only ever see the building name + distance.
    address: text("address"),
    lat: doublePrecision("lat"),
    lng: doublePrecision("lng"),
    note: text("note"),
    cutoffAt: ts("cutoff_at").notNull(),
    minMembers: integer("min_members").notNull().default(2),
    status: runStatus("status").notNull().default("open"),
    organizerUserId: uuid("organizer_user_id")
      .notNull()
      .references(() => users.id),
    // Filled in by the organizer after checkout: fees + tip + tax, and unit prices per line.
    feesCents: integer("fees_cents"),
    linePricesJson: jsonb("line_prices_json"),
    reminderSentAt: ts("reminder_sent_at"),
    // Secret part of the run's private totals page link (/t/<token>), shared only with its members.
    totalsToken: text("totals_token"),
    closedAt: ts("closed_at"),
    settledAt: ts("settled_at"),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("runs_slug_uq").on(t.slug), uniqueIndex("runs_totals_token_uq").on(t.totalsToken), index("runs_status_cutoff_idx").on(t.status, t.cutoffAt)],
);

export const runMembers = pgTable(
  "run_members",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    runId: uuid("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    // [{ name, qty, note? }] — what this member wants.
    itemsJson: jsonb("items_json").notNull(),
    approvalHash: text("approval_hash"),
    status: runMemberStatus("status").notNull().default("joined"),
    shareCents: integer("share_cents"),
    // Set by the organizer once this member has paid them back.
    paidAt: ts("paid_at"),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("run_members_active_uq").on(t.runId, t.userId).where(sql`${t.status} = 'joined'`),
    index("run_members_user_idx").on(t.userId),
  ],
);

export type User = typeof users.$inferSelect;
export type Run = typeof runs.$inferSelect;
export type RunMember = typeof runMembers.$inferSelect;
export type Mandate = typeof mandates.$inferSelect;
export type Offer = typeof offers.$inferSelect;
export type Pool = typeof pools.$inferSelect;
export type Tier = typeof tiers.$inferSelect;
export type Request = typeof requests.$inferSelect;
export type Membership = typeof memberships.$inferSelect;
export type Code = typeof codes.$inferSelect;
export type Event = typeof events.$inferSelect;
