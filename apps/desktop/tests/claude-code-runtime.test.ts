import assert from "node:assert/strict";
import { spawn as spawnChild } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import type { IPty } from "node-pty";
import type { ClaudeCodeDataEvent, ClaudeCodeSession, ClaudeCodeTerminalSnapshot } from "../src/shared/claude-code.ts";
import { ClaudeCodeRuntimeManager, type ClaudeCodeRuntimeOptions } from "../src/main/claude-code-runtime.ts";
import { readClaudeUsageRunWindows } from "../src/main/usage-claude-accounting.ts";
import { claudeCodeProjectDirectory } from "../src/main/claude-code-history.ts";
import { resolveClaudeCodeContinuation } from "../src/main/claude-code-continuation.ts";

type Exit = { exitCode: number; signal?: number };
let nextPid = 10_000;
class FakePty {
  readonly pid = nextPid++;
  readonly writes: string[] = [];
  readonly sizes: number[][] = [];
  readonly signals: (string | undefined)[] = [];
  exitOnKill = true;
  private dataListeners: ((data: string) => void)[] = [];
  private exitListeners: ((event: Exit) => void)[] = [];
  onData(listener: (data: string) => void) { this.dataListeners.push(listener); return { dispose() {} }; }
  onExit(listener: (event: Exit) => void) { this.exitListeners.push(listener); return { dispose() {} }; }
  write(data: string) { this.writes.push(data); }
  resize(cols: number, rows: number) { this.sizes.push([cols, rows]); }
  kill(signal?: string) { this.signals.push(signal); if (this.exitOnKill) this.exit(0); }
  data(data: string) { for (const listener of this.dataListeners) listener(data); }
  exit(exitCode: number, signal?: number) { for (const listener of this.exitListeners) listener({ exitCode, signal }); }
}

const eventually = async (condition: () => boolean, message: string) => {
  const deadline = Date.now() + 2_000;
  while (!condition()) {
    if (Date.now() > deadline) assert.fail(message);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

async function fixture(context: TestContext, version = "2.1.314", inheritedEnv: NodeJS.ProcessEnv = {}, refreshMs = 60_000) {
  const directory = await mkdtemp(join(tmpdir(), "coil-claude-runtime-"));
  const imported: ClaudeCodeSession[] = [];
  const states: ClaudeCodeTerminalSnapshot[] = [];
  const updates: ClaudeCodeSession[][] = [];
  const data: ClaudeCodeDataEvent[] = [];
  const historyCalls: { cwd: string; config: string; registrations: readonly { id: string; path?: string }[] }[] = [];
  let configDirectory = join(directory, ".claude");
  let beforeHistoryRead: (() => Promise<void>) | undefined;
  const launches: { pty: FakePty; args: string[]; env: NodeJS.ProcessEnv; cwd: string }[] = [];
  const options: ClaudeCodeRuntimeOptions = {
    dataDir: directory, onSessions: ({ sessions }) => updates.push(sessions), onState: (state) => states.push(state), onData: (event) => data.push(event),
    dependencies: {
      discover: async () => ({
        availability: { available: true, executable: "/fake/claude", version },
        installation: {
          executable: "/fake/claude", version, configDirectory,
          env: { PATH: process.env.PATH, CLAUDE_CONFIG_DIR: configDirectory, CLAUDECODE: "1", ANTHROPIC_BASE_URL: "https://test-provider.invalid", ANTHROPIC_API_KEY: "fake-test-key", ...inheritedEnv },
        },
      }),
      history: (config) => ({ list: async (cwd, registrations) => {
        historyCalls.push({ cwd, config, registrations });
        await beforeHistoryRead?.();
        return imported.map((session) => ({ ...session }));
      } }),
      processTree: ({ pid }) => {
        let exited = false;
        const pty = launches.find((launch) => launch.pty.pid === pid)!.pty;
        return {
          ready: Promise.resolve(), dispose() {}, markExited() { exited = true; },
          async stop() {
            if (!exited) pty.kill();
            return { verified: true, targetedPids: [pid], killedPids: [], residualPids: [], unverifiedPids: [], errors: [] };
          },
        };
      },
      spawn: (_file, args, options) => {
        const pty = new FakePty();
        launches.push({ pty, args, env: options!.env!, cwd: options!.cwd! });
        return pty as Pick<IPty, "pid" | "write" | "resize" | "kill" | "onData" | "onExit">;
      },
      refreshMs,
      // Most lifecycle cases supply synthetic history metadata instead of files.
      resolveContinuation: async ({ id, path }) => ({ status: "unchanged", original: { id, path }, final: { id, path }, chain: [], files: [], issues: [] }),
    },
  };
  const managers: ClaudeCodeRuntimeManager[] = [];
  const expectedDisposalErrors = new Set<ClaudeCodeRuntimeManager>();
  const createManager = () => { const value = new ClaudeCodeRuntimeManager(options); managers.push(value); return value; };
  const manager = createManager();
  context.after(async () => {
    for (const value of managers) {
      if (expectedDisposalErrors.has(value)) await value.dispose().catch(() => undefined);
      else await value.dispose();
    }
    await rm(directory, { recursive: true, force: true });
  });
  async function hook(index: number, event: Record<string, unknown>, expectedStatus = 200) {
    const launch = launches[index]!;
    const id = launch.args[1]!;
    const response = await fetch(launch.env.COILCOIL_CLAUDE_HOOK_URL!, {
      method: "POST", body: JSON.stringify({ host_pid: launch.pty.pid, session_id: id, ...event }),
    });
    assert.equal(response.status, expectedStatus);
    await response.text();
  }
  const stop = (index = 0, extra = {}) => hook(index, { hook_event_name: "Stop", background_tasks: [], session_crons: [], ...extra });
  const idle = (index = 0) => hook(index, { hook_event_name: "Notification", notification_type: "idle_prompt" });
  return { directory, manager, imported, launches, states, data, hook, stop, idle, historyCalls, updates, createManager,
    useRealContinuations() { options.dependencies!.resolveContinuation = resolveClaudeCodeContinuation; },
    setConfigDirectory(value: string) { configDirectory = value; },
    expectDisposalFailure(value: ClaudeCodeRuntimeManager) { expectedDisposalErrors.add(value); },
    pauseHistory() {
      let enter!: () => void;
      let release!: () => void;
      const entered = new Promise<void>((resolve) => { enter = resolve; });
      const gate = new Promise<void>((resolve) => { release = resolve; });
      beforeHistoryRead = () => { enter(); return gate; };
      return { entered, release() { beforeHistoryRead = undefined; release(); } };
    },
  };
}

test("idle history polls skip duplicate sidebar broadcasts but publish external changes", async (context) => {
  const f = await fixture(context, undefined, {}, 10);
  const { session } = await f.manager.open(f.directory);
  // A timer tick can publish an empty list while the session directory is being created.
  await eventually(() => f.updates.at(-1)?.some(item => item.id === session.id) === true, "opened session broadcast");
  const broadcasts = f.updates.length, polls = f.historyCalls.length;
  await eventually(() => f.historyCalls.length >= polls + 5, "idle polls");
  assert.equal(f.updates.length, broadcasts);
  f.imported.push({ ...session, path: join(f.directory, `${session.id}.jsonl`), title: "Changed externally" });
  await eventually(() => f.updates.at(-1)?.[0]?.title === "Changed externally", "external title change");
  const afterTitle = f.historyCalls.length;
  await eventually(() => f.historyCalls.length >= afterTitle + 3, "unchanged polls after title change");
  assert.equal(f.updates.length, broadcasts + 1);
  assert.equal((await f.manager.list(f.directory))[0]?.title, "Changed externally");
});

test("new native sessions preserve CLI interaction, replay and generation-scoped events", async (context) => {
  const f = await fixture(context);
  const opened = await f.manager.open(f.directory);
  assert.match(opened.session.id, /^[a-f0-9-]{36}$/);
  assert.equal(opened.session.engine, "claude-code");
  assert.equal(opened.session.activity, "starting");
  assert.equal(opened.session.processStatus, "running");
  assert.deepEqual(f.launches[0]!.args.slice(0, 2), ["--session-id", opened.session.id]);
  assert.equal(f.launches[0]!.args.includes("--print"), false);
  assert.equal(f.launches[0]!.env.CLAUDECODE, undefined);
  assert.equal(f.launches[0]!.env.ANTHROPIC_BASE_URL, "https://test-provider.invalid");
  assert.equal(f.launches[0]!.env.ANTHROPIC_API_KEY, "fake-test-key");
  const settings = JSON.parse(await readFile(f.launches[0]!.args[3]!, "utf8"));
  assert.equal(settings.hooks.Stop[0].hooks[0].type, "command");
  f.launches[0]!.pty.data("\u001b[31mClaude native TUI\u001b[0m");
  assert.equal(f.manager.get(opened.session.id)!.output, "\u001b[31mClaude native TUI\u001b[0m");
  assert.equal(f.data[0]!.data, "\u001b[31mClaude native TUI\u001b[0m");
  assert.equal(f.data[0]!.generation, opened.generation);
  assert.equal(f.data[0]!.sequence, 1);
  f.manager.write(opened.session.id, "hello\r");
  f.manager.resize(opened.session.id, 120, 40);
  assert.deepEqual(f.launches[0]!.pty.writes, ["hello\r"]);
  assert.deepEqual(f.launches[0]!.pty.sizes, [[120, 40]]);
});

test("snapshots carry the PTY size their replay was drawn at", async (context) => {
  const f = await fixture(context);
  const opened = await f.manager.open(f.directory);
  assert.deepEqual([opened.cols, opened.rows], [100, 30], "the size the PTY was spawned at");
  assert.deepEqual(f.launches[0]!.pty.sizes, []);
  f.manager.resize(opened.session.id, 132.7, 2);
  const current = f.manager.get(opened.session.id)!;
  assert.deepEqual([current.cols, current.rows], [132, 4], "the clamped size actually given to the PTY");
  assert.deepEqual(f.launches[0]!.pty.sizes, [[132, 4]]);
});

test("native deletion finalizes its real run window and retains usage outside the session registry", async (context) => {
  const f = await fixture(context), opened = await f.manager.open(f.directory);
  const project = claudeCodeProjectDirectory(join(f.directory, ".claude"), f.directory), path = join(project, `${opened.session.id}.jsonl`);
  await mkdir(project, { recursive: true });
  await writeFile(path, JSON.stringify({ type: "assistant", sessionId: opened.session.id, cwd: f.directory,
    timestamp: new Date().toISOString(), message: { id: "owned-response", model: "claude-sonnet", stop_reason: "end_turn",
      usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 40 } } }) + "\n");
  await f.manager.remove(f.directory, opened.session.id);
  const windows = await readClaudeUsageRunWindows(f.directory);
  assert.equal(windows.length, 1); assert.ok(windows[0]!.endedAt);
  const ledger = (await readFile(join(f.directory, "usage-claude-requests.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(ledger.length, 1); assert.equal(ledger[0].origin, "coil"); assert.equal(ledger[0].totalTokens, 160);
  assert.equal((await f.manager.list(f.directory)).length, 0);
  assert.equal((await readFile(path, "utf8")).includes("owned-response"), true);
});

test("native in-process session switches rotate accounting windows instead of owning prior history", async (context) => {
  const f = await fixture(context), opened = await f.manager.open(f.directory), next = "aa178122-cd64-483a-bd34-e994a7edb6ab";
  await f.hook(0, { hook_event_name: "SessionStart", source: "resume", session_id: next });
  const windows = await readClaudeUsageRunWindows(f.directory);
  assert.equal(windows.length, 2);
  assert.equal(windows[0]!.sessionId, opened.session.id); assert.ok(windows[0]!.endedAt);
  assert.equal(windows[1]!.sessionId, next); assert.equal(windows[1]!.endedAt, undefined);
  assert.equal(windows[0]!.generation, windows[1]!.generation);
});

test("native PTYs use their own color capabilities instead of the non-interactive host", async (context) => {
  const inherited = { TERM: "dumb", COLORTERM: "", NO_COLOR: "1", FORCE_COLOR: "0" };
  const f = await fixture(context, "2.1.314", inherited);
  await f.manager.open(f.directory);
  const env = f.launches[0]!.env;
  assert.equal(env.TERM, "xterm-256color");
  assert.equal(env.COLORTERM, "truecolor");
  assert.equal(Object.hasOwn(env, "NO_COLOR"), false);
  assert.equal(Object.hasOwn(env, "FORCE_COLOR"), false);
  assert.equal(env.CLAUDE_CONFIG_DIR, join(f.directory, ".claude"));
  assert.equal(env.ANTHROPIC_API_KEY, "fake-test-key");
  assert.deepEqual(inherited, { TERM: "dumb", COLORTERM: "", NO_COLOR: "1", FORCE_COLOR: "0" });
});

test("attachments are restricted to the selected renderer generation and never submit terminal input", async (context) => {
  const f = await fixture(context), owner = "window:attachment-test";
  const opened = await f.manager.open(f.directory, undefined, owner);
  const original = join(f.directory, "test ' file.txt"); await writeFile(original, "original");
  const prepared = await f.manager.prepareAttachments(opened.session.id, opened.generation, [{ kind: "path", path: original },
    { kind: "data", name: "shot.png", dataBase64: Buffer.from("screen bytes").toString("base64") }], owner);
  context.after(() => rm(dirname(prepared.paths[1]!), { recursive: true, force: true }));
  assert.equal(prepared.paths[0], await realpath(original)); assert.equal(await readFile(prepared.paths[1]!, "utf8"), "screen bytes");
  assert.deepEqual(f.launches[0]!.pty.writes, []);
  await assert.rejects(f.manager.prepareAttachments(opened.session.id, "stale-generation", [{ kind: "path", path: original }], owner), /会话已变化/);
  await assert.rejects(f.manager.prepareAttachments(opened.session.id, opened.generation, [{ kind: "path", path: original }], "window:other"), /会话已变化/);
  await f.manager.deactivate(owner);
  await assert.rejects(f.manager.prepareAttachments(opened.session.id, opened.generation, [{ kind: "path", path: original }], owner), /会话已变化/);
});

test("native screenshot fallback reads the host clipboard only for its attached desktop owner", async (context) => {
  const f = await fixture(context), owner = "window:clipboard-test";
  const opened = await f.manager.open(f.directory, undefined, owner); let reads = 0;
  const read = () => { reads += 1; return Buffer.from("PNG screenshot"); };
  await assert.rejects(f.manager.prepareClipboardImage(opened.session.id, opened.generation, "remote:browser", read), /浏览器不能读取/);
  await assert.rejects(f.manager.prepareClipboardImage(opened.session.id, opened.generation, "window:other", read), /会话已变化/);
  assert.equal(reads, 0);
  const result = await f.manager.prepareClipboardImage(opened.session.id, opened.generation, owner, read);
  context.after(() => rm(dirname(result!.paths[0]!), { recursive: true, force: true }));
  assert.equal(await readFile(result!.paths[0]!, "utf8"), "PNG screenshot");
  assert.equal(await f.manager.prepareClipboardImage(opened.session.id, opened.generation, owner, () => undefined), undefined);
  assert.deepEqual(f.launches[0]!.pty.writes, []);
});

test("screenshots move to OS tmp, survive session removal, and leave old persistent attachments untouched", async (context) => {
  const f = await fixture(context), owner = "window:temporary-screenshot";
  const legacy = join(f.directory, "claude-code", "attachments", "legacy", "old.png");
  await mkdir(dirname(legacy), { recursive: true }); await writeFile(legacy, "old screenshot");
  const opened = await f.manager.open(f.directory, undefined, owner);
  const prepared = await f.manager.prepareClipboardImage(opened.session.id, opened.generation, owner, () => Buffer.from("new screenshot"));
  const path = prepared!.paths[0]!;
  context.after(() => rm(dirname(path), { recursive: true, force: true }));
  assert.ok(path.startsWith(join(await realpath(tmpdir()), "coilcoil-claude-attachments-")));
  assert.equal(path.startsWith(`${await realpath(f.directory)}/`), false);
  await f.manager.remove(f.directory, opened.session.id);
  assert.equal(await readFile(path, "utf8"), "new screenshot");
  assert.equal(await readFile(legacy, "utf8"), "old screenshot");
  await f.manager.dispose(); assert.equal(await readFile(path, "utf8"), "new screenshot");
});

test("sidebar metadata refreshes do not rescan usage accounting, while hooks retain accounting boundaries", async (context) => {
  const f = await fixture(context);
  const opened = await f.manager.open(f.directory);
  const internal = f.manager as unknown as { accounting: { capture(...args: unknown[]): Promise<void> }; refresh(cwd: string): Promise<void> };
  let captures = 0;
  context.mock.method(internal.accounting, "capture", async () => { captures += 1; });
  const reads = f.historyCalls.length;
  await internal.refresh(f.directory); await internal.refresh(f.directory);
  assert.equal(captures, 0);
  assert.equal(f.historyCalls.length, reads + 2, "sidebar titles/session metadata still refresh");
  await f.hook(0, { hook_event_name: "UserPromptSubmit", prompt: "actual request", transcript_path: join(f.directory, `${opened.session.id}.jsonl`) });
  assert.ok(captures > 0, "a real hook still captures accounting metadata");
});

test("process presence stays live across task work, permission waits and idle, then stops on actual exit", async (context) => {
  const f = await fixture(context);
  const opened = await f.manager.open(f.directory);
  const state = () => f.manager.get(opened.session.id)!.session;
  for (const [event, activity] of [
    [{ hook_event_name: "UserPromptSubmit", prompt: "Work" }, "running"],
    [{ hook_event_name: "PermissionRequest", tool_name: "Bash" }, "waiting"],
    [{ hook_event_name: "Stop", background_tasks: [{ id: "monitor" }], session_crons: [] }, "waiting"],
    [{ hook_event_name: "Stop", background_tasks: [], session_crons: [] }, "idle"],
  ] as const) {
    await f.hook(0, event);
    assert.equal(state().activity, activity);
    assert.equal(state().processStatus, "running");
    assert.equal((await f.manager.list(f.directory))[0]!.processStatus, "running");
  }
  await f.manager.close(opened.session.id);
  assert.equal(state().processStatus, "stopped");
  assert.equal((await f.manager.list(f.directory))[0]!.processStatus, "stopped");
});

test("a failed close retains live process presence until the PTY confirms exit", async (context) => {
  const f = await fixture(context);
  const opened = await f.manager.open(f.directory);
  f.launches[0]!.pty.exitOnKill = false;
  await assert.rejects(f.manager.close(opened.session.id), /PTY 未报告进程退出/);
  const failed = f.manager.get(opened.session.id)!;
  assert.equal(failed.status, "running");
  assert.equal(failed.session.activity, "error");
  assert.equal(failed.session.processStatus, "running");
  assert.equal((await f.manager.list(f.directory))[0]!.processStatus, "running");
  f.launches[0]!.pty.exit(0);
  assert.equal(f.manager.get(opened.session.id)!.session.processStatus, "stopped");
});

test("removing a live registration closes its PTY but preserves official history across restart", async (context) => {
  const f = await fixture(context);
  const opened = await f.manager.open(f.directory);
  const path = join(f.directory, `${opened.session.id}.jsonl`);
  const content = '{"type":"assistant","message":"original history"}\n';
  await writeFile(path, content);
  f.imported.push({ ...opened.session, path });
  await f.manager.list(f.directory);

  await f.manager.remove(f.directory, opened.session.id.toUpperCase());
  assert.equal(f.launches[0]!.pty.signals.length, 1);
  assert.equal(f.manager.get(opened.session.id), undefined);
  assert.deepEqual(await f.manager.list(f.directory), []);
  assert.equal(await readFile(path, "utf8"), content);
  assert.deepEqual(await f.createManager().list(f.directory), []);
  await assert.rejects(f.manager.open(f.directory, opened.session.id), /未由 Coil 登记/);
});

test("a history read already in flight cannot restore deleted Coil membership", async (context) => {
  const f = await fixture(context);
  const opened = await f.manager.open(f.directory);
  f.imported.push({ ...opened.session, path: join(f.directory, `${opened.session.id}.jsonl`) });
  const gate = f.pauseHistory();
  const pending = f.manager.list(f.directory);
  await gate.entered;
  try { await f.manager.remove(f.directory, opened.session.id); }
  finally { gate.release(); }
  assert.deepEqual(await pending, []);
  assert.deepEqual(await f.manager.list(f.directory), []);
});

test("a failed process stop keeps its registration available for retry", async (context) => {
  const f = await fixture(context);
  const opened = await f.manager.open(f.directory);
  f.launches[0]!.pty.exitOnKill = false;
  await assert.rejects(f.manager.remove(f.directory, opened.session.id), /PTY 未报告进程退出/);
  assert.equal((await f.manager.list(f.directory))[0]!.id, opened.session.id);
  assert.equal(f.manager.get(opened.session.id)!.status, "running");
  f.launches[0]!.pty.exit(0);
  await f.manager.remove(f.directory, opened.session.id);
  assert.deepEqual(await f.manager.list(f.directory), []);
});

test("unsupported CLI versions return an update instruction before spawning", async (context) => {
  const f = await fixture(context, "2.1.138");
  const availability = await f.manager.availability();
  assert.equal(availability.available, false);
  assert.match(availability.reason!, /2\.1\.145/);
  await assert.rejects(f.manager.open(f.directory), /更新/);
  assert.deepEqual(f.launches, []);
});

test("concurrent workspace loads share discovery and an unavailable CLI has no refresh loop", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "coil-claude-discovery-flight-"));
  let calls = 0;
  let sessionsUpdated = 0;
  let resolveDiscovery!: () => void;
  const gate = new Promise<void>((resolve) => { resolveDiscovery = resolve; });
  const manager = new ClaudeCodeRuntimeManager({
    dataDir: directory, onData() {}, onState() {}, onSessions() { sessionsUpdated++; },
    dependencies: {
      refreshMs: 10,
      discover: async () => {
        calls++;
        if (calls === 1) await gate;
        return { availability: { available: false, reason: "CLI not installed" } };
      },
    },
  });
  context.after(async () => { await manager.dispose(); await rm(directory, { recursive: true, force: true }); });
  const available = manager.availability();
  const first = manager.list(directory);
  const second = manager.list(join(directory, "another-workspace"));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls, 1);
  resolveDiscovery();
  assert.equal((await available).available, false);
  assert.deepEqual(await first, []);
  assert.deepEqual(await second, []);
  assert.deepEqual(await manager.list(directory), []);
  await new Promise((resolve) => setTimeout(resolve, 35));
  assert.equal(calls, 1, "unavailable CLI was reprobed by sidebar refresh");
  assert.equal(sessionsUpdated, 0, "unavailable workspaces started background watches");
  await manager.availability();
  assert.equal(calls, 2, "explicit retry did not reprobe the CLI");
});

test("empty placeholders have unique stable paths and persist only in Coil metadata", async (context) => {
  const f = await fixture(context);
  const first = await f.manager.open(f.directory);
  const second = await f.manager.open(f.directory);
  assert.equal(first.session.path, `claude-code:${first.session.id}`);
  assert.notEqual(first.session.path, second.session.path);
  await f.manager.dispose();
  const file = JSON.parse(await readFile(join(f.directory, "claude-code", "owned-sessions.json"), "utf8"));
  const saved = file.sessions as ClaudeCodeSession[];
  assert.deepEqual(saved.map((session) => session.id).sort(), [first.session.id, second.session.id].sort());
  assert.equal(file.source, "coil");
  await assert.rejects(readFile(join(f.directory, ".claude", "projects", `${first.session.id}.jsonl`)), { code: "ENOENT" });
});

test("unregistered official history is never read, listed, or opened through the API", async (context) => {
  const f = await fixture(context);
  const external: ClaudeCodeSession = {
    id: "fa081ab5-7990-49a4-98e2-d1b480e33ae7", path: join(f.directory, "outside.jsonl"), cwd: f.directory,
    title: "External CLI history", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    messageCount: 4, engine: "claude-code", processStatus: "stopped", activity: "closed",
  };
  f.imported.push(external);
  assert.deepEqual(await f.manager.list(f.directory), []);
  await assert.rejects(f.manager.open(f.directory, external.id), /未由 Coil 登记/);
  assert.equal(f.historyCalls.length, 0);
  assert.deepEqual(f.launches, []);
  const owned = await f.manager.open(f.directory);
  assert.deepEqual((await f.manager.list(f.directory)).map((session) => session.id), [owned.session.id]);
  assert.equal(f.historyCalls.length > 0, true);
  assert.equal(f.historyCalls.every((call) => call.registrations.every((entry) => entry.id === owned.session.id)), true);
  await assert.rejects(f.manager.open(f.directory, external.id), /未由 Coil 登记/);
});

test("official transcript/title updates retain Coil ownership after restart and missing history", async (context) => {
  const f = await fixture(context);
  const opened = await f.manager.open(f.directory);
  const path = join(f.directory, "known-transcript.jsonl");
  f.imported.push({ ...opened.session, title: "Official renamed title", path, messageCount: 7, activity: "closed" });
  await f.manager.list(f.directory);
  await f.manager.dispose();
  const saved = JSON.parse(await readFile(join(f.directory, "claude-code", "owned-sessions.json"), "utf8"));
  assert.equal(saved.sessions[0].id, opened.session.id);
  assert.equal(saved.sessions[0].path, path);
  assert.equal(saved.sessions[0].hasTranscript, true);
  assert.equal(saved.sessions[0].source, "coil");
  assert.equal(Object.hasOwn(saved.sessions[0], "processStatus"), false, "process presence must not survive app restarts as metadata");
  const restored = f.createManager();
  assert.equal((await restored.list(f.directory))[0]!.title, "Official renamed title");
  assert.equal((await restored.list(f.directory))[0]!.processStatus, "stopped");
  f.imported.length = 0;
  const absent = await restored.list(f.directory);
  assert.equal(absent[0]!.id, opened.session.id);
  assert.equal(absent[0]!.title, "Official renamed title");
  assert.equal(f.historyCalls.at(-1)!.registrations[0]!.path, path);
  await restored.open(f.directory, opened.session.id);
  assert.deepEqual(f.launches.at(-1)!.args.slice(0, 2), ["--resume", opened.session.id], "missing known history became a new session");
});

test("registration scope follows the CLI config directory and never imports another provider's histories", async (context) => {
  const f = await fixture(context);
  const opened = await f.manager.open(f.directory);
  const calls = f.historyCalls.length;
  f.setConfigDirectory(join(f.directory, "other-provider-config"));
  await f.manager.availability();
  assert.deepEqual(await f.manager.list(f.directory), []);
  await assert.rejects(f.manager.open(f.directory, opened.session.id), /未由 Coil 登记/);
  assert.equal(f.historyCalls.length, calls);
  f.setConfigDirectory(join(f.directory, ".claude"));
  await f.manager.availability();
  assert.equal((await f.manager.list(f.directory))[0]!.id, opened.session.id);
});

test("opening a registered session uses one installation snapshot across a concurrent config switch", async (context) => {
  const f = await fixture(context);
  const originalConfig = join(f.directory, ".claude");
  const opened = await f.manager.open(f.directory);
  await f.manager.close(opened.session.id);
  await f.manager.list(f.directory);
  await new Promise((resolve) => setImmediate(resolve));
  const gate = f.pauseHistory();
  const opening = f.manager.open(f.directory, opened.session.id);
  await gate.entered;
  f.setConfigDirectory(join(f.directory, "new-config"));
  await f.manager.availability();
  gate.release();
  await opening;
  assert.equal(f.launches.at(-1)!.env.CLAUDE_CONFIG_DIR, originalConfig);
  const file = JSON.parse(await readFile(join(f.directory, "claude-code", "owned-sessions.json"), "utf8"));
  assert.equal(file.sessions.length, 1);
  assert.match(file.sessions[0].configDirectory, /\.claude$/);
});

test("a registry persistence failure during dispose still terminates every owned process", async (context) => {
  const f = await fixture(context);
  await f.manager.open(f.directory, undefined, "window:1");
  await f.manager.open(f.directory, undefined, "window:2");
  await mkdir(join(f.directory, "claude-code", "owned-sessions.json.tmp"));
  f.expectDisposalFailure(f.manager);
  await assert.rejects(f.manager.dispose(), (error) => error instanceof AggregateError);
  assert.equal(f.launches.every((launch) => launch.pty.signals.length === 1), true);
  assert.equal(f.manager.get(f.launches[0]!.args[1]!), undefined);
  assert.equal(f.manager.get(f.launches[1]!.args[1]!), undefined);
});

test("native resume grants ownership only after an event from Coil's actual PTY", async (context) => {
  const f = await fixture(context);
  const opened = await f.manager.open(f.directory);
  const externalId = "48465b89-c738-4141-b0f2-af8a0d082fa7";
  const path = join(f.directory, "external-resumed.jsonl");
  await f.hook(0, { hook_event_name: "SessionStart", source: "resume", session_id: externalId, transcript_path: path, host_pid: 999_999 });
  await assert.rejects(f.manager.open(f.directory, externalId), /未由 Coil 登记/);
  await f.hook(0, { hook_event_name: "SessionStart", source: "resume", session_id: externalId, transcript_path: path, cwd: f.directory });
  const sessions = await f.manager.list(f.directory);
  assert.deepEqual(new Set(sessions.map((session) => session.id)), new Set([opened.session.id, externalId]));
  assert.equal(sessions.find((session) => session.id === opened.session.id)!.processStatus, "stopped");
  assert.equal(sessions.find((session) => session.id === externalId)!.processStatus, "running");
  assert.equal(f.manager.get(externalId)!.generation, opened.generation);
  const file = JSON.parse(await readFile(join(f.directory, "claude-code", "owned-sessions.json"), "utf8"));
  assert.equal(file.sessions.find((session: { id: string }) => session.id === externalId).origin, "native-resume");
  assert.equal(file.sessions.find((session: { id: string }) => session.id === externalId).path, path);
  assert.equal(file.sessions.find((session: { id: string }) => session.id === externalId).hasTranscript, false);
  await f.hook(0, { hook_event_name: "SessionStart", source: "resume", session_id: opened.session.id });
  assert.equal(f.manager.get(opened.session.id)!.session.activity, "starting");
  assert.equal(f.manager.get(opened.session.id)!.session.processStatus, "running");
});

test("workspace aliases share physical session identity while sidebar updates preserve requested paths", async (context) => {
  const f = await fixture(context);
  const alias = join(f.directory, "workspace-link");
  await symlink(f.directory, alias);
  const opened = await f.manager.open(alias);
  assert.equal(opened.session.cwd, alias);
  f.imported.push({ ...opened.session, cwd: await realpath(f.directory), path: join(f.directory, "official.jsonl"), title: "Imported title", activity: "closed" });
  const first = await f.manager.list(alias);
  const second = await f.manager.list(alias);
  assert.equal(first.length, 1);
  assert.equal(second.length, 1);
  assert.equal(second[0]!.cwd, alias);
  assert.equal(second[0]!.activity, "starting");
  assert.equal(second[0]!.processStatus, "running", "history refresh must preserve live PTY presence");
  assert.equal(f.manager.get(opened.session.id)!.session.cwd, alias);
  await f.manager.open(f.directory, opened.session.id);
  assert.equal(f.launches.length, 1, "alias reopened a second owner for the same session");
});

test("switching views preserves running, permission-waiting and login-starting processes", async (context) => {
  const f = await fixture(context);
  const login = await f.manager.open(f.directory);
  await f.manager.deactivate();
  assert.deepEqual(f.launches[0]!.pty.signals, []);
  await f.manager.open(f.directory, login.session.id);
  assert.equal(f.launches.length, 1);
  await f.hook(0, { hook_event_name: "UserPromptSubmit", prompt: "Implement feature" });
  assert.equal(f.manager.get(login.session.id)!.session.activity, "running");
  const other = await f.manager.open(f.directory);
  assert.deepEqual(f.launches[0]!.pty.signals, []);
  await f.hook(0, { hook_event_name: "PermissionRequest", tool_name: "Bash" });
  assert.equal(f.manager.get(login.session.id)!.session.activity, "waiting");
  await f.manager.open(f.directory, login.session.id);
  assert.equal(f.manager.get(other.session.id)!.status, "running");
  assert.equal(f.launches.length, 2);
});

test("Stop is provisional; only official idle confirmation closes an inactive process", async (context) => {
  const f = await fixture(context);
  const opened = await f.manager.open(f.directory);
  await f.hook(0, { hook_event_name: "UserPromptSubmit", prompt: "Work" });
  await f.manager.deactivate();
  await f.stop();
  assert.equal(f.manager.get(opened.session.id)!.session.activity, "idle");
  assert.deepEqual(f.launches[0]!.pty.signals, []);
  // Another Stop hook may have continued the agent; no output heuristic wins.
  await f.hook(0, { hook_event_name: "PreToolUse", tool_name: "Bash" });
  assert.equal(f.manager.get(opened.session.id)!.session.activity, "running");
  await f.stop();
  await f.idle();
  await eventually(() => f.manager.get(opened.session.id)!.status === "exited", "idle process did not close");
  assert.equal(f.launches[0]!.pty.signals.length, 1);
});

test("late idle notifications cannot discard unsubmitted input or stop a newer turn", async (context) => {
  const f = await fixture(context);
  const opened = await f.manager.open(f.directory);
  await f.stop(); await f.idle();
  f.manager.write(opened.session.id, "draft that has not been submitted");
  await f.manager.deactivate();
  await f.idle();
  assert.deepEqual(f.launches[0]!.pty.signals, []);
  await f.hook(0, { hook_event_name: "UserPromptSubmit", prompt: "Submitted new turn" });
  await f.idle();
  assert.equal(f.manager.get(opened.session.id)!.session.activity, "running");
  assert.deepEqual(f.launches[0]!.pty.signals, []);
  await f.stop(); await f.idle();
  await eventually(() => f.manager.get(opened.session.id)!.status === "exited", "confirmed finished turn did not close");
});

test("monitor and cron waiting survive Stop, silent output and idle notifications", async (context) => {
  const f = await fixture(context);
  const opened = await f.manager.open(f.directory);
  await f.manager.deactivate();
  await f.stop(0, { background_tasks: [{ id: "watch", type: "monitor", status: "running" }] });
  await f.idle();
  assert.equal(f.manager.get(opened.session.id)!.session.activity, "waiting");
  assert.deepEqual(f.launches[0]!.pty.signals, []);
  await f.stop(0, { session_crons: [{ id: "cron" }] });
  await f.idle();
  assert.deepEqual(f.launches[0]!.pty.signals, []);
  // An older CLI without explicit background registries is retained safely.
  await f.hook(0, { hook_event_name: "Stop" });
  await f.idle();
  assert.deepEqual(f.launches[0]!.pty.signals, []);
  await f.stop();
  await f.idle();
  await eventually(() => f.manager.get(opened.session.id)!.status === "exited", "finished monitor did not converge");
});

test("selected idle stays live, repeated open does not kill it, and detach resumes original history", async (context) => {
  const f = await fixture(context);
  const opened = await f.manager.open(f.directory);
  await f.stop(); await f.idle();
  await f.manager.open(f.directory, opened.session.id);
  assert.equal(f.launches.length, 1);
  assert.deepEqual(f.launches[0]!.pty.signals, []);
  f.imported.push({ ...opened.session, path: join(f.directory, "official.jsonl"), title: "Official generated title", activity: "closed" });
  await f.manager.list(f.directory);
  await f.manager.deactivate();
  assert.equal(f.manager.get(opened.session.id)!.status, "exited");
  assert.equal(f.manager.get(opened.session.id)!.session.processStatus, "stopped");
  const resumed = await f.manager.open(f.directory, opened.session.id);
  assert.equal(resumed.session.processStatus, "running");
  assert.deepEqual(f.launches[1]!.args.slice(0, 2), ["--resume", opened.session.id]);
  assert.notEqual(resumed.generation, opened.generation);
  assert.equal(resumed.session.title, "Official generated title");
  await f.hook(0, { hook_event_name: "Stop" }, 404);
  assert.equal(f.manager.get(opened.session.id)!.generation, resumed.generation);
});

test("independent desktop and remote views cannot detach each other's idle native process", async (context) => {
  const f = await fixture(context);
  const opened = await f.manager.open(f.directory, undefined, "window:1");
  await f.stop(); await f.idle();
  await f.manager.open(f.directory, opened.session.id, "remote:phone");
  assert.equal(f.launches.length, 1);
  await f.manager.deactivate("remote:phone");
  assert.equal(f.manager.get(opened.session.id)!.status, "running");
  assert.deepEqual(f.launches[0]!.pty.signals, []);
  await f.manager.open(f.directory, undefined, "remote:phone");
  assert.equal(f.manager.get(opened.session.id)!.status, "running");
  await f.manager.deactivate("window:1");
  assert.equal(f.manager.get(opened.session.id)!.status, "exited");
  assert.equal(f.launches[0]!.pty.signals.length, 1);
});

test("native session re-key updates every attached owner before idle cleanup", async (context) => {
  const f = await fixture(context);
  const opened = await f.manager.open(f.directory, undefined, "window:1");
  await f.manager.open(f.directory, opened.session.id, "window:2");
  const nextId = "17813c4b-58cc-4421-b147-254f5dd8db72";
  await f.hook(0, { hook_event_name: "SessionStart", source: "clear", session_id: nextId });
  await f.hook(0, { hook_event_name: "Stop", session_id: nextId, background_tasks: [], session_crons: [] });
  await f.hook(0, { hook_event_name: "Notification", session_id: nextId, notification_type: "idle_prompt" });
  await f.manager.deactivate("window:1");
  assert.equal(f.manager.get(nextId)!.status, "running");
  await f.manager.deactivate("window:2");
  assert.equal(f.manager.get(nextId)!.status, "exited");
});

test("a close waits for actual PTY exit and serialized reopen cannot overlap transcript owners", async (context) => {
  const f = await fixture(context);
  const opened = await f.manager.open(f.directory);
  f.launches[0]!.pty.exitOnKill = false;
  let closed = false;
  const close = f.manager.close(opened.session.id).then(() => { closed = true; });
  const reopen = f.manager.open(f.directory, opened.session.id);
  await eventually(() => f.launches[0]!.pty.signals.length === 1, "close signal was not sent");
  assert.equal(closed, false);
  assert.equal(f.launches.length, 1);
  f.launches[0]!.pty.exit(0);
  await close;
  await reopen;
  assert.equal(f.launches.length, 2);
});

test("native session changes keep the PTY generation and reject inherited child hooks", async (context) => {
  const f = await fixture(context);
  const opened = await f.manager.open(f.directory);
  const nextId = "b6ba22ea-55f8-4505-a65d-dc91650a319b";
  await f.hook(0, { hook_event_name: "SessionStart", source: "fork", session_id: nextId, host_pid: 999_999 });
  assert.equal(f.manager.get(opened.session.id)!.session.id, opened.session.id);
  await f.hook(0, { hook_event_name: "SessionStart", source: "clear", session_id: nextId });
  const switched = f.manager.get(nextId)!;
  assert.equal(switched.generation, opened.generation);
  assert.equal(f.manager.get(opened.session.id)!.session.id, nextId);
  f.manager.write(opened.session.id, "in-flight key");
  assert.equal(f.launches[0]!.pty.writes.at(-1), "in-flight key");
  await f.hook(0, { hook_event_name: "Stop", background_tasks: [], session_crons: [] });
  assert.equal(f.manager.get(nextId)!.session.activity, "starting", "old session hooks changed the new session");
});

test("normal compact keeps the native UUID and restores the same transcript after restarting Coil", async (context) => {
  const f = await fixture(context), opened = await f.manager.open(f.directory);
  const path = join(f.directory, ".claude", "projects", "workspace", `${opened.session.id}.jsonl`);
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, '{"type":"summary","summary":"compacted context"}\n');
  f.imported.push({ ...opened.session, path, title: "Original conversation", createdAt: "2026-10-01T00:00:00Z" });
  await f.manager.list(f.directory);
  await f.hook(0, { hook_event_name: "SessionStart", source: "compact", session_id: opened.session.id.toUpperCase(), transcript_path: path });
  assert.equal(f.manager.get(opened.session.id)?.session.id, opened.session.id);
  assert.equal(f.manager.get(opened.session.id)?.generation, opened.generation);
  assert.deepEqual((await f.manager.list(f.directory)).map((session) => session.id), [opened.session.id]);
  await f.manager.close(opened.session.id);
  await f.manager.dispose();
  const restarted = f.createManager();
  await restarted.open(f.directory, opened.session.id);
  assert.deepEqual(f.launches.at(-1)!.args.slice(0, 2), ["--resume", opened.session.id]);
  assert.match(await readFile(path, "utf8"), /compacted context/);
});

test("a compact UUID rollover replaces the visible registration and resumes the new UUID after restart", async (context) => {
  const f = await fixture(context), opened = await f.manager.open(f.directory);
  const id = "af7ac51d-71ab-4f70-9c47-61f8977f15de";
  const originalPath = join(f.directory, ".claude", "projects", "workspace", `${opened.session.id}.jsonl`);
  const path = join(originalPath, "..", `${id}.jsonl`);
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(originalPath, '{"type":"user","message":{"content":"original context"}}\n');
  await writeFile(path, '{"type":"summary","summary":"compacted continuation"}\n');
  const original = { ...opened.session, path: originalPath, title: "Keep this conversation", createdAt: "2026-10-01T00:00:00Z" };
  f.imported.push(original);
  await f.manager.list(f.directory);
  await f.hook(0, { hook_event_name: "SessionStart", source: "compact", session_id: id, transcript_path: path, host_pid: 999_999 });
  assert.equal(f.manager.get(id), undefined, "a child process cannot redirect the conversation");
  f.imported.splice(0, f.imported.length, { ...original, id, path, createdAt: "2026-11-04T00:00:00Z" });
  await f.hook(0, { hook_event_name: "SessionStart", source: "compact", session_id: id.toUpperCase(), transcript_path: path });
  const current = f.manager.get(id)!;
  assert.equal(current.generation, opened.generation);
  assert.equal(f.manager.get(opened.session.id)?.session.id, id, "in-flight input aliases follow the compact continuation");
  const listed = await f.manager.list(f.directory);
  assert.deepEqual(listed.map((session) => session.id), [id]);
  assert.equal(listed[0]!.title, original.title);
  assert.equal(listed[0]!.createdAt, original.createdAt);
  await f.manager.close(id);
  await f.manager.dispose();
  const restarted = f.createManager();
  assert.deepEqual((await restarted.list(f.directory)).map((session) => session.id), [id]);
  await restarted.open(f.directory, id);
  assert.deepEqual(f.launches.at(-1)!.args.slice(0, 2), ["--resume", id]);
  assert.match(await readFile(originalPath, "utf8"), /original context/);
  assert.match(await readFile(path, "utf8"), /compacted continuation/);
});

test("compact followed by immediate exit still resumes without waiting for the first metadata refresh", async (context) => {
  for (const changesId of [false, true]) {
    const f = await fixture(context), opened = await f.manager.open(f.directory);
    const id = changesId ? "ee6cedde-b025-4051-af14-50b651eed3c4" : opened.session.id;
    await f.hook(0, { hook_event_name: "SessionStart", source: "compact", session_id: id });
    await f.manager.close(id);
    await f.manager.dispose();
    const restarted = f.createManager();
    await restarted.open(f.directory, id);
    assert.deepEqual(f.launches.at(-1)!.args.slice(0, 2), ["--resume", id]);
  }
});

test("continued-in without any hook follows the actual transcript before close and survives a Coil restart", async (context) => {
  const f = await fixture(context), opened = await f.manager.open(f.directory);
  const nextId = "f974cafd-6d1e-4fe9-bb4c-45f61ecb5477";
  const root = claudeCodeProjectDirectory(join(f.directory, ".claude"), f.directory);
  const source = join(root, `${opened.session.id}.jsonl`), target = join(root, `${nextId}.jsonl`);
  await mkdir(root, { recursive: true });
  const row = (id: string, content: string) => ({ type: "user", sessionId: id, cwd: f.directory,
    timestamp: new Date().toISOString(), message: { content } });
  await writeFile(source, JSON.stringify(row(opened.session.id, "old content")) + "\n");
  f.imported.push({ ...opened.session, path: source, title: "Keep current logical conversation" });
  await f.manager.list(f.directory);
  await writeFile(target, JSON.stringify(row(nextId, "LATEST continuation content")) + "\n");
  await writeFile(source, JSON.stringify({ type: "continued-in", sessionId: opened.session.id, continuedInSessionId: nextId, timestamp: new Date().toISOString() }) + "\n", { flag: "a" });
  f.useRealContinuations();
  await f.manager.close(opened.session.id);
  assert.equal(f.manager.get(opened.session.id)?.session.id, nextId);
  assert.deepEqual((await f.manager.list(f.directory)).map((session) => session.id), [nextId]);
  await f.manager.dispose();
  f.imported.splice(0, f.imported.length, { ...opened.session, id: nextId, path: target, title: "Keep current logical conversation" });
  const restarted = f.createManager();
  await restarted.open(f.directory, nextId);
  assert.deepEqual(f.launches.at(-1)!.args.slice(0, 2), ["--resume", nextId]);
  assert.match(await readFile(target, "utf8"), /LATEST continuation content/);
  assert.match(await readFile(source, "utf8"), /continued-in/);
});

test("cold reopen resolves a persisted old UUID through continued-in without resurrecting a deleted registration", async (context) => {
  const f = await fixture(context), opened = await f.manager.open(f.directory);
  const nextId = "fa904662-cd5f-4514-8af4-00d3ce54eac1";
  const root = claudeCodeProjectDirectory(join(f.directory, ".claude"), f.directory);
  const source = join(root, `${opened.session.id}.jsonl`), target = join(root, `${nextId}.jsonl`);
  await mkdir(root, { recursive: true });
  const row = (id: string) => ({ type: "user", sessionId: id, cwd: f.directory, message: { content: "recoverable" } });
  await writeFile(source, JSON.stringify(row(opened.session.id)) + "\n");
  f.imported.push({ ...opened.session, path: source });
  await f.manager.list(f.directory);
  // Simulate a previously saved registry whose process ended before the link was observed.
  await f.manager.close(opened.session.id);
  await f.manager.dispose();
  await writeFile(target, JSON.stringify(row(nextId)) + "\n");
  await writeFile(source, JSON.stringify({ type: "continued-in", sessionId: opened.session.id, continuedInSessionId: nextId }) + "\n", { flag: "a" });
  f.useRealContinuations();
  f.imported.splice(0, f.imported.length, { ...opened.session, id: nextId, path: target });
  const restarted = f.createManager();
  await restarted.open(f.directory, opened.session.id);
  assert.deepEqual(f.launches.at(-1)!.args.slice(0, 2), ["--resume", nextId]);
  assert.deepEqual((await restarted.list(f.directory)).map((session) => session.id), [nextId]);
  await restarted.remove(f.directory, nextId);
  await assert.rejects(f.createManager().open(f.directory, opened.session.id), /未由 Coil 登记/);
});

test("an explicit native resume supersedes old continuation links until a new link is written", async (context) => {
  const f = await fixture(context), opened = await f.manager.open(f.directory);
  const prior = "f1d6f73e-989c-459e-afd0-a3c0eb6fcbba", later = "f3d506ed-95ab-4c4b-be6c-d841a61ae39f";
  const root = claudeCodeProjectDirectory(join(f.directory, ".claude"), f.directory);
  const source = join(root, `${prior}.jsonl`), previousTarget = join(root, `${opened.session.id}.jsonl`), target = join(root, `${later}.jsonl`);
  await mkdir(root, { recursive: true });
  const row = (id: string) => ({ type: "user", sessionId: id, cwd: f.directory, message: { content: "recoverable context" } });
  await writeFile(previousTarget, JSON.stringify(row(opened.session.id)) + "\n");
  await writeFile(source, JSON.stringify(row(prior)) + "\n" + JSON.stringify({ type: "continued-in", sessionId: prior,
    continuedInSessionId: opened.session.id, timestamp: "2026-01-01T00:00:00Z" }) + "\n");
  f.imported.push({ ...opened.session, path: previousTarget });
  await f.manager.list(f.directory);
  await f.hook(0, { hook_event_name: "SessionStart", source: "startup" });
  await f.hook(0, { hook_event_name: "SessionStart", source: "resume", session_id: prior, transcript_path: source });
  f.useRealContinuations();
  f.imported.push({ ...opened.session, id: prior, path: source });
  await f.manager.close(prior);
  assert.equal(f.manager.get(prior)?.session.id, prior, "an old marker must not undo the user's native /resume choice");
  await f.manager.dispose();
  const restarted = f.createManager();
  await restarted.open(f.directory, prior);
  assert.deepEqual(f.launches.at(-1)!.args.slice(0, 2), ["--resume", prior]);
  await writeFile(target, JSON.stringify(row(later)) + "\n");
  await writeFile(source, JSON.stringify({ type: "continued-in", sessionId: prior, continuedInSessionId: later,
    timestamp: new Date(Date.now() + 1).toISOString() }) + "\n", { flag: "a" });
  await restarted.close(prior);
  assert.equal(restarted.get(prior)?.session.id, later, "new handoffs written after the explicit selection still follow the latest identity");
});

test("real exit errors stay visible and disposal revokes callbacks and kills all live PTYs", async (context) => {
  const f = await fixture(context);
  const first = await f.manager.open(f.directory);
  f.launches[0]!.pty.exit(23);
  assert.equal(f.manager.get(first.session.id)!.session.activity, "error");
  assert.equal(f.manager.get(first.session.id)!.session.processStatus, "stopped");
  assert.match(f.manager.get(first.session.id)!.error!, /exit 23/);
  const second = await f.manager.open(f.directory);
  const oldDataCount = f.data.length;
  await f.manager.dispose();
  assert.equal(f.launches[1]!.pty.signals.length, 1);
  f.launches[1]!.pty.data("late data");
  assert.equal(f.data.length, oldDataCount);
  assert.equal(f.manager.get(second.session.id), undefined);
  await assert.rejects(f.manager.open(f.directory), /已关闭/);
});

test("the generated packaged-safe helper sends neutral hooks with the owning CLI PID", async (context) => {
  const f = await fixture(context);
  const opened = await f.manager.open(f.directory);
  const settings = JSON.parse(await readFile(f.launches[0]!.args[3]!, "utf8"));
  const invocation = settings.hooks.UserPromptSubmit[0].hooks[0];
  // Run a hook exactly as Claude does: an exec-form child of the CLI process. This
  // test's fake PTY id is replaced with our real PID for ancestry verification.
  Object.defineProperty(f.launches[0]!.pty, "pid", { value: process.pid });
  const child = spawnChild(invocation.command, invocation.args, {
    env: { ...process.env, ...f.launches[0]!.env }, stdio: ["pipe", "pipe", "pipe"],
  });
  child.stdin.end(JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: opened.session.id, prompt: "Native helper title" }));
  let stdout = ""; child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString(); });
  const code = await new Promise((resolve) => child.once("exit", resolve));
  assert.equal(code, 0);
  assert.equal(stdout, "", "hook injected text or decisions into Claude context");
  assert.equal(f.manager.get(opened.session.id)!.session.activity, "running");
  assert.equal(f.manager.get(opened.session.id)!.session.title, "Native helper title");
});
