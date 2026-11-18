/**
 * Eval runner (SPEC §4.5).
 *   npm run eval            # real model (needs ANTHROPIC_API_KEY)
 *   npm run eval -- --stub  # keyword stub baseline, offline
 * Targets: normalize category accuracy ≥ 90%, match accuracy ≥ 85%.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadEnv, REPO_ROOT } from "@pooled/db";
import { AnthropicLlm, isMatchable, MIN_FIT, normalizeRequest, StubLlm, type Llm, type PoolView } from "@pooled/core";

loadEnv();
const stub = process.argv.includes("--stub");
if (!stub && !process.env.ANTHROPIC_API_KEY && !process.env.OPENROUTER_API_KEY) {
  console.error("No ANTHROPIC_API_KEY or OPENROUTER_API_KEY. Add one to .env, or run `npm run eval -- --stub` for the offline baseline.");
  process.exit(1);
}
const llm: Llm = stub ? new StubLlm() : new AnthropicLlm();
const TODAY = "2026-11-20";
const dir = join(REPO_ROOT, "evals");
const readJsonl = (f: string) => readFileSync(join(dir, f), "utf8").trim().split("\n").map((l) => JSON.parse(l));

async function pMap<T, R>(items: T[], n: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k]!); } }));
  return out;
}

// ---- normalize ----
const nCases = readJsonl("normalize.jsonl") as { text: string; expected: { category: string; max_price_cents?: number } }[];
const nResults = await pMap(nCases, 4, async (c) => {
  const r = await normalizeRequest(llm, { text: c.text, today: TODAY, userZip: "94305" });
  const got = r.declined_reason ? "__declined__" : isMatchable(r) ? r.category : "__needs_info__";
  const priceOk = c.expected.max_price_cents == null || r.max_price_cents === c.expected.max_price_cents;
  return { text: c.text, expected: c.expected, got, gotPrice: r.max_price_cents, ok: got === c.expected.category, priceOk };
});
const nAcc = nResults.filter((r) => r.ok).length / nResults.length;
const priced = nResults.filter((r) => r.expected.max_price_cents != null);
const pAcc = priced.filter((r) => r.priceOk).length / priced.length;

// ---- match ----
type Cand = { id: string; title: string; description: string; category: string; list_price_cents: number; tiers: [number, number][] };
const mCases = readJsonl("match.jsonl") as { request: string; candidates: Cand[]; expected: string }[];
const toView = (c: Cand): PoolView => ({
  id: c.id, title: c.title, description: c.description || null, mode: "code", category: c.category, location: null, status: "open",
  minBuyers: c.tiers[0]![0], maxBuyers: null, cutoffAt: new Date("2026-12-01T00:00:00Z"), termsVersion: 1, finalPriceCents: null, shareSlug: c.id,
  offerId: null, listPriceCents: c.list_price_cents, shipRegions: ["US"], productUrl: null, imageUrl: null,
  tiers: c.tiers.map(([minBuyers, priceCents]) => ({ minBuyers, priceCents })), buyers: 0,
});
const mResults = await pMap(mCases, 4, async (c) => {
  const req = await normalizeRequest(llm, { text: c.request, today: TODAY, userZip: "94305" });
  const scores = await llm.score(req, c.candidates.map(toView));
  const best = scores.filter((s) => s.fit >= MIN_FIT).sort((a, b) => b.fit - a.fit)[0];
  const got = best?.pool_id ?? "none";
  return { request: c.request, expected: c.expected, got, ok: got === c.expected, scores };
});
const mAcc = mResults.filter((r) => r.ok).length / mResults.length;

const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
console.log(`\nmodel: ${llm.name}`);
console.log(`normalize category accuracy: ${pct(nAcc)} (${nResults.filter((r) => r.ok).length}/${nResults.length})  target ≥ 90%  ${nAcc >= 0.9 ? "PASS" : "FAIL"}`);
console.log(`normalize price accuracy:    ${pct(pAcc)} (${priced.filter((r) => r.priceOk).length}/${priced.length} cases with a stated budget)`);
console.log(`match accuracy:              ${pct(mAcc)} (${mResults.filter((r) => r.ok).length}/${mResults.length})  target ≥ 85%  ${mAcc >= 0.85 ? "PASS" : "FAIL"}`);
const misses = [...nResults.filter((r) => !r.ok).map((r) => `  normalize: "${r.text}" → ${r.got} (want ${r.expected.category})`), ...mResults.filter((r) => !r.ok).map((r) => `  match: "${r.request}" → ${r.got} (want ${r.expected})`)];
if (misses.length) console.log(`\nmisses:\n${misses.join("\n")}`);

mkdirSync(join(dir, "results"), { recursive: true });
const out = join(dir, "results", `${new Date().toISOString().replace(/[:.]/g, "-")}-${llm.name.replace(/[^a-z0-9.-]/gi, "_")}.json`);
writeFileSync(out, JSON.stringify({ model: llm.name, normalize: { accuracy: nAcc, priceAccuracy: pAcc, results: nResults }, match: { accuracy: mAcc, results: mResults } }, null, 2));
console.log(`\nfull results: ${out}`);
