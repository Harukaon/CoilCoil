import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { BackgroundWork, CoilCoilRuntime, CoilCoilRuntimeOptions, WorkspaceChiefHost, WorkspaceChiefWatchEvent } from "@coilcoil/runtime-core";
import type { RuntimeEvent, RuntimeWireMessage, SessionSnapshot, SessionSummary } from "@coilcoil/runtime-protocol";
import { RuntimeServer } from "../src/index.js";
import { summarizeSettledSnapshot, type WorkspaceChiefStopResult } from "../src/workspace-chief-host.js";

const EMPTY_USAGE = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };

class ChiefFakeRuntime {
  readonly emit: (event: RuntimeEvent) => void;
  readonly chiefHost?: WorkspaceChiefHost;
  snapshotValue?: SessionSnapshot;
  readonly prompts: string[] = [];
  readonly titles: string[] = [];
  disposed = false;
  openCount = 0;
  abortCalls = 0;
  /** What stopping a running turn does here; unset leaves the turn untouched. */
  onAbort?: () => { aborted: boolean; aborting: boolean; cancelledQueue: number };
  background: BackgroundWork = { monitors: [], terminals: [], subagents: [] };

  constructor(
    private readonly ordinal: number,
    options: CoilCoilRuntimeOptions,
    private readonly store: {
      persisted: SessionSummary[];
      archived: SessionSummary[];
      chiefCreateCount: number;
      restoredPaths: string[];
      openDelayMs?: number;
      listDelayMs?: number;
      listCallCount?: number;
      onOpenSession?: (sessionPath: string) => void;
    },
  ) {
    this.emit = options.onEvent ?? (() => undefined);
    this.chiefHost = options.workspaceChiefHost;
  }

  async initialize() {
    return {
      configuration: {
        thinkingLevel: "off" as const,
        configuredProviders: [],
        models: [],
        migratedLegacyCredentials: false,
      },
    };
  }

  async sharedModelRuntime() { return {}; }
  refreshSessionModelFromRegistry() {}
  async dispose() { this.disposed = true; }

  private buildSnapshot(summary: SessionSummary, running = false): SessionSnapshot {
    return {
      session: summary,
      agentMode: "standard",
      messages: [],
      promptQueue: [],
      steering: [],
      tools: [],
      subagents: [],
      project: { cwd: summary.cwd, files: [], changes: [], terminals: [], refreshedAt: Date.now() },
      thinkingLevel: "off",
      fast: false,
      responseMetricsHistory: [],
      tokenUsage: EMPTY_USAGE,
      runtimeInspection: {
        sessionId: summary.id,
        cwd: summary.cwd,
        agentMode: "standard",
        skills: { enabled: [], disabled: [], read: [] },
        mcp: { servers: [], totalTools: 0, totalResources: 0, connectedCount: 0, disabledCount: 0, sessionDisabledCount: 0 },
        systemPrompt: { effective: "", layers: [], locked: false },
        contextMessages: [],
      },
      running,
    };
  }

  async listSessions(cwd: string): Promise<SessionSummary[]> {
    this.store.listCallCount = (this.store.listCallCount ?? 0) + 1;
    if (this.store.listDelayMs) await new Promise((resolve) => setTimeout(resolve, this.store.listDelayMs));
    return this.store.persisted.filter((item) => item.cwd === cwd);
  }

  async deleteSession(cwd: string, sessionPath: string): Promise<SessionSummary[]> {
    this.store.persisted = this.store.persisted.filter((item) => item.path !== sessionPath);
    return this.listSessions(cwd);
  }

  async archiveSession(cwd: string, sessionPath: string): Promise<SessionSummary[]> {
    const idx = this.store.persisted.findIndex((item) => item.path === sessionPath);
    if (idx >= 0) {
      const [item] = this.store.persisted.splice(idx, 1);
      this.store.archived.push({ ...item, archivedAt: new Date().toISOString() });
    }
    return this.listSessions(cwd);
  }

  async deleteWorkspaceSessions(cwd: string): Promise<{ deleted: number }> {
    const before = this.store.persisted.length + this.store.archived.length;
    this.store.persisted = this.store.persisted.filter((item) => item.cwd !== cwd);
    this.store.archived = this.store.archived.filter((item) => item.cwd !== cwd);
    return { deleted: before - this.store.persisted.length - this.store.archived.length };
  }

  async listArchivedSessions(cwd: string): Promise<SessionSummary[]> {
    return this.store.archived.filter((item) => item.cwd === cwd);
  }

  async restoreSession(cwd: string, sessionPath: string): Promise<SessionSummary[]> {
    this.store.restoredPaths.push(sessionPath);
    const idx = this.store.archived.findIndex((item) => item.path === sessionPath);
    if (idx >= 0) {
      const [restored] = this.store.archived.splice(idx, 1);
      const clean = { ...restored };
      delete clean.archivedAt;
      this.store.persisted.push(clean);
    }
    return this.listSessions(cwd);
  }

  async createChiefSession(cwd: string): Promise<SessionSnapshot> {
    this.store.chiefCreateCount += 1;
    const now = new Date().toISOString();
    const summary: SessionSummary = {
      role: "chief",
      id: `chief-${this.ordinal}`,
      path: join(cwd, `.chief-${this.ordinal}.jsonl`),
      cwd,
      title: "feedmob · 总管",
      createdAt: now,
      updatedAt: now,
      messageCount: 0,
    };
    this.snapshotValue = this.buildSnapshot(summary);
    this.emit({ type: "session_snapshot", snapshot: this.snapshotValue });
    return this.snapshotValue;
  }

  async createSession(cwd: string, _model?: unknown, _agentMode?: unknown, origin?: SessionSummary["origin"]): Promise<SessionSnapshot> {
    const now = new Date().toISOString();
    const summary: SessionSummary = {
      ...(origin ? { origin } : {}),
      id: `worker-${this.ordinal}`,
      path: join(cwd, `.worker-${this.ordinal}.jsonl`),
      cwd,
      title: "新建对话",
      createdAt: now,
      updatedAt: now,
      messageCount: 0,
    };
    this.snapshotValue = this.buildSnapshot(summary);
    this.emit({ type: "session_snapshot", snapshot: this.snapshotValue });
    return this.snapshotValue;
  }

  setActiveSessionTitle(name: string): void {
    this.titles.push(name);
    if (this.snapshotValue) {
      this.snapshotValue = {
        ...this.snapshotValue,
        session: { ...this.snapshotValue.session, title: name },
      };
    }
  }

  async openSession(cwd: string, sessionPath: string): Promise<SessionSnapshot> {
    this.openCount += 1;
    this.store.onOpenSession?.(sessionPath);
    if (this.store.openDelayMs) await new Promise((resolve) => setTimeout(resolve, this.store.openDelayMs));
    const existing = [...this.store.persisted, ...this.store.archived].find((item) => item.path === sessionPath);
    const now = new Date().toISOString();
    const summary: SessionSummary = existing ?? {
      id: `opened-${this.ordinal}`,
      path: sessionPath,
      cwd,
      title: "历史会话",
      createdAt: now,
      updatedAt: now,
      messageCount: 2,
    };
    this.snapshotValue = this.buildSnapshot(summary);
    this.emit({ type: "session_snapshot", snapshot: this.snapshotValue });
    return this.snapshotValue;
  }

  async snapshot(): Promise<SessionSnapshot> {
    if (!this.snapshotValue) throw new Error("no active session");
    return this.snapshotValue;
  }

  async prompt(text: string): Promise<{ accepted: true }> {
    this.prompts.push(text);
    if (this.snapshotValue) {
      const userMsg = {
        id: `u-${this.snapshotValue.messages.length + 1}`,
        order: this.snapshotValue.messages.length + 1,
        role: "user" as const,
        text,
        timestamp: Date.now(),
      };
      this.snapshotValue = {
        ...this.snapshotValue,
        running: true,
        messages: [...this.snapshotValue.messages, userMsg],
      };
    }
    this.emit({ type: "run_state", running: true });
    return { accepted: true };
  }

  enterBackgroundWait(monitorIds = ["mon-1"]): void {
    if (this.snapshotValue) {
      this.snapshotValue = {
        ...this.snapshotValue,
        running: false,
        backgroundWait: { waiting: true, monitorIds },
      };
    }
    this.emit({ type: "background_wait_updated", backgroundWait: { waiting: true, monitorIds } });
    this.emit({ type: "run_state", running: false });
  }

  leaveBackgroundWait(): void {
    if (this.snapshotValue) {
      this.snapshotValue = {
        ...this.snapshotValue,
        backgroundWait: { waiting: false, monitorIds: [] },
      };
    }
    this.emit({ type: "background_wait_updated", backgroundWait: { waiting: false, monitorIds: [] } });
  }

  resumeTurn(): void {
    if (this.snapshotValue) {
      this.snapshotValue = { ...this.snapshotValue, running: true };
    }
    this.emit({ type: "run_state", running: true });
  }

  async abort(): Promise<{ aborted: boolean; aborting: boolean; cancelledQueue: number }> {
    this.abortCalls += 1;
    if (this.onAbort) return this.onAbort();
    if (this.snapshotValue?.backgroundWait?.waiting) {
      this.leaveBackgroundWait();
      return { aborted: true, aborting: false, cancelledQueue: 0 };
    }
    return { aborted: false, aborting: false, cancelledQueue: 0 };
  }

  async workAfterStop(): Promise<BackgroundWork> { return this.background; }

  finishTurn(replyText: string, status: "succeeded" | "failed" | "aborted" = "succeeded"): void {
    if (this.snapshotValue) {
      const nextMsg = {
        id: `a-${this.snapshotValue.messages.length + 1}`,
        order: this.snapshotValue.messages.length + 1,
        role: "assistant" as const,
        text: replyText,
        timestamp: Date.now(),
        status,
        isError: status === "failed",
      };
      this.snapshotValue = {
        ...this.snapshotValue,
        running: false,
        messages: [...this.snapshotValue.messages, nextMsg],
        session: { ...this.snapshotValue.session, messageCount: this.snapshotValue.session.messageCount + 1 },
      };
    }
    this.emit({ type: "run_state", running: false });
  }

  failPrompt(errorText: string): void {
    if (this.snapshotValue) {
      this.snapshotValue = {
        ...this.snapshotValue,
        running: false,
        lastPromptError: errorText,
      };
    }
    this.emit({ type: "run_state", running: false });
  }
}

test("open_workspace_chief reuses live chief before disk flush and coordinates workers in background", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "coilcoil-chief-server-"));
  const workspace = join(root, "feedmob");
  mkdirSync(workspace, { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const oldSessionPath = join(root, "old-ai-1999.jsonl");
  writeFileSync(oldSessionPath, [
    JSON.stringify({ type: "session", id: "s-old", cwd: workspace, timestamp: "2026-12-10T00:00:00.000Z" }),
    JSON.stringify({
      type: "message",
      timestamp: "2026-12-10T00:01:00.000Z",
      message: { role: "user", content: [{ type: "text", text: "7天前排查 AI-1999 鉴权报错的问题" }] },
    }),
    JSON.stringify({
      type: "message",
      timestamp: "2026-12-10T00:02:00.000Z",
      message: { role: "assistant", content: [{ type: "text", text: "定位到 token 过期刷新逻辑缺失。" }] },
    }),
  ].join("\n") + "\n", "utf8");

  const store = {
    persisted: [] as SessionSummary[],
    archived: [{
      id: "s-old",
      path: oldSessionPath,
      cwd: workspace,
      title: "AI-1999 鉴权报错",
      createdAt: "2026-12-10T00:00:00.000Z",
      updatedAt: "2026-12-10T00:02:00.000Z",
      messageCount: 2,
      archivedAt: "2026-12-11T00:00:00.000Z",
    }] as SessionSummary[],
    chiefCreateCount: 0,
    restoredPaths: [] as string[],
  };

  const wireMessages: RuntimeWireMessage[] = [];
  const createdRuntimes: ChiefFakeRuntime[] = [];
  let seq = 0;
  const server = new RuntimeServer(
    { agentDir: join(root, "agent"), sessionDir: join(root, "sessions") },
    (message) => wireMessages.push(message),
    {
      createRuntimeId: () => `rt-${++seq}`,
      createRuntime: (opts) => {
        const fake = new ChiefFakeRuntime(createdRuntimes.length, opts, store);
        createdRuntimes.push(fake);
        return fake as unknown as CoilCoilRuntime;
      },
    },
  );
  t.after(async () => { await server.dispose(); });

  // 1. Opening chief twice before disk flush creates only ONE chief runtime.
  const first = await server.handle({ id: "1", command: { type: "open_workspace_chief", cwd: workspace } });
  assert.equal(first.ok, true);
  const firstSnap = first.result as SessionSnapshot;
  assert.equal(firstSnap.session.role, "chief");

  const second = await server.handle({ id: "2", command: { type: "open_workspace_chief", cwd: workspace } });
  assert.equal(second.ok, true);
  const secondSnap = second.result as SessionSnapshot;
  assert.equal(secondSnap.runtimeId, firstSnap.runtimeId);
  assert.equal(store.chiefCreateCount, 1);

  const host = createdRuntimes[0].chiefHost!;
  assert.ok(host);

  // 2. Search finds the 7-day-old archived session and read returns compacted transcript.
  const searchResult = await host.searchSessions(workspace, { query: "AI-1999" }) as {
    matches: Array<{ id: string; snippets: string[] }>;
  };
  assert.equal(searchResult.matches.length, 1);
  assert.equal(searchResult.matches[0].id, "s-old");
  assert.ok(searchResult.matches[0].snippets.some((s) => s.includes("AI-1999")));

  const readResult = await host.readSession(workspace, { sessionId: "s-old" }) as {
    totalLines: number;
    content: string;
  };
  assert.ok(readResult.totalLines >= 2);
  assert.match(readResult.content, /token 过期刷新逻辑缺失/);

  // 3. Creating a worker session runs in background and does NOT steal Chief's active selection.
  const createdWorker = await host.createSession(workspace, {
    title: "AI-2001 需求调研",
    prompt: "先读记忆，再看接口文档。",
    start: true,
  }) as { started: boolean; session: SessionSummary & { running: boolean } };
  assert.equal(createdWorker.session.origin, "chief");
  assert.equal(createdWorker.started, true);
  assert.equal(createdWorker.session.title, "AI-2001 需求调研");
  assert.equal(createdWorker.session.running, true);

  // Verify defaultRuntimeId is STILL Chief by sending an unaddressed prompt.
  const chiefPrompt = await server.handle({ id: "3", command: { type: "prompt", text: "记一下账本" } });
  assert.equal(chiefPrompt.ok, true);
  const chiefRuntime = createdRuntimes.find((r) => r.snapshotValue?.session.role === "chief")!;
  assert.deepEqual(chiefRuntime.prompts, ["记一下账本"]);

  // 4. Busy worker refuses send unless queue=true.
  const busySend = await host.sendToSession(workspace, {
    sessionId: createdWorker.session.id,
    message: "再补一个点",
  }) as { accepted: boolean; running?: boolean };
  assert.equal(busySend.accepted, false);
  assert.equal(busySend.running, true);

  // 5. Waking the 7-day-old archived session restores it and delivers prefixed prompt.
  const wakeOld = await host.sendToSession(workspace, {
    sessionId: "s-old",
    message: "继续把刷新逻辑补完",
  }) as { accepted: boolean };
  assert.equal(wakeOld.accepted, true);
  assert.deepEqual(store.restoredPaths, [oldSessionPath]);
  const wokenRuntime = createdRuntimes.find((r) => r.snapshotValue?.session.id === "s-old")!;
  assert.match(wokenRuntime.prompts[0], /^\[工作区总管派发\]/);
  assert.match(wokenRuntime.prompts[0], /继续把刷新逻辑补完/);

  // 6. listSessions excludes Chief itself.
  const listed = await host.listSessions(workspace, { includeArchived: true }) as {
    sessions: SessionSummary[];
  };
  assert.equal(listed.sessions.some((s) => s.role === "chief"), false);
  assert.ok(listed.sessions.some((s) => s.id === createdWorker.session.id));

  // 7. Watch running worker -> receives completion event with final assistant preview!
  const watchEvents: WorkspaceChiefWatchEvent[] = [];
  await host.watchSession(workspace, {
    watcherId: firstSnap.runtimeId!,
    monitorId: "smon-1",
    sessionId: createdWorker.session.id,
    onEvent: (event) => watchEvents.push(event),
  });
  const workerRuntime = createdRuntimes.find((r) => r.snapshotValue?.session.id === createdWorker.session.id)!;
  workerRuntime.finishTurn("AI-2001 接口文档已经整理完毕，发现 2 个必填字段。");
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(watchEvents.length, 1);
  assert.equal(watchEvents[0].monitorId, "smon-1");
  assert.equal(watchEvents[0].status, "completed");
  assert.match(watchEvents[0].preview, /AI-2001 接口文档已经整理完毕/);

  // 8. Fast-worker race: worker finishes BEFORE Chief calls watchSession -> returns alreadySettled!
  wokenRuntime.finishTurn("token 过期刷新已补完并通过测试。");
  await new Promise((resolve) => setTimeout(resolve, 20));
  const fastWatch = await host.watchSession(workspace, {
    watcherId: firstSnap.runtimeId!,
    monitorId: "smon-fast",
    sessionId: "s-old",
    onEvent: () => undefined,
  }) as { alreadySettled?: { status: string; preview: string } };
  assert.equal(fastWatch.alreadySettled?.status, "completed");
  assert.match(fastWatch.alreadySettled?.preview ?? "", /token 过期刷新已补完/);

  // 9. Active watcher pins Chief against idle LRU retirement even when 8 other sessions open!
  await host.watchSession(workspace, {
    watcherId: firstSnap.runtimeId!,
    monitorId: "smon-pin",
    sessionId: createdWorker.session.id,
    repeat: true,
    onEvent: () => undefined,
  });
  for (let i = 0; i < 8; i += 1) {
    await server.handle({ id: `idle-${i}`, command: { type: "create_session", cwd: workspace } });
  }
  assert.equal(chiefRuntime.disposed, false, "watching Chief must not be evicted by idle LRU");
});

test("regression: unflushed workers persist across list/LRU/mutations, concurrent open deduplicates, prompt failures report failed, delete notifies watch, and rapid chief reopen promotes revision", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "coilcoil-chief-reg-"));
  const workspace = join(root, "feedmob");
  mkdirSync(workspace, { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const sharedPath = join(root, "shared-worker.jsonl");
  writeFileSync(sharedPath, [
    JSON.stringify({ type: "session", id: "s-shared", cwd: workspace, timestamp: "2026-12-10T00:00:00.000Z" }),
    JSON.stringify({ type: "message", timestamp: "2026-12-10T00:01:00.000Z", message: { role: "user", content: [{ type: "text", text: "shared" }] } }),
  ].join("\n") + "\n", "utf8");

  const openedPaths: string[] = [];
  const store = {
    persisted: [{
      id: "s-shared",
      path: sharedPath,
      cwd: workspace,
      title: "并发打开测试",
      createdAt: "2026-12-10T00:00:00.000Z",
      updatedAt: "2026-12-10T00:01:00.000Z",
      messageCount: 1,
    }] as SessionSummary[],
    archived: [] as SessionSummary[],
    chiefCreateCount: 0,
    restoredPaths: [] as string[],
    openDelayMs: 30,
    listDelayMs: 0,
    onOpenSession: (path: string) => openedPaths.push(path),
  };

  const createdRuntimes: ChiefFakeRuntime[] = [];
  let seq = 0;
  const server = new RuntimeServer(
    { agentDir: join(root, "agent"), sessionDir: join(root, "sessions") },
    () => undefined,
    {
      createRuntimeId: () => `rt-${++seq}`,
      createRuntime: (opts) => {
        const fake = new ChiefFakeRuntime(createdRuntimes.length, opts, store);
        createdRuntimes.push(fake);
        return fake as unknown as CoilCoilRuntime;
      },
    },
  );
  t.after(async () => { await server.dispose(); });

  // #11: rapid open_workspace_chief -> switch away -> open_workspace_chief while first is in flight.
  store.listDelayMs = 40;
  const firstChiefPromise = server.handle({ id: "c1", command: { type: "open_workspace_chief", cwd: workspace } });
  const createOtherPromise = server.handle({ id: "c2", command: { type: "create_session", cwd: workspace } });
  const secondChiefPromise = server.handle({ id: "c3", command: { type: "open_workspace_chief", cwd: workspace } });
  const [c1, c2, c3] = await Promise.all([firstChiefPromise, createOtherPromise, secondChiefPromise]);
  assert.equal(c1.ok, true, "promoted in-flight chief open should succeed instead of superseded error");
  assert.equal(c2.ok, true);
  assert.equal(c3.ok, true);
  assert.equal((c1.result as SessionSnapshot).runtimeId, (c3.result as SessionSnapshot).runtimeId);
  store.listDelayMs = 0;

  const chiefSnap = c3.result as SessionSnapshot;
  const host = createdRuntimes[0].chiefHost!;

  // #2: start=false unflushed worker stays in list_sessions, survives >6 idle opens, supports rename/delete.
  const draftWorker = await host.createSession(workspace, {
    title: "未发消息的子会话",
    start: false,
  }) as { started: boolean; session: SessionSummary & { running: boolean } };
  assert.equal(draftWorker.started, false);
  assert.equal(draftWorker.session.running, false);

  const listAfterCreate = await server.handle({ id: "list-1", command: { type: "list_sessions", cwd: workspace } });
  assert.equal(listAfterCreate.ok, true);
  assert.ok(
    (listAfterCreate.result as SessionSummary[]).some((item) => item.path === draftWorker.session.path),
    "unflushed worker must remain visible in list_sessions",
  );

  for (let i = 0; i < 8; i += 1) {
    await server.handle({ id: `evict-${i}`, command: { type: "create_session", cwd: workspace } });
  }
  const draftRuntime = createdRuntimes.find((r) => r.snapshotValue?.session.path === draftWorker.session.path)!;
  assert.equal(draftRuntime.disposed, false, "unflushed worker must be pinned against LRU eviction");

  const renamed = await server.handle({
    id: "rename-draft",
    command: { type: "rename_session", cwd: workspace, sessionPath: draftWorker.session.path, name: "改名后的子会话" },
  });
  assert.equal(renamed.ok, true);
  assert.ok((renamed.result as SessionSummary[]).some((item) => item.title === "改名后的子会话"));

  // #5: deleting a watched unflushed worker notifies watch as aborted and unblocks workspace deletion.
  const deleteEvents: WorkspaceChiefWatchEvent[] = [];
  await host.watchSession(workspace, {
    watcherId: chiefSnap.runtimeId!,
    monitorId: "smon-del",
    sessionPath: draftWorker.session.path,
    onEvent: (ev) => deleteEvents.push(ev),
  });
  const deleted = await server.handle({
    id: "delete-draft",
    command: { type: "delete_session", cwd: workspace, sessionPath: draftWorker.session.path },
  });
  assert.equal(deleted.ok, true);
  assert.equal(deleteEvents.length, 1);
  assert.equal(deleteEvents[0].status, "aborted");
  assert.match(deleteEvents[0].reason, /已删除/);

  // #3: concurrent foreground open_session and background sendToSession open the file only ONCE.
  openedPaths.length = 0;
  const [fgOpen, bgSend] = await Promise.all([
    server.handle({ id: "fg-open", command: { type: "open_session", cwd: workspace, sessionPath: sharedPath } }),
    host.sendToSession(workspace, { sessionPath: sharedPath, message: "同时后台发一条" }),
  ]);
  assert.equal(fgOpen.ok, true);
  assert.equal((bgSend as { accepted: boolean }).accepted, true);
  assert.equal(openedPaths.filter((p) => p === sharedPath).length, 1, "concurrent foreground + background open must share one runtime");

  // #4: preflight prompt failure reports status="failed" with real lastPromptError instead of "completed".
  const failEvents: WorkspaceChiefWatchEvent[] = [];
  await host.watchSession(workspace, {
    watcherId: chiefSnap.runtimeId!,
    monitorId: "smon-fail",
    sessionPath: sharedPath,
    onEvent: (ev) => failEvents.push(ev),
  });
  const sharedRuntime = createdRuntimes.find((r) => r.snapshotValue?.session.path === sharedPath)!;
  sharedRuntime.failPrompt("401 Unauthorized: API Key 无效");
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(failEvents.length, 1);
  assert.equal(failEvents[0].status, "failed");
  assert.match(failEvents[0].preview, /401 Unauthorized/);

  // #5b: passive watch on an idle worker must NOT deadlock delete_workspace_sessions.
  await host.watchSession(workspace, {
    watcherId: chiefSnap.runtimeId!,
    monitorId: "smon-idle",
    sessionPath: sharedPath,
    repeat: true,
    onEvent: () => undefined,
  });
  const deleteWorkspaceRes = await server.handle({
    id: "del-ws",
    command: { type: "delete_workspace_sessions", cwd: workspace },
  });
  assert.equal(deleteWorkspaceRes.ok, true, "passive watch on idle worker must not block workspace deletion");
});

test("chief can archive idle workers in batch, refuses running workers, and restores archived workers", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "coilcoil-chief-archive-"));
  const workspace = join(root, "feedmob");
  mkdirSync(workspace, { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const w1Path = join(root, "w1.jsonl");
  const w2Path = join(root, "w2.jsonl");
  const w3Path = join(root, "w3.jsonl");
  for (const [p, id] of [[w1Path, "w1"], [w2Path, "w2"], [w3Path, "w3"]] as const) {
    writeFileSync(p, `${JSON.stringify({ type: "session", id, cwd: workspace, timestamp: "2026-12-18T00:00:00.000Z" })}\n`, "utf8");
  }

  const now = "2026-12-18T00:00:00.000Z";
  const store = {
    persisted: [
      { id: "w1", path: w1Path, cwd: workspace, title: "子任务 1", createdAt: now, updatedAt: now, messageCount: 2 },
      { id: "w2", path: w2Path, cwd: workspace, title: "子任务 2", createdAt: now, updatedAt: now, messageCount: 2 },
      { id: "w3", path: w3Path, cwd: workspace, title: "运行中子任务", createdAt: now, updatedAt: now, messageCount: 1 },
    ] as SessionSummary[],
    archived: [] as SessionSummary[],
    chiefCreateCount: 0,
    restoredPaths: [] as string[],
  };

  const wireMessages: RuntimeWireMessage[] = [];
  const createdRuntimes: ChiefFakeRuntime[] = [];
  let seq = 0;
  const server = new RuntimeServer(
    { agentDir: join(root, "agent"), sessionDir: join(root, "sessions") },
    (message) => wireMessages.push(message),
    {
      createRuntimeId: () => `rt-${++seq}`,
      createRuntime: (opts) => {
        const fake = new ChiefFakeRuntime(createdRuntimes.length, opts, store);
        createdRuntimes.push(fake);
        return fake as unknown as CoilCoilRuntime;
      },
    },
  );
  t.after(async () => { await server.dispose(); });

  const chiefRes = await server.handle({ id: "open-chief", command: { type: "open_workspace_chief", cwd: workspace } });
  assert.equal(chiefRes.ok, true);
  const host = createdRuntimes[0].chiefHost!;

  // Start w3 so it is actively running.
  await host.sendToSession(workspace, { sessionPath: w3Path, message: "继续跑" });

  // Batch archive w1, w2, running w3, and an unknown path.
  const archiveRes = await host.archiveSessions(workspace, {
    sessionPaths: [w1Path, w2Path, w3Path, "/other/unknown.jsonl"],
  }) as {
    succeeded: Array<{ id: string }>;
    skipped: Array<{ id: string }>;
    failed: Array<{ id?: string; target?: string; reason: string }>;
  };
  assert.deepEqual(archiveRes.succeeded.map((item) => item.id), ["w1", "w2"]);
  assert.equal(archiveRes.skipped.length, 0);
  assert.equal(archiveRes.failed.length, 2);
  assert.match(archiveRes.failed.find((f) => f.id === "w3")?.reason ?? "", /仍在运行中/);
  assert.equal(store.persisted.map((s) => s.id).join(","), "w3");
  assert.deepEqual(store.archived.map((s) => s.id).sort(), ["w1", "w2"]);

  // Archiving w1 again is idempotent (skipped, not failed).
  const repeatArchive = await host.archiveSessions(workspace, { sessionPath: w1Path }) as {
    succeeded: unknown[];
    skipped: Array<{ id: string }>;
    failed: unknown[];
  };
  assert.equal(repeatArchive.succeeded.length, 0);
  assert.deepEqual(repeatArchive.skipped.map((s) => s.id), ["w1"]);
  assert.equal(repeatArchive.failed.length, 0);

  // Restore w1 and w2 back into the active list (and skip already-active w3).
  const restoreRes = await host.restoreSessions(workspace, {
    sessionPaths: [w1Path, w2Path, w3Path],
  }) as {
    succeeded: Array<{ id: string }>;
    skipped: Array<{ id: string }>;
    failed: unknown[];
  };
  assert.deepEqual(restoreRes.succeeded.map((item) => item.id), ["w1", "w2"]);
  assert.deepEqual(restoreRes.skipped.map((item) => item.id), ["w3"]);
  assert.equal(restoreRes.failed.length, 0);
  assert.deepEqual(store.persisted.map((s) => s.id).sort(), ["w1", "w2", "w3"]);
  assert.equal(store.archived.length, 0);

  // Batch archive & restore by sessionIds works identically to sessionPaths.
  const archiveByIds = await host.archiveSessions(workspace, {
    sessionIds: ["w1", "w2"],
  }) as { succeeded: Array<{ id: string }>; failed: unknown[] };
  assert.deepEqual(archiveByIds.succeeded.map((item) => item.id), ["w1", "w2"]);
  assert.equal(archiveByIds.failed.length, 0);

  const restoreByIds = await host.restoreSessions(workspace, {
    sessionIds: ["w1", "w2"],
  }) as { succeeded: Array<{ id: string }>; failed: unknown[] };
  assert.deepEqual(restoreByIds.succeeded.map((item) => item.id), ["w1", "w2"]);
  assert.equal(restoreByIds.failed.length, 0);

  // Sidebar receives sessions_updated broadcast.
  assert.ok(wireMessages.some((msg) => "event" in msg && msg.event.type === "sessions_updated"));
});

test("regression: background memory extraction on settled worker must not mark worker running or hang session_monitor", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "coilcoil-chief-mem-race-"));
  const workspace = join(root, "feedmob");
  mkdirSync(workspace, { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const workerPath = join(root, "worker-r3m9-c.jsonl");
  writeFileSync(workerPath, `${JSON.stringify({ type: "session", id: "w-mem", cwd: workspace, timestamp: "2026-12-18T00:00:00.000Z" })}\n`, "utf8");

  const now = "2026-12-18T00:00:00.000Z";
  const store = {
    persisted: [
      { id: "w-mem", path: workerPath, cwd: workspace, title: "调度复测 R3M9-C", createdAt: now, updatedAt: now, messageCount: 2 },
    ] as SessionSummary[],
    archived: [] as SessionSummary[],
    chiefCreateCount: 0,
    restoredPaths: [] as string[],
  };

  const createdRuntimes: ChiefFakeRuntime[] = [];
  let seq = 0;
  const server = new RuntimeServer(
    { agentDir: join(root, "agent"), sessionDir: join(root, "sessions") },
    () => undefined,
    {
      createRuntimeId: () => `rt-${++seq}`,
      createRuntime: (opts) => {
        const fake = new ChiefFakeRuntime(createdRuntimes.length, opts, store);
        createdRuntimes.push(fake);
        return fake as unknown as CoilCoilRuntime;
      },
    },
  );
  t.after(async () => { await server.dispose(); });

  const chiefRes = await server.handle({ id: "chief", command: { type: "open_workspace_chief", cwd: workspace } });
  assert.equal(chiefRes.ok, true);
  const chiefSnap = chiefRes.result as SessionSnapshot;
  const host = createdRuntimes[0].chiefHost!;

  // 1. Chief dispatches turn to worker.
  const sent = await host.sendToSession(workspace, { sessionPath: workerPath, message: "补全单价" }) as { accepted: boolean };
  assert.equal(sent.accepted, true);

  const workerRuntime = createdRuntimes.find((rt) => rt.snapshotValue?.session.path === workerPath)!;
  assert.ok(workerRuntime);

  // 2. Background memory extraction starts on the worker runtime (sets memoryBusyRuntimes),
  //    then the worker's conversation turn finishes 1ms later while memory is STILL running!
  workerRuntime.emit({
    type: "runtime_inspection_updated",
    inspection: {
      agentMode: "standard",
      skills: { enabled: [], disabled: [], read: [] },
      mcp: { servers: [], totalTools: 0, totalResources: 0, connectedCount: 0, disabledCount: 0, sessionDisabledCount: 0 },
      systemPrompt: { effective: "", layers: [], locked: false },
      contextMessages: [],
      memory: {
        cwd: workspace,
        state: "running",
        updatedAt: Date.now(),
        source: "automatic",
      },
    },
  });
  workerRuntime.finishTurn("最终总额 589 元，校验码一致。");
  await new Promise((resolve) => setTimeout(resolve, 25));

  // 3. Chief registers session_monitor WHILE memory extraction is still running on worker.
  //    Worker must be reported as NOT running and alreadySettled MUST be returned immediately!
  const watchRes = await host.watchSession(workspace, {
    watcherId: chiefSnap.runtimeId!,
    monitorId: "smon-r3m9",
    sessionPath: workerPath,
    onEvent: () => undefined,
  }) as {
    session: { running: boolean };
    alreadySettled?: { status: string; preview: string };
  };
  assert.equal(watchRes.session.running, false, "background memory extraction must not make finished worker appear running");
  assert.ok(watchRes.alreadySettled, "alreadySettled must fire immediately instead of hanging wait");
  assert.equal(watchRes.alreadySettled?.status, "completed");
  assert.match(watchRes.alreadySettled?.preview ?? "", /589 元/);

  // 4. Safety net: reconciling a watch on a settled idle worker returns its last
  //    settlement immediately, and reconciling a never-run idle worker returns "idle".
  await host.watchSession(workspace, {
    watcherId: chiefSnap.runtimeId!,
    monitorId: "smon-settled-check",
    sessionPath: workerPath,
    onEvent: () => undefined,
  });
  const reconciledSettled = await host.reconcileWatches!(chiefSnap.runtimeId!, ["smon-settled-check"]) as {
    events: Array<{ monitorId: string; status: string; preview: string }>;
  };
  assert.equal(reconciledSettled.events.length, 1);
  assert.equal(reconciledSettled.events[0].monitorId, "smon-settled-check");
  assert.equal(reconciledSettled.events[0].status, "completed");
  assert.match(reconciledSettled.events[0].preview, /589 元/);

  const idleWorkerPath = join(root, "worker-never-run.jsonl");
  writeFileSync(idleWorkerPath, `${JSON.stringify({ type: "session", id: "w-idle", cwd: workspace, timestamp: "2026-12-18T00:00:00.000Z" })}\n`, "utf8");
  store.persisted.push({ id: "w-idle", path: idleWorkerPath, cwd: workspace, title: "未运行子会话", createdAt: now, updatedAt: now, messageCount: 0 });
  await host.watchSession(workspace, {
    watcherId: chiefSnap.runtimeId!,
    monitorId: "smon-idle-check",
    sessionPath: idleWorkerPath,
    onEvent: () => undefined,
  });
  const reconciledIdle = await host.reconcileWatches!(chiefSnap.runtimeId!, ["smon-idle-check"]) as {
    events: Array<{ monitorId: string; status: string }>;
  };
  assert.equal(reconciledIdle.events.length, 1);
  assert.equal(reconciledIdle.events[0].monitorId, "smon-idle-check");
  assert.equal(reconciledIdle.events[0].status, "idle");
});

test("chief list pagination/filtering, relevance-ranked search with hasMore, non-blocking create broadcast, idempotencyKey, and O(1) live watch lookup", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "coilcoil-chief-opt-"));
  const workspace = join(root, "feedmob");
  mkdirSync(workspace, { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const writeSession = (filename: string, id: string, messages: Array<{ role: string; text: string }>): string => {
    const file = join(root, filename);
    const lines = [
      JSON.stringify({ type: "session", id, cwd: workspace, timestamp: "2026-12-10T00:00:00.000Z" }),
      ...messages.map((m, idx) => JSON.stringify({
        type: "message",
        timestamp: `2026-12-10T00:0${idx + 1}:00.000Z`,
        message: { role: m.role, content: [{ type: "text", text: m.text }] },
      })),
    ];
    writeFileSync(file, `${lines.join("\n")}\n`, "utf8");
    return file;
  };

  const weeklyPath = writeSession("weekly.jsonl", "s-weekly", [
    { role: "toolResult", text: "日志里偶然出现了 city-deeds 这个词" },
  ]);
  const userPath = writeSession("user.jsonl", "s-user", [
    { role: "user", text: "帮我看看 city-deeds 的玩法" },
  ]);
  const titlePath = writeSession("title.jsonl", "s-title", [
    { role: "assistant", text: "MCP 已配置完成。" },
  ]);
  const exactPath = writeSession("exact.jsonl", "s-exact", [
    { role: "user", text: "聊聊这个项目" },
  ]);
  const otherPath = writeSession("other.jsonl", "s-other", [
    { role: "user", text: "毫无关系的对话" },
  ]);

  const store = {
    persisted: [
      { id: "s-weekly", path: weeklyPath, cwd: workspace, title: "Key Store周报汇总", createdAt: "2026-12-17T00:00:00Z", updatedAt: "2026-12-17T16:06:00Z", messageCount: 10 },
      { id: "s-user", path: userPath, cwd: workspace, title: "游戏调研", createdAt: "2026-12-16T00:00:00Z", updatedAt: "2026-12-17T15:00:00Z", messageCount: 4 },
      { id: "s-title", path: titlePath, cwd: workspace, title: "配置 city-deeds MCP", createdAt: "2026-12-15T00:00:00Z", updatedAt: "2026-12-17T14:20:00Z", messageCount: 6 },
      { id: "s-exact", path: exactPath, cwd: workspace, title: "city-deeds", createdAt: "2026-12-14T00:00:00Z", updatedAt: "2026-12-14T10:00:00Z", messageCount: 2 },
      { id: "s-other", path: otherPath, cwd: workspace, title: "普通日常", createdAt: "2026-12-13T00:00:00Z", updatedAt: "2026-12-13T10:00:00Z", messageCount: 1 },
    ] as SessionSummary[],
    archived: [] as SessionSummary[],
    chiefCreateCount: 0,
    restoredPaths: [] as string[],
    listDelayMs: 0,
    listCallCount: 0,
  };

  const createdRuntimes: ChiefFakeRuntime[] = [];
  let seq = 0;
  const server = new RuntimeServer(
    { agentDir: join(root, "agent"), sessionDir: join(root, "sessions") },
    () => undefined,
    {
      createRuntimeId: () => `rt-${++seq}`,
      createRuntime: (opts) => {
        const fake = new ChiefFakeRuntime(createdRuntimes.length, opts, store);
        createdRuntimes.push(fake);
        return fake as unknown as CoilCoilRuntime;
      },
    },
  );
  t.after(async () => { await server.dispose(); });

  const chiefRes = await server.handle({ id: "open-chief", command: { type: "open_workspace_chief", cwd: workspace } });
  assert.equal(chiefRes.ok, true);
  const chiefSnap = chiefRes.result as SessionSnapshot;
  const host = createdRuntimes[0].chiefHost!;

  // 1. Relevance-ranked search: exact title > title contains > user > toolResult, with exact hasMore.
  const rel1 = await host.searchSessions(workspace, { query: "city-deeds", maxMatches: 1 }) as {
    matches: Array<{ id: string }>;
    hasMore: boolean;
    sortBy: string;
  };
  assert.equal(rel1.sortBy, "relevance");
  assert.deepEqual(rel1.matches.map((m) => m.id), ["s-exact"]);
  assert.equal(rel1.hasMore, true);

  const rel3 = await host.searchSessions(workspace, { query: "city-deeds", maxMatches: 3 }) as {
    matches: Array<{ id: string }>;
    hasMore: boolean;
  };
  assert.deepEqual(rel3.matches.map((m) => m.id), ["s-exact", "s-title", "s-user"]);
  assert.equal(rel3.hasMore, true);

  const relAll = await host.searchSessions(workspace, { query: "city-deeds", maxMatches: 10 }) as {
    matches: Array<{ id: string }>;
    hasMore: boolean;
  };
  assert.deepEqual(relAll.matches.map((m) => m.id), ["s-exact", "s-title", "s-user", "s-weekly"]);
  assert.equal(relAll.hasMore, false);

  const recent2 = await host.searchSessions(workspace, { query: "city-deeds", sortBy: "recent", maxMatches: 2 }) as {
    matches: Array<{ id: string }>;
    hasMore: boolean;
  };
  assert.deepEqual(recent2.matches.map((m) => m.id), ["s-weekly", "s-user"]);
  assert.equal(recent2.hasMore, true);

  // 2. Non-blocking broadcast on create + idempotencyKey deduplication.
  store.listDelayMs = 200;
  const createStart = Date.now();
  const created1 = await host.createSession(workspace, {
    title: "幂等并发测试",
    prompt: "跑一下",
    idempotencyKey: "req-idem-1",
  }) as { started: boolean; deduplicated?: boolean; session: SessionSummary & { running: boolean } };
  const createElapsed = Date.now() - createStart;
  assert.equal(created1.started, true);
  assert.notEqual(created1.deduplicated, true);
  assert.ok(createElapsed < 150, `create must not block on slow sidebar broadcast (took ${createElapsed}ms)`);

  const runtimesBeforeDup = createdRuntimes.length;
  const createdDup = await host.createSession(workspace, {
    title: "幂等并发测试",
    prompt: "跑一下",
    idempotencyKey: "req-idem-1",
  }) as { deduplicated?: boolean; session: SessionSummary };
  assert.equal(createdDup.deduplicated, true, "duplicate idempotencyKey must explicitly return deduplicated=true");
  assert.equal(createdDup.session.id, created1.session.id);
  assert.equal(createdRuntimes.length, runtimesBeforeDup, "duplicate idempotencyKey must not spawn a second runtime");
  store.listDelayMs = 0;

  // 3. O(1) live worker lookup skips listSessions completely during watchSession and sendToSession.
  store.listCallCount = 0;
  const liveWatchByPath = await host.watchSession(workspace, {
    watcherId: chiefSnap.runtimeId!,
    monitorId: "smon-live-1",
    sessionPath: created1.session.path,
    onEvent: () => undefined,
  }) as { session: { id: string; running: boolean } };
  assert.equal(liveWatchByPath.session.id, created1.session.id);
  assert.equal(liveWatchByPath.session.running, true);
  assert.equal(store.listCallCount, 0, "watchSession on live worker path must skip full listSessions scan");

  const liveWatchById = await host.watchSession(workspace, {
    watcherId: chiefSnap.runtimeId!,
    monitorId: "smon-live-2",
    sessionId: created1.session.id,
    onEvent: () => undefined,
  }) as { session: { id: string } };
  assert.equal(liveWatchById.session.id, created1.session.id);
  assert.equal(store.listCallCount, 0, "watchSession on live worker id must skip full listSessions scan");

  const liveBusySend = await host.sendToSession(workspace, {
    sessionId: created1.session.id,
    message: "插队消息",
  }) as { accepted: boolean; running: boolean };
  assert.equal(liveBusySend.accepted, false);
  assert.equal(liveBusySend.running, true);
  assert.equal(store.listCallCount, 0, "sendToSession on live worker must skip full listSessions scan");

  // 4. listSessions pagination and status filtering.
  const page1 = await host.listSessions(workspace, { limit: 2, offset: 0 }) as {
    sessions: SessionSummary[];
    total: number;
    runningCount: number;
    hasMore: boolean;
  };
  assert.equal(page1.total, 6);
  assert.equal(page1.runningCount, 1);
  assert.equal(page1.sessions.length, 2);
  assert.equal(page1.hasMore, true);

  const runningOnly = await host.listSessions(workspace, { status: "running" }) as {
    sessions: SessionSummary[];
    total: number;
    filteredTotal: number;
    hasMore: boolean;
  };
  assert.equal(runningOnly.total, 6);
  assert.equal(runningOnly.filteredTotal, 1);
  assert.equal(runningOnly.sessions.length, 1);
  assert.equal(runningOnly.sessions[0].id, created1.session.id);
  assert.equal(runningOnly.hasMore, false);

  const idleLastPage = await host.listSessions(workspace, { status: "idle", offset: 4, limit: 2 }) as {
    sessions: SessionSummary[];
    filteredTotal: number;
    hasMore: boolean;
  };
  assert.equal(idleLastPage.filteredTotal, 5);
  assert.equal(idleLastPage.sessions.length, 1);
  assert.equal(idleLastPage.hasMore, false);
});

test("regression: worker suspended in backgroundWait (terminal await) must not settle early, leak previous turn reply, or consume one-shot watch", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "coilcoil-chief-nested-wait-"));
  const workspace = join(root, "feedmob");
  mkdirSync(workspace, { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const workerPath = join(root, "worker-f5n2.jsonl");
  writeFileSync(workerPath, `${JSON.stringify({ type: "session", id: "w-f5n2", cwd: workspace, timestamp: "2026-12-18T00:00:00.000Z" })}\n`, "utf8");

  const now = "2026-12-18T00:00:00.000Z";
  const store = {
    persisted: [
      { id: "w-f5n2", path: workerPath, cwd: workspace, title: "修复验收 F5N2-C｜缺参续接", createdAt: now, updatedAt: now, messageCount: 0 },
    ] as SessionSummary[],
    archived: [] as SessionSummary[],
    chiefCreateCount: 0,
    restoredPaths: [] as string[],
  };

  const createdRuntimes: ChiefFakeRuntime[] = [];
  let seq = 0;
  const server = new RuntimeServer(
    { agentDir: join(root, "agent"), sessionDir: join(root, "sessions") },
    () => undefined,
    {
      backgroundWaitWakeGraceMs: 200,
      createRuntimeId: () => `rt-${++seq}`,
      createRuntime: (opts) => {
        const fake = new ChiefFakeRuntime(createdRuntimes.length, opts, store);
        createdRuntimes.push(fake);
        return fake as unknown as CoilCoilRuntime;
      },
    },
  );
  t.after(async () => { await server.dispose(); });

  const chiefRes = await server.handle({ id: "open-chief", command: { type: "open_workspace_chief", cwd: workspace } });
  assert.equal(chiefRes.ok, true);
  const chiefSnap = chiefRes.result as SessionSnapshot;
  const host = createdRuntimes[0].chiefHost!;

  // Turn 1: worker answers with easily recognizable Turn 1 reply.
  await host.sendToSession(workspace, { sessionPath: workerPath, message: "计算余额" });
  const workerRuntime = createdRuntimes.find((rt) => rt.snapshotValue?.session.path === workerPath)!;
  workerRuntime.finishTurn("F5N2-C-602｜余额：589元");
  await new Promise((resolve) => setTimeout(resolve, 20));

  // Turn 2: Chief dispatches a 45s command and registers a one-shot watch.
  await host.sendToSession(workspace, { sessionPath: workerPath, message: "执行 45 秒后台命令并返回 F5N2-T2" });
  const watchEvents: WorkspaceChiefWatchEvent[] = [];
  const watchReply = await host.watchSession(workspace, {
    watcherId: chiefSnap.runtimeId!,
    monitorId: "smon-f5n2",
    sessionPath: workerPath,
    repeat: false,
    onEvent: (event) => watchEvents.push(event),
  }) as { session: { running: boolean }; alreadySettled?: unknown };
  assert.equal(watchReply.session.running, true);
  assert.equal(watchReply.alreadySettled, undefined);

  // Worker calls terminal(action="await") -> background_wait_updated(true), then run_state(false).
  workerRuntime.enterBackgroundWait(["mon-45s"]);
  await new Promise((resolve) => setTimeout(resolve, 30));

  // 1. Must NOT fire premature completion or consume the one-shot watch!
  assert.equal(watchEvents.length, 0, "entering backgroundWait must not fire worker completion");

  // 2. summarizeSettledSnapshot scoped to current turn must NEVER leak Turn 1 reply!
  const midTurnSummary = summarizeSettledSnapshot(workerRuntime.snapshotValue!);
  assert.equal(midTurnSummary.preview, "", "preview must not cross backwards over Turn 2 user message into Turn 1 reply");

  // 3. Running-state checks, reconcile, and send-guard must all treat backgroundWait worker as busy!
  const listed = await host.listSessions(workspace, {}) as { sessions: Array<{ id: string; running: boolean }> };
  assert.equal(listed.sessions.find((s) => s.id === "w-f5n2")?.running, true);
  const reconciledWhileWaiting = await host.reconcileWatches!(chiefSnap.runtimeId!, ["smon-f5n2"]) as { events: unknown[] };
  assert.equal(reconciledWhileWaiting.events.length, 0, "reconcile must not mark backgroundWait worker idle");
  const busySend = await host.sendToSession(workspace, { sessionPath: workerPath, message: "中途插话" }) as { accepted: boolean; running: boolean };
  assert.equal(busySend.accepted, false);
  assert.equal(busySend.running, true);

  // 4. 45s command finishes: background_wait_updated(false) precedes run_state(true) by a brief handoff gap.
  workerRuntime.leaveBackgroundWait();
  const reconciledInHandoff = await host.reconcileWatches!(chiefSnap.runtimeId!, ["smon-f5n2"]) as { events: unknown[] };
  assert.equal(reconciledInHandoff.events.length, 0, "reconcile during wake handoff gap must not report false idle");

  // 5. Continuation turn runs and produces the real Turn 2 answer -> original one-shot watch receives it!
  workerRuntime.resumeTurn();
  workerRuntime.finishTurn("F5N2-T2｜45秒负载已完成");
  await new Promise((resolve) => setTimeout(resolve, 30));

  assert.equal(watchEvents.length, 1, "original one-shot watch must fire once on real final completion");
  assert.equal(watchEvents[0].status, "completed");
  assert.equal(watchEvents[0].preview, "F5N2-T2｜45秒负载已完成");
  assert.doesNotMatch(watchEvents[0].preview, /589元/);

  // 6. Manual abort of a worker suspended in backgroundWait unwinds Chief's watch immediately as aborted.
  await host.sendToSession(workspace, { sessionPath: workerPath, message: "再跑一个长命令" });
  const abortEvents: WorkspaceChiefWatchEvent[] = [];
  await host.watchSession(workspace, {
    watcherId: chiefSnap.runtimeId!,
    monitorId: "smon-abort",
    sessionPath: workerPath,
    onEvent: (event) => abortEvents.push(event),
  });
  workerRuntime.enterBackgroundWait(["mon-abort"]);
  const workerRuntimeId = createdRuntimes
    .map((rt, idx) => ({ rt, id: `rt-${idx}` }))
    .find(({ rt }) => rt === workerRuntime)?.id;
  assert.ok(workerRuntimeId);
  const abortRes = await server.handle({ id: "abort-w", runtimeId: workerRuntimeId, command: { type: "abort" } });
  assert.equal(abortRes.ok, true);
  assert.equal(abortEvents.length, 1);
  assert.equal(abortEvents[0].status, "aborted");
  assert.match(abortEvents[0].reason, /后台等待已手动停止/);
});

async function stopFixture(t: test.TestContext, chiefStopTimeoutMs?: number) {
  const root = mkdtempSync(join(tmpdir(), "coilcoil-chief-stop-"));
  const workspace = join(root, "feedmob");
  const elsewhere = join(root, "other");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(elsewhere, { recursive: true });
  const now = "2026-12-22T00:00:00.000Z";
  const session = (id: string, cwd: string): SessionSummary => {
    const path = join(root, `${id}.jsonl`);
    writeFileSync(path, `${JSON.stringify({ type: "session", id, cwd, timestamp: now })}\n`, "utf8");
    return { id, path, cwd, title: id, createdAt: now, updatedAt: now, messageCount: 0 };
  };
  const store = {
    persisted: [session("w-1", workspace), session("w-other", elsewhere)],
    archived: [] as SessionSummary[],
    chiefCreateCount: 0,
    restoredPaths: [] as string[],
  };
  const runtimes: ChiefFakeRuntime[] = [];
  let seq = 0;
  const server = new RuntimeServer({ agentDir: join(root, "agent"), sessionDir: join(root, "sessions") }, () => undefined, {
    backgroundWaitWakeGraceMs: 50,
    chiefStopTimeoutMs,
    createRuntimeId: () => `rt-${++seq}`,
    createRuntime: (opts) => {
      const fake = new ChiefFakeRuntime(runtimes.length, opts, store);
      runtimes.push(fake);
      return fake as unknown as CoilCoilRuntime;
    },
  });
  t.after(async () => { await server.dispose(); rmSync(root, { recursive: true, force: true }); });
  const chief = (await server.handle({ id: "chief", command: { type: "open_workspace_chief", cwd: workspace } })).result as SessionSnapshot;
  const host = runtimes[0].chiefHost!;
  const stop = (options: { sessionId?: string; sessionPath?: string; message?: string }) =>
    host.stopSession(workspace, options) as Promise<WorkspaceChiefStopResult>;
  /** Give the worker a job and return its runtime, addressable like the interface does. */
  const start = async () => {
    await host.sendToSession(workspace, { sessionId: "w-1", message: "干活" });
    const index = runtimes.findIndex((runtime) => runtime.snapshotValue?.session.id === "w-1");
    return { worker: runtimes[index]!, runtimeId: `rt-${index}` };
  };
  const watch = async (repeat = false) => {
    const events: WorkspaceChiefWatchEvent[] = [];
    await host.watchSession(workspace, {
      watcherId: chief.runtimeId!, monitorId: "smon-stop", sessionId: "w-1", repeat, onEvent: (event) => events.push(event),
    });
    return events;
  };
  return { server, workspace, elsewhere, runtimes, chief, host, stop, start, watch };
}

/** A stop that lands a little later, on a turn whose last reply looks like an ordinary one. */
const stopsSoon = (worker: ChiefFakeRuntime, cancelledQueue = 0) => () => {
  setTimeout(() => worker.finishTurn("正在跑长命令"), 20);
  return { aborted: true, aborting: true, cancelledQueue };
};

test("chief stop confirms the turn ended, tells watchers it was interrupted, and reports what survives", async (t) => {
  const { stop, start, watch, host, workspace } = await stopFixture(t);
  const { worker } = await start();
  const events = await watch();
  worker.onAbort = stopsSoon(worker, 2);
  worker.background = { monitors: ["等构建"], terminals: ["npm run dev"], subagents: [] };
  const result = await stop({ sessionId: "w-1" });
  assert.equal(result.status, "stopped");
  assert.equal(result.session.running, false);
  assert.equal(result.returnedMessages, 2);
  assert.deepEqual(result.stillRunning, worker.background);
  assert.equal(result.message, undefined);
  assert.deepEqual(events.map((event) => [event.status, event.reason]), [["aborted", "子会话本轮已中断"]]);
  assert.equal(worker.prompts.length, 1);
  const listed = await host.listSessions(workspace, { status: "running" }) as { sessions: unknown[] };
  assert.equal(listed.sessions.length, 0);
});

test("chief stop with a message starts a new turn only after the old one ended, and watchers never mix them up", async (t) => {
  const { stop, start, watch } = await stopFixture(t);
  const { worker } = await start();
  const events = await watch(true);
  let promptsWhenEnded = -1;
  worker.onAbort = () => {
    setTimeout(() => { promptsWhenEnded = worker.prompts.length; worker.finishTurn("旧任务"); }, 20);
    return { aborted: true, aborting: true, cancelledQueue: 0 };
  };
  const result = await stop({ sessionId: "w-1", message: "停下，撤掉刚才的改动" });
  assert.equal(result.status, "stopped");
  assert.deepEqual(result.message, { status: "sent" });
  assert.equal(result.session.running, true);
  assert.equal(promptsWhenEnded, 1, "the message must not reach the old turn");
  assert.match(worker.prompts[1], /撤掉刚才的改动/);
  assert.deepEqual(events.map((event) => event.status), ["aborted"], "the new turn is still running");
  worker.finishTurn("已撤掉");
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(events.map((event) => event.status), ["aborted", "completed"]);
  assert.equal(events[1].preview, "已撤掉");
});

test("chief stop never claims an unconfirmed stop and withholds the message", async (t) => {
  const { stop, start, watch } = await stopFixture(t, 40);
  const { worker } = await start();
  const events = await watch();
  worker.onAbort = () => ({ aborted: true, aborting: true, cancelledQueue: 0 });
  const slow = await stop({ sessionId: "w-1", message: "换个方向" });
  assert.equal(slow.status, "stopping");
  assert.equal(slow.session.running, true);
  assert.equal(slow.stillRunning, undefined);
  assert.equal(slow.message?.status, "not_sent");
  assert.equal(worker.prompts.length, 1);
  // The stop lands after the wait gave up: it is still an interruption.
  worker.finishTurn("晚到的结束");
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(events.map((event) => event.status), ["aborted"]);

  const again = await start();
  const laterEvents = await watch();
  again.worker.onAbort = undefined;
  const refused = await stop({ sessionId: "w-1" });
  assert.equal(refused.status, "failed");
  again.worker.finishTurn("自己跑完");
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(laterEvents.map((event) => event.status), ["completed"], "a stop that did nothing must not mark the turn");
});

test("chief stop leaves idle and unopened sessions alone, and refuses the chief and other workspaces", async (t) => {
  const { stop, start, runtimes, chief, host, workspace, elsewhere, server } = await stopFixture(t);
  const before = runtimes.length;
  const unopened = await stop({ sessionId: "w-1" });
  assert.equal(unopened.status, "not_running");
  assert.equal(runtimes.length, before, "stopping must not open the session");

  const { worker } = await start();
  worker.finishTurn("完成");
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal((await stop({ sessionId: "w-1" })).status, "not_running");
  assert.equal(worker.abortCalls, 0);
  const redirected = await stop({ sessionId: "w-1", message: "接着做" });
  assert.equal(redirected.status, "not_running");
  assert.equal(redirected.message?.status, "sent");
  assert.equal(worker.prompts.length, 2);

  await server.handle({ id: "other", command: { type: "open_session", cwd: elsewhere, sessionPath: join(elsewhere, "..", "w-other.jsonl") } });
  for (const target of [
    { sessionId: chief.session.id }, { sessionPath: chief.session.path },
    { sessionId: "w-other" }, { sessionPath: join(elsewhere, "..", "w-other.jsonl") },
  ]) await assert.rejects(host.stopSession(workspace, target), /不能停止总管自身或其他工作区/);
  assert.ok(runtimes.filter((runtime) => runtime !== worker).every((runtime) => runtime.abortCalls === 0));
});

test("chief stop ends a worker suspended on background work without dropping a repeating watch", async (t) => {
  const { stop, start, watch } = await stopFixture(t);
  const { worker } = await start();
  const events = await watch(true);
  worker.enterBackgroundWait();
  const result = await stop({ sessionId: "w-1", message: "别等了" });
  assert.equal(result.status, "stopped");
  assert.equal(result.message?.status, "sent");
  assert.deepEqual(events.map((event) => event.status), ["aborted"]);
  worker.finishTurn("好");
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(events.map((event) => event.status), ["aborted", "completed"]);
});

test("the stop button reports an interruption too, even when the next message follows at once", async (t) => {
  const { server, start, watch } = await stopFixture(t);
  const { worker, runtimeId } = await start();
  const events = await watch();
  worker.onAbort = () => ({ aborted: true, aborting: true, cancelledQueue: 0 });
  const reply = await server.handle({ id: "stop", runtimeId, command: { type: "abort" } });
  assert.deepEqual(reply.result, { aborted: true, aborting: true, cancelledQueue: 0 });
  worker.finishTurn("旧任务");
  await worker.prompt("新任务");
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(events.map((event) => event.status), ["aborted"]);
});
