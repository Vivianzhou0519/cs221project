import { describe, expect, it } from "vitest";
import { isMatchable, normalizeRequest, StubLlm } from "@pooled/core";
import { FakeLlm } from "./helpers";

const input = { text: "I need a standing desk under $400, can wait 2 weeks", today: "2026-11-20", userZip: "94305" };

describe("normalizeRequest", () => {
  it("passes through a good LLM result", async () => {
    const r = await normalizeRequest(new FakeLlm(), input);
    expect(r).toMatchObject({ category: "home.furniture.desk", max_price_cents: 40_000, questions: [], normalizer: "fake" });
    expect(isMatchable(r)).toBe(true);
  });
  it("drops a category outside the taxonomy and asks a question", async () => {
    const r = await normalizeRequest(new FakeLlm({ category: "home.furniture.throne" }), input);
    expect(r.category).toBeNull();
    expect(r.questions.length).toBeGreaterThan(0);
    expect(isMatchable(r)).toBe(false);
  });
  it("low confidence always comes back with questions", async () => {
    const r = await normalizeRequest(new FakeLlm({ confidence: 0.4, questions: [] }), input);
    expect(r.questions.length).toBe(1);
    expect(isMatchable(r)).toBe(false);
  });
  it("declines banned categories without calling the LLM", async () => {
    const llm = new FakeLlm();
    const r = await normalizeRequest(llm, { ...input, text: "group buy on vape cartridges" });
    expect(r.declined_reason).toMatch(/vape/);
    expect(llm.calls.normalize).toBe(0);
  });
  it("agent hints override the model; zip falls back to the user's", async () => {
    const r = await normalizeRequest(new FakeLlm({ qty: 3, deadline: "2026-12-30" }), { ...input, hints: { qty: 2, deadline: "2026-12-01" } });
    expect(r.qty).toBe(2);
    expect(r.deadline).toBe("2026-12-01");
    expect(r.location_zip).toBe("94305");
  });
  it("ignores a malformed deadline and non-positive price", async () => {
    const r = await normalizeRequest(new FakeLlm({ deadline: "next tuesday", max_price_cents: 0 }), input);
    expect(r.deadline).toBeNull();
    expect(r.max_price_cents).toBeNull();
  });
  it("stub normalizer handles the acceptance phrase", async () => {
    const r = await normalizeRequest(new StubLlm(), input);
    expect(r).toMatchObject({ category: "home.furniture.desk", max_price_cents: 40_000, deadline: "2026-12-04", normalizer: "stub" });
  });
});
