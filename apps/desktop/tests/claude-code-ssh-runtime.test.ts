import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { ClaudeCodeOwnedSessions } from "../src/main/claude-code-owned-sessions.ts";
import { ClaudeCodeRuntimeManager, type ClaudeCodeRuntimeOptions } from "../src/main/claude-code-runtime.ts";
import { sshClaudeSessionId } from "../src/main/claude-code-target.ts";
import type { ClaudeCodeHookEvent } from "../src/main/claude-code-hooks.ts";
import type { SshClaudeExit, SshClaudeMetadata, SshClaudePty, StartSshClaudeOptions } from "../src/main/claude-code-ssh.ts";
import type { ClaudeCodeDataEvent, ClaudeCodeSession, ClaudeCodeSshTarget, ClaudeCodeTerminalSnapshot } from "../src/shared/claude-code.ts";

const CONFIG = "/home/remote/.claude";
const TARGET: ClaudeCodeSshTarget = { hostAlias: "orb", remoteCwd: "/home/remote/project" };
const STAMP = "2026-11-02T00:00:00.000Z";
let nextPid = 40_000;

function metadata(id: string, cwd = TARGET.remoteCwd, hasTranscript = false): SshClaudeMetadata {
  return { id, cwd, configDirectory: CONFIG, title: "Claude Code 新会话", createdAt: STAMP, updatedAt: STAMP,
    messageCount: 0, hasTranscript, ...(hasTranscript ? { path: `${CONFIG}/projects/remote/${id}.jsonl` } : {}) };
}

class FakeSshPty {
  readonly pid = nextPid++;
  readonly remotePid = nextPid++;
  connected = true;
  metadata: SshClaudeMetadata;
  readonly initialMetadata: SshClaudeMetadata;
  readonly writes: string[] = [];
  readonly sizes: number[][] = [];
  closeCalls = 0;
  autoExitOnClose = true;
  closeFailure?: Error;
  private exit?: SshClaudeExit;
  private readonly dataListeners = new Set<(data: string) => void>();
  private readonly exitListeners = new Set<(event: SshClaudeExit) => void>();
  private finishClose!: () => void;
  private readonly closed = new Promise<void>((resolve) => { this.finishClose = resolve; });

  constructor(readonly options: StartSshClaudeOptions) { this.metadata = metadata(options.id, options.target.remoteCwd, options.resume); this.initialMetadata = this.metadata; }
  onData(listener: (data: string) => void) { this.dataListeners.add(listener); return { dispose: () => this.dataListeners.delete(listener) }; }
  onExit(listener: (event: SshClaudeExit) => void) {
    this.exitListeners.add(listener);
    if (this.exit) queueMicrotask(() => listener(this.exit!));
    return { dispose: () => this.exitListeners.delete(listener) };
  }
  write(value: string) { this.writes.push(value); }
  resize(cols: number, rows: number) { this.sizes.push([cols, rows]); }
  kill() { void this.close(); }
  data(value: string) { for (const listener of this.dataListeners) listener(value); }
  hook(event: Omit<ClaudeCodeHookEvent, "host_pid" | "session_id"> & Partial<Pick<ClaudeCodeHookEvent, "host_pid" | "session_id">>) {
    this.options.onHook({ host_pid: this.remotePid, session_id: this.metadata.id, ...event });
  }
  update(value: SshClaudeMetadata) { this.metadata = value; this.options.onMetadata(value); }
  disconnect(reason = "SSH connection lost; remote process exit unconfirmed") {
    this.connected = false;
    this.options.onDisconnect?.(reason);
  }
  confirmExit(exitCode = 0) {
    if (!this.exit) {
      this.connected = false;
      this.exit = { exitCode, remoteConfirmed: true, cleanup: { verified: true, residualPids: [], errors: [] } };
      for (const listener of this.exitListeners) listener(this.exit);
    }
    this.finishClose();
  }
  async close() {
    this.closeCalls++;
    if (this.closeFailure) throw this.closeFailure;
    if (this.autoExitOnClose) this.confirmExit();
    await this.closed;
  }
}

async function eventually(condition: () => boolean, message: string) {
  const deadline = Date.now() + 2_000;
  while (!condition()) {
    if (Date.now() > deadline) assert.fail(message);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "coil-ssh-runtime-")), cwd = join(root, "workspace");
  await mkdir(cwd);
  const launches: FakeSshPty[] = [], states: ClaudeCodeTerminalSnapshot[] = [], data: ClaudeCodeDataEvent[] = [];
  const logs: string[] = [], managers: ClaudeCodeRuntimeManager[] = [];
  let discoveryCalls = 0;
  let startup: ((remote: FakeSshPty) => void) | undefined;
  const options: ClaudeCodeRuntimeOptions = {
    dataDir: root, onSessions() {}, onState: (state) => states.push(state), onData: (event) => data.push(event),
    log: (message) => logs.push(message),
    dependencies: {
      discover: async () => { discoveryCalls++; return { availability: { available: false, reason: "No local Claude CLI" } }; },
      history: () => { throw new Error("Remote sessions must not read local official history"); },
      spawn: () => { throw new Error("Remote sessions must not spawn local Claude"); },
      processTree: () => { throw new Error("Remote PIDs must not enter local process-tree cleanup"); },
      startSsh: async (request) => {
        const remote = new FakeSshPty(request);
        launches.push(remote);
        startup?.(remote);
        return remote as unknown as SshClaudePty;
      },
      refreshMs: 60_000,
    },
  };
  const createManager = () => { const manager = new ClaudeCodeRuntimeManager(options); managers.push(manager); return manager; };
  const seed = (target = TARGET, nativeSessionId = randomUUID(), verified = false) => {
    const id = sshClaudeSessionId(target.hostAlias, nativeSessionId);
    const session: ClaudeCodeSession = { id, nativeSessionId, cwd, ssh: target, path: `claude-code:${id}`,
      title: `Owned ${target.hostAlias}`, createdAt: STAMP, updatedAt: STAMP, messageCount: 0,
      engine: "claude-code", activity: "closed", processStatus: "stopped" };
    const registry = new ClaudeCodeOwnedSessions(join(root, "claude-code"));
    registry.register(session, CONFIG, "created", `${CONFIG}/projects/remote/${nativeSessionId}.jsonl`, verified);
    registry.flush();
    return session;
  };
  t.after(async () => {
    for (const remote of launches) { remote.closeFailure = undefined; remote.confirmExit(); }
    for (const manager of managers) await manager.dispose();
    await rm(root, { recursive: true, force: true });
  });
  return { root, cwd, launches, states, data, logs, createManager, seed,
    discoveryCalls: () => discoveryCalls, onStartup: (callback: typeof startup) => { startup = callback; } };
}

test("SSH sessions list and launch without a local Claude installation or local history scan", async (t) => {
  const f = await fixture(t), owned = f.seed(), manager = f.createManager();
  assert.deepEqual((await manager.list(f.cwd)).map(session => session.id), [owned.id]);
  assert.equal(f.launches.length, 0, "Cached sidebar listing must not establish SSH connections");
  await assert.rejects(manager.open(f.cwd), /No local Claude CLI/);
  const opened = await manager.open(f.cwd, undefined, "window", TARGET);
  assert.equal(opened.session.cwd, f.cwd);
  assert.deepEqual(opened.session.ssh, TARGET);
  assert.equal(opened.session.id, sshClaudeSessionId("orb", opened.session.nativeSessionId!));
  assert.equal(opened.session.path, `claude-code:${opened.session.id}`);
  assert.equal(opened.session.processStatus, "running");
  assert.equal(f.launches[0]!.options.resume, false);
  assert.equal(f.discoveryCalls(), 1);
  const remote = f.launches[0]!;
  remote.data("\u001b[33mRemote Claude\u001b[0m");
  manager.write(opened.session.id, "hello\r");
  manager.resize(opened.session.id, 120, 40);
  assert.deepEqual(remote.writes, ["hello\r"]);
  assert.deepEqual(remote.sizes, [[120, 40]]);
  assert.equal(manager.get(opened.session.id)?.output, "\u001b[33mRemote Claude\u001b[0m");
  assert.equal(f.data[0]?.sessionId, opened.session.id);
  assert.equal(f.data[0]?.generation, opened.generation);
});

test("remote hooks are authenticated against remote Claude PID, never the local SSH PID", async (t) => {
  const f = await fixture(t), manager = f.createManager();
  const opened = await manager.open(f.cwd, undefined, "window", TARGET), remote = f.launches[0]!;
  remote.hook({ hook_event_name: "UserPromptSubmit", host_pid: remote.pid, prompt: "wrong process" });
  assert.equal(manager.get(opened.session.id)?.session.activity, "starting");
  assert.equal(manager.get(opened.session.id)?.session.messageCount, 0);
  remote.hook({ hook_event_name: "UserPromptSubmit", host_pid: remote.remotePid, prompt: "Actual remote turn" });
  assert.equal(manager.get(opened.session.id)?.session.activity, "running");
  assert.equal(manager.get(opened.session.id)?.session.title, "Actual remote turn");
  assert.equal(manager.get(opened.session.id)?.session.messageCount, 1);
  assert.equal(f.logs.filter(message => message.includes("进程归属不匹配")).length, 1);
});

test("the same official UUID on two SSH hosts launches independently and resumes by native ID", async (t) => {
  const f = await fixture(t), nativeId = randomUUID();
  const first = f.seed(TARGET, nativeId, true), second = f.seed({ ...TARGET, hostAlias: "production" }, nativeId, true);
  const manager = f.createManager();
  const one = await manager.open(f.cwd, first.id, "first-window");
  const two = await manager.open(f.cwd, second.id, "second-window");
  assert.notEqual(one.session.id, two.session.id);
  assert.deepEqual(f.launches.map(remote => [remote.options.target.hostAlias, remote.options.id, remote.options.resume]),
    [["orb", nativeId, true], ["production", nativeId, true]]);
  assert.equal((await manager.list(f.cwd)).length, 2);
  await manager.close(first.id);
  assert.equal(manager.get(second.id)?.status, "running");
  const resumed = await manager.open(f.cwd, first.id, "first-window");
  assert.notEqual(resumed.generation, one.generation);
  assert.equal(f.launches[2]?.options.id, nativeId);
  assert.equal(f.launches[2]?.options.resume, true);
});

test("switching away preserves active remote work and closes only confirmed idle sessions", async (t) => {
  const f = await fixture(t), manager = f.createManager();
  const first = await manager.open(f.cwd, undefined, "window", TARGET), remote = f.launches[0]!;
  remote.hook({ hook_event_name: "UserPromptSubmit", prompt: "Work remotely" });
  const second = await manager.open(f.cwd, undefined, "window", TARGET);
  assert.equal(remote.closeCalls, 0);
  assert.equal(manager.get(first.session.id)?.status, "running");
  const returned = await manager.open(f.cwd, first.session.id, "window");
  assert.equal(returned.generation, first.generation);
  assert.equal(f.launches.length, 2);
  remote.hook({ hook_event_name: "Stop", background_tasks: [{ id: "monitor" }], session_crons: [] });
  remote.hook({ hook_event_name: "Notification", notification_type: "idle_prompt" });
  await manager.deactivate("window");
  assert.equal(remote.closeCalls, 0, "Native background monitors keep the remote terminal alive");
  await manager.open(f.cwd, first.session.id, "window");
  remote.hook({ hook_event_name: "Stop", background_tasks: [], session_crons: [] });
  remote.hook({ hook_event_name: "Notification", notification_type: "idle_prompt" });
  await manager.deactivate("window");
  assert.equal(manager.get(first.session.id)?.status, "exited");
  assert.equal(manager.get(second.session.id)?.status, "running");
});

test("SSH disconnect retains unconfirmed running state until remote cleanup confirms exit", async (t) => {
  const f = await fixture(t), manager = f.createManager();
  const opened = await manager.open(f.cwd, undefined, "window", TARGET), remote = f.launches[0]!;
  remote.disconnect();
  assert.equal(manager.get(opened.session.id)?.status, "running");
  assert.equal(manager.get(opened.session.id)?.session.processStatus, "running");
  assert.equal(manager.get(opened.session.id)?.session.activity, "error");
  assert.match(manager.get(opened.session.id)?.error ?? "", /unconfirmed/);
  remote.autoExitOnClose = false;
  let completed = false;
  const closing = manager.close(opened.session.id).then(() => { completed = true; });
  await eventually(() => remote.closeCalls === 1, "Close did not request remote cleanup");
  assert.equal(completed, false);
  assert.equal(manager.get(opened.session.id)?.status, "running");
  remote.confirmExit();
  await closing;
  assert.equal(manager.get(opened.session.id)?.error, undefined, "confirmed cleanup clears the prior disconnect error");
  assert.equal(manager.get(opened.session.id)?.status, "exited");
  assert.equal(manager.get(opened.session.id)?.session.processStatus, "stopped");
});

test("failed remote cleanup prevents a replacement process until cleanup succeeds", async (t) => {
  const f = await fixture(t), owned = f.seed(TARGET, randomUUID(), true), manager = f.createManager();
  await manager.open(f.cwd, owned.id, "window");
  const remote = f.launches[0]!;
  remote.closeFailure = new Error("Remote descendant still alive");
  remote.confirmExit();
  await eventually(() => f.logs.some(message => message.includes("后代进程清理失败")), "Failed cleanup was not reported");
  await assert.rejects(manager.open(f.cwd, owned.id, "window"), /Remote descendant still alive/);
  assert.equal(f.launches.length, 1, "An exited PTY with uncleared descendants must not spawn a replacement");
  remote.closeFailure = undefined;
  const resumed = await manager.open(f.cwd, owned.id, "window");
  assert.equal(f.launches.length, 2);
  assert.equal(resumed.session.processStatus, "running");
  assert.equal(f.launches[1]?.options.resume, true);
});

test("metadata refresh changes only the owned remote session and persists its verified resume state", async (t) => {
  const f = await fixture(t), manager = f.createManager();
  const opened = await manager.open(f.cwd, undefined, "window", TARGET), remote = f.launches[0]!;
  const foreign = { ...metadata(randomUUID(), TARGET.remoteCwd, true), title: "Unrelated remote history" };
  remote.options.onMetadata(foreign);
  assert.equal(manager.get(opened.session.id)?.session.title, "Claude Code 新会话");
  assert.equal((await manager.list(f.cwd)).length, 1);
  const actual = { ...metadata(opened.session.nativeSessionId!, TARGET.remoteCwd, true), title: "Native automatic title", messageCount: 8 };
  remote.update(actual);
  assert.equal(manager.get(opened.session.id)?.session.title, actual.title);
  assert.equal(manager.get(opened.session.id)?.session.messageCount, 8);
  await manager.close(opened.session.id);
  await manager.dispose();
  const restarted = f.createManager();
  const cached = await restarted.list(f.cwd);
  assert.equal(cached.length, 1);
  assert.equal(cached[0]?.title, actual.title);
  assert.equal(cached[0]?.processStatus, "stopped");
  assert.equal(cached[0]?.path, `claude-code:${opened.session.id}`);
  assert.equal(f.launches.length, 1, "Reloading metadata must not connect to remote histories");
  await restarted.open(f.cwd, opened.session.id, "window");
  assert.equal(f.launches[1]?.options.resume, true);
  await assert.rejects(restarted.open(f.cwd, sshClaudeSessionId("orb", foreign.id), "window"), /未由 Coil 登记/);
  assert.equal(f.launches.length, 2);
});

test("remote native fork hooks rebind the host-scoped UI ID without changing the local workspace", async (t) => {
  const f = await fixture(t), manager = f.createManager();
  const opened = await manager.open(f.cwd, undefined, "window", TARGET), remote = f.launches[0]!;
  const fork = randomUUID(), id = sshClaudeSessionId("orb", fork), remoteCwd = "/home/remote/other-project";
  const transcript = `${CONFIG}/projects/other/${fork}.jsonl`;
  remote.hook({ hook_event_name: "SessionStart", source: "fork", session_id: fork, cwd: remoteCwd, transcript_path: transcript });
  const rebound = manager.get(opened.session.id)!;
  assert.equal(rebound.session.id, id);
  assert.equal(rebound.session.nativeSessionId, fork);
  assert.equal(rebound.session.cwd, f.cwd);
  assert.equal(rebound.session.ssh?.remoteCwd, remoteCwd);
  assert.equal(rebound.session.path, `claude-code:${id}`);
  assert.equal(rebound.generation, opened.generation);
  manager.write(opened.session.id, "input after fork\r");
  assert.deepEqual(remote.writes, ["input after fork\r"]);
  remote.options.onMetadata({ ...metadata(opened.session.nativeSessionId!, TARGET.remoteCwd, true), title: "Stale old title" });
  assert.equal(manager.get(id)?.session.title, "Claude Code 新会话");
  remote.update({ ...metadata(fork, remoteCwd, true), path: transcript, title: "Forked remote work" });
  assert.equal(manager.get(id)?.session.title, "Forked remote work");
  const listed = await manager.list(f.cwd);
  assert.deepEqual(new Set(listed.map(session => session.id)), new Set([opened.session.id, id]));
  assert.equal(listed.find(session => session.id === opened.session.id)?.processStatus, "stopped");
  await manager.close(id);
  await manager.open(f.cwd, id, "window");
  assert.equal(f.launches[1]?.options.id, fork);
  assert.deepEqual(f.launches[1]?.options.target, { hostAlias: "orb", remoteCwd });
  assert.equal(f.launches[1]?.options.resume, true);
});

test("normal remote compact preserves its native UUID and resumes it after restarting Coil", async (t) => {
  const f = await fixture(t), manager = f.createManager();
  const opened = await manager.open(f.cwd, undefined, "window", TARGET), remote = f.launches[0]!;
  remote.update({ ...metadata(opened.session.nativeSessionId!, TARGET.remoteCwd, true), title: "Compacted conversation" });
  remote.hook({ hook_event_name: "SessionStart", source: "compact", session_id: opened.session.nativeSessionId!.toUpperCase(), transcript_path: remote.metadata.path });
  assert.equal(manager.get(opened.session.id)?.generation, opened.generation);
  assert.deepEqual((await manager.list(f.cwd)).map((session) => session.id), [opened.session.id]);
  await manager.close(opened.session.id);
  await manager.dispose();
  const restarted = f.createManager();
  await restarted.open(f.cwd, opened.session.id, "window");
  assert.equal(f.launches.at(-1)?.options.id, opened.session.nativeSessionId);
  assert.equal(f.launches.at(-1)?.options.resume, true);
});

test("remote compact UUID rollover replaces one Coil entry and durably resumes the new native UUID", async (t) => {
  const f = await fixture(t), manager = f.createManager();
  const opened = await manager.open(f.cwd, undefined, "window", TARGET), remote = f.launches[0]!;
  const title = "Keep remote conversation", createdAt = "2026-10-01T00:00:00Z";
  remote.update({ ...metadata(opened.session.nativeSessionId!, TARGET.remoteCwd, true), title, createdAt });
  const nativeId = randomUUID(), id = sshClaudeSessionId(TARGET.hostAlias, nativeId);
  const path = `${CONFIG}/projects/remote/${nativeId}.jsonl`;
  remote.hook({ hook_event_name: "SessionStart", source: "compact", session_id: nativeId, transcript_path: path, host_pid: remote.remotePid + 100 });
  assert.equal(manager.get(id), undefined, "inherited child hooks cannot take ownership");
  remote.hook({ hook_event_name: "SessionStart", source: "compact", session_id: nativeId, cwd: TARGET.remoteCwd, transcript_path: path });
  assert.equal(manager.get(id)?.generation, opened.generation);
  assert.equal(manager.get(opened.session.id)?.session.nativeSessionId, nativeId);
  remote.update({ ...metadata(nativeId, TARGET.remoteCwd, true), title, createdAt: "2026-11-04T00:00:00Z" });
  const listed = await manager.list(f.cwd);
  assert.deepEqual(listed.map((session) => session.id), [id]);
  assert.equal(listed[0]!.title, title);
  assert.equal(listed[0]!.createdAt, createdAt);
  await manager.close(id);
  await manager.dispose();
  const restarted = f.createManager();
  assert.deepEqual((await restarted.list(f.cwd)).map((session) => session.id), [id]);
  await restarted.open(f.cwd, id, "window");
  assert.equal(f.launches.at(-1)?.options.id, nativeId);
  assert.equal(f.launches.at(-1)?.options.resume, true);
  await assert.rejects(restarted.open(f.cwd, opened.session.id, "window"), /未由 Coil 登记/);
});

test("remote compact immediately followed by exit cannot fall back to a fresh session before metadata arrives", async (t) => {
  for (const changesId of [false, true]) {
    const f = await fixture(t), manager = f.createManager();
    const opened = await manager.open(f.cwd, undefined, "window", TARGET), remote = f.launches[0]!;
    const nativeId = changesId ? randomUUID() : opened.session.nativeSessionId!;
    const id = sshClaudeSessionId(TARGET.hostAlias, nativeId);
    remote.hook({ hook_event_name: "SessionStart", source: "compact", session_id: nativeId });
    await manager.close(id);
    await manager.dispose();
    const restarted = f.createManager();
    await restarted.open(f.cwd, id, "window");
    assert.equal(f.launches.at(-1)!.options.id, nativeId);
    assert.equal(f.launches.at(-1)!.options.resume, true);
  }
});

test("a SessionStart path hint alone never sends --resume on reopen", async (t) => {
  const f = await fixture(t), manager = f.createManager();
  const opened = await manager.open(f.cwd, undefined, "window", TARGET), remote = f.launches[0]!;
  remote.hook({ hook_event_name: "SessionStart", source: "startup", transcript_path: `${CONFIG}/projects/remote/${opened.session.nativeSessionId}.jsonl` });
  await manager.close(opened.session.id);
  await manager.open(f.cwd, opened.session.id, "window");
  assert.equal(f.launches[1]?.options.id, opened.session.nativeSessionId);
  assert.equal(f.launches[1]?.options.resume, false);
});

test("metadata and hooks arriving during SSH startup are applied after registration", async (t) => {
  const f = await fixture(t), manager = f.createManager();
  f.onStartup((remote) => {
    remote.options.onMetadata({ ...metadata(remote.options.id, TARGET.remoteCwd, true), title: "Already named remotely" });
    remote.hook({ hook_event_name: "UserPromptSubmit", prompt: "Remote prompt" });
  });
  const opened = await manager.open(f.cwd, undefined, "window", TARGET);
  assert.equal(opened.session.activity, "running");
  assert.equal(opened.session.messageCount, 1);
  assert.equal(opened.session.title, "Remote prompt");
  await manager.close(opened.session.id);
  await manager.open(f.cwd, opened.session.id, "window");
  assert.equal(f.launches[1]?.options.resume, true);
});

test("SSH ready continuation proof replaces the saved old ID before any native metadata tick", async (t) => {
  const f = await fixture(t), original = f.seed(TARGET, randomUUID(), true), next = randomUUID();
  f.onStartup((remote) => {
    if (remote.options.id !== original.nativeSessionId) return;
    const ready = { ...metadata(next, TARGET.remoteCwd, true), continuation: { from: original.nativeSessionId!, chain: [original.nativeSessionId!, next] } };
    remote.metadata = ready;
    Object.defineProperty(remote, "initialMetadata", { value: ready });
  });
  const manager = f.createManager(), opened = await manager.open(f.cwd, original.id, "window");
  assert.equal(opened.session.nativeSessionId, next);
  assert.deepEqual((await manager.list(f.cwd)).map((session) => session.id), [sshClaudeSessionId(TARGET.hostAlias, next)]);
  await manager.close(opened.session.id);
  await manager.dispose();
  const restarted = f.createManager();
  await restarted.open(f.cwd, opened.session.id, "window");
  assert.equal(f.launches.at(-1)!.options.id, next);
  assert.equal(f.launches.at(-1)!.options.resume, true);
});

test("startup hooks and multiple no-hook metadata continuations replay in exact transport order", async (t) => {
  const f = await fixture(t), original = f.seed(TARGET, randomUUID(), true), middle = randomUUID(), latest = randomUUID();
  f.onStartup((remote) => {
    remote.hook({ hook_event_name: "SessionStart", source: "resume" });
    remote.update({ ...metadata(middle, TARGET.remoteCwd, true), continuation: { from: original.nativeSessionId!, chain: [original.nativeSessionId!, middle] } });
    remote.update({ ...metadata(latest, TARGET.remoteCwd, true), continuation: { from: middle, chain: [middle, latest] } });
  });
  const manager = f.createManager(), opened = await manager.open(f.cwd, original.id, "window");
  assert.equal(opened.session.nativeSessionId, latest);
  assert.deepEqual((await manager.list(f.cwd)).map((session) => session.nativeSessionId), [latest]);
});

test("final authenticated continuation metadata is persisted even after dispose starts", async (t) => {
  const f = await fixture(t), manager = f.createManager();
  const opened = await manager.open(f.cwd, undefined, "window", TARGET), remote = f.launches[0]!, next = randomUUID();
  const close = remote.close.bind(remote);
  remote.close = async () => {
    remote.update({ ...metadata(next, TARGET.remoteCwd, true), continuation: { from: opened.session.nativeSessionId!, chain: [opened.session.nativeSessionId!, next] } });
    await close();
  };
  await manager.dispose();
  const restarted = f.createManager();
  assert.deepEqual((await restarted.list(f.cwd)).map((session) => session.nativeSessionId), [next]);
});

test("removing a stale continuation handle removes the current logical conversation, without affecting later independent forks", async (t) => {
  const f = await fixture(t), manager = f.createManager();
  const opened = await manager.open(f.cwd, undefined, "window", TARGET), remote = f.launches[0]!, next = randomUUID();
  remote.update({ ...metadata(next, TARGET.remoteCwd, true), continuation: { from: opened.session.nativeSessionId!, chain: [opened.session.nativeSessionId!, next] } });
  await manager.remove(f.cwd, opened.session.id);
  assert.deepEqual(await manager.list(f.cwd), []);
  assert.equal(remote.closeCalls, 1);

  const fresh = await manager.open(f.cwd, undefined, "window", TARGET), current = f.launches.at(-1)!, compact = randomUUID(), fork = randomUUID();
  current.hook({ hook_event_name: "SessionStart", source: "compact", session_id: compact });
  current.hook({ hook_event_name: "SessionStart", source: "resume", session_id: fresh.session.nativeSessionId });
  current.hook({ hook_event_name: "SessionStart", source: "fork", session_id: fork });
  await manager.remove(f.cwd, fresh.session.id);
  assert.equal(current.closeCalls, 0);
  assert.equal(manager.get(sshClaudeSessionId(TARGET.hostAlias, fork))?.status, "running");
});

test("removing SSH membership closes the owned process and ignores late remote metadata", async (t) => {
  const f = await fixture(t), manager = f.createManager();
  const opened = await manager.open(f.cwd, undefined, "window", TARGET), remote = f.launches[0]!;
  const official = { ...metadata(opened.session.nativeSessionId!, TARGET.remoteCwd, true), title: "Official remote history" };
  remote.update(official);
  await manager.remove(f.cwd, opened.session.id);
  assert.equal(remote.closeCalls, 1);
  assert.equal(manager.get(opened.session.id), undefined);
  remote.update({ ...official, title: "Late metadata" });
  remote.hook({ hook_event_name: "UserPromptSubmit", prompt: "Late hook" });
  assert.deepEqual(await manager.list(f.cwd), []);
  assert.deepEqual(await f.createManager().list(f.cwd), []);
  await assert.rejects(manager.open(f.cwd, opened.session.id), /未由 Coil 登记/);
  assert.equal(f.launches.length, 1);
});

test("removing an old SSH fork registration cannot close its replacement PTY", async (t) => {
  const f = await fixture(t), manager = f.createManager();
  const opened = await manager.open(f.cwd, undefined, "window", TARGET), remote = f.launches[0]!;
  const fork = randomUUID(), next = sshClaudeSessionId(TARGET.hostAlias, fork);
  remote.hook({ hook_event_name: "SessionStart", source: "fork", session_id: fork, cwd: TARGET.remoteCwd });
  await manager.remove(f.cwd, opened.session.id);
  assert.equal(remote.closeCalls, 0);
  assert.equal(manager.get(next)?.status, "running");
  assert.deepEqual((await manager.list(f.cwd)).map((session) => session.id), [next]);
});
