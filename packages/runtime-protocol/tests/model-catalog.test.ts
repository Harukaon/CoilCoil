import assert from "node:assert/strict";
import test from "node:test";
import {
  buildCatalogIndexFromSources,
  lookupModelMetaInIndex,
  normalizeModelDisplayName,
  thinkingLevelsFromReasoningOptions,
} from "../src/model-catalog.ts";

test("OpenRouter 元数据填充上下文、输出上限和图片能力", () => {
  const index = buildCatalogIndexFromSources(undefined, undefined, [
    {
      id: "openai/gpt-4o",
      name: "OpenAI: GPT-4o",
      context_length: 128000,
      architecture: { input_modalities: ["text", "image"] },
      top_provider: { max_completion_tokens: 16384 },
      supported_parameters: ["temperature"],
    },
  ]);
  const meta = lookupModelMetaInIndex(index, "openai/gpt-4o");
  assert.equal(meta.name, "OpenAI: GPT-4o");
  assert.equal(meta.contextWindow, 128000);
  assert.equal(meta.maxTokens, 16384);
  assert.deepEqual(meta.input, ["text", "image"]);
  assert.deepEqual(meta.sources, ["OpenRouter"]);
});

test("模型显示名优先匹配完整 ID，别名仍能补齐缺失参数", () => {
  const index = buildCatalogIndexFromSources({
    kilo: { models: {
      "openai/gpt-6.2-sol": { name: "OpenAI: GPT-6.2 Sol (new)", limit: { output: 128000 } },
      "openai/gpt-6.2-astra": { name: "OpenAI: GPT-6.2 Astra ($$$$)" },
    } },
    openai: { models: {
      "gpt-6.2-sol": { name: "GPT-6.2 Sol" },
      "gpt-6.2-astra": { name: "GPT-6.2 Astra" },
    } },
  });
  const sol = lookupModelMetaInIndex(index, "GPT-6.2-sol");
  assert.equal(sol.name, "GPT-6.2 Sol");
  assert.equal(sol.maxTokens, 128000);
  assert.equal(lookupModelMetaInIndex(index, "gpt-6.2-astra").name, "GPT-6.2 Astra");
  assert.equal(lookupModelMetaInIndex(index, "openai/gpt-6.2-sol").name, "OpenAI: GPT-6.2 Sol (new)");
});

test("旧显示名修正仅匹配误导入的 GPT-6.2 名称", () => {
  assert.equal(normalizeModelDisplayName("gpt-6.2-sol", "OpenAI: GPT-6.2 Sol (new)"), "GPT-6.2 Sol");
  assert.equal(normalizeModelDisplayName("gpt-6.2-astra", "OpenAI: GPT-6.2 Astra ($$$$)"), "GPT-6.2 Astra");
  assert.equal(normalizeModelDisplayName("gpt-6.2-astra", "我的 Astra ($$$$)"), "我的 Astra ($$$$)");
  assert.equal(normalizeModelDisplayName("openai/gpt-6.2-sol", "OpenAI: GPT-6.2 Sol (new)"), "OpenAI: GPT-6.2 Sol (new)");
  assert.equal(normalizeModelDisplayName("gpt-6.2-sol", undefined), undefined);
});

test("models.dev 的 effort 词汇仍映射成 Pi Thinking 级别", () => {
  assert.deepEqual(
    thinkingLevelsFromReasoningOptions([{ type: "effort", values: ["none", "low", "high"] }]),
    ["off", "low", "high"],
  );
});
