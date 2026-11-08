import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test, { type TestContext } from "node:test";
import { UsageStatisticsService, type UsageRootOption } from "../src/main/usage-statistics.ts";
import { chooseUsageSnapshot, initialUsageParserState, parseUsageRecord, type IndexedUsageRequest } from "../src/main/usage-statistics-parser.ts";

const jsonl = (...records: unknown[]) => records.map((record) => JSON.stringify(record) + "\n").join("");
const at = "2026-11-03T18:00:00.000Z";
const claude = (id = "msg-1", output = 200, complete = true, timestamp = at) => ({ type: "assistant", sessionId: "external-session", cwd: "/external/project", timestamp,
  message: { id, model: "unknown-test-model", stop_reason: complete ? "end_turn" : null,
    usage: { input_tokens: 100, output_tokens: output, cache_read_input_tokens: 50, cache_creation_input_tokens: 25 } } });
const pi = (id = "entry-1", output = 300, timestamp = at) => ({ type: "message", id, timestamp,
  message: { role: "assistant", timestamp: Date.parse(timestamp), provider: "test-provider", model: "test-model", usage: { input: 100, output, cacheRead: 50, cacheWrite: 25, cost: { total: 0.25 } } } });
async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "coil-global-usage-"));
  const dataDir = join(root, "data"), logs = join(root, "logs"), homeDir = join(root, "home");
  await Promise.all([mkdir(dataDir), mkdir(logs), mkdir(homeDir)]);
  const services: UsageStatisticsService[] = [];
  const create = (roots: UsageRootOption[] = [{ path: logs, source: "auto" }]) => {
    const service = new UsageStatisticsService({ dataDir, homeDir, env: {}, timezone: "Asia/Shanghai", disableDefaultRoots: true, loginShell: false, roots });
    services.push(service); return service;
  };
  t.after(async () => { for (const service of services) service.dispose(); await rm(root, { recursive: true, force: true }); });
  return { root, dataDir, logs, homeDir, create };
}

test("global scanner covers unregistered Claude subagents plus Coil and Pi branches without touching histories", async (t) => {
  const f = await fixture(t), cli = join(f.logs, "cli"), coil = join(f.logs, "coil"), piRoot = join(f.logs, "pi");
  await Promise.all([mkdir(join(cli, "subagents"), { recursive: true }), mkdir(coil), mkdir(piRoot)]);
  const original = jsonl(claude(), claude("msg-1", 5, false), claude("msg-1", 10, true));
  await writeFile(join(cli, "external.jsonl"), original);
  await writeFile(join(cli, "subagents", "agent.jsonl"), jsonl(claude("child", 150)));
  await writeFile(join(coil, "main.jsonl"), jsonl({ type: "session", id: "main", cwd: "/coil/project", timestamp: at }, pi()));
  await writeFile(join(coil, "fork.jsonl"), jsonl({ type: "session", id: "fork", cwd: "/fork/project", timestamp: "2026-11-04T00:00:00Z", parentSession: join(coil, "main.jsonl") }, pi(), pi("fork-entry", 100, "2026-11-04T01:00:00Z")));
  await writeFile(join(piRoot, "pi.jsonl"), jsonl({ type: "session", id: "pi", cwd: "/pi/project" }, pi("pi-entry")));
  const service = f.create([{ path: cli, source: "claude-code" }, { path: coil, source: "coil" }, { path: piRoot, source: "pi" }]);
  await service.refresh();
  const result = await service.get();
  assert.equal(result.summary.requests, 5);
  assert.equal(result.summary.outputTokens, 1050);
  assert.equal(result.summary.reportedCostUSD, 0.75);
  assert.equal(result.requests.items.find((record) => record.messageId === "entry-1")?.project, "/coil/project");
  assert.equal(result.requests.items.find((record) => record.messageId === "child")?.subagent, true);
  assert.equal(result.providers.some((group) => group.name === "Claude Code · 会话日志"), true);
  assert.equal((await service.get({ scope: "coil" })).summary.requests, 2);
  assert.equal(await readFile(join(cli, "external.jsonl"), "utf8"), original);
});

test("Coil metrics-before-assistant and permanent ledger describe one request that survives history deletion", async (t) => {
  const f = await fixture(t), path = join(f.logs, "coil.jsonl"), requestId = "request-ledger-1";
  await writeFile(path, jsonl({ type: "session", id: "session-1", cwd: "/coil/project" },
    { type: "custom", customType: "coilcoil-response-metrics", data: { requestId, outputTokens: 300, totalMs: 2500, firstTokenMs: 500 } }, pi()));
  await writeFile(join(f.dataDir, "usage-ledger.jsonl"), jsonl({ type: "coil-usage-request", id: "ledger-display-id", dedupKey: `coil:${requestId}`, source: "coil", origin: "coil",
    sessionId: "session-1", messageId: requestId, timestamp: at, project: "/coil/project", provider: "test-provider", model: "test-model",
    inputTokens: 100, outputTokens: 300, cacheReadTokens: 50, cacheWriteTokens: 25, totalTokens: 475, costUSD: 0.25, costKind: "reported", filePath: path,
    durationMs: 2500, firstTokenMs: 500, tokensPerSecond: 150, subagent: false }));
  const service = f.create([{ path: f.logs, source: "coil" }]);
  await service.refresh();
  let result = await service.get({ scope: "coil" });
  assert.equal(result.summary.requests, 1);
  assert.equal(result.summary.averageTokensPerSecond, 150);
  await Promise.all([rm(path), rm(join(f.dataDir, "usage-ledger.jsonl"))]);
  await service.refresh(); result = await service.get({ scope: "coil" });
  assert.equal(result.summary.requests, 1);
  const restarted = f.create([]);
  await restarted.refresh();
  assert.equal((await restarted.get({ scope: "coil" })).summary.outputTokens, 300);
});

test("modern metrics never steal an untimed previous response with equal output, while legacy trailing metrics still work", async (t) => {
  const f = await fixture(t), path = join(f.logs, "coil.jsonl"), requestId = "modern-request";
  await writeFile(path, jsonl({ type: "session", id: "session", cwd: "/coil/project" }, pi("previous", 300),
    { type: "custom", id: "metrics", parentId: "previous", customType: "coilcoil-response-metrics",
      data: { requestId, outputTokens: 300, totalMs: 2500, firstTokenMs: 500 } }, { ...pi("current", 300), parentId: "metrics" }));
  await writeFile(join(f.dataDir, "usage-ledger.jsonl"), jsonl({ type: "coil-usage-request", id: "ledger", dedupKey: `coil:${requestId}`, source: "coil", origin: "coil",
    sessionId: "session", messageId: requestId, timestamp: at, project: "/coil/project", provider: "test-provider", model: "test-model",
    inputTokens: 100, outputTokens: 300, cacheReadTokens: 50, cacheWriteTokens: 25, totalTokens: 475, costUSD: 0.25, costKind: "reported", filePath: path,
    durationMs: 2500, firstTokenMs: 500, tokensPerSecond: 150, subagent: false }));
  const service = f.create([{ path: f.logs, source: "coil" }]); await service.refresh();
  const result = await service.get({ scope: "coil" });
  assert.equal(result.summary.requests, 2); assert.equal(result.summary.totalTokens, 950);
  assert.equal(result.summary.averageTokensPerSecond, 150);
  assert.equal(result.requests.items.find((row) => row.messageId === "previous")?.tokensPerSecond, undefined);
  const state = initialUsageParserState(path, "coil"), records = new Map<string, IndexedUsageRequest>();
  parseUsageRecord(pi("legacy", 300), state, path, records);
  parseUsageRecord({ type: "custom", parentId: "legacy", customType: "coilcoil-response-metrics",
    data: { outputTokens: 300, totalMs: 2500, firstTokenMs: 500 } }, state, path, records);
  assert.equal(records.size, 1); assert.equal([...records.values()][0]!.tokensPerSecond, 150);
  assert.equal(state.pendingRequestId, undefined);
});

test("native Claude run windows classify only real Coil requests and ledger origin wins raw-history order", async (t) => {
  const f = await fixture(t), config = join(f.root, "claude"), project = join(config, "projects", "project");
  await mkdir(project, { recursive: true });
  const path = join(project, "external.jsonl");
  const source = [claude("before", 100, true, "2026-11-03T17:00:00Z"), claude("during", 200, true, at), claude("after", 300, true, "2026-11-03T20:00:00Z")];
  await writeFile(path, jsonl(...source));
  await writeFile(join(f.dataDir, "usage-claude-runs.jsonl"), jsonl({ version: 1, windowId: "window", generation: "g", sessionId: "external-session", configDirectory: config, cwd: "/external/project",
    startedAt: "2026-11-03T17:30:00Z", observedThrough: "2026-11-03T18:30:00Z", endedAt: "2026-11-03T18:30:00Z" }));
  const service = f.create([{ path: join(config, "projects"), source: "claude-code" }]);
  await service.refresh();
  const coil = await service.get({ scope: "coil" });
  assert.equal(coil.summary.requests, 1); assert.equal(coil.requests.items[0]!.messageId, "during");
  assert.equal((await service.get()).summary.requests, 3);
  assert.deepEqual(coil.filters.sources, ["claude-code"]);
});

test("incremental appends, split Unicode tails, file rewrites and restart caches stay exact and content-free", async (t) => {
  const f = await fixture(t), path = join(f.logs, "external.jsonl"), service = f.create();
  await writeFile(path, jsonl(claude()));
  await service.refresh();
  await appendFile(path, JSON.stringify(claude("split", 100)).slice(0, 50));
  await service.refresh();
  assert.equal((await service.get()).summary.requests, 1);
  const fragment = JSON.stringify(claude("split", 100)).slice(50);
  await appendFile(path, fragment + "\n");
  await service.refresh(); assert.equal((await service.get()).summary.requests, 2);
  const secret = '"prompt":"PRIVATE_PROMPT_SENTINEL';
  await appendFile(path, `{${secret}`);
  await service.refresh();
  const index = await readFile(join(f.dataDir, "usage-statistics", "index.jsonl"), "utf8");
  assert.equal(index.includes("PRIVATE_PROMPT_SENTINEL"), false);
  assert.equal(index.includes(Buffer.from(secret).toString("base64")), false);
  assert.equal(index.split("\n").filter(Boolean).some((line) => { const row = JSON.parse(line); return row.type === "file" && row.path === path; }), false,
    "unfinished fragments are not persisted as incremental parser state");
  const cached = await f.create().get();
  assert.equal(cached.summary.requests, 2, "valid usage from a file with an unfinished tail remains in the saved snapshot");
  await writeFile(path, jsonl(claude("rewritten", 150)));
  await service.refresh(); assert.equal((await service.get()).summary.requests, 1);
  const restarted = f.create(); await restarted.refresh(); assert.equal((await restarted.get()).summary.outputTokens, 150);
});

test("local dates, scope filters, heatmap years, search and request pagination remain aligned", async (t) => {
  const f = await fixture(t), path = join(f.logs, "external.jsonl");
  await writeFile(path, jsonl(claude("old", 100, true, "2025-12-31T18:00:00Z"), claude("current", 300, true, at), claude("another", 200, true, "2026-11-04T20:00:00Z")));
  const service = f.create(); await service.refresh();
  const result = await service.get({ from: "2026-11-04", to: "2026-11-04", year: 2026, sort: "tokens", order: "desc", pageSize: 1 });
  assert.equal(result.summary.requests, 1); assert.equal(result.requests.items[0]!.messageId, "current");
  assert.equal(result.heatmap.length, 3, "date range does not narrow heatmap");
  assert.equal((await service.get({ year: 2025 })).heatmap.length, 0, "Shanghai local date moved the old UTC request into 2026");
  assert.equal((await service.get({ search: "external-session", page: 2, pageSize: 1, sort: "tokens", order: "desc" })).requests.items[0]!.outputTokens, 200);
  assert.equal((await service.get({ scope: "coil" })).summary.requests, 0);
});

test("corrupt records and unsafe counts never become zero-token requests, warnings survive incremental refresh", async (t) => {
  const f = await fixture(t), path = join(f.logs, "external.jsonl"), bad = claude("bad");
  (bad.message.usage as unknown as Record<string, unknown>).input_tokens = "123";
  await writeFile(path, jsonl(claude(), bad) + "this is not json\n");
  const service = f.create(); await service.refresh();
  assert.equal((await service.get()).summary.requests, 1);
  assert.ok((await service.get()).warnings.length);
  await service.refresh(); assert.ok((await service.get()).warnings.length);
});

test("initial, scoped and filtered reads never scan sources; only an explicit refresh loads requests", async (t) => {
  const f = await fixture(t), service = f.create();
  const path = join(f.logs, "external.jsonl");
  await writeFile(path, jsonl(claude()));
  const initial = await service.get();
  assert.equal(initial.refreshing, false); assert.equal(initial.hasSnapshot, false);
  assert.equal(initial.lastRefreshedAt, undefined); assert.equal(initial.summary.requests, 0);
  await new Promise<void>((done) => setImmediate(done));
  for (const query of [{}, { scope: "coil" as const }, { source: "claude-code" as const, search: "external" }, { refresh: false }]) {
    const result = await service.get(query);
    assert.equal(result.summary.requests, 0); assert.equal(result.refreshing, false); assert.equal(result.hasSnapshot, false);
  }
  await assert.rejects(readFile(join(f.dataDir, "usage-statistics", "index.jsonl")), { code: "ENOENT" });
  const refreshed = await service.get({ refresh: true });
  assert.equal(refreshed.refreshing, false); assert.equal(refreshed.hasSnapshot, true);
  assert.equal(refreshed.summary.requests, 1); assert.equal(refreshed.lastRefreshedAt, refreshed.generatedAt);
  await appendFile(path, jsonl(claude("later")));
  const cached = await service.get({ scope: "machine", source: "claude-code" });
  assert.equal(cached.summary.requests, 1); assert.equal(cached.lastRefreshedAt, refreshed.lastRefreshedAt);
  assert.equal((await service.get({ scope: "coil" })).summary.requests, 0);
  assert.equal((await f.create().get()).summary.requests, 1, "reopening restores the last snapshot without scanning the appended request");
  await assert.rejects(service.get({ refresh: "true" } as never));
});

test("explicit refresh waits for a complete scan and concurrent calls share that scan", async (t) => {
  const f = await fixture(t), service = f.create();
  await writeFile(join(f.logs, "external.jsonl"), jsonl(claude()));
  const first = service.refresh(), second = service.refresh(); assert.equal(first, second);
  const result = await service.get({ refresh: true }); await first;
  assert.equal(result.refreshing, false); assert.equal(result.summary.requests, 1);
});

test("reopened snapshots retain external sources, Coil ledger requests, and the original refresh time", async (t) => {
  const f = await fixture(t), native = join(f.logs, "external.jsonl"), codex = join(f.root, "codex");
  await mkdir(codex);
  await writeFile(native, jsonl(claude()));
  await writeFile(join(codex, "rollout.jsonl"), jsonl({ type: "session_meta", timestamp: at, payload: { id: "codex-session", cwd: "/work" } },
    { type: "turn_context", payload: { model: "test-codex-model" } },
    { type: "event_msg", timestamp: at, payload: { type: "token_count", info: { total_token_usage: { input_tokens: 100, output_tokens: 10 } } } }));
  const request = (id: string) => ({ type: "coil-usage-request", id, dedupKey: `coil:${id}`, source: "coil", origin: "coil", sessionId: "session", messageId: id,
    timestamp: at, project: "/coil/project", model: "actual-model", provider: "actual-provider", inputTokens: 10, outputTokens: 15, cacheReadTokens: 0, cacheWriteTokens: 0,
    totalTokens: 25, costKind: "unknown", filePath: "/removed-history.jsonl", subagent: false });
  const ledger = join(f.dataDir, "usage-ledger.jsonl");
  await writeFile(ledger, jsonl(request("first")));
  const roots: UsageRootOption[] = [{ path: f.logs, source: "claude-code" }, { path: codex, source: "codex" }];
  const service = f.create(roots);
  assert.equal((await service.get({ scope: "coil" })).summary.requests, 0, "raw Coil accounting is not scanned on get");
  const refreshed = await service.get({ refresh: true }); assert.equal(refreshed.summary.requests, 3);
  await Promise.all([rm(native), rm(codex, { recursive: true }), appendFile(ledger, jsonl(request("second")))]);
  const restarted = f.create(roots), cached = await restarted.get();
  assert.equal(cached.hasSnapshot, true); assert.equal(cached.refreshing, false);
  assert.equal(cached.summary.requests, 3); assert.equal(cached.lastRefreshedAt, refreshed.lastRefreshedAt);
  assert.equal((await restarted.get({ source: "codex" })).summary.requests, 1);
  assert.equal((await restarted.get({ scope: "coil" })).summary.requests, 1, "new raw ledger requests wait for a manual refresh too");
  const next = await restarted.get({ refresh: true });
  assert.equal(next.summary.requests, 2); assert.equal((await restarted.get({ scope: "coil" })).summary.requests, 2);
});

test("an empty completed refresh remains distinguishable from never having refreshed after restart", async (t) => {
  const f = await fixture(t), service = f.create();
  assert.equal((await service.get()).hasSnapshot, false);
  const refreshed = await service.get({ refresh: true });
  assert.equal(refreshed.hasSnapshot, true); assert.equal(refreshed.summary.requests, 0);
  const cached = await f.create().get();
  assert.equal(cached.hasSnapshot, true); assert.equal(cached.lastRefreshedAt, refreshed.lastRefreshedAt);
});

test("custom roots are durable and removal stops external history from appearing", async (t) => {
  const f = await fixture(t), location = join(f.root, "custom"); await mkdir(location);
  await writeFile(join(location, "external.jsonl"), jsonl(claude()));
  const service = f.create([]); await service.addRoot(location, "claude-code");
  await new Promise<void>((done) => setImmediate(done));
  assert.equal((await service.get()).hasSnapshot, false, "adding a root only saves configuration");
  await service.refresh();
  assert.equal((await service.get()).summary.requests, 1);
  await service.removeRoot(location, "claude-code");
  await new Promise<void>((done) => setImmediate(done));
  assert.equal((await service.get()).summary.requests, 1, "removing a root does not refresh the existing snapshot");
  await service.refresh();
  assert.equal((await service.get()).summary.requests, 0);
});

test("complete usage beats partial bursts, output progress wins within the same completion state, and Coil origin is retained", () => {
  const state = initialUsageParserState("/log.jsonl", "claude-code"), records = new Map<string, IndexedUsageRequest>();
  parseUsageRecord(claude("a", 500, false), state, "/log.jsonl", records);
  parseUsageRecord(claude("a", 50, true), state, "/log.jsonl", records);
  parseUsageRecord(claude("a", 10, true), state, "/log.jsonl", records);
  assert.equal([...records.values()][0]!.outputTokens, 50);
  const row = [...records.values()][0]!;
  assert.equal(chooseUsageSnapshot({ ...row, origin: "coil" }, { ...row, origin: "external" }).origin, "coil");
});

test("compaction component ledgers replace aggregate counts and legacy summaries retain their actual model", async (t) => {
  const f = await fixture(t), path = join(f.logs, "coil.jsonl");
  const usage = { input: 20, output: 30, cacheRead: 0, cacheWrite: 0, cost: { total: 0.1 } };
  const entry = { type: "compaction", id: "summary", timestamp: at, usage, details: { componentUsageIds: ["chunk1", "chunk2"], coilcoil: { model: "actual-provider/actual-model" } } };
  const legacy = { ...entry, id: "legacy-summary", details: { coilcoil: { model: "actual-provider/actual-model" } } };
  await writeFile(path, jsonl({ type: "session", id: "session", cwd: "/coil/project" }, { type: "model_change", provider: "wrong-provider", modelId: "wrong-model" }, entry, legacy));
  const request = (id: string) => ({ type: "coil-usage-request", id, dedupKey: `coil:${id}`, source: "coil", origin: "coil", sessionId: "session", messageId: id,
    timestamp: at, project: "/coil/project", model: "actual-model", provider: "actual-provider", inputTokens: 10, outputTokens: 15, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 25,
    costUSD: 0.05, costKind: "reported", filePath: path, subagent: false });
  await writeFile(join(f.dataDir, "usage-ledger.jsonl"), jsonl(request("chunk1"), request("chunk2")));
  const service = f.create([{ path: f.logs, source: "coil" }]); await service.refresh();
  const result = await service.get({ scope: "coil" });
  assert.equal(result.summary.requests, 3);
  assert.equal(result.summary.totalTokens, 100);
  assert.equal(result.models.length, 1); assert.equal(result.models[0]!.name, "actual-model");
  assert.equal(result.providers[0]!.name, "actual-provider");
});

test("cache-warm entries and their permanent ledger are deduplicated without a visible assistant message", async (t) => {
  const f = await fixture(t), path = join(f.logs, "coil.jsonl"), key = `coil:warm:${at}:test-provider:test-model`;
  await writeFile(path, jsonl({ type: "session", id: "session", cwd: "/coil/project" }, { type: "usage", kind: "cache_warm", id: "warm", timestamp: at,
    provider: "test-provider", model: "test-model", usage: { input: 100, output: 0, cacheRead: 0, cacheWrite: 200 } }));
  await writeFile(join(f.dataDir, "usage-ledger.jsonl"), jsonl({ type: "coil-usage-request", id: "warm", dedupKey: key, source: "coil", origin: "coil", sessionId: "session", messageId: "warm",
    timestamp: at, project: "/coil/project", provider: "test-provider", model: "test-model", inputTokens: 100, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 200, totalTokens: 300,
    costKind: "unknown", filePath: path, subagent: false }));
  const service = f.create([{ path: f.logs, source: "coil" }]); await service.refresh();
  const result = await service.get({ scope: "coil" }); assert.equal(result.summary.requests, 1); assert.equal(result.summary.totalTokens, 300);
});
