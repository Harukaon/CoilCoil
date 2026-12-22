import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import modelTasks from "../extensions/model-tasks.ts";

test("model tasks forward the session and image input, render outputs, and record usage", async () => {
  const tools: Array<Parameters<ExtensionAPI["registerTool"]>[0]> = [];
  const usageRows: Array<Parameters<ExtensionAPI["appendUsage"]>[0]> = [];
  modelTasks({
    registerTool: (tool: typeof tools[number]) => tools.push(tool),
    appendUsage: (usage: typeof usageRows[number]) => usageRows.push(usage),
  } as unknown as ExtensionAPI);
  assert.equal(tools[0]?.name, "model_tasks");
  const image = { type: "image", mimeType: "image/png", data: "aW1hZ2U=" };
  const options = { signal: undefined, sessionId: "test-session" };
  const usage = { input: 3, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 8,
    cost: { input: 0.1, output: 0.1, cacheRead: 0, cacheWrite: 0, total: 0.2 } };
  const model = { provider: "probe", id: "task-model", input: ["text", "image"] };
  const ctx = {
    sessionManager: {
      getSessionId: () => options.sessionId,
      getBranch: () => [{ type: "message", message: { role: "user", content: [image] } }],
    },
    modelRegistry: {
      getModelOfType: () => model,
      async generateImages(_model: unknown, context: unknown, requestOptions: unknown) {
        assert.deepEqual(context, { input: [{ type: "text", text: "draw a circle" }, image] });
        assert.deepEqual(requestOptions, { ...options, aspectRatio: "1:1", size: "1K" });
        return { stopReason: "stop", provider: model.provider, model: model.id, output: [image], usage };
      },
      async classify(_model: unknown, context: unknown, requestOptions: unknown) {
        assert.deepEqual(context, { state: { topic: "geometry" }, questions, images: [image] });
        assert.deepEqual(requestOptions, options);
        return { stopReason: "stop", provider: model.provider, model: model.id, responseId: "response-1", answers: { round: { type: "bool", probability: 0.99 } }, usage };
      },
    },
  } as unknown as Parameters<typeof tools[number]["execute"]>[4];
  const base = { provider: model.provider, model: model.id, usePromptImages: true };
  const imageResult = await tools[0].execute("tool-1", { ...base, action: "generate_images", prompt: "draw a circle", size: "1K", aspectRatio: "1:1" }, undefined, undefined, ctx);
  assert.deepEqual(imageResult.details, { generatedImages: [image] });
  const questions = { round: { type: "bool", instructions: "Is the object round?", criteria: { true: "round", false: "not round" } } };
  const decision = await tools[0].execute("tool-2", { ...base, action: "classify", state: { topic: "geometry" }, questions }, undefined, undefined, ctx);
  const answer = decision.content[0];
  assert(answer?.type === "text");
  assert.deepEqual(JSON.parse(answer.text), { answers: { round: { type: "bool", probability: 0.99 } }, responseId: "response-1" });
  assert.deepEqual(usageRows.map(({ kind }) => kind), ["image_generation", "classification"]);
});
