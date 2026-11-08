import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AssistantMessageEventStream, type AssistantMessage, type Model, type Api } from "@earendil-works/pi-ai";
import { SessionManager, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { createStreamRequest } from "../extensions/compaction/request.ts";
import compactionExtension from "../extensions/compaction.ts";
import responseMetricsExtension from "../extensions/response-metrics.ts";

const model = anthropicProvider().getModels().find((item) => item.id === "claude-sonnet-5-5")! as Model<Api>;
const usage = { input: 100, output: 20, cacheRead: 40, cacheWrite: 10, totalTokens: 170,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.01 } };
const message = (patch: Partial<AssistantMessage> = {}): AssistantMessage => ({ role: "assistant", api: model.api, provider: model.provider,
  model: model.id, content: [{ type: "text", text: "PRIVATE_SUMMARY_CONTENT" }], usage: structuredClone(usage), stopReason: "stop", timestamp: Date.now(), ...patch });
const stream = (response: AssistantMessage): AssistantMessageEventStream => { const result = new AssistantMessageEventStream(); result.end(response); return result; };
async function fixture(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), "coil-background-usage-")), path = join(root, "usage-ledger.jsonl");
  const previous = process.env.COILCOIL_USAGE_LEDGER_FILE; process.env.COILCOIL_USAGE_LEDGER_FILE = path;
  t.after(async () => { if (previous === undefined) delete process.env.COILCOIL_USAGE_LEDGER_FILE; else process.env.COILCOIL_USAGE_LEDGER_FILE = previous; await rm(root, { recursive: true, force: true }); });
  return { path, rows: async () => (await readFile(path, "utf8")).trim().split("\n").map((line) => JSON.parse(line)) };
}

test("summary responses remain durably accounted when a later chunk fails or cancellation follows its response", async (t) => {
  const f = await fixture(t), requestIds: string[] = [];
  let calls = 0;
  const request = createStreamRequest({ model, auth: {}, attempts: 1, accounting: { sessionId: "session", project: "/work", requestIds },
    stream: () => stream(message(++calls === 2 ? { stopReason: "error", errorMessage: "401 invalid credentials" } : {})) });
  await request({ system: "private system", prompt: "private history", maxTokens: 1000, label: "first" });
  await assert.rejects(request({ system: "private", prompt: "private", maxTokens: 1000, label: "second" }), /invalid credentials/);
  const abort = new AbortController();
  const cancelled = createStreamRequest({ model, auth: {}, attempts: 1, signal: abort.signal,
    accounting: { sessionId: "session", project: "/work", requestIds }, stream: () => { queueMicrotask(() => abort.abort()); return stream(message()); } });
  await assert.rejects(cancelled({ system: "private", prompt: "private", maxTokens: 1000, label: "cancelled" }), /取消/);
  const rows = await f.rows();
  assert.equal(rows.length, 3); assert.equal(new Set(requestIds).size, 3);
  assert.equal(rows.reduce((sum, row) => sum + row.totalTokens, 0), 510);
  assert.equal((await readFile(f.path, "utf8")).includes("PRIVATE_SUMMARY_CONTENT"), false);
});

test("successful compaction carries component IDs so its aggregate is never billed again", async (t) => {
  const f = await fixture(t), handlers = new Map<string, (event: any, ctx: any) => any>();
  const api = { on: (name: string, handler: (event: any, ctx: any) => any) => { handlers.set(name, handler); },
    events: { on() { return () => {}; }, emit() {} }, getActiveTools: () => [], getAllTools: () => [] } as unknown as ExtensionAPI;
  compactionExtension(api);
  const manager = SessionManager.inMemory("/work");
  manager.appendMessage({ role: "user", content: "private", timestamp: Date.now() });
  const ctx = { cwd: "/work", model, sessionManager: manager, getSystemPrompt: () => "system", modelRegistry: {
    find: () => undefined, getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "test-key" }), streamSimple: () => stream(message()),
  } };
  const result = await handlers.get("session_before_compact")!({ reason: "manual", customInstructions: "summarize", signal: new AbortController().signal,
    branchEntries: manager.getBranch(), preparation: { messagesToSummarize: [{ role: "user", content: "private", timestamp: Date.now() }],
      turnPrefixMessages: [], firstKeptEntryId: manager.getBranch()[0]!.id, tokensBefore: 100_000,
      fileOps: { read: new Set(), edited: new Set(), written: new Set() }, settings: { reserveTokens: 16_384 } } }, ctx);
  assert.equal(result.compaction.details.componentUsageIds.length, 1);
  assert.equal(result.compaction.details.componentUsageIds[0], (await f.rows())[0]!.requestId);
  responseMetricsExtension(api);
  handlers.get("session_compact")!({ compactionEntry: { id: "aggregate", timestamp: new Date().toISOString(), usage, details: result.compaction.details } }, ctx);
  assert.equal((await f.rows()).length, 1);
  handlers.get("session_compact")!({ compactionEntry: { id: "legacy", timestamp: new Date().toISOString(), usage,
    details: { coilcoil: { model: "actual-provider/actual-model" } } } }, ctx);
  assert.equal((await f.rows())[1]!.provider, "actual-provider"); assert.equal((await f.rows())[1]!.model, "actual-model");
});
