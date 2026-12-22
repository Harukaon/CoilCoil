import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createEventBus, SessionManager, type AgentSession } from "@earendil-works/pi-coding-agent";
import { sessionSummary } from "../src/message-helpers.js";
import {
  SESSION_ROLE_ENTRY_TYPE,
  WORKSPACE_CHIEF_RPC_REQUEST_CHANNEL,
  WORKSPACE_CHIEF_SESSION_EVENT_CHANNEL,
} from "../src/runtime-constants.js";
import {
  installWorkspaceChiefRpc,
  markSessionOrigin,
  sessionOriginOf,
  sessionRoleFromEntries,
  workspaceChiefRpcReplyChannel,
  type WorkspaceChiefHost,
  type WorkspaceChiefWatchEvent,
} from "../src/runtime-chief-rpc.js";
import { SessionIndexStore } from "../src/session-index-store.js";
import { listSessionsForCwd, readSessionHeaderCwd } from "../src/session-index.js";
import { rewriteSessionHeaderCwd } from "../src/session-relocation.js";
import {
  CHIEF_ALLOWED_BASE_TOOLS,
  configureSessionTools,
  enforceSessionRoleTools,
  excludedToolsForRole,
} from "../src/session-tools.js";

test("session-index reads persisted chief role and preserves it in sessionSummary", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "coilcoil-chief-index-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cwd = "/tmp/coilcoil-chief-project";
  writeFileSync(join(dir, "chief.jsonl"), [
    JSON.stringify({ type: "session", id: "chief-1", cwd, timestamp: "2026-12-17T00:00:00.000Z" }),
    JSON.stringify({ type: "custom", customType: SESSION_ROLE_ENTRY_TYPE, data: { version: 1, role: "chief" } }),
    JSON.stringify({ type: "session_info", name: "feedmob · 总管" }),
    JSON.stringify({ type: "message", timestamp: "2026-12-17T00:01:00.000Z", message: { role: "user", content: [{ type: "text", text: "hi" }] } }),
  ].join("\n") + "\n", "utf8");
  writeFileSync(join(dir, "worker.jsonl"), [
    JSON.stringify({ type: "session", id: "worker-1", cwd, timestamp: "2026-12-17T00:00:00.000Z" }),
    JSON.stringify({ type: "message", timestamp: "2026-12-17T00:02:00.000Z", message: { role: "user", content: [{ type: "text", text: "普通对话" }] } }),
  ].join("\n") + "\n", "utf8");

  const entries = await listSessionsForCwd(dir, cwd);
  const chief = entries.find((entry) => entry.id === "chief-1");
  const worker = entries.find((entry) => entry.id === "worker-1");
  assert.equal(chief?.role, "chief");
  assert.equal(worker?.role, undefined);
  assert.equal(sessionSummary(chief!).role, "chief");
  assert.equal(sessionSummary(worker!).role, undefined);
  assert.equal(sessionRoleFromEntries([{ type: "custom", customType: SESSION_ROLE_ENTRY_TYPE, data: { role: "chief" } }]), "chief");
});

test("a session the chief created keeps its origin through the cache, a rename and a move, but a copy does not", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "coilcoil-origin-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, "sessions");
  const cache = join(root, "session-index-cache.json");
  const cwd = join(root, "project");
  const say = (manager: SessionManager, text: string) => manager.appendMessage({ role: "user", content: [{ type: "text", text }], timestamp: Date.now() });
  // Every call reads as a freshly started app: a new store over the cache on disk.
  const origins = async (workspace: string) => {
    const store = new SessionIndexStore(dir, cache);
    const listed = await store.listForCwd(workspace);
    store.flush();
    return Object.fromEntries(listed.map((entry) => [entry.id, sessionSummary(entry).origin]));
  };

  const dispatched = markSessionOrigin(SessionManager.create(cwd, dir), "chief");
  say(dispatched, "派发的任务");
  const own = SessionManager.create(cwd, dir);
  say(own, "[工作区总管派发]\n\n总管发来的消息");
  const expected = { [dispatched.getSessionId()]: "chief", [own.getSessionId()]: undefined };
  assert.deepEqual(await origins(cwd), expected);
  assert.deepEqual(await origins(cwd), expected, "served from the cache on disk");

  // An index written before the field existed must not keep answering without it.
  const stale = JSON.parse(readFileSync(cache, "utf8"));
  stale.version = 1;
  for (const file of Object.values(stale.files) as Array<{ entry: { origin?: string } }>) delete file.entry.origin;
  writeFileSync(cache, JSON.stringify(stale), "utf8");
  assert.deepEqual(await origins(cwd), expected);

  const path = dispatched.getSessionFile()!;
  SessionManager.open(path, dir).appendSessionInfo("改过名字");
  assert.deepEqual(await origins(cwd), expected);
  assert.equal(sessionOriginOf(SessionManager.open(path, dir)), "chief");

  const copy = SessionManager.forkFrom(path, cwd, dir);
  assert.equal(sessionOriginOf(copy), undefined);
  assert.deepEqual(await origins(cwd), { ...expected, [copy.getSessionId()]: undefined });

  const target = join(root, "other");
  rewriteSessionHeaderCwd(path, target);
  assert.deepEqual(await origins(target), { [dispatched.getSessionId()]: "chief" });
});

test("configureSessionTools restricts chief sessions to read-only, shared MCP, and chief tools", async () => {
  const defined = new Set([
    ...CHIEF_ALLOWED_BASE_TOOLS,
    "mcp__linear__get_issue",
    "mcp__coilcoil_browser__click",
    "bash",
    "write",
    "edit",
    "terminal",
    "monitor",
    "browser",
    "subagent",
  ]);
  let active = [...defined];
  const fakeSession = {
    model: undefined,
    getToolDefinition: (name: string) => (defined.has(name) ? { name } : undefined),
    getActiveToolNames: () => [...active],
    setActiveToolsByName: (names: string[]) => { active = [...names]; },
    extensionRunner: { hasHandlers: () => false },
    abortCompaction: () => undefined,
    abortBranchSummary: () => undefined,
    abort: async () => undefined,
    dispose: () => undefined,
  } as unknown as AgentSession;

  await configureSessionTools(fakeSession, (m) => m, "chief");
  assert.deepEqual(
    [...active].sort(),
    [...CHIEF_ALLOWED_BASE_TOOLS, "mcp__linear__get_issue"].sort(),
  );
  // Simulate session.reload() re-activating disallowed tools like bash/write/plan/goal_complete.
  active = [...defined, "plan", "goal_complete"];
  enforceSessionRoleTools(fakeSession, "chief");
  assert.deepEqual(
    [...active].sort(),
    [...CHIEF_ALLOWED_BASE_TOOLS, "mcp__linear__get_issue"].sort(),
  );
  assert.ok(excludedToolsForRole("chief").includes("write"));
  assert.ok(excludedToolsForRole("chief").includes("bash"));
  assert.ok(excludedToolsForRole("chief").includes("plan"));
  assert.ok(excludedToolsForRole("chief").includes("goal_complete"));
  assert.ok(excludedToolsForRole(undefined).includes("workspace_sessions"));
  assert.ok(excludedToolsForRole(undefined).includes("workspace_ledger"));
  assert.ok(excludedToolsForRole(undefined).includes("session_monitor"));
});

test("readSessionHeaderCwd reads workspace header cwd for cross-workspace open validation", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "coilcoil-chief-hdr-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sessionFile = join(dir, "other.jsonl");
  writeFileSync(sessionFile, [
    JSON.stringify({ type: "session", id: "s-other", cwd: "/workspaces/secret-b", timestamp: "2026-12-17T00:00:00.000Z" }),
    JSON.stringify({ type: "message", message: { role: "user", content: [{ type: "text", text: "secret" }] } }),
  ].join("\n") + "\n", "utf8");

  assert.equal(await readSessionHeaderCwd(sessionFile), "/workspaces/secret-b");
  assert.equal(await readSessionHeaderCwd(join(dir, "missing.jsonl")), undefined);
});

test("installWorkspaceChiefRpc enforces server-side workspace cwd and forwards watch events", async () => {
  const bus = createEventBus();
  const seenCwds: string[] = [];
  const watchCallbacks: Array<(event: WorkspaceChiefWatchEvent) => void> = [];
  const unwatched: Array<{ watcherId: string; monitorId?: string }> = [];
  let active = true;
  const host: WorkspaceChiefHost = {
    async listSessions(cwd) {
      seenCwds.push(cwd);
      return { sessions: [] };
    },
    async searchSessions() { return { matches: [] }; },
    async readSession() { return {}; },
    async createSession() { return {}; },
    async sendToSession() { return {}; },
    async stopSession(cwd, options) {
      seenCwds.push(cwd);
      return { options };
    },
    async archiveSessions(cwd, options) {
      seenCwds.push(cwd);
      return { succeeded: (options.sessionPaths ?? []).map((p) => ({ id: "w", path: p, title: "w" })), skipped: [], failed: [] };
    },
    async restoreSessions(cwd, options) {
      seenCwds.push(cwd);
      return { succeeded: options.sessionPath ? [{ id: "w", path: options.sessionPath, title: "w" }] : [], skipped: [], failed: [] };
    },
    async watchSession(cwd, options) {
      seenCwds.push(cwd);
      watchCallbacks.push(options.onEvent);
      return { session: { id: "w1", path: "/w1.jsonl", title: "worker", running: true } };
    },
    async unwatchSession(watcherId, monitorId) {
      unwatched.push({ watcherId, monitorId });
      return { removed: 1 };
    },
  };
  installWorkspaceChiefRpc(host, bus, "/workspaces/feedmob", () => {
    if (!active) throw new Error("inactive");
  }, "chief-rt-1");

  const reply1 = await new Promise<Record<string, unknown>>((resolve) => {
    bus.on(workspaceChiefRpcReplyChannel("req-1"), (raw) => resolve(raw as Record<string, unknown>));
    bus.emit(WORKSPACE_CHIEF_RPC_REQUEST_CHANNEL, {
      version: 1,
      requestId: "req-1",
      action: "list",
      cwd: "/workspaces/other-secret-workspace",
    });
  });
  assert.equal(reply1.success, true);
  assert.deepEqual(seenCwds, ["/workspaces/feedmob"]);

  const receivedEvents: WorkspaceChiefWatchEvent[] = [];
  bus.on(WORKSPACE_CHIEF_SESSION_EVENT_CHANNEL, (raw) => receivedEvents.push(raw as WorkspaceChiefWatchEvent));

  const watchReply = await new Promise<Record<string, unknown>>((resolve) => {
    bus.on(workspaceChiefRpcReplyChannel("req-watch"), (raw) => resolve(raw as Record<string, unknown>));
    bus.emit(WORKSPACE_CHIEF_RPC_REQUEST_CHANNEL, {
      version: 1,
      requestId: "req-watch",
      action: "watch",
      cwd: "/workspaces/other-secret-workspace",
      params: { monitorId: "smon-1", sessionId: "w1" },
    });
  });
  assert.equal(watchReply.success, true);
  assert.deepEqual(seenCwds, ["/workspaces/feedmob", "/workspaces/feedmob"]);

  watchCallbacks[0]!({
    monitorId: "smon-1",
    sessionId: "w1",
    sessionPath: "/w1.jsonl",
    title: "worker",
    status: "completed",
    reason: "done",
    preview: "ok",
    at: 1,
  });
  assert.equal(receivedEvents.length, 1);

  const stopReply = await new Promise<Record<string, unknown>>((resolve) => {
    bus.on(workspaceChiefRpcReplyChannel("req-stop"), (raw) => resolve(raw as Record<string, unknown>));
    bus.emit(WORKSPACE_CHIEF_RPC_REQUEST_CHANNEL, {
      version: 1,
      requestId: "req-stop",
      action: "stop",
      cwd: "/workspaces/other-secret-workspace",
      params: { sessionId: " w1 ", message: "  " },
    });
  });
  assert.equal(stopReply.success, true);
  assert.deepEqual(stopReply.data, { options: { sessionPath: undefined, sessionId: "w1", message: undefined } });
  assert.equal(seenCwds.pop(), "/workspaces/feedmob");

  const archiveReply = await new Promise<Record<string, unknown>>((resolve) => {
    bus.on(workspaceChiefRpcReplyChannel("req-archive"), (raw) => resolve(raw as Record<string, unknown>));
    bus.emit(WORKSPACE_CHIEF_RPC_REQUEST_CHANNEL, {
      version: 1,
      requestId: "req-archive",
      action: "archive",
      cwd: "/workspaces/other-secret-workspace",
      params: { sessionPaths: ["/w1.jsonl", "/w2.jsonl"] },
    });
  });
  assert.equal(archiveReply.success, true);

  const restoreReply = await new Promise<Record<string, unknown>>((resolve) => {
    bus.on(workspaceChiefRpcReplyChannel("req-restore"), (raw) => resolve(raw as Record<string, unknown>));
    bus.emit(WORKSPACE_CHIEF_RPC_REQUEST_CHANNEL, {
      version: 1,
      requestId: "req-restore",
      action: "restore",
      cwd: "/workspaces/other-secret-workspace",
      params: { sessionPath: "/w1.jsonl" },
    });
  });
  assert.equal(restoreReply.success, true);
  assert.deepEqual(seenCwds, ["/workspaces/feedmob", "/workspaces/feedmob", "/workspaces/feedmob", "/workspaces/feedmob"]);

  const unwatchReply = await new Promise<Record<string, unknown>>((resolve) => {
    bus.on(workspaceChiefRpcReplyChannel("req-unwatch"), (raw) => resolve(raw as Record<string, unknown>));
    bus.emit(WORKSPACE_CHIEF_RPC_REQUEST_CHANNEL, {
      version: 1,
      requestId: "req-unwatch",
      action: "unwatch",
      params: { monitorId: "smon-1" },
    });
  });
  assert.equal(unwatchReply.success, true);
  assert.deepEqual(unwatched, [{ watcherId: "chief-rt-1", monitorId: "smon-1" }]);

  active = false;
  // Late callbacks after Chief becomes inactive are dropped silently.
  watchCallbacks[0]!({
    monitorId: "smon-1",
    sessionId: "w1",
    sessionPath: "/w1.jsonl",
    title: "worker",
    status: "completed",
    reason: "late",
    preview: "late",
    at: 2,
  });
  assert.equal(receivedEvents.length, 1);

  const reply2 = await new Promise<Record<string, unknown>>((resolve) => {
    bus.on(workspaceChiefRpcReplyChannel("req-2"), (raw) => resolve(raw as Record<string, unknown>));
    bus.emit(WORKSPACE_CHIEF_RPC_REQUEST_CHANNEL, {
      version: 1,
      requestId: "req-2",
      action: "list",
    });
  });
  assert.equal(reply2.success, false);
});
