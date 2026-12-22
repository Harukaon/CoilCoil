import assert from "node:assert/strict";
import test from "node:test";
import { estimateUsageCost } from "../src/main/usage-pricing.ts";

const usage = { provider: "Claude Code · Session logs", model: "claude-sonnet-4-5", inputTokens: 1_000_000,
  outputTokens: 100_000, cacheReadTokens: 200_000, cacheWriteTokens: 100_000 };
test("catalog estimates keep cached and uncached tokens separate and normalize model aliases", () => {
  assert.equal(estimateUsageCost(usage), 3 + 1.5 + .06 + .375);
  assert.equal(estimateUsageCost({ ...usage, model: "anthropic/claude-sonnet-4-5-20250929" }), estimateUsageCost(usage));
  assert.equal(estimateUsageCost({ ...usage, cacheWrite1hTokens: 100_000 }), 5.16);
});
test("unrecognized models and malformed counts remain unpriced", () => {
  assert.equal(estimateUsageCost({ ...usage, model: "claude-unknown-custom-model" }), undefined);
  for (const inputTokens of [-1, .5, Infinity, Number.MAX_SAFE_INTEGER + 1]) assert.equal(estimateUsageCost({ ...usage, inputTokens }), undefined);
});
test("Codex GPT-6.3 Astra uses the long-context rate only above 272K total input tokens", () => {
  const astra = { provider: "openai-codex", model: "gpt-6.3-astra", inputTokens: 250_000,
    outputTokens: 1_000, cacheReadTokens: 20_000, cacheWriteTokens: 2_000 };
  assert.equal(estimateUsageCost(astra), (8 * 250_000 + 40 * 1_000 + .4 * 20_000 + 10 * 2_000) / 1_000_000);
  assert.equal(estimateUsageCost({ ...astra, cacheReadTokens: 20_001 }),
    (16 * 250_000 + 60 * 1_000 + .8 * 20_001 + 20 * 2_000) / 1_000_000);
});
test("catalog pricing tiers are selected using the whole input including cache", () => {
  const small = { ...usage, model: "claude-haiku-5-5", inputTokens: 100, outputTokens: 1_000, cacheReadTokens: 0, cacheWriteTokens: 0 };
  assert.equal(estimateUsageCost(small), .00051);
  const large = { ...small, cacheReadTokens: 120_000 };
  assert.equal(estimateUsageCost(large), (.5 * 100 + 2.5 * 1000 + .05 * 120_000) / 1_000_000);
});
