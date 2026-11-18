/**
 * Cron job (SPEC §3): close every pool whose cutoff has passed. Safe to run repeatedly.
 *   npm run close                    # close due pools
 *   npm run close -- --force <slug>  # dev: move a pool's cutoff to now, then close
 */
import { eq } from "drizzle-orm";
import { createDb, isMain, loadEnv, pools } from "@pooled/db";
import { closeDuePools, formatCents } from "@pooled/core";

if (isMain(import.meta.url)) {
  loadEnv();
  const { db, close } = createDb();
  const i = process.argv.indexOf("--force");
  if (i > 0) {
    const slug = process.argv[i + 1];
    if (!slug) throw new Error("--force needs a pool share slug");
    const updated = await db.update(pools).set({ cutoffAt: new Date() }).where(eq(pools.shareSlug, slug)).returning({ id: pools.id, status: pools.status });
    if (!updated.length) throw new Error(`no pool with slug ${slug}`);
    console.log(`cutoff for ${slug} moved to now (status ${updated[0]!.status})`);
  }
  const results = await closeDuePools(db);
  if (!results.length) console.log("No pools due.");
  for (const r of results)
    console.log(`${r.outcome.padEnd(17)} ${r.title} — ${r.buyers} buyers${r.finalPriceCents != null ? `, final ${formatCents(r.finalPriceCents)}` : ""}, codes assigned: ${r.codesAssigned}`);
  await close();
}
