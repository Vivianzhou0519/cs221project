/**
 * Dev seed: wipes the database and creates a demo user (+ API key written to .env),
 * a few seed buyers, one merchant, and three code-mode offers with open pools.
 * Merchant/brand names are made up. Refuses to run against a non-local DB without --force.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { codes, createDb, loadEnv, mandates, memberships, merchants, offers, pools, REPO_ROOT, tiers, users, type Db } from "@pooled/db";
import { buildApproval, createApiKey, loadPoolView } from "@pooled/core";

const DAY = 86_400_000;

export async function resetDb(db: Db) {
  await db.execute(sql`truncate events, run_members, runs, codes, memberships, requests, tiers, pools, offers, merchants, mandates, api_keys, users restart identity cascade`);
}

interface OfferSeed {
  title: string;
  description: string;
  category: string;
  listPriceCents: number;
  shipRegions: string[];
  tiers: [number, number][];
  cutoffDays: number;
  seededBuyers: number;
  slug: string;
  codePrefix: string;
}

export const OFFER_SEEDS: OfferSeed[] = [
  {
    title: "Lumen Desk Co. electric standing desk (48×30 in)",
    description: "Dual-motor electric sit-stand desk, 48×30 in top, height 25–50 in, 3 memory presets. Black or white frame.",
    category: "home.furniture.desk",
    listPriceCents: 49_900,
    shipRegions: ["US"],
    tiers: [[5, 39_900], [10, 36_900], [20, 34_900]],
    cutoffDays: 10,
    seededBuyers: 4,
    slug: "lumen-desk",
    codePrefix: "LUMEN",
  },
  {
    title: "Quietwave QW-700 noise-cancelling headphones",
    description: "Over-ear wireless headphones with active noise cancelling, 40h battery, USB-C.",
    category: "electronics.audio.headphones",
    listPriceCents: 24_900,
    shipRegions: ["US"],
    tiers: [[10, 19_900], [25, 17_900]],
    cutoffDays: 7,
    seededBuyers: 3,
    slug: "quietwave-700",
    codePrefix: "QW",
  },
  {
    title: "Ridgeline Roasters 5 lb whole-bean coffee",
    description: "5 lb bag of medium-roast whole-bean coffee, roasted to order. Ships to CA (zip 94xxx/95xxx) only.",
    category: "food.grocery.coffee",
    listPriceCents: 8_500,
    shipRegions: ["94", "95"],
    tiers: [[8, 6_400], [15, 5_800]],
    cutoffDays: 5,
    seededBuyers: 6,
    slug: "ridgeline-5lb",
    codePrefix: "RIDGE",
  },
];

export async function seed(db: Db, opts: { now?: Date } = {}) {
  const now = opts.now ?? new Date();
  await resetDb(db);

  const [demo] = await db.insert(users).values({ email: "demo@stanford.edu", name: "Demo User", zip: "94305", verifiedAt: now }).returning();
  const apiKey = await createApiKey(db, demo!.id, "dev stdio");
  await db.insert(mandates).values({ userId: demo!.id, autoJoin: false, categories: [], minSavingsPct: 0 });

  const [merchant] = await db.insert(merchants).values({ name: "Demo Merchants LLC", email: "merchant@example.com", verified: true }).returning();

  const buyerCount = Math.max(...OFFER_SEEDS.map((o) => o.seededBuyers));
  const buyers = await db
    .insert(users)
    .values(Array.from({ length: buyerCount }, (_, i) => ({ email: `buyer${i + 1}@stanford.edu`, zip: "94305", verifiedAt: now })))
    .returning();

  const created: { slug: string; poolId: string }[] = [];
  for (const o of OFFER_SEEDS) {
    const [offer] = await db
      .insert(offers)
      .values({ merchantId: merchant!.id, title: o.title, description: o.description, category: o.category, listPriceCents: o.listPriceCents, shipRegions: o.shipRegions, mode: "code", productUrl: `https://example.com/${o.slug}` })
      .returning();
    await db.insert(tiers).values(o.tiers.map(([minBuyers, priceCents]) => ({ offerId: offer!.id, minBuyers, priceCents })));
    const [pool] = await db
      .insert(pools)
      .values({ offerId: offer!.id, mode: "code", title: o.title, category: o.category, minBuyers: o.tiers[0]![0], cutoffAt: new Date(now.getTime() + o.cutoffDays * DAY), shareSlug: o.slug })
      .returning();
    await db.insert(codes).values(Array.from({ length: 30 }, (_, i) => ({ offerId: offer!.id, code: `${o.codePrefix}-${String(1000 + i)}` })));

    const view = (await loadPoolView(db, pool!.id))!;
    for (const b of buyers.slice(0, o.seededBuyers)) {
      const { record, hash } = buildApproval(view, { qty: 1 });
      await db.insert(memberships).values({ poolId: pool!.id, userId: b.id, qty: 1, maxPriceCents: record.max_price_cents, approvalJson: record, approvalHash: hash, joinedVia: "web" });
    }
    created.push({ slug: o.slug, poolId: pool!.id });
  }
  return { demoUserId: demo!.id, apiKey, pools: created };
}

export function writeEnvKey(key: string) {
  const path = join(REPO_ROOT, ".env");
  let text = "";
  try {
    text = readFileSync(path, "utf8");
  } catch {}
  text = /^POOLED_API_KEY=.*$/m.test(text) ? text.replace(/^POOLED_API_KEY=.*$/m, `POOLED_API_KEY=${key}`) : `${text.trimEnd()}\nPOOLED_API_KEY=${key}\n`;
  writeFileSync(path, text);
}

import { isMain } from "@pooled/db";
if (isMain(import.meta.url)) {
  loadEnv();
  const url = process.env.DATABASE_URL ?? "";
  if (!/@?(localhost|127\.0\.0\.1)[:/]/.test(url) && !process.argv.includes("--force")) {
    console.error(`Refusing to wipe non-local database ${url.replace(/:\/\/[^@]*@/, "://***@")}. Pass --force if you mean it.`);
    process.exit(1);
  }
  const { db, close } = createDb();
  const r = await seed(db);
  writeEnvKey(r.apiKey);
  console.log(`Seeded ${r.pools.length} pools: ${r.pools.map((p) => p.slug).join(", ")}`);
  console.log(`Demo user demo@stanford.edu — API key written to .env as POOLED_API_KEY:\n  ${r.apiKey}`);
  await close();
}
