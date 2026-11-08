import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile, appendFile } from "node:fs/promises";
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
