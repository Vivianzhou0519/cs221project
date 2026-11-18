import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { z } from "zod";
import { formatCents, tierProgress } from "./pricing";
import { TAXONOMY, taxonomyForPrompt } from "./taxonomy";
import type { NormalizedRequest, PoolView } from "./types";

export const LLM_MODEL = "claude-haiku-5-5";
export const OPENROUTER_MODEL = "anthropic/claude-haiku-5.5";

export interface LlmConfig {
  provider: "anthropic" | "openrouter";
  model: string;
  clientOptions: ConstructorParameters<typeof Anthropic>[0];
}

/**
 * Which backend to call. ANTHROPIC_API_KEY wins; otherwise OPENROUTER_API_KEY goes through
 * OpenRouter's Anthropic-compatible endpoint (same SDK, same request shape). LLM_MODEL overrides.
 */
export function llmConfigFromEnv(env = process.env): LlmConfig | null {
  if (env.ANTHROPIC_API_KEY)
    return { provider: "anthropic", model: env.LLM_MODEL ?? LLM_MODEL, clientOptions: { apiKey: env.ANTHROPIC_API_KEY } };
  if (env.OPENROUTER_API_KEY)
    return {
      provider: "openrouter",
      model: env.LLM_MODEL ?? OPENROUTER_MODEL,
      clientOptions: { baseURL: "https://openrouter.ai/api", apiKey: null, authToken: env.OPENROUTER_API_KEY },
    };
  return null;
}

// ---------- schemas (what the model must return) ----------
// Structured outputs: every field required, "unknown" expressed as null.

export const LlmNormalizeSchema = z.object({
  category: z.string().nullable().describe("A leaf id from the taxonomy, or null if none fits"),
  item: z.string().nullable().describe("Short generic name of the thing, e.g. 'standing desk'"),
  attributes: z
    .array(z.object({ key: z.string(), value: z.string() }))
    .describe("Concrete requirements, e.g. width_in: '>=48', electric: 'true'"),
  max_price_cents: z.number().int().nullable().describe("Per-unit budget in cents, null if not stated"),
  qty: z.number().int().describe("Units wanted, default 1"),
  deadline: z.string().nullable().describe("YYYY-MM-DD latest date they need it, null if not stated"),
  location_zip: z.string().nullable(),
  flexibility: z.string().nullable().describe("How flexible they are on timing/brand, in their words"),
  confidence: z.number().describe("0-1: how sure you are about category and item"),
  questions: z.array(z.string()).describe("Short questions to ask the user if something essential is missing"),
});
export type LlmNormalizeOutput = z.infer<typeof LlmNormalizeSchema>;

export const LlmScoreSchema = z.object({
  scores: z.array(
    z.object({
      pool_id: z.string(),
      fit: z.number().describe("0-1: how well this pool satisfies the request"),
      reason: z.string().describe("One line, plain language, why it fits or doesn't"),
      variant: z
        .array(z.object({ key: z.string(), value: z.string() }))
        .describe("Variant the user needs from this pool (size, color...), empty if none"),
    }),
  ),
});
export interface MatchScore {
  pool_id: string;
  fit: number;
  reason: string;
  variant: Record<string, string> | null;
}

export interface NormalizeInput {
  text: string;
  today: string; // YYYY-MM-DD
  userZip: string | null;
  hints?: { qty?: number; deadline?: string; zip?: string };
}

export interface Llm {
  readonly name: string;
  normalize(input: NormalizeInput): Promise<LlmNormalizeOutput>;
  score(req: NormalizedRequest, candidates: PoolView[]): Promise<MatchScore[]>;
}

export class LlmRefusedError extends Error {}

// ---------- Anthropic implementation ----------

const NORMALIZE_SYSTEM = `You turn a shopper's free-text purchase request into a structured record for a group-buying service.

Rules:
- category must be exactly one leaf id from the taxonomy below, or null if nothing fits.
- Only record what the user said or clearly implied. Unknown → null. Never invent a budget.
- Prices are per unit, in integer cents ("under $400" → 40000, "$1.2k" → 120000).
- Relative deadlines are computed from today's date ("can wait 2 weeks" → today + 14 days; also put their words in flexibility).
- qty defaults to 1.
- If category or item is unclear, set confidence below 0.6 and add at most 2 short questions. Don't ask about optional details.

Taxonomy (id — label):
${taxonomyForPrompt()}`;

const SCORE_SYSTEM = `You judge whether open group-buying pools satisfy a shopper's request.
For each candidate pool give fit 0-1:
- 0.9-1: same kind of item and meets every stated requirement
- 0.6-0.8: right item, minor mismatch or unknown requirement
- below 0.5: different item or violates a stated requirement (price, size, feature)
Reason: one plain line the shopper would understand. Never invent facts about a pool.
Return a score for every candidate, using its pool_id exactly.`;

function describePool(p: PoolView): string {
  const prog = tierProgress(p.tiers, p.buyers);
  return [
    `pool_id: ${p.id}`,
    `title: ${p.title}`,
    p.description ? `description: ${p.description}` : null,
    `category: ${p.category}`,
    p.listPriceCents ? `list price: ${formatCents(p.listPriceCents)}` : null,
    `group price if they join: ${formatCents(prog.priceIfYouJoinCents)} (at most ${formatCents(prog.worstCasePriceCents)})`,
    `cutoff: ${p.cutoffAt.toISOString().slice(0, 10)}`,
  ]
    .filter(Boolean)
    .join("\n");
}

export class AnthropicLlm implements Llm {
  readonly name: string;
  private client: Anthropic;
  private model: string;

  constructor(config: LlmConfig | null = llmConfigFromEnv()) {
    if (!config) throw new Error("Set ANTHROPIC_API_KEY or OPENROUTER_API_KEY");
    this.model = config.model;
    this.name = config.model;
    this.client = new Anthropic(config.clientOptions);
  }

  async normalize(input: NormalizeInput): Promise<LlmNormalizeOutput> {
    const hints = input.hints ? `\nStructured hints from the agent: ${JSON.stringify(input.hints)}` : "";
    const res = await this.client.messages.parse({
      model: this.model,
      max_tokens: 4000,
      system: [{ type: "text", text: NORMALIZE_SYSTEM, cache_control: { type: "ephemeral" } }],
      output_config: { effort: "low", format: zodOutputFormat(LlmNormalizeSchema) },
      messages: [
        {
          role: "user",
          content: `Today: ${input.today}\nUser's zip: ${input.userZip ?? "unknown"}${hints}\n\nRequest: ${input.text}`,
        },
      ],
    });
    if (res.stop_reason === "refusal") throw new LlmRefusedError("normalizer declined the request");
    if (!res.parsed_output) throw new Error(`normalizer returned no parseable output (stop_reason=${res.stop_reason})`);
    return res.parsed_output;
  }

  async score(req: NormalizedRequest, candidates: PoolView[]): Promise<MatchScore[]> {
    if (candidates.length === 0) return [];
    const res = await this.client.messages.parse({
      model: this.model,
      max_tokens: 4000,
      system: [{ type: "text", text: SCORE_SYSTEM, cache_control: { type: "ephemeral" } }],
      output_config: { effort: "low", format: zodOutputFormat(LlmScoreSchema) },
      messages: [
        {
          role: "user",
          content:
            `Request:\n${JSON.stringify({ item: req.item, category: req.category, attributes: req.attributes, max_price_cents: req.max_price_cents, deadline: req.deadline, qty: req.qty })}\n\n` +
            `Candidates:\n${candidates.map(describePool).join("\n---\n")}`,
        },
      ],
    });
    if (res.stop_reason === "refusal") throw new LlmRefusedError("scorer declined the request");
    if (!res.parsed_output) throw new Error(`scorer returned no parseable output (stop_reason=${res.stop_reason})`);
    const ids = new Set(candidates.map((c) => c.id));
    return res.parsed_output.scores
      .filter((s) => ids.has(s.pool_id))
      .map((s) => ({
        pool_id: s.pool_id,
        fit: Math.max(0, Math.min(1, s.fit)),
        reason: s.reason,
        variant: s.variant.length ? Object.fromEntries(s.variant.map((v) => [v.key, v.value])) : null,
      }));
  }
}

// ---------- offline stub (no API key) ----------

const DAY_MS = 86_400_000;

/**
 * Keyword-based fallback so the loop can be demoed without an API key. Every result it
 * produces is labelled `normalizer: "stub"`. Not for real users.
 */
export class StubLlm implements Llm {
  readonly name = "stub";

  async normalize(input: NormalizeInput): Promise<LlmNormalizeOutput> {
    const text = input.text.toLowerCase();
    let best: { id: string; kw: string } | null = null;
    for (const c of TAXONOMY)
      for (const kw of c.keywords)
        if (new RegExp(`\\b${kw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`).test(text) && (!best || kw.length > best.kw.length))
          best = { id: c.id, kw };

    const price = text.match(/(?:under|below|less than|max(?:imum)?|up to|budget(?: of| is)?|<)\s*\$?\s*(\d[\d,]*(?:\.\d+)?)\s*(k)?/);
    const anyDollar = text.match(/\$\s*(\d[\d,]*(?:\.\d+)?)\s*(k)?/);
    const m = price ?? anyDollar;
    const maxPrice = m ? Math.round(parseFloat(m[1]!.replace(/,/g, "")) * (m[2] ? 1000 : 1) * 100) : null;

    const wait = text.match(/(\d+|a|one|two|three|four)\s*(day|week|month)s?/);
    const words: Record<string, number> = { a: 1, one: 1, two: 2, three: 3, four: 4 };
    let deadline: string | null = input.hints?.deadline ?? null;
    if (!deadline && wait) {
      const n = words[wait[1]!] ?? parseInt(wait[1]!, 10);
      const days = n * (wait[2] === "week" ? 7 : wait[2] === "month" ? 30 : 1);
      deadline = new Date(Date.parse(input.today) + days * DAY_MS).toISOString().slice(0, 10);
    }
    const zip = input.hints?.zip ?? text.match(/\b(\d{5})\b/)?.[1] ?? null;
    const qty = input.hints?.qty ?? parseInt(text.match(/\b(\d+)\s*(?:x\b|units|pack|of them)/)?.[1] ?? "1", 10);

    return {
      category: best?.id ?? null,
      item: best?.kw ?? null,
      attributes: [],
      max_price_cents: maxPrice,
      qty,
      deadline,
      location_zip: zip,
      flexibility: wait ? wait[0] : null,
      confidence: best ? 0.7 : 0.3,
      questions: best ? [] : ["What exactly are you looking to buy?"],
    };
  }

  async score(req: NormalizedRequest, candidates: PoolView[]): Promise<MatchScore[]> {
    return candidates.map((p) => ({
      pool_id: p.id,
      fit: p.category === req.category ? 0.8 : 0.3,
      reason: p.category === req.category ? "Same category as your request (keyword stub scorer)." : "Different kind of item.",
      variant: null,
    }));
  }
}

/** Real model when ANTHROPIC_API_KEY is set; otherwise the labelled stub. */
export function createLlm(): Llm {
  const config = llmConfigFromEnv();
  if (config) {
    console.error(`[pooled] LLM: ${config.model} via ${config.provider}`);
    return new AnthropicLlm(config);
  }
  console.error("[pooled] no ANTHROPIC_API_KEY or OPENROUTER_API_KEY — using keyword stub normalizer/scorer");
  return new StubLlm();
}

