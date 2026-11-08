import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { recordRuntimeModelResponse, recordRuntimeUsageEntry } from "../src/runtime-usage-ledger.js";
import type { AssistantMessage } from "@earendil-works/pi-ai";

test("live cache-warming entries are accounted independently of a deletable conversation", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "coil-runtime-usage-")); t.after(() => rm(root, { recursive: true, force: true }));
  const ledger = join(root, "usage-ledger.jsonl"), timestamp = new Date().toISOString();
  const active = { cwd: "/work", session: { sessionManager: { getSessionId: () => "session", getSessionFile: () => undefined } } } as never;
  assert.equal(recordRuntimeUsageEntry({ type: "custom", content: "PRIVATE_CONTENT" }, active, ledger), false);
  assert.equal(recordRuntimeUsageEntry({ type: "usage", kind: "cache_warm", id: "warm-one", timestamp, provider: "provider", model: "model",
    note: "PRIVATE_CONTENT", usage: { input: 100, output: 1, cacheRead: 500, cacheWrite: 200 } }, active, ledger), true);
  const raw = await readFile(ledger, "utf8"), row = JSON.parse(raw);
  assert.equal(raw.includes("PRIVATE_CONTENT"), false); assert.equal(row.totalTokens, 801);
  assert.equal(row.dedupKey, `coil:warm-one:${timestamp}:provider:model`);
  assert.equal(row.origin, "coil"); assert.equal(row.filePath, "");
});

test("session naming retains real provider usage even when the reply never enters conversation history", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "coil-title-usage-")); t.after(() => rm(root, { recursive: true, force: true }));
  const ledger = join(root, "usage-ledger.jsonl");
  const active = { cwd: "/work", session: { sessionManager: { getSessionId: () => "session", getSessionFile: () => undefined } } } as never;
  const message = { role: "assistant", provider: "provider", model: "alias", responseModel: "actual-model", timestamp: Date.now(),
    content: [{ type: "text", text: "PRIVATE_TITLE" }], usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0 } } as AssistantMessage;
  assert.equal(recordRuntimeModelResponse(message, active, "session-title", ledger), true);
  const raw = await readFile(ledger, "utf8"), row = JSON.parse(raw);
  assert.equal(row.totalTokens, 110); assert.equal(row.model, "actual-model");
  assert.match(row.requestId, /^session-title:/); assert.equal(raw.includes("PRIVATE_TITLE"), false);
});
