import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import fsPromises, { appendFile, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ClaudeCodeHistory, claudeCodeProjectDirectory, isClaudeCodeSessionId } from "../src/main/claude-code-history";
import { SSH_CLAUDE_HELPER_SOURCE } from "../src/main/claude-code-ssh-helper";

const ID = "01a18d64-802d-737c-a971-7cd701394cbf";
const SECOND = "01a182ca-3c64-70d8-bb7b-ffe8c7381749";
const THIRD = "01a182ce-dc54-70d8-bb7b-ffecf4fe9329";
const OWNED = [{ id: ID }];
const jsonl = (...records: unknown[]): string => records.map((record) => JSON.stringify(record) + "\n").join("");
const user = (cwd: string, id = ID, content: unknown = "First useful request") => ({
  type: "user", cwd, sessionId: id, timestamp: "2026-10-30T15:18:56.301Z", message: { content },
});

async function fixture(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), "coil-claude-history-"));
  const cwd = join(root, "workspace"), config = join(root, "config");
  await mkdir(cwd);
  const directory = claudeCodeProjectDirectory(config, cwd);
  await mkdir(directory, { recursive: true });
  const path = join(directory, `${ID}.jsonl`);
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, cwd, config, directory, path, history: new ClaudeCodeHistory(config) };
}

function guardHistoryReads(t: test.TestContext, allowedIds: readonly string[]) {
  const accessed: string[] = [];
  const guard = (value: unknown) => {
    const path = String(value);
    accessed.push(path);
    if (!allowedIds.length || (path.endsWith(".jsonl") && !allowedIds.some((id) => path.endsWith(`${id}.jsonl`)))) {
      throw new Error("Attempted access to unregistered Claude history");
    }
  };
  for (const name of ["open", "stat", "realpath"] as const) {
    const original = fsPromises[name];
    t.mock.method(fsPromises, name, (...args: unknown[]) => {
      guard(args[0]);
      return Reflect.apply(original, fsPromises, args);
    });
  }
  t.mock.method(fsPromises, "readdir", () => { throw new Error("Claude history directory enumeration is forbidden"); });
  const stream = fs.createReadStream;
  t.mock.method(fs, "createReadStream", (...args: unknown[]) => {
    guard(args[0]);
    return Reflect.apply(stream, fs, args);
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  return accessed;
}

test("an empty registry performs no official filesystem reads", async (t) => {
  const f = await fixture(t);
  await writeFile(f.path, jsonl(user(f.cwd)));
  const accessed = guardHistoryReads(t, []);
  assert.deepEqual(await f.history.list(f.cwd, []), []);
  assert.deepEqual(await f.history.list(f.cwd, [{ id: "../../escape" }]), []);
  assert.deepEqual(accessed, []);
});

test("unregistered sessions in the same workspace are never opened or enumerated", async (t) => {
  const f = await fixture(t);
  await writeFile(f.path, jsonl(user(f.cwd)));
  await writeFile(join(f.directory, `${SECOND}.jsonl`), jsonl(user(f.cwd, SECOND, "Unregistered same-workspace history")));
  const anotherDirectory = join(f.config, "projects", "another-external-project");
  await mkdir(anotherDirectory);
  await writeFile(join(anotherDirectory, `${THIRD}.jsonl`), jsonl(user(f.cwd, THIRD)));
  await writeFile(join(f.directory, "sessions-index.json"), jsonl({ originalPath: f.cwd, entries: [{ sessionId: SECOND }] }));
  const accessed = guardHistoryReads(t, [ID]);
  assert.deepEqual((await f.history.list(f.cwd, OWNED)).map((entry) => entry.id), [ID]);
  assert.ok(accessed.some((path) => path.endsWith(`${ID}.jsonl`)));
  assert.ok(!accessed.some((path) => path.includes("sessions-index.json") || path.includes("another-external-project")));
  assert.deepEqual(await f.history.list(f.cwd, []), [], "cached metadata does not grant ownership after unregistering");
});

test("registered paths cannot escape config/projects or point at a different UUID or subagent", async (t) => {
  const f = await fixture(t);
  const outside = join(f.root, `${ID}.jsonl`);
  await writeFile(outside, jsonl(user(f.cwd)));
  const wrong = join(f.directory, `${SECOND}.jsonl`);
  await writeFile(wrong, jsonl(user(f.cwd, SECOND)));
  const subagents = join(f.directory, "subagents");
  await mkdir(subagents);
  const nested = join(subagents, `${ID}.jsonl`);
  await writeFile(nested, jsonl(user(f.cwd)));
  const accessed = guardHistoryReads(t, [ID]);
  for (const path of [outside, wrong, nested, "relative.jsonl"]) {
    assert.deepEqual(await f.history.list(f.cwd, [{ id: ID, path }]), []);
  }
  assert.ok(!accessed.includes(outside));
  assert.ok(!accessed.includes(wrong));
  assert.ok(!accessed.includes(nested));
});

test("a registered symlink cannot redirect history reads outside the official projects root", { skip: process.platform === "win32" }, async (t) => {
  const f = await fixture(t);
  const outside = join(f.root, `${ID}.jsonl`);
  await writeFile(outside, jsonl(user(f.cwd)));
  await symlink(outside, f.path);
  const accessed = guardHistoryReads(t, [ID]);
  assert.deepEqual(await f.history.list(f.cwd, [{ id: ID, path: f.path }]), []);
  assert.ok(!accessed.includes(outside), "symlink target contents must not be opened or statted");
});

test("a symlinked official configuration directory preserves registered paths across refreshes", { skip: process.platform === "win32" }, async (t) => {
  const f = await fixture(t);
  await writeFile(f.path, jsonl(user(f.cwd)));
  const configAlias = join(f.root, "config-alias");
  await symlink(f.config, configAlias);
  const history = new ClaudeCodeHistory(configAlias);
  const first = await history.list(f.cwd, OWNED);
  assert.equal(first[0]?.id, ID);
  assert.deepEqual(await history.list(f.cwd, [{ id: ID, path: first[0]!.path }]), first);
});

test("registered histories refresh titles by append and leave official transcripts untouched", async (t) => {
  const f = await fixture(t);
  const initial = jsonl({ type: "file-history-snapshot" }, user(f.cwd, ID, [{ type: "text", text: "First request from official CLI" }]));
  await writeFile(f.path, initial);
  let sessions = await f.history.list(f.cwd, OWNED);
  assert.equal(sessions[0]?.id, ID);
  assert.equal(sessions[0]?.title, "First request from official CLI");
  assert.equal(sessions[0]?.engine, "claude-code");
  assert.equal(sessions[0]?.activity, "closed");
  assert.equal(sessions[0]?.messageCount, 1);
  assert.deepEqual(await f.history.list(f.cwd, OWNED), sessions, "unchanged files reuse identical metadata");
  assert.equal(await readFile(f.path, "utf8"), initial);
  await appendFile(f.path, jsonl({ type: "ai-title", aiTitle: "Generated title", sessionId: ID }));
  assert.equal((await f.history.list(f.cwd, OWNED))[0]?.title, "Generated title");
  await appendFile(f.path, jsonl({ type: "custom-title", customTitle: "My chosen title", sessionId: ID },
    { type: "ai-title", aiTitle: "Later generated title", sessionId: ID }));
  sessions = await f.history.list(f.cwd, OWNED);
  assert.equal(sessions[0]?.title, "My chosen title");
  assert.equal(sessions[0]?.messageCount, 1, "metadata appends do not recount existing messages");
});

test("compact summaries never become a local conversation's first-prompt title", async (t) => {
  const f = await fixture(t);
  await writeFile(f.path, jsonl(
    { ...user(f.cwd, ID, "Synthetic compact summary"), isCompactSummary: true },
    { ...user(f.cwd, ID, [{ type: "text", text: "Another synthetic summary" }]), isCompactSummary: true },
  ));
  const compacted = (await f.history.list(f.cwd, OWNED))[0]!;
  assert.equal(compacted.title, "Claude Code", "summary-only history must leave the title unset for Coil's existing-title fallback");
  assert.equal(compacted.messageCount, 2, "skipping the title does not discard transcript metadata");
  await appendFile(f.path, jsonl({ ...user(f.cwd, ID, "Continue the original work"), isCompactSummary: false }));
  assert.equal((await f.history.list(f.cwd, OWNED))[0]?.title, "Continue the original work");
  await appendFile(f.path, jsonl({ type: "ai-title", aiTitle: "Official generated title", sessionId: ID },
    { type: "custom-title", customTitle: "Official custom title", sessionId: ID }));
  assert.equal((await f.history.list(f.cwd, OWNED))[0]?.title, "Official custom title");
});

test("SSH history ignores compact summaries while retaining real prompts and official titles", () => {
  const remote = spawnSync("python3", ["-c", `import sys,json,tempfile,os
scope={'__name__':'history_test'}
exec(json.loads(sys.stdin.readline()),scope)
with tempfile.TemporaryDirectory() as root:
    cwd=os.path.realpath(os.path.join(root,'workspace')); os.mkdir(cwd)
    config=os.path.join(root,'config'); project=os.path.join(config,'projects',scope['re'].sub(r'[^a-zA-Z0-9-]','-',cwd)); os.makedirs(project)
    path=os.path.join(project,'test.jsonl')
    def append(record):
        record.update(sessionId='test',cwd=cwd,timestamp='2026-11-04T00:00:00Z')
        with open(path,'a') as out: out.write(json.dumps(record)+'\\n')
    append({'type':'user','isCompactSummary':True,'message':{'content':'Synthetic compact summary'}})
    append({'type':'user','isCompactSummary':True,'message':{'content':[{'type':'text','text':'Another synthetic summary'}]}})
    history=scope['History']({'remoteCwd':cwd,'configDirectory':config},'test')
    compacted,_=history.read()
    append({'type':'user','isCompactSummary':False,'message':{'content':'Continue the original work'}})
    continued,_=history.read()
    append({'type':'ai-title','aiTitle':'Official generated title'})
    append({'type':'custom-title','customTitle':'Official custom title'})
    titled,_=history.read()
    print(json.dumps([compacted['title'],compacted['messageCount'],continued['title'],titled['title']]))
`], { input: `${JSON.stringify(SSH_CLAUDE_HELPER_SOURCE)}\n`, encoding: "utf8" });
  assert.equal(remote.status, 0, remote.stderr);
  assert.deepEqual(JSON.parse(remote.stdout), ["Claude Code 新会话", 2, "Continue the original work", "Official custom title"]);
});

test("sanitized directory collisions cannot import another workspace's conversations", async (t) => {
  const f = await fixture(t);
  const one = join(f.root, "a_b"), two = join(f.root, "a-b");
  await mkdir(one); await mkdir(two);
  const directory = claudeCodeProjectDirectory(f.config, one);
  assert.equal(directory, claudeCodeProjectDirectory(f.config, two));
  await mkdir(directory);
  await writeFile(join(directory, `${ID}.jsonl`), jsonl(user(one)));
  await writeFile(join(directory, `${SECOND}.jsonl`), jsonl(user(two, SECOND)));
  const registrations = [{ id: ID }, { id: SECOND }];
  assert.deepEqual((await f.history.list(one, registrations)).map((entry) => entry.id), [ID]);
  assert.deepEqual((await f.history.list(two, registrations)).map((entry) => entry.id), [SECOND]);
});

test("registered alias paths resolve without discovering other project directories", { skip: process.platform === "win32" }, async (t) => {
  const f = await fixture(t);
  const alias = join(f.root, "workspace-alias");
  await symlink(f.cwd, alias);
  const directory = claudeCodeProjectDirectory(f.config, alias);
  await mkdir(directory);
  const path = join(directory, `${ID}.jsonl`);
  await writeFile(path, jsonl(user(alias)));
  assert.deepEqual(await f.history.list(f.cwd, OWNED), [], "an unknown alias directory is never searched");
  const canonical = await f.history.list(f.cwd, [{ id: ID, path }]);
  const aliased = await f.history.list(alias, OWNED);
  assert.equal(canonical[0]?.id, ID);
  assert.deepEqual(aliased, canonical);
});

test("only registered main-session UUID files with matching recorded identities are read", async (t) => {
  const f = await fixture(t);
  await writeFile(f.path, jsonl(user(f.cwd)));
  await writeFile(join(f.directory, `${SECOND}.jsonl`), jsonl({ ...user(f.cwd, SECOND), isSidechain: true }));
  await writeFile(join(f.directory, `${THIRD}.jsonl`), jsonl(user(f.cwd, SECOND)));
  await writeFile(join(f.directory, "agent-wrong.jsonl"), jsonl(user(f.cwd)));
  await mkdir(join(f.directory, "subagents"));
  await writeFile(join(f.directory, "subagents", `${SECOND}.jsonl`), jsonl(user(f.cwd, SECOND)));
  const registrations = [{ id: ID }, { id: SECOND }, { id: THIRD }, { id: "agent-wrong" }];
  assert.deepEqual((await f.history.list(f.cwd, registrations)).map((entry) => entry.id), [ID]);
  assert.equal(isClaudeCodeSessionId(ID), true);
  assert.equal(isClaudeCodeSessionId("../../escape"), false);
});

test("partial trailing lines finish on later append without duplicate counts", async (t) => {
  const f = await fixture(t);
  const pending = JSON.stringify({ type: "assistant", sessionId: ID, message: { content: "response" } });
  await writeFile(f.path, jsonl(user(f.cwd)) + pending.slice(0, 20));
  assert.equal((await f.history.list(f.cwd, OWNED))[0]?.messageCount, 1);
  await appendFile(f.path, pending.slice(20) + "\n");
  assert.equal((await f.history.list(f.cwd, OWNED))[0]?.messageCount, 2);
  assert.equal((await f.history.list(f.cwd, OWNED))[0]?.messageCount, 2);
});

test("large tool records are bounded while later title records remain discoverable", async (t) => {
  const f = await fixture(t);
  await writeFile(f.path, jsonl(user(f.cwd)) + jsonl({ type: "progress", data: "x".repeat(3 * 1024 * 1024) },
    { type: "ai-title", aiTitle: "Title after a large record", sessionId: ID }));
  assert.equal((await f.history.list(f.cwd, OWNED))[0]?.title, "Title after a large record");
  await appendFile(f.path, jsonl({ type: "custom-title", customTitle: "Appended title", sessionId: ID }));
  assert.equal((await f.history.list(f.cwd, OWNED))[0]?.title, "Appended title");
});

test("truncation, replacement and deletion invalidate cached metadata", async (t) => {
  const f = await fixture(t);
  await writeFile(f.path, jsonl(user(f.cwd), { type: "custom-title", customTitle: "Old title" }));
  assert.equal((await f.history.list(f.cwd, OWNED))[0]?.title, "Old title");
  await writeFile(f.path, jsonl(user(f.cwd, ID, "Rewritten")));
  assert.equal((await f.history.list(f.cwd, OWNED))[0]?.title, "Rewritten");
  const replacement = join(f.root, "replacement");
  await writeFile(replacement, jsonl(user(f.cwd, ID, "Replacement file")));
  await rename(replacement, f.path);
  assert.equal((await f.history.list(f.cwd, OWNED))[0]?.title, "Replacement file");
  await rm(f.path);
  assert.deepEqual(await f.history.list(f.cwd, OWNED), []);
});

test("small caches and concurrent reads retain only registered sessions across restart", async (t) => {
  const f = await fixture(t);
  const history = new ClaudeCodeHistory(f.config, { maxCacheEntries: 1 });
  await writeFile(f.path, jsonl(user(f.cwd)));
  await writeFile(join(f.directory, `${SECOND}.jsonl`), jsonl(user(f.cwd, SECOND)));
  await writeFile(join(f.directory, `${THIRD}.jsonl`), jsonl(user(f.cwd, THIRD, "External session")));
  const registrations = [{ id: ID }, { id: SECOND }];
  const [one, two] = await Promise.all([history.list(f.cwd, registrations), history.list(f.cwd, registrations)]);
  assert.equal(one.length, 2);
  assert.deepEqual(two, one);
  assert.deepEqual(await new ClaudeCodeHistory(f.config).list(f.cwd, registrations), one);
  assert.equal((await history.list(join(f.root, "absent"), registrations)).length, 0);
});

test("usage is deduplicated across content blocks, incremental reads and restarts", async (t) => {
  const f = await fixture(t);
  const assistant = (id: string, output: number, stop_reason: string | null = null) => ({ type: "assistant", sessionId: ID,
    message: { id, model: "claude-sonnet", stop_reason, usage: {
      input_tokens: 100, output_tokens: output, cache_read_input_tokens: 800, cache_creation_input_tokens: 200,
    } } });
  await writeFile(f.path, jsonl(user(f.cwd), assistant("one", 1), assistant("one", 20)));
  let session = (await f.history.list(f.cwd, OWNED))[0]!;
  assert.deepEqual(session.tokenUsage, { input: 100, output: 20, cacheRead: 800, cacheWrite: 200, total: 1120 });
  assert.equal(session.requestCount, 1);
  await appendFile(f.path, jsonl(assistant("one", 30, "end_turn"), assistant("one", 99), assistant("two", 10, "tool_use")));
  session = (await f.history.list(f.cwd, OWNED))[0]!;
  assert.deepEqual(session.tokenUsage, { input: 200, output: 40, cacheRead: 1600, cacheWrite: 400, total: 2240 });
  assert.equal(session.requestCount, 2, "a later partial snapshot cannot replace completed usage");
  assert.deepEqual((await f.history.list(f.cwd, OWNED))[0]?.tokenUsage, session.tokenUsage);
  assert.deepEqual((await new ClaudeCodeHistory(f.config).list(f.cwd, OWNED))[0]?.tokenUsage, session.tokenUsage);
  await writeFile(f.path, jsonl(user(f.cwd), assistant("three", 5, "end_turn")));
  session = (await f.history.list(f.cwd, OWNED))[0]!;
  assert.equal(session.requestCount, 1, "rewritten transcripts discard old usage");
  assert.equal(session.tokenUsage?.total, 1105);
  await writeFile(f.path, jsonl(user(f.cwd)));
  session = (await f.history.list(f.cwd, OWNED))[0]!;
  assert.equal(session.tokenUsage?.total, 0, "valid histories without usage clear the previous counters");
  assert.equal(session.requestCount, 0);
});
