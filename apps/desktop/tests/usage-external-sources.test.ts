import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { mergeCodexUsageFiles, parseCodexUsageLines, parseGeminiUsageDocument, parseOpenCodeUsageMessage,
  scanExternalUsageSources } from "../src/main/usage-external-sources.ts";

const at = (second: number): string => `2026-11-04T00:00:${String(second).padStart(2, "0")}.000Z`;
const usage = (input: number, cached = 0, output = 10, write = 0) => ({ input_tokens: input, cached_input_tokens: cached,
  output_tokens: output, cache_write_input_tokens: write, reasoning_output_tokens: 7 });
const meta = (id: string, parent?: string, second = 0) => ({ type: "session_meta", timestamp: at(second), payload: {
  id, timestamp: at(second), cwd: "/work", model_provider: "openai", forked_from_id: parent,
  source: parent ? { subagent: { thread_spawn: { parent_thread_id: parent } } } : "cli",
} });
const model = (name: string) => ({ type: "turn_context", payload: { model: name } });
const token = (second: number, total: unknown, last?: unknown) => ({ type: "event_msg", timestamp: at(second), payload: {
  type: "token_count", info: { total_token_usage: total, last_token_usage: last },
} });

test("Codex cumulative snapshots are differenced once across repeats and model switches", () => {
  const rows = mergeCodexUsageFiles([parseCodexUsageLines([
    meta("main"), model("gpt-a"), token(1, usage(100, 40, 10, 20)), token(2, usage(100, 40, 10, 20)),
    token(3, usage(300, 140, 30, 40)), model("gpt-b"), token(4, usage(600, 340, 60, 50)),
    token(5, { input_tokens: "9999", output_tokens: -1 }),
  ])], "Asia/Shanghai");
  assert.equal(rows.length, 3);
  assert.deepEqual(rows.map((row) => [row.model, row.inputTokens, row.cacheReadTokens, row.cacheWriteTokens, row.outputTokens]), [
    ["gpt-a", 40, 40, 20, 10], ["gpt-a", 80, 100, 20, 20], ["gpt-b", 90, 200, 10, 30],
  ]);
  assert.equal(rows.reduce((sum, row) => sum + row.totalTokens, 0), 660, "reasoning is already included in Codex output");
  assert.equal(rows[0]!.date, "2026-11-04");
});

test("Codex last usage handles reset lanes without adding repeated rate limit snapshots", () => {
  const rows = mergeCodexUsageFiles([parseCodexUsageLines([
    meta("main"), model("gpt-a"), token(1, usage(100), usage(100)), token(2, usage(100), usage(100)),
    token(3, usage(200, 0, 20), usage(100)), token(4, usage(100), usage(100)), token(5, usage(200, 0, 20), usage(100)),
  ])]);
  assert.equal(rows.length, 4);
  assert.equal(rows.reduce((sum, row) => sum + row.inputTokens, 0), 400);
});

test("archive copies and fork replay do not rebill ancestors; sibling agents remain distinct", () => {
  const parent = parseCodexUsageLines([meta("parent"), model("gpt-a"), token(1, usage(100), usage(100)), token(2, usage(200, 0, 20), usage(100))], "parent.jsonl");
  const childRecords = [meta("child", "parent", 3), model("gpt-a"), token(1, usage(100), usage(100)),
    token(2, usage(200, 0, 20), usage(100)), token(4, usage(300, 0, 30), usage(100))];
  const child = parseCodexUsageLines(childRecords, "child.jsonl");
  const sibling = parseCodexUsageLines([meta("sibling", "parent", 3), model("gpt-a"), token(4, usage(300, 0, 30), usage(100))], "sibling.jsonl");
  const rows = mergeCodexUsageFiles([child, { ...parent, path: "archived-parent.jsonl" }, sibling, parent]);
  assert.equal(rows.length, 4);
  assert.equal(rows.filter((row) => row.subagent).length, 2);
  assert.equal(rows.reduce((sum, row) => sum + row.inputTokens, 0), 400);
});

test("Codex compaction usage_record is only supplemented when the subsequent last snapshot is empty", () => {
  const record = (second: number, id: string) => ({ type: "token_usage_record", timestamp: at(second), payload: { response_id: id, usage: usage(100, 50, 20) } });
  const rows = mergeCodexUsageFiles([parseCodexUsageLines([meta("main"), model("gpt-a"), record(1, "response-one"),
    token(2, usage(100, 50, 20), usage(100, 50, 20)), record(3, "response-compact"),
    token(4, usage(100, 50, 20), usage(0, 0, 0)),
  ])]);
  assert.equal(rows.length, 2);
  assert.equal(rows.reduce((sum, row) => sum + row.totalTokens, 0), 240);
});

test("Gemini uses disjoint input/cache and adds separate thought output exactly once", () => {
  const row = { id: "response", type: "gemini", model: "gemini-3", timestamp: at(1), tokens: { input: 100, output: 20, cached: 40, thoughts: 5 } };
  const rows = parseGeminiUsageDocument({ sessionId: "g", projectHash: "p", messages: [row, row, { ...row, id: "empty", tokens: {} }] }, "session-g.json");
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.inputTokens, 60);
  assert.equal(rows[0]!.cacheReadTokens, 40);
  assert.equal(rows[0]!.outputTokens, 25);
  assert.equal(rows[0]!.totalTokens, 125);
});

test("OpenCode parses both model layouts with Anthropic cache semantics and completed accounting", () => {
  const base = { id: "msg_one", sessionID: "s", role: "assistant", time: { created: 1000, completed: 3000 },
    tokens: { input: 100, output: 20, reasoning: 5, cache: { read: 40, write: 10 } }, cost: 0.1 };
  const row = parseOpenCodeUsageMessage({ ...base, model: { id: "claude", providerID: "anthropic" } }, "msg_one.json")!;
  assert.equal(row.inputTokens, 100);
  assert.equal(row.totalTokens, 175);
  assert.equal(row.provider, "anthropic");
  assert.equal(row.costKind, "reported");
  assert.equal(row.durationMs, 2000);
  assert.equal(row.tokensPerSecond, undefined, "log duration is not a measured first-token generation window");
  assert.equal(parseOpenCodeUsageMessage({ ...base, time: { created: 1000 } }, "msg_one.json"), undefined);
});

test("external scan is isolated by home/env and incrementally finishes partial Codex records", async (t) => {
  const homeDir = await mkdtemp(join(tmpdir(), "coil-usage-sources-"));
  t.after(() => rm(homeDir, { recursive: true, force: true }));
  const sessions = join(homeDir, "custom-codex", "sessions"), archived = join(homeDir, "custom-codex", "archived_sessions");
  await mkdir(sessions, { recursive: true }); await mkdir(archived);
  const path = join(sessions, "rollout.jsonl"), first = [meta("main"), model("gpt-a"), token(1, usage(100, 50))].map((row) => JSON.stringify(row)).join("\n") + "\n";
  const next = JSON.stringify(token(2, usage(300, 150, 30)));
  await writeFile(path, first + next.slice(0, 25));
  const options = { homeDir, env: { CODEX_HOME: join(homeDir, "custom-codex") }, timezone: "Asia/Shanghai" };
  assert.equal((await scanExternalUsageSources(options)).records.length, 1);
  await appendFile(path, next.slice(25) + "\n");
  const complete = await scanExternalUsageSources(options);
  assert.equal(complete.records.length, 2);
  assert.equal(complete.records.reduce((sum, row) => sum + row.totalTokens, 0), 330);
  await writeFile(join(archived, "copy.jsonl"), first + next + "\n");
  assert.equal((await scanExternalUsageSources(options)).records.length, 2);
  assert.equal((await scanExternalUsageSources(options)).roots.find((root) => root.path === sessions)?.files, 1);
  await writeFile(path, [meta("rewritten"), model("gpt-b"), token(1, usage(10))].map((row) => JSON.stringify(row)).join("\n") + "\n");
  assert.equal((await scanExternalUsageSources(options)).records.some((row) => row.sessionId === "rewritten"), true);
  const abort = new AbortController(); abort.abort();
  await assert.rejects(scanExternalUsageSources({ ...options, signal: abort.signal }), { name: "AbortError" });
});

test("SQLite accounting selects both migrated OpenCode message tables read-only", async (t) => {
  const { DatabaseSync } = await import("node:sqlite");
  const homeDir = await mkdtemp(join(tmpdir(), "coil-usage-opencode-"));
  t.after(() => rm(homeDir, { recursive: true, force: true }));
  const dataDir = join(homeDir, "data"); await mkdir(dataDir);
  const path = join(dataDir, "opencode.db"), database = new DatabaseSync(path);
  database.exec("CREATE TABLE session (id TEXT, directory TEXT, parent_id TEXT); CREATE TABLE message (id TEXT, session_id TEXT, time_created INTEGER, data TEXT); CREATE TABLE session_message (id TEXT, session_id TEXT, type TEXT, time_created INTEGER, data TEXT)");
  database.prepare("INSERT INTO session VALUES (?, ?, ?)").run("session", "/work", null);
  const value = { role: "assistant", time: { created: 1000, completed: 3000 }, modelID: "gpt-a", providerID: "openai", tokens: { input: 100, output: 20, cache: { read: 40 } } };
  database.prepare("INSERT INTO message VALUES (?, ?, ?, ?)").run("same", "session", 1000, JSON.stringify(value));
  database.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?)").run("same", "session", "assistant", 1000, JSON.stringify(value));
  database.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?)").run("new", "session", "assistant", 1000, JSON.stringify({ ...value, role: undefined }));
  database.close();
  const result = await scanExternalUsageSources({ homeDir, env: { OPENCODE_DATA_DIR: dataDir } });
  assert.equal(result.warnings.length, 0);
  assert.equal(result.records.length, 2);
  assert.equal(result.records[0]!.project, "/work");
});
