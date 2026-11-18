import type { Llm, NormalizeInput } from "./llm";
import { LlmRefusedError } from "./llm";
import { containsBannedTerm, isLeaf } from "./taxonomy";
import type { NormalizedRequest } from "./types";

export const MIN_CONFIDENCE = 0.6;

function coerceAttr(v: string): string | number | boolean {
  if (v === "true") return true;
  if (v === "false") return false;
  return v;
}

function declined(reason: string, normalizer: string): NormalizedRequest {
  return {
    category: null,
    item: null,
    attributes: {},
    max_price_cents: null,
    qty: 1,
    deadline: null,
    location_zip: null,
    flexibility: null,
    confidence: 1,
    questions: [],
    declined_reason: reason,
    normalizer,
  };
}

/**
 * Free text → validated NormalizedRequest (SPEC §4.1). Code-side guarantees, whatever the LLM says:
 * category is a real taxonomy leaf or null; banned categories are declined; low confidence or a
 * missing category/item always comes back with at least one question.
 */
export async function normalizeRequest(llm: Llm, input: NormalizeInput): Promise<NormalizedRequest> {
  const banned = containsBannedTerm(input.text);
  if (banned) return declined(`Pooled doesn't run pools for this kind of item (${banned}).`, "policy");

  let out;
  try {
    out = await llm.normalize(input);
  } catch (e) {
    if (e instanceof LlmRefusedError) return declined("Pooled can't help with this request.", llm.name);
    throw e;
  }

  const questions = [...out.questions];
  let category = out.category;
  if (category && !isLeaf(category)) {
    category = null;
  }
  const item = out.item?.trim() || null;
  const confidence = Math.max(0, Math.min(1, out.confidence));
  if ((!category || !item || confidence < MIN_CONFIDENCE) && questions.length === 0)
    questions.push("What exactly are you looking to buy? (a product type, plus any must-haves)");

  const deadline = out.deadline && /^\d{4}-\d{2}-\d{2}$/.test(out.deadline) ? out.deadline : null;
  const zip = (out.location_zip ?? input.hints?.zip ?? input.userZip)?.match(/^\d{5}$/)?.[0] ?? null;

  return {
    category,
    item,
    attributes: Object.fromEntries(out.attributes.map((a) => [a.key, coerceAttr(a.value)])),
    max_price_cents: out.max_price_cents != null && out.max_price_cents > 0 ? out.max_price_cents : null,
    qty: input.hints?.qty ?? (out.qty > 0 ? out.qty : 1),
    deadline: input.hints?.deadline ?? deadline,
    location_zip: zip,
    flexibility: out.flexibility,
    confidence,
    questions: category && item && confidence >= MIN_CONFIDENCE ? [] : questions.slice(0, 2),
    declined_reason: null,
    normalizer: llm.name,
  };
}

/** True when the request is complete enough to match against pools. */
export function isMatchable(req: NormalizedRequest): boolean {
  return !req.declined_reason && !!req.category && !!req.item && req.confidence >= MIN_CONFIDENCE;
}
