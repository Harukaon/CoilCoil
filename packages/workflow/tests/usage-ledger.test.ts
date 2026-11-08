import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import responseMetricsExtension from "../extensions/response-metrics.ts";
import { recordCoilUsage } from "../extensions/usage-ledger.ts";

test("Coil records each provider response once in a durable usage-only ledger", async t => {
  const root = await mkdtemp(join(tmpdir(), "coil-usage-ledger-"));
  const ledger = join(root, "usage-ledger.jsonl");
  const before = process.env.COILCOIL_USAGE_LEDGER_FILE;
  process.env.COILCOIL_USAGE_LEDGER_FILE = ledger;
  t.after(async () => { if (before === undefined) delete process.env.COILCOIL_USAGE_LEDGER_FILE; else process.env.COILCOIL_USAGE_LEDGER_FILE = before; await rm(root, { recursive: true, force: true }); });
  const handlers = new Map<string, (event?: any, ctx?: any) => void>();
  const metrics: Record<string, unknown>[] = [];
  responseMetricsExtension({ on: (name: string, callback: typeof handlers extends Map<string, infer H> ? H : never) => { handlers.set(name, callback); },
    appendEntry: (_type: string, data: Record<string, unknown>) => metrics.push(data) } as unknown as ExtensionAPI);
  const context = { hasUI: false, cwd: "/project", sessionManager: { getSessionId: () => "session-1", getSessionFile: () => join(root, "subagents", "child.jsonl") } };
  const emit = (name: string, value?: unknown) => handlers.get(name)?.(value, context);
  emit("before_provider_request");
  emit("message_update", { assistantMessageEvent: { type: "text_delta", delta: "secret output that must not be recorded" } });
  const message = { role: "assistant", provider: "fixture", model: "model-1", timestamp: Date.now(), content: [{ type: "text", text: "PRIVATE_REPLY" }],
    usage: { input: 100, output: 200, cacheRead: 300, cacheWrite: 400, cost: { total: .5 } } };
  emit("message_end", { message });
  emit("message_end", { message });
  emit("agent_settled");
  const contents = await readFile(ledger, "utf8");
  const rows = contents.trim().split("\n").map(line => JSON.parse(line));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].requestId, metrics[0]!.requestId);
  assert.equal(rows[0].origin, "coil");
  assert.equal(rows[0].totalTokens, 1000);
  assert.equal(rows[0].costUSD, .5);
  assert.equal(rows[0].subagent, true);
  assert.equal(contents.includes("PRIVATE_REPLY"), false);
  assert.equal(contents.includes("secret output"), false);
});

test("invalid counters are not recorded and accounting does not require a conversation file", async t => {
  const root = await mkdtemp(join(tmpdir(), "coil-usage-ledger-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const record = { requestId: "one", sessionId: "session", timestamp: Date.now(), project: "/project", provider: "provider", model: "model",
    usage: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 } };
  const ledger = join(root, "usage.jsonl");
  assert.equal(recordCoilUsage({ ...record, usage: { ...record.usage, output: -2 } }, ledger), false);
  assert.equal(recordCoilUsage(record, ledger), true);
  assert.equal(JSON.parse(await readFile(ledger, "utf8")).totalTokens, 10);
});
