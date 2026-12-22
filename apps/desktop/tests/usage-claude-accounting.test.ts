import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile, appendFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ClaudeCodeUsageAccounting, claudeUsageRunMatches, readClaudeUsageRunWindows } from "../src/main/usage-claude-accounting.ts";
import { claudeCodeProjectDirectory } from "../src/main/claude-code-history.ts";

const ID = "aa178122-cd64-483a-bd34-e994a7edb6ab";
const startedAt = "2026-11-04T00:00:10.000Z", endedAt = "2026-11-04T00:00:20.000Z";
const assistant = (id: string, timestamp: string, sessionId = ID) => ({ type: "assistant", sessionId, cwd: "/work", timestamp,
  message: { id, model: "claude-sonnet", content: [{ type: "text", text: "PRIVATE_CONTENT_MUST_NOT_ENTER_LEDGER" }], stop_reason: "end_turn",
    usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 40, cache_creation_input_tokens: 10 } } });
const readLedger = async (root: string) => (await readFile(join(root, "usage-claude-requests.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));

test("local accounting reads only appended transcript bytes and resumes split UTF-8 lines", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "coil-accounting-tail-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = join(root, "config"), project = claudeCodeProjectDirectory(config, "/work"), path = join(project, `${ID}.jsonl`);
  await mkdir(project, { recursive: true });
  const streams: fs.ReadStream[] = [];
  const openStream = fs.createReadStream;
  t.mock.method(fs, "createReadStream", (...args: Parameters<typeof openStream>) => {
    const stream = openStream(...args);
    if (args[0] === path) streams.push(stream);
    return stream;
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const accounting = new ClaudeCodeUsageAccounting(root);
  const window = accounting.start({ generation: "g", sessionId: ID, configDirectory: config, cwd: "/work", startedAt });
  accounting.end(window, endedAt);
  const initial = JSON.stringify({ type: "user", content: "x".repeat(1024 * 1024) }) + "\n" + JSON.stringify(assistant("first", startedAt)) + "\n";
  const line = Buffer.from(JSON.stringify(assistant("第二", endedAt)) + "\n");
  const split = line.indexOf("第") + 1;
  await writeFile(path, initial);
  await accounting.capture(window, path);
  await appendFile(path, line.subarray(0, split));
  await accounting.capture(window, path);
  assert.deepEqual((await readLedger(root)).map(row => row.messageId), ["first"]);
  await appendFile(path, line.subarray(split));
  await accounting.capture(window, path);
  await accounting.capture(window, path);
  assert.deepEqual((await readLedger(root)).map(row => row.messageId), ["first", "第二"]);
  assert.equal(streams.length, 3, "one initial read, two appends, no read for an unchanged file");
  assert.equal(streams[0]!.bytesRead, Buffer.byteLength(initial));
  assert.ok(streams.slice(1).reduce((n, s) => n + s.bytesRead, 0) < 4096, "the 1 MiB prefix was read again");
});

test("final capture recovers in-place changes between matching transcript fingerprints", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "coil-accounting-final-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = join(root, "config"), project = claudeCodeProjectDirectory(config, "/work"), path = join(project, `${ID}.jsonl`);
  await mkdir(project, { recursive: true });
  const accounting = new ClaudeCodeUsageAccounting(root);
  const window = accounting.start({ generation: "g", sessionId: ID, configDirectory: config, cwd: "/work", startedAt });
  const padding = JSON.stringify({ type: "user", content: "p".repeat(256) }) + "\n";
  const row = assistant("stream", startedAt);
  await writeFile(path, padding + JSON.stringify(row) + "\n" + padding);
  await accounting.capture(window, path);
  row.message.usage.output_tokens = 90;
  await writeFile(path, padding + JSON.stringify(row) + "\n" + padding + padding);
  await accounting.capture(window, path);
  accounting.end(window, endedAt);
  await Promise.all([accounting.capture(window, path), accounting.capture(window, path)]);
  assert.deepEqual((await readLedger(root)).map(entry => entry.outputTokens), [20, 90]);
});

test("rotating an open transcript preserves its records and still imports the replacement", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "coil-accounting-rotate-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = join(root, "config"), project = claudeCodeProjectDirectory(config, "/work"), path = join(project, `${ID}.jsonl`);
  await mkdir(project, { recursive: true });
  await writeFile(path, JSON.stringify(assistant("original", startedAt)) + "\n");
  const accounting = new ClaudeCodeUsageAccounting(root);
  const window = accounting.start({ generation: "g", sessionId: ID, configDirectory: config, cwd: "/work", startedAt });
  const openStream = fs.createReadStream;
  t.mock.method(fs, "createReadStream", (...args: Parameters<typeof openStream>) => {
    const stream = openStream(...args);
    if (args[0] === path) stream.once("end", () => fs.unlinkSync(path));
    return stream;
  });
  syncBuiltinESMExports();
  try { await accounting.capture(window, path); }
  finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
  await writeFile(path, JSON.stringify(assistant("replacement", endedAt)) + "\n");
  await accounting.capture(window, path);
  assert.deepEqual((await readLedger(root)).map(entry => entry.messageId), ["original", "replacement"]);
});

test("failed ledger writes are retried even with an unchanged transcript", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "coil-accounting-retry-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = join(root, "config"), project = claudeCodeProjectDirectory(config, "/work"), path = join(project, `${ID}.jsonl`);
  await mkdir(project, { recursive: true });
  await writeFile(path, JSON.stringify(assistant("retry", startedAt)) + "\n");
  const errors: unknown[] = [];
  const accounting = new ClaudeCodeUsageAccounting(root, (_, error) => errors.push(error));
  const window = accounting.start({ generation: "g", sessionId: ID, configDirectory: config, cwd: "/work", startedAt });
  const ledger = join(root, "usage-claude-requests.jsonl");
  await mkdir(ledger);
  await accounting.capture(window, path);
  assert.equal(errors.length, 1);
  await rm(ledger, { recursive: true });
  await accounting.capture(window, path);
  await accounting.capture(window, path);
  assert.deepEqual((await readLedger(root)).map(entry => entry.messageId), ["retry"]);
});

test("local accounting invalidates stale offsets and keeps the latest usage for a streaming request", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "coil-accounting-rewrite-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = join(root, "config"), project = claudeCodeProjectDirectory(config, "/work"), path = join(project, `${ID}.jsonl`);
  await mkdir(project, { recursive: true });
  const accounting = new ClaudeCodeUsageAccounting(root);
  const window = accounting.start({ generation: "g", sessionId: ID, configDirectory: config, cwd: "/work", startedAt });
  accounting.end(window, endedAt);
  const write = (id: string) => JSON.stringify(assistant(id, startedAt)) + "\n";
  await writeFile(path, write("stream"));
  await accounting.capture(window, path);
  const updated = assistant("stream", startedAt);
  updated.message.usage.output_tokens = 50;
  await appendFile(path, JSON.stringify(updated) + "\n");
  await accounting.capture(window, path);
  await writeFile(path, write("truncated"));
  await accounting.capture(window, path);
  await writeFile(path, write("rewritten-and-longer") + write("next"));
  await accounting.capture(window, path);
  await writeFile(path + ".new", write("replaced"));
  await rename(path + ".new", path);
  await accounting.capture(window, path);
  assert.deepEqual((await readLedger(root)).map(row => [row.messageId, row.outputTokens]), [
    ["stream", 20], ["stream", 50], ["truncated", 20], ["rewritten-and-longer", 20], ["next", 20], ["replaced", 20],
  ]);
});

test("Claude accounting records only real Coil run windows, includes subagents and survives transcript deletion", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "coil-native-accounting-")); t.after(() => rm(root, { recursive: true, force: true }));
  const config = join(root, ".claude"), project = claudeCodeProjectDirectory(config, "/work"), path = join(project, `${ID}.jsonl`);
  await mkdir(project, { recursive: true });
  await writeFile(path, [assistant("external-before", "2026-11-04T00:00:01Z"), assistant("owned", "2026-11-04T00:00:15Z"),
    assistant("external-after", "2026-11-04T00:00:25Z")].map((row) => JSON.stringify(row)).join("\n") + "\n");
  const childPath = join(project, ID, "subagents", "agent-child.jsonl");
  await mkdir(join(project, ID, "subagents"), { recursive: true });
  await writeFile(childPath, JSON.stringify(assistant("child", "2026-11-04T00:00:16Z", "subagent-id")) + "\n");
  const accounting = new ClaudeCodeUsageAccounting(root);
  const window = accounting.start({ generation: "generation-one", sessionId: ID, configDirectory: config, cwd: "/work", startedAt });
  accounting.end(window, endedAt);
  await accounting.capture(window, path); await accounting.capture(window, path);
  const ledger = await readLedger(root);
  assert.equal(ledger.length, 2);
  assert.equal(ledger.every((row) => row.origin === "coil"), true);
  assert.equal(ledger.some((row) => row.subagent), true);
  assert.deepEqual(ledger.map((row) => row.messageId).sort(), ["child", "owned"]);
  assert.equal((await readFile(join(root, "usage-claude-requests.jsonl"), "utf8")).includes("PRIVATE_CONTENT"), false);
  await rm(project, { recursive: true });
  assert.equal((await readLedger(root)).length, 2);
  const windows = await readClaudeUsageRunWindows(root);
  assert.equal(windows.length, 1); assert.equal(windows[0]!.endedAt, endedAt);
  assert.equal(claudeUsageRunMatches(window, { sessionId: ID, timestamp: "2026-11-04T00:00:15Z", filePath: join(root, "another-config", "projects", "work", `${ID}.jsonl`) }), false);
});

test("unclosed windows stop ownership at the last verified observation and malformed window tails are ignored", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "coil-native-windows-")); t.after(() => rm(root, { recursive: true, force: true }));
  const config = join(root, "config"), accounting = new ClaudeCodeUsageAccounting(root);
  const window = accounting.start({ generation: "g", sessionId: ID, configDirectory: config, cwd: "/work", startedAt });
  assert.equal(claudeUsageRunMatches(window, { sessionId: ID, timestamp: "2026-11-04T00:00:25Z", filePath: join(config, "projects", "work", `${ID}.jsonl`) }), false);
  const row = { sessionId: ID, timestamp: "2026-11-04T00:00:15Z", filePath: join(config, "projects", "work", `${ID}.jsonl`) };
  for (const endedAt of ["invalid", "2026-11-04T00:00:01Z"]) {
    assert.equal(claudeUsageRunMatches({ ...window, endedAt }, row), false);
    await appendFile(join(root, "usage-claude-runs.jsonl"), JSON.stringify({ ...window, windowId: endedAt, endedAt }) + "\n");
  }
  await appendFile(join(root, "usage-claude-runs.jsonl"), JSON.stringify({ ...window, windowId: "backwards", observedThrough: "2026-11-04T00:00:01Z" }) + "\n");
  await appendFile(join(root, "usage-claude-runs.jsonl"), '{"incomplete":');
  assert.equal((await readClaudeUsageRunWindows(root)).length, 1);
});

test("SSH ledger keeps host-scoped identities and receives only verified supervisor accounting", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "coil-remote-accounting-")); t.after(() => rm(root, { recursive: true, force: true }));
  const accounting = new ClaudeCodeUsageAccounting(root);
  for (const hostAlias of ["host-one", "host-two"]) {
    const window = accounting.start({ generation: hostAlias, sessionId: `ssh:${hostAlias}:${ID}`, nativeSessionId: ID,
      configDirectory: "/remote/.claude", cwd: "/local/work", startedAt, ssh: { hostAlias, remoteCwd: "/remote/work" } });
    const row = { sessionId: ID, messageId: "msg-one", timestamp: "2026-11-04T00:00:15Z", model: "claude-sonnet", project: "/remote/work",
      usage: { input: 100, output: 20, cacheRead: 40, cacheWrite: 10, total: 170 }, complete: true };
    accounting.ingestRemote(window, row); accounting.ingestRemote(window, row);
    accounting.ingestRemote(window, { ...row, sessionId: "unrelated" });
  }
  const ledger = await readLedger(root);
  assert.equal(ledger.length, 2); assert.notEqual(ledger[0]!.id, ledger[1]!.id);
  assert.equal(ledger.every((row) => row.tokensPerSecond === undefined), true);
});
