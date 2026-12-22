import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import defaultToolsExtension from "../extensions/default-tools.ts";
import terminalExtension from "../extensions/terminal/extension.ts";
import { ensureProjectMemory, resolveProjectMemoryPaths } from "../extensions/memory-storage.ts";
import workspaceChiefExtension, {
  DEFAULT_SESSION_WAIT_RECONCILE_INTERVAL_MS,
  DEFAULT_SESSION_WAIT_TIMEOUT_MS,
  SESSION_MONITOR_TOOL_NAME,
  SESSION_ROLE_ENTRY_TYPE,
  WORKSPACE_CHIEF_RPC_REPLY_PREFIX,
  WORKSPACE_CHIEF_RPC_REQUEST_CHANNEL,
  WORKSPACE_CHIEF_SESSION_EVENT_CHANNEL,
  WORKSPACE_LEDGER_FILENAME,
  WORKSPACE_LEDGER_TOOL_NAME,
  WORKSPACE_SESSION_NOTIFICATION_TYPE,
  WORKSPACE_SESSIONS_TOOL_NAME,
  buildWorkspaceChiefPrompt,
  executeWorkspaceLedger,
  workspaceSessionMarkdownLink,
  type WorkspaceChiefExtensionOptions,
} from "../extensions/workspace-chief.ts";
import {
  BACKGROUND_MONITOR_STOP_CHANNEL,
  BACKGROUND_WAIT_CANCEL_CHANNEL,
  BACKGROUND_WAIT_STATE_CHANNEL,
  type BackgroundWaitCancelRequest,
  type BackgroundWaitState,
} from "../extensions/background-wait.ts";

interface RegisteredTool {
  name: string;
  execute: (
    toolCallId: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    onUpdate: unknown,
    ctx: ExtensionContext,
  ) => Promise<{ content: Array<{ type: "text"; text: string }>; details: Record<string, unknown>; isError?: boolean }>;
}

function createHarness(
  entries: unknown[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  extraOptions: Partial<WorkspaceChiefExtensionOptions> = {},
) {
  const listeners = new Map<string, Array<(payload: unknown) => void>>();
  const hooks = new Map<string, Array<(...args: unknown[]) => unknown>>();
  const tools = new Map<string, RegisteredTool>();
  const sentMessages: Array<{ message: Record<string, unknown>; options: Record<string, unknown> }> = [];
  let activeTools = ["read", "grep", "ls", "mcp", WORKSPACE_SESSIONS_TOOL_NAME, WORKSPACE_LEDGER_TOOL_NAME, SESSION_MONITOR_TOOL_NAME];

  const events = {
    on(channel: string, handler: (payload: unknown) => void) {
      const list = listeners.get(channel) ?? [];
      list.push(handler);
      listeners.set(channel, list);
      return () => {
        const current = listeners.get(channel);
        if (!current) return;
        const idx = current.indexOf(handler);
        if (idx >= 0) current.splice(idx, 1);
      };
    },
    emit(channel: string, payload: unknown) {
      for (const handler of [...(listeners.get(channel) ?? [])]) {
        handler(payload);
      }
    },
  };

  const pi = {
    events,
    registerTool(tool: RegisteredTool) {
      tools.set(tool.name, tool);
    },
    on(event: string, handler: (...args: unknown[]) => unknown) {
      const list = hooks.get(event) ?? [];
      list.push(handler);
      hooks.set(event, list);
    },
    sendMessage(message: Record<string, unknown>, options: Record<string, unknown>) {
      sentMessages.push({ message, options });
    },
    getActiveTools: () => [...activeTools],
    getAllTools: () => [...activeTools].map((name) => ({ name })),
    setActiveTools(next: string[]) {
      activeTools = [...next];
    },
  } as unknown as ExtensionAPI;

  const ctx = {
    cwd,
    sessionManager: {
      getEntries: () => entries,
      getSessionId: () => "chief-session-1",
      getSessionFile: () => join(cwd, "chief.jsonl"),
    },
  } as unknown as ExtensionContext;

  workspaceChiefExtension(pi, { env, rpcTimeoutMs: 500, monitorCoalesceMs: 15, ...extraOptions });
  return { pi, events, tools, hooks, ctx, sentMessages };
}

test("workspace_ledger manages LEDGER.md, notes, and workspace memory with strict containment", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "coilcoil-chief-ledger-"));
  const workspace = join(root, "feedmob");
  const memoryRoot = join(root, "memory-store");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = { ...process.env, PI_PROJECT_MEMORY_DIR: memoryRoot };

  const initial = await executeWorkspaceLedger(workspace, { action: "read" }, env);
  assert.equal(initial.isError, false);
  assert.match(initial.content[0].text, /账本为空/);

  const ledgerBody = "# 工作区账本\n\n## 跟进中\n- AI-1999：待排查权限\n";
  const written = await executeWorkspaceLedger(workspace, { action: "write_ledger", content: ledgerBody }, env);
  assert.equal(written.isError, false);

  const paths = await resolveProjectMemoryPaths(workspace, memoryRoot);
  assert.equal(readFileSync(join(paths.projectMemoryDir, WORKSPACE_LEDGER_FILENAME), "utf8"), ledgerBody);

  // LEDGER.md must never be mistaken for a legacy detail memory file during index migration.
  await ensureProjectMemory(paths);
  assert.equal(readFileSync(paths.memoryFile, "utf8"), "");

  const note1 = await executeWorkspaceLedger(workspace, { action: "append_note", topic: "AI-1999 结论", content: "第一条结论" }, env);
  assert.equal(note1.isError, false);
  const note2 = await executeWorkspaceLedger(workspace, { action: "append_note", topic: "AI-1999 结论", content: "第二条结论" }, env);
  assert.equal(note2.isError, false);
  const readNote = await executeWorkspaceLedger(workspace, { action: "read", file: "jottings/AI-1999-结论.md" }, env);
  assert.equal(readNote.isError, false);
  assert.match(readNote.content[0].text, /第一条结论[\s\S]*第二条结论/);

  const memUpdate = await executeWorkspaceLedger(workspace, {
    action: "update_memory",
    target: "memories/deploy.md",
    content: "# 部署说明\n\n需要 VPN。\n",
  }, env);
  assert.equal(memUpdate.isError, false);

  // Reject path escapes and unsupported targets.
  const escapedRead = await executeWorkspaceLedger(workspace, { action: "read", file: "../outside.md" }, env);
  assert.equal(escapedRead.isError, true);
  const escapedWrite = await executeWorkspaceLedger(workspace, { action: "update_memory", target: "../outside.md", content: "bad" }, env);
  assert.equal(escapedWrite.isError, true);
  const wrongTarget = await executeWorkspaceLedger(workspace, { action: "update_memory", target: "LEDGER.md", content: "bad" }, env);
  assert.equal(wrongTarget.isError, true);
});

test("chief extension enforces read-only permission boundary and injects chief charter only for chief sessions", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "coilcoil-chief-ext-"));
  const workspace = join(root, "workspace");
  const env = { ...process.env, PI_PROJECT_MEMORY_DIR: join(root, "mem") };
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const chiefEntries = [{ type: "custom", customType: SESSION_ROLE_ENTRY_TYPE, data: { version: 1, role: "chief" } }];
  const chief = createHarness(chiefEntries, workspace, env);
  defaultToolsExtension(chief.pi);

  // Forbidden tools are hard-blocked for chief sessions.
  const toolCallHooks = chief.hooks.get("tool_call") ?? [];
  for (const forbidden of ["bash", "write", "edit", "terminal", "monitor", "subagent", "browser", "goal_complete"]) {
    const decision = toolCallHooks.map((fn) => fn({ toolName: forbidden, input: {} }, chief.ctx)).find(Boolean) as { block?: boolean } | undefined;
    assert.equal(decision?.block, true, `expected ${forbidden} to be blocked for chief`);
  }
  // Allowed tools pass through.
  for (const allowed of ["read", "grep", "ls", "mcp", WORKSPACE_SESSIONS_TOOL_NAME, WORKSPACE_LEDGER_TOOL_NAME]) {
    const decision = toolCallHooks.map((fn) => fn({ toolName: allowed, input: {} }, chief.ctx)).find(Boolean);
    assert.equal(decision, undefined, `expected ${allowed} to be allowed for chief`);
  }

  // before_agent_start injects <workspace_chief> and skips <engineering_standards>.
  let prompt = "BASE";
  for (const hook of chief.hooks.get("before_agent_start") ?? []) {
    const res = await hook({ systemPrompt: prompt }, chief.ctx) as { systemPrompt?: string } | undefined;
    if (res?.systemPrompt) prompt = res.systemPrompt;
  }
  assert.match(prompt, /<workspace_chief>/);
  assert.doesNotMatch(prompt, /<engineering_standards>/);

  // Ordinary sessions cannot invoke chief tools and never get <workspace_chief>.
  const normal = createHarness([], workspace, env);
  const normalToolDecision = (normal.hooks.get("tool_call") ?? [])
    .map((fn) => fn({ toolName: WORKSPACE_SESSIONS_TOOL_NAME, input: {} }, normal.ctx))
    .find(Boolean) as { block?: boolean } | undefined;
  assert.equal(normalToolDecision?.block, true);
  const directCall = await normal.tools.get(WORKSPACE_SESSIONS_TOOL_NAME)!.execute("c1", { action: "list" }, undefined, undefined, normal.ctx);
  assert.equal(directCall.isError, true);
  let normalPrompt = "BASE";
  for (const hook of normal.hooks.get("before_agent_start") ?? []) {
    const res = await hook({ systemPrompt: normalPrompt }, normal.ctx) as { systemPrompt?: string } | undefined;
    if (res?.systemPrompt) normalPrompt = res.systemPrompt;
  }
  assert.doesNotMatch(normalPrompt, /<workspace_chief>/);
});

test("workspace_sessions formats clickable coilcoil-session links from RPC responses", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "coilcoil-chief-rpc-"));
  const workspace = join(root, "workspace");
  const env = { ...process.env, PI_PROJECT_MEMORY_DIR: join(root, "mem") };
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const chief = createHarness(
    [{ type: "custom", customType: SESSION_ROLE_ENTRY_TYPE, data: { version: 1, role: "chief" } }],
    workspace,
    env,
  );
  const sessionPath = "/sessions/feedmob/ai-1999.jsonl";
  chief.events.on(WORKSPACE_CHIEF_RPC_REQUEST_CHANNEL, (raw) => {
    const req = raw as { requestId: string; action: string };
    chief.events.emit(`${WORKSPACE_CHIEF_RPC_REPLY_PREFIX}${req.requestId}`, {
      version: 1,
      requestId: req.requestId,
      success: true,
      data: {
        sessions: [
          { id: "s-1999", path: sessionPath, title: "AI-1999 权限排查", updatedAt: "2026-12-17T00:00:00.000Z", messageCount: 6, running: true },
        ],
      },
    });
  });

  const result = await chief.tools.get(WORKSPACE_SESSIONS_TOOL_NAME)!.execute("call-1", { action: "list" }, undefined, undefined, chief.ctx);
  assert.equal(result.isError, false);
  assert.ok(result.content[0].text.includes(workspaceSessionMarkdownLink("AI-1999 权限排查", sessionPath)));
  assert.match(result.content[0].text, /运行中/);
});

test("session_monitor suspends Chief on wait, coalesces completions, wakes Chief, and supports cancel", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "coilcoil-chief-monitor-"));
  const workspace = join(root, "workspace");
  const env = { ...process.env, PI_PROJECT_MEMORY_DIR: join(root, "mem") };
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const chief = createHarness(
    [{ type: "custom", customType: SESSION_ROLE_ENTRY_TYPE, data: { version: 1, role: "chief" } }],
    workspace,
    env,
  );
  for (const hook of chief.hooks.get("session_start") ?? []) await hook({}, chief.ctx);

  const waitStates: BackgroundWaitState[] = [];
  chief.events.on(BACKGROUND_WAIT_STATE_CHANNEL, (state) => waitStates.push(state as BackgroundWaitState));

  const unwatched: Array<string | undefined> = [];
  chief.events.on(WORKSPACE_CHIEF_RPC_REQUEST_CHANNEL, (raw) => {
    const req = raw as { requestId: string; action: string; params?: Record<string, unknown> };
    if (req.action === "watch") {
      const path = String(req.params?.sessionPath ?? "");
      const id = path.includes("fast") ? "s-fast" : path.includes("worker-a") ? "s-a" : "s-b";
      chief.events.emit(`${WORKSPACE_CHIEF_RPC_REPLY_PREFIX}${req.requestId}`, {
        version: 1,
        requestId: req.requestId,
        success: true,
        data: {
          session: { id, path, title: id === "s-a" ? "AI-1999 排查" : id === "s-b" ? "AI-2000 调研" : "快速任务", running: id !== "s-fast" },
          ...(id === "s-fast" ? {
            alreadySettled: {
              status: "completed",
              reason: "子会话已在挂监控前完成了本轮任务",
              preview: "已经提前修好了。",
              at: Date.now(),
            },
          } : {}),
        },
      });
      return;
    }
    if (req.action === "unwatch") {
      unwatched.push(typeof req.params?.monitorId === "string" ? req.params.monitorId : undefined);
      chief.events.emit(`${WORKSPACE_CHIEF_RPC_REPLY_PREFIX}${req.requestId}`, {
        version: 1,
        requestId: req.requestId,
        success: true,
        data: { removed: 1 },
      });
      return;
    }
    if (req.action === "reconcile") {
      chief.events.emit(`${WORKSPACE_CHIEF_RPC_REPLY_PREFIX}${req.requestId}`, {
        version: 1,
        requestId: req.requestId,
        success: true,
        data: { events: [] },
      });
    }
  });

  const monitorTool = chief.tools.get(SESSION_MONITOR_TOOL_NAME)!;

  // 1. Fast worker already settled returns event immediately without waiting.
  const fastRes = await monitorTool.execute("m-fast", { action: "start", sessionPath: "/sessions/fast.jsonl" }, undefined, undefined, chief.ctx);
  assert.equal(fastRes.isError, false);
  assert.equal((fastRes.details.events as unknown[]).length, 1);

  // 2. Register two running workers, then wait (suspends Chief with terminate: true).
  const startA = await monitorTool.execute("m-a", { action: "start", sessionPath: "/sessions/worker-a.jsonl", description: "查 AI-1999" }, undefined, undefined, chief.ctx);
  const startB = await monitorTool.execute("m-b", { action: "start", sessionPath: "/sessions/worker-b.jsonl", description: "查 AI-2000" }, undefined, undefined, chief.ctx);
  const idA = String(startA.details.monitor_id);
  const idB = String(startB.details.monitor_id);

  const waitRes = await monitorTool.execute("m-wait", { action: "wait" }, undefined, undefined, chief.ctx) as {
    details: Record<string, unknown>;
    terminate?: boolean;
  };
  assert.equal(waitRes.terminate, true);
  assert.equal(waitRes.details.waiting, true);
  assert.equal(waitStates.at(-1)?.waiting, true);

  // 3. Both workers settle inside coalesce window -> ONE coalesced wake-up message!
  chief.events.emit(WORKSPACE_CHIEF_SESSION_EVENT_CHANNEL, {
    monitorId: idA,
    sessionId: "s-a",
    sessionPath: "/sessions/worker-a.jsonl",
    title: "AI-1999 排查",
    status: "completed",
    reason: "子会话已完成本轮任务",
    preview: "根因已定位在 auth.ts。",
    at: Date.now(),
  });
  chief.events.emit(WORKSPACE_CHIEF_SESSION_EVENT_CHANNEL, {
    monitorId: idB,
    sessionId: "s-b",
    sessionPath: "/sessions/worker-b.jsonl",
    title: "AI-2000 调研",
    status: "completed",
    reason: "子会话已完成本轮任务",
    preview: "接口文档已整理。",
    at: Date.now(),
  });

  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(chief.sentMessages.length, 1);
  assert.equal(chief.sentMessages[0].message.customType, WORKSPACE_SESSION_NOTIFICATION_TYPE);
  assert.equal(chief.sentMessages[0].options.triggerTurn, true);
  assert.equal(chief.sentMessages[0].options.deliverAs, "followUp");
  assert.equal((chief.sentMessages[0].message.details as { count: number }).count, 2);
  assert.equal(waitStates.at(-1)?.waiting, false);

  // 4. Stopping the conversation releases the wait but keeps the watch; stopping the monitor ends it.
  const kept = await monitorTool.execute("m-c", { action: "start", sessionPath: "/sessions/worker-a.jsonl", suspend: true }, undefined, undefined, chief.ctx);
  assert.equal(waitStates.at(-1)?.waiting, true);
  const cancelReq: BackgroundWaitCancelRequest = {};
  chief.events.emit(BACKGROUND_WAIT_CANCEL_CHANNEL, cancelReq);
  await cancelReq.completion;
  assert.equal(cancelReq.cancelled, true);
  assert.equal(waitStates.at(-1)?.waiting, false);
  assert.equal(unwatched.length, 0);
  const stopReq: { source: string; id: string; stopped?: boolean; completion?: Promise<void> } = {
    source: "session", id: (kept.details as { monitor_id: string }).monitor_id,
  };
  chief.events.emit(BACKGROUND_MONITOR_STOP_CHANNEL, stopReq);
  await stopReq.completion;
  assert.equal(stopReq.stopped, true);
  assert.deepEqual(unwatched, [stopReq.id]);
});

test("session_monitor handles symlinked paths, resets wait state on shutdown, and composes cancel with terminal extension", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "coilcoil-chief-monitor-reg-"));
  const workspace = join(root, "workspace");
  const env = { ...process.env, PI_PROJECT_MEMORY_DIR: join(root, "mem") };
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const chief = createHarness(
    [{ type: "custom", customType: SESSION_ROLE_ENTRY_TYPE, data: { version: 1, role: "chief" } }],
    workspace,
    env,
  );
  // Register terminal extension AFTER chief extension so terminal's cancel listener runs second.
  terminalExtension(chief.pi);
  for (const hook of chief.hooks.get("session_start") ?? []) await hook({}, chief.ctx);

  const waitStates: BackgroundWaitState[] = [];
  chief.events.on(BACKGROUND_WAIT_STATE_CHANNEL, (state) => waitStates.push(state as BackgroundWaitState));

  chief.events.on(WORKSPACE_CHIEF_RPC_REQUEST_CHANNEL, (raw) => {
    const req = raw as { requestId: string; action: string; params?: Record<string, unknown> };
    if (req.action === "watch") {
      chief.events.emit(`${WORKSPACE_CHIEF_RPC_REPLY_PREFIX}${req.requestId}`, {
        version: 1,
        requestId: req.requestId,
        success: true,
        data: {
          session: {
            id: "s-symlink",
            path: String(req.params?.sessionPath ?? "/var/folders/link/worker.jsonl"),
            title: "符号链接子会话",
            running: true,
          },
        },
      });
      return;
    }
    if (req.action === "unwatch") {
      chief.events.emit(`${WORKSPACE_CHIEF_RPC_REPLY_PREFIX}${req.requestId}`, {
        version: 1,
        requestId: req.requestId,
        success: true,
        data: { removed: 1 },
      });
    }
  });

  const monitorTool = chief.tools.get(SESSION_MONITOR_TOOL_NAME)!;

  // 1. Symlink path mismatch: watch registered under /var/..., event arrives under /private/var/...
  const started = await monitorTool.execute(
    "m-sym",
    { action: "start", sessionPath: "/var/folders/link/worker.jsonl", suspend: true },
    undefined,
    undefined,
    chief.ctx,
  );
  assert.equal(waitStates.at(-1)?.waiting, true);
  chief.events.emit(WORKSPACE_CHIEF_SESSION_EVENT_CHANNEL, {
    monitorId: String(started.details.monitor_id),
    sessionId: "s-symlink",
    sessionPath: "/private/var/folders/link/worker.jsonl",
    title: "符号链接子会话",
    status: "completed",
    reason: "完成",
    preview: "ok",
    at: Date.now(),
  });
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(waitStates.at(-1)?.waiting, false, "wait must clear by monitorId even when sessionPath is canonicalized");

  // 2. Cancel request must preserve cancelled=true even though terminalExtension also listens.
  await monitorTool.execute(
    "m-cancel",
    { action: "start", sessionPath: "/var/folders/link/worker.jsonl", suspend: true },
    undefined,
    undefined,
    chief.ctx,
  );
  assert.equal(waitStates.at(-1)?.waiting, true);
  const cancelReq: BackgroundWaitCancelRequest = {};
  chief.events.emit(BACKGROUND_WAIT_CANCEL_CHANNEL, cancelReq);
  await cancelReq.completion;
  assert.equal(cancelReq.cancelled, true, "terminal extension listener must not overwrite chief cancel result");
  assert.equal(waitStates.at(-1)?.waiting, false);

  // 3. Shutdown while suspended must emit waiting=false before disposal completes.
  await monitorTool.execute(
    "m-shutdown",
    { action: "start", sessionPath: "/var/folders/link/worker.jsonl", suspend: true },
    undefined,
    undefined,
    chief.ctx,
  );
  assert.equal(waitStates.at(-1)?.waiting, true);
  for (const hook of chief.hooks.get("session_shutdown") ?? []) await hook({}, chief.ctx);
  assert.equal(waitStates.at(-1)?.waiting, false, "session_shutdown must clear suspended wait state");
});

test("workspace chief prompt instructs how to use inline html-widget cards safely", () => {
  const prompt = buildWorkspaceChiefPrompt("/workspace/demo", "/memory/LEDGER.md");
  assert.match(prompt, /Spark Agent/);
  assert.doesNotMatch(prompt, /CoilCoil/);
  assert.match(prompt, /html-widget/);
  assert.match(prompt, /--card-border/);
  assert.match(prompt, /沙盒内链接无法直接跳转会话/);
  assert.match(prompt, /action="archive"/);
  assert.match(prompt, /action="restore"/);
});

test("workspace_sessions supports archive and restore with formatted links and validation", async () => {
  const chief = createHarness(
    [{ type: "custom", customType: SESSION_ROLE_ENTRY_TYPE, data: { version: 1, role: "chief" } }],
    "/workspace/demo",
    {},
  );
  const tool = chief.tools.get(WORKSPACE_SESSIONS_TOOL_NAME)!;

  // Missing target returns error cleanly without RPC.
  const missing = await tool.execute("a0", { action: "archive" }, undefined, undefined, chief.ctx);
  assert.equal(missing.isError, true);

  chief.events.on(WORKSPACE_CHIEF_RPC_REQUEST_CHANNEL, (raw) => {
    const req = raw as { requestId: string; action: string; params?: Record<string, unknown> };
    if (req.action === "archive") {
      chief.events.emit(`${WORKSPACE_CHIEF_RPC_REPLY_PREFIX}${req.requestId}`, {
        version: 1,
        requestId: req.requestId,
        success: true,
        data: {
          succeeded: [{ id: "w1", path: "/sessions/w1.jsonl", title: "验收子会话 A" }],
          skipped: [{ id: "w2", path: "/sessions/w2.jsonl", title: "旧子会话 B", reason: "已在归档列表中" }],
          failed: [],
        },
      });
    } else if (req.action === "restore") {
      chief.events.emit(`${WORKSPACE_CHIEF_RPC_REPLY_PREFIX}${req.requestId}`, {
        version: 1,
        requestId: req.requestId,
        success: true,
        data: {
          succeeded: [{ id: "w1", path: "/sessions/w1.jsonl", title: "验收子会话 A" }],
          skipped: [],
          failed: [],
        },
      });
    }
  });

  const archived = await tool.execute(
    "a1",
    { action: "archive", sessionPaths: ["/sessions/w1.jsonl", "/sessions/w2.jsonl"] },
    undefined,
    undefined,
    chief.ctx,
  );
  assert.equal(archived.isError, false);
  assert.match(archived.content[0].text, /已归档 1 个会话/);
  assert.match(archived.content[0].text, /验收子会话 A/);
  assert.match(archived.content[0].text, /coilcoil-session:\/\/session\?path=/);
  assert.match(archived.content[0].text, /无需重复处理（1 个）/);

  const archivedByIds = await tool.execute(
    "a2",
    { action: "archive", sessionIds: ["w1", "w2"] },
    undefined,
    undefined,
    chief.ctx,
  );
  assert.equal(archivedByIds.isError, false);
  assert.match(archivedByIds.content[0].text, /已归档 1 个会话/);

  const restored = await tool.execute(
    "r1",
    { action: "restore", sessionPath: "/sessions/w1.jsonl" },
    undefined,
    undefined,
    chief.ctx,
  );
  assert.equal(restored.isError, false);
  assert.match(restored.content[0].text, /已从归档恢复 1 个会话/);
  assert.match(restored.content[0].text, /验收子会话 A/);
});

test("session_monitor refuses to suspend on idle worker and reconciles settled worker before wait", async () => {
  const chief = createHarness(
    [{ type: "custom", customType: SESSION_ROLE_ENTRY_TYPE, data: { version: 1, role: "chief" } }],
    "/workspace/demo",
    {},
  );
  for (const hook of chief.hooks.get("session_start") ?? []) await hook({}, chief.ctx);

  let reconcileReturnsIdle = false;
  chief.events.on(WORKSPACE_CHIEF_RPC_REQUEST_CHANNEL, (raw) => {
    const req = raw as { requestId: string; action: string; params?: Record<string, unknown> };
    if (req.action === "watch") {
      const path = String(req.params?.sessionPath ?? "");
      const running = !path.includes("idle");
      chief.events.emit(`${WORKSPACE_CHIEF_RPC_REPLY_PREFIX}${req.requestId}`, {
        version: 1,
        requestId: req.requestId,
        success: true,
        data: {
          session: { id: running ? "s-run" : "s-idle", path, title: running ? "运行中" : "已空闲", running },
        },
      });
      return;
    }
    if (req.action === "unwatch") {
      chief.events.emit(`${WORKSPACE_CHIEF_RPC_REPLY_PREFIX}${req.requestId}`, {
        version: 1,
        requestId: req.requestId,
        success: true,
        data: { removed: 1 },
      });
      return;
    }
    if (req.action === "reconcile") {
      const ids = Array.isArray(req.params?.monitorIds) ? req.params.monitorIds as string[] : [];
      chief.events.emit(`${WORKSPACE_CHIEF_RPC_REPLY_PREFIX}${req.requestId}`, {
        version: 1,
        requestId: req.requestId,
        success: true,
        data: {
          events: reconcileReturnsIdle ? ids.map((monitorId) => ({
            monitorId,
            sessionId: "s-run",
            sessionPath: "/sessions/run.jsonl",
            title: "运行中",
            status: "completed",
            reason: "子会话已完成本轮任务",
            preview: "补回的完成摘要",
            at: Date.now(),
          })) : [],
        },
      });
    }
  });

  const monitorTool = chief.tools.get(SESSION_MONITOR_TOOL_NAME)!;

  // 1. start(suspend=true) on an idle worker refuses to suspend.
  const idleStart = await monitorTool.execute(
    "m-idle",
    { action: "start", sessionPath: "/sessions/idle.jsonl", suspend: true },
    undefined,
    undefined,
    chief.ctx,
  ) as { details: Record<string, unknown>; terminate?: boolean };
  assert.equal(idleStart.terminate, false);
  assert.equal(idleStart.details.waiting, false);

  // 2. start on running worker, then worker settles silently before wait -> reconcile unblocks wait!
  const runStart = await monitorTool.execute(
    "m-run",
    { action: "start", sessionPath: "/sessions/run.jsonl" },
    undefined,
    undefined,
    chief.ctx,
  );
  const monitorId = String(runStart.details.monitor_id);
  reconcileReturnsIdle = true;
  const waitRes = await monitorTool.execute(
    "m-wait",
    { action: "wait", ids: [monitorId] },
    undefined,
    undefined,
    chief.ctx,
  ) as { details: Record<string, unknown>; terminate?: boolean };
  assert.equal(waitRes.terminate, false);
  assert.equal(waitRes.details.waiting, false);
  assert.equal((waitRes.details.events as Array<{ preview: string }>)[0]?.preview, "补回的完成摘要");
});

test("regression: stale alreadySettled (>60s old) returns events synchronously without duplicate steer notice", async () => {
  const chief = createHarness(
    [{ type: "custom", customType: SESSION_ROLE_ENTRY_TYPE, data: { version: 1, role: "chief" } }],
    "/workspace/demo",
    {},
  );
  for (const hook of chief.hooks.get("session_start") ?? []) await hook({}, chief.ctx);
  // Simulate Chief actively inside a turn (agentRunning = true), which previously triggered
  // synchronous steer flushing inside enqueue() whenever `now() - event.at >= 60_000`.
  for (const hook of chief.hooks.get("agent_start") ?? []) await hook({}, chief.ctx);

  chief.events.on(WORKSPACE_CHIEF_RPC_REQUEST_CHANNEL, (raw) => {
    const req = raw as { requestId: string; action: string; params?: Record<string, unknown> };
    if (req.action === "watch") {
      chief.events.emit(`${WORKSPACE_CHIEF_RPC_REPLY_PREFIX}${req.requestId}`, {
        version: 1,
        requestId: req.requestId,
        success: true,
        data: {
          session: { id: "s-stale", path: "/sessions/stale.jsonl", title: "40分钟前结束的子会话", running: false },
          alreadySettled: {
            status: "completed",
            reason: "子会话本轮已结束",
            preview: "缺少单价，请补充。",
            at: Date.now() - 40 * 60_000,
          },
        },
      });
    }
  });

  const monitorTool = chief.tools.get(SESSION_MONITOR_TOOL_NAME)!;
  const startRes = await monitorTool.execute(
    "m-stale",
    { action: "start", sessionPath: "/sessions/stale.jsonl" },
    undefined,
    undefined,
    chief.ctx,
  );
  assert.equal(startRes.isError, false);
  assert.equal((startRes.details.events as Array<{ preview: string }>)?.length, 1);
  assert.equal((startRes.details.events as Array<{ preview: string }>)[0]?.preview, "缺少单价，请补充。");
  assert.match(String(startRes.details.instruction), /events/);
  assert.match(String(startRes.details.instruction), /核对回复内容/);

  // Wait beyond coalesce window and ensure NO duplicate async notification is ever sent.
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(chief.sentMessages.length, 0, "stale alreadySettled must not emit a duplicate async notification");
});

test("workspace_sessions formats paginated compact/full list, search hasMore truncation, and safe timeout guidance", async () => {
  const chief = createHarness(
    [{ type: "custom", customType: SESSION_ROLE_ENTRY_TYPE, data: { version: 1, role: "chief" } }],
    "/workspace/demo",
    {},
  );
  const tool = chief.tools.get(WORKSPACE_SESSIONS_TOOL_NAME)!;

  // 1. Compact paginated list omits duplicated raw path line, keeps link + id, and shows paging hint.
  let replyMode: "compact" | "full" | "search_more" | "search_exact" | "timeout" = "compact";
  chief.events.on(WORKSPACE_CHIEF_RPC_REQUEST_CHANNEL, (raw) => {
    const req = raw as { requestId: string; action: string };
    if (replyMode === "timeout") return;
    if (req.action === "list") {
      chief.events.emit(`${WORKSPACE_CHIEF_RPC_REPLY_PREFIX}${req.requestId}`, {
        version: 1,
        requestId: req.requestId,
        success: true,
        data: {
          sessions: [
            { id: "s-1", path: "/sessions/a.jsonl", title: "会话 A", updatedAt: "2026-12-18T00:00:00Z", messageCount: 5, running: true },
          ],
          total: 236,
          filteredTotal: 236,
          runningCount: 1,
          offset: 0,
          limit: 20,
          hasMore: true,
          status: "all",
          format: replyMode === "full" ? "full" : "compact",
        },
      });
      return;
    }
    if (req.action === "search") {
      chief.events.emit(`${WORKSPACE_CHIEF_RPC_REPLY_PREFIX}${req.requestId}`, {
        version: 1,
        requestId: req.requestId,
        success: true,
        data: {
          query: "city-deeds",
          matches: [
            { id: "s-cd", path: "/sessions/cd.jsonl", title: "配置 city-deeds MCP", updatedAt: "2026-12-17T14:20:00Z", messageCount: 10, running: false, snippets: ["标题命中：配置 city-deeds MCP"] },
          ],
          hasMore: replyMode === "search_more",
          sortBy: "relevance",
          limit: 1,
        },
      });
    }
  });

  const compactRes = await tool.execute("l-1", { action: "list" }, undefined, undefined, chief.ctx);
  assert.equal(compactRes.isError, false);
  assert.match(compactRes.content[0].text, /共有 236 个普通会话/);
  assert.match(compactRes.content[0].text, /offset=1/);
  assert.doesNotMatch(compactRes.content[0].text, /- path:/, "compact format must not duplicate raw path line");

  replyMode = "full";
  const fullRes = await tool.execute("l-2", { action: "list", format: "full" }, undefined, undefined, chief.ctx);
  assert.match(fullRes.content[0].text, /- path: `\/sessions\/a\.jsonl`/);

  replyMode = "search_more";
  const searchMore = await tool.execute("s-1", { action: "search", query: "city-deeds", maxMatches: 1 }, undefined, undefined, chief.ctx);
  assert.match(searchMore.content[0].text, /达到本次上限，可能还有更多结果/);
  assert.doesNotMatch(searchMore.content[0].text, /共找到 1 个/);

  replyMode = "search_exact";
  const searchExact = await tool.execute("s-2", { action: "search", query: "city-deeds", maxMatches: 10 }, undefined, undefined, chief.ctx);
  assert.match(searchExact.content[0].text, /共找到 1 个包含「city-deeds」的会话/);

  replyMode = "timeout";
  const timedOut = await tool.execute("c-1", { action: "create", title: "测试", prompt: "跑一下" }, undefined, undefined, chief.ctx);
  assert.equal(timedOut.isError, true);
  assert.match(timedOut.content[0].text, /执行状态未知/);
  assert.match(timedOut.content[0].text, /切勿直接重试/);

  // Deduplicated create response clearly indicates reuse without re-dispatching.
  const dedupChief = createHarness(
    [{ type: "custom", customType: SESSION_ROLE_ENTRY_TYPE, data: { version: 1, role: "chief" } }],
    "/workspace/demo",
    {},
  );
  dedupChief.events.on(WORKSPACE_CHIEF_RPC_REQUEST_CHANNEL, (raw) => {
    const req = raw as { requestId: string; action: string };
    if (req.action === "create") {
      dedupChief.events.emit(`${WORKSPACE_CHIEF_RPC_REPLY_PREFIX}${req.requestId}`, {
        version: 1,
        requestId: req.requestId,
        success: true,
        data: {
          started: true,
          deduplicated: true,
          session: { id: "s-idem", path: "/sessions/idem.jsonl", title: "幂等测试会话", running: true },
        },
      });
    }
  });
  const dedupRes = await dedupChief.tools.get(WORKSPACE_SESSIONS_TOOL_NAME)!.execute(
    "c-dup",
    { action: "create", title: "幂等测试会话", prompt: "跑一下", idempotencyKey: "k-dup" },
    undefined,
    undefined,
    dedupChief.ctx,
  );
  assert.equal(dedupRes.isError, false);
  assert.equal(dedupRes.details.deduplicated, true);
  assert.match(dedupRes.content[0].text, /命中幂等去重/);
  assert.match(dedupRes.content[0].text, /未重复派发任务/);
});

test("session_monitor defaults to 30-minute wait timeout, wakes Chief on timeout while keeping monitors alive, and supports periodic reconcile watchdog", async () => {
  assert.equal(DEFAULT_SESSION_WAIT_TIMEOUT_MS, 30 * 60_000);
  assert.equal(DEFAULT_SESSION_WAIT_RECONCILE_INTERVAL_MS, 30_000);

  // 1. Default wait reports 1800s (30 minutes) timeout.
  const defaultChief = createHarness(
    [{ type: "custom", customType: SESSION_ROLE_ENTRY_TYPE, data: { version: 1, role: "chief" } }],
    "/workspace/demo",
    {},
  );
  for (const hook of defaultChief.hooks.get("session_start") ?? []) await hook({}, defaultChief.ctx);
  defaultChief.events.on(WORKSPACE_CHIEF_RPC_REQUEST_CHANNEL, (raw) => {
    const req = raw as { requestId: string; action: string };
    if (req.action === "watch") {
      defaultChief.events.emit(`${WORKSPACE_CHIEF_RPC_REPLY_PREFIX}${req.requestId}`, {
        version: 1,
        requestId: req.requestId,
        success: true,
        data: { session: { id: "s-def", path: "/sessions/def.jsonl", title: "默认超时测试", running: true } },
      });
    } else if (req.action === "reconcile") {
      defaultChief.events.emit(`${WORKSPACE_CHIEF_RPC_REPLY_PREFIX}${req.requestId}`, {
        version: 1,
        requestId: req.requestId,
        success: true,
        data: { events: [] },
      });
    } else if (req.action === "unwatch") {
      defaultChief.events.emit(`${WORKSPACE_CHIEF_RPC_REPLY_PREFIX}${req.requestId}`, {
        version: 1,
        requestId: req.requestId,
        success: true,
        data: { removed: 1 },
      });
    }
  });
  const defaultMonitor = defaultChief.tools.get(SESSION_MONITOR_TOOL_NAME)!;
  await defaultMonitor.execute("d1", { action: "start", sessionPath: "/sessions/def.jsonl" }, undefined, undefined, defaultChief.ctx);
  const defaultWait = await defaultMonitor.execute("d2", { action: "wait" }, undefined, undefined, defaultChief.ctx);
  assert.equal(defaultWait.details.waiting, true);
  assert.equal(defaultWait.details.timeoutSeconds, 1800);
  for (const hook of defaultChief.hooks.get("session_shutdown") ?? []) await hook({}, defaultChief.ctx);

  // 2. Timeout fires while worker is still running -> releases wait, wakes Chief, keeps monitor watching!
  const chief = createHarness(
    [{ type: "custom", customType: SESSION_ROLE_ENTRY_TYPE, data: { version: 1, role: "chief" } }],
    "/workspace/demo",
    {},
    { waitTimeoutMs: 60, minWaitTimeoutMs: 20, waitReconcileIntervalMs: 500 },
  );
  for (const hook of chief.hooks.get("session_start") ?? []) await hook({}, chief.ctx);
  const waitStates: BackgroundWaitState[] = [];
  chief.events.on(BACKGROUND_WAIT_STATE_CHANNEL, (state) => waitStates.push(state as BackgroundWaitState));
  const unwatched: Array<string | undefined> = [];
  chief.events.on(WORKSPACE_CHIEF_RPC_REQUEST_CHANNEL, (raw) => {
    const req = raw as { requestId: string; action: string; params?: Record<string, unknown> };
    if (req.action === "watch") {
      chief.events.emit(`${WORKSPACE_CHIEF_RPC_REPLY_PREFIX}${req.requestId}`, {
        version: 1,
        requestId: req.requestId,
        success: true,
        data: { session: { id: "s-slow", path: "/sessions/slow.jsonl", title: "耗时调研子会话", running: true } },
      });
    } else if (req.action === "reconcile") {
      chief.events.emit(`${WORKSPACE_CHIEF_RPC_REPLY_PREFIX}${req.requestId}`, {
        version: 1,
        requestId: req.requestId,
        success: true,
        data: { events: [] },
      });
    } else if (req.action === "unwatch") {
      unwatched.push(typeof req.params?.monitorId === "string" ? req.params.monitorId : undefined);
      chief.events.emit(`${WORKSPACE_CHIEF_RPC_REPLY_PREFIX}${req.requestId}`, {
        version: 1,
        requestId: req.requestId,
        success: true,
        data: { removed: 1 },
      });
    }
  });

  const monitorTool = chief.tools.get(SESSION_MONITOR_TOOL_NAME)!;
  const started = await monitorTool.execute("t1", { action: "start", sessionPath: "/sessions/slow.jsonl", suspend: true }, undefined, undefined, chief.ctx);
  assert.equal(started.details.waiting, true);
  assert.equal(waitStates.at(-1)?.waiting, true);

  await new Promise((resolve) => setTimeout(resolve, 110));
  assert.equal(waitStates.at(-1)?.waiting, false, "wait timeout must release suspended state");
  assert.equal(unwatched.length, 0, "wait timeout must not cancel active monitors or stop workers");
  assert.equal(chief.sentMessages.length, 1);
  assert.equal((chief.sentMessages[0].message.details as { kind?: string }).kind, "wait_timeout");
  assert.equal(chief.sentMessages[0].options.triggerTurn, true);
  assert.match(String(chief.sentMessages[0].message.content), /未中断或停止任何子会话/);
  assert.match(String(chief.sentMessages[0].message.content), /不要在未汇报用户的情况下立即盲目再次 wait/);

  // Monitor stays watching after timeout so a later completion still wakes Chief!
  const listAfterTimeout = await monitorTool.execute("t-list", { action: "list" }, undefined, undefined, chief.ctx);
  const listedMonitors = listAfterTimeout.details.monitors as Array<{ id: string; status: string }>;
  assert.equal(listedMonitors[0]?.status, "watching");
  chief.events.emit(WORKSPACE_CHIEF_SESSION_EVENT_CHANNEL, {
    monitorId: listedMonitors[0]!.id,
    sessionId: "s-slow",
    sessionPath: "/sessions/slow.jsonl",
    title: "耗时调研子会话",
    status: "completed",
    reason: "子会话本轮已结束",
    preview: "终于跑完了！",
    at: Date.now(),
  });
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(chief.sentMessages.length, 2);
  assert.match(String(chief.sentMessages[1].message.content), /终于跑完了/);
  for (const hook of chief.hooks.get("session_shutdown") ?? []) await hook({}, chief.ctx);

  // 3. Periodic reconcile watchdog rescues a silently dropped completion BEFORE wait timeout fires!
  const watchdogChief = createHarness(
    [{ type: "custom", customType: SESSION_ROLE_ENTRY_TYPE, data: { version: 1, role: "chief" } }],
    "/workspace/demo",
    {},
    { waitTimeoutMs: 220, minWaitTimeoutMs: 20, waitReconcileIntervalMs: 30 },
  );
  for (const hook of watchdogChief.hooks.get("session_start") ?? []) await hook({}, watchdogChief.ctx);
  let settledSilently = false;
  watchdogChief.events.on(WORKSPACE_CHIEF_RPC_REQUEST_CHANNEL, (raw) => {
    const req = raw as { requestId: string; action: string; params?: Record<string, unknown> };
    if (req.action === "watch") {
      watchdogChief.events.emit(`${WORKSPACE_CHIEF_RPC_REPLY_PREFIX}${req.requestId}`, {
        version: 1,
        requestId: req.requestId,
        success: true,
        data: { session: { id: "s-drop", path: "/sessions/drop.jsonl", title: "漏事件子会话", running: true } },
      });
    } else if (req.action === "reconcile") {
      const ids = Array.isArray(req.params?.monitorIds) ? req.params.monitorIds as string[] : [];
      watchdogChief.events.emit(`${WORKSPACE_CHIEF_RPC_REPLY_PREFIX}${req.requestId}`, {
        version: 1,
        requestId: req.requestId,
        success: true,
        data: {
          events: settledSilently ? ids.map((monitorId) => ({
            monitorId,
            sessionId: "s-drop",
            sessionPath: "/sessions/drop.jsonl",
            title: "漏事件子会话",
            status: "completed",
            reason: "子会话本轮已结束",
            preview: "巡检捞回的真实结果",
            at: Date.now(),
          })) : [],
        },
      });
    } else if (req.action === "unwatch") {
      watchdogChief.events.emit(`${WORKSPACE_CHIEF_RPC_REPLY_PREFIX}${req.requestId}`, {
        version: 1,
        requestId: req.requestId,
        success: true,
        data: { removed: 1 },
      });
    }
  });

  const wdTool = watchdogChief.tools.get(SESSION_MONITOR_TOOL_NAME)!;
  const wdWait = await wdTool.execute("w1", { action: "start", sessionPath: "/sessions/drop.jsonl", suspend: true }, undefined, undefined, watchdogChief.ctx);
  assert.equal(wdWait.details.waiting, true);
  // Worker finishes silently after suspend without emitting live event.
  settledSilently = true;
  await new Promise((resolve) => setTimeout(resolve, 90));
  assert.equal(watchdogChief.sentMessages.length, 1, "30ms periodic watchdog must rescue silent settlement before 220ms timeout");
  assert.match(String(watchdogChief.sentMessages[0].message.content), /巡检捞回的真实结果/);
  // Waiting past the original 220ms timeout must NOT emit any spurious wait_timeout!
  await new Promise((resolve) => setTimeout(resolve, 180));
  assert.equal(watchdogChief.sentMessages.length, 1, "timeout timer must be cleared once watchdog wakes Chief");
  for (const hook of watchdogChief.hooks.get("session_shutdown") ?? []) await hook({}, watchdogChief.ctx);
});

test("regression: historical read slice does not consume completion notice, tail read synchronizes ack, and wait instruction matches events presence", async () => {
  const chief = createHarness(
    [{ type: "custom", customType: SESSION_ROLE_ENTRY_TYPE, data: { version: 1, role: "chief" } }],
    "/workspace/demo",
    {},
  );
  for (const hook of chief.hooks.get("session_start") ?? []) await hook({}, chief.ctx);
  for (const hook of chief.hooks.get("agent_start") ?? []) await hook({}, chief.ctx);

  chief.events.on(WORKSPACE_CHIEF_RPC_REQUEST_CHANNEL, (raw) => {
    const req = raw as { requestId: string; action: string; params?: Record<string, unknown> };
    if (req.action === "watch") {
      const path = String(req.params?.sessionPath ?? "");
      const isA = path.includes("alpha");
      chief.events.emit(`${WORKSPACE_CHIEF_RPC_REPLY_PREFIX}${req.requestId}`, {
        version: 1,
        requestId: req.requestId,
        success: true,
        data: {
          session: { id: isA ? "s-a" : "s-b", path, title: isA ? "甲会话" : "乙会话", running: true },
        },
      });
      return;
    }
    if (req.action === "read") {
      const path = String(req.params?.sessionPath ?? "");
      const isA = path.includes("alpha");
      const offset = typeof req.params?.offset === "number" ? req.params.offset : undefined;
      const limit = typeof req.params?.limit === "number" ? req.params.limit : undefined;
      const totalLines = 6;
      const startLine = offset ?? 1;
      const endLine = offset !== undefined && limit !== undefined ? Math.min(totalLines, startLine + limit - 1) : totalLines;
      chief.events.emit(`${WORKSPACE_CHIEF_RPC_REPLY_PREFIX}${req.requestId}`, {
        version: 1,
        requestId: req.requestId,
        success: true,
        data: {
          session: { id: isA ? "s-a" : "s-b", path, title: isA ? "甲会话" : "乙会话", running: false, messageCount: 4 },
          totalLines,
          startLine,
          endLine,
          content: `${startLine}: line`,
        },
      });
      return;
    }
    if (req.action === "reconcile") {
      chief.events.emit(`${WORKSPACE_CHIEF_RPC_REPLY_PREFIX}${req.requestId}`, {
        version: 1,
        requestId: req.requestId,
        success: true,
        data: { events: [] },
      });
    }
  });

  const monitorTool = chief.tools.get(SESSION_MONITOR_TOOL_NAME)!;
  const sessionsTool = chief.tools.get(WORKSPACE_SESSIONS_TOOL_NAME)!;

  // 1. Start monitors for alpha and beta, then both finish while Chief is mid-turn.
  const startA = await monitorTool.execute("m-a", { action: "start", sessionPath: "/sessions/alpha.jsonl" }, undefined, undefined, chief.ctx);
  const startB = await monitorTool.execute("m-b", { action: "start", sessionPath: "/sessions/beta.jsonl" }, undefined, undefined, chief.ctx);
  const idA = String(startA.details.monitor_id);
  const idB = String(startB.details.monitor_id);

  chief.events.emit(WORKSPACE_CHIEF_SESSION_EVENT_CHANNEL, {
    monitorId: idA,
    sessionId: "s-a",
    sessionPath: "/sessions/alpha.jsonl",
    title: "甲会话",
    status: "completed",
    reason: "子会话本轮已结束",
    preview: "甲已完成",
    messageCount: 4,
    at: Date.now(),
  });
  chief.events.emit(WORKSPACE_CHIEF_SESSION_EVENT_CHANNEL, {
    monitorId: idB,
    sessionId: "s-b",
    sessionPath: "/sessions/beta.jsonl",
    title: "乙会话",
    status: "completed",
    reason: "子会话本轮已结束",
    preview: "乙已完成",
    messageCount: 4,
    at: Date.now(),
  });

  // 2. Read ONLY line 1 of alpha (historical header, endLine=1 < totalLines=6) -> must NOT consume alpha's notice!
  await sessionsTool.execute("r-hist", { action: "read", sessionPath: "/sessions/alpha.jsonl", offset: 1, limit: 1 }, undefined, undefined, chief.ctx);

  // 3. wait(ids=[idA, idB]) must return BOTH alpha and beta in events!
  const waitBoth = await monitorTool.execute("w-both", { action: "wait", ids: [idA, idB] }, undefined, undefined, chief.ctx);
  const bothEvents = waitBoth.details.events as Array<{ monitorId: string; preview: string }>;
  assert.equal(bothEvents.length, 2, "historical read slice must not strip alpha's pending completion event");
  assert.deepEqual(bothEvents.map((e) => e.monitorId).sort(), [idA, idB].sort());
  assert.match(String(waitBoth.details.instruction), /attached in events/);

  // 4. Calling wait again on an already-consumed monitor omits events and must NOT claim result is in events!
  const waitAgain = await monitorTool.execute("w-again", { action: "wait", id: idA }, undefined, undefined, chief.ctx);
  assert.equal(waitAgain.details.events, undefined);
  assert.doesNotMatch(String(waitAgain.details.instruction), /attached in events/);
  assert.match(String(waitAgain.details.instruction), /monitors\[\]\.lastEvent/);

  // 5. Tail read covering the latest reply (endLine === totalLines) DOES consume & ack cleanly without leaving stale notices.
  const startA2 = await monitorTool.execute("m-a2", { action: "start", sessionPath: "/sessions/alpha.jsonl" }, undefined, undefined, chief.ctx);
  const idA2 = String(startA2.details.monitor_id);
  chief.events.emit(WORKSPACE_CHIEF_SESSION_EVENT_CHANNEL, {
    monitorId: idA2,
    sessionId: "s-a",
    sessionPath: "/sessions/alpha.jsonl",
    title: "甲会话",
    status: "completed",
    reason: "子会话本轮已结束",
    preview: "甲第二轮完成",
    messageCount: 4,
    at: Date.now(),
  });
  await sessionsTool.execute("r-tail", { action: "read", sessionPath: "/sessions/alpha.jsonl" }, undefined, undefined, chief.ctx);
  const waitAfterTailRead = await monitorTool.execute("w-tail", { action: "wait", id: idA2 }, undefined, undefined, chief.ctx);
  assert.equal(waitAfterTailRead.details.events, undefined);
  assert.match(String(waitAfterTailRead.details.instruction), /previously consumed/);
});

test("the chief is told where the feature counts are only when there are any", () => {
  const without = buildWorkspaceChiefPrompt("/workspace/demo", "/memory/LEDGER.md");
  const summary = "/data/feature-usage/summary.md";
  assert.doesNotMatch(without, /feature-usage|undefined/);
  assert.ok(buildWorkspaceChiefPrompt("/workspace/demo", "/memory/LEDGER.md", summary).includes(`\`${summary}\``));
});

test("workspace_sessions stop reports exactly what the runtime confirmed", async () => {
  const chief = createHarness(
    [{ type: "custom", customType: SESSION_ROLE_ENTRY_TYPE, data: { version: 1, role: "chief" } }],
    "/workspace/demo",
    {},
  );
  const tool = chief.tools.get(WORKSPACE_SESSIONS_TOOL_NAME)!;
  let data: Record<string, unknown> = {};
  let requests = 0;
  chief.events.on(WORKSPACE_CHIEF_RPC_REQUEST_CHANNEL, (raw) => {
    const { requestId, action } = raw as { requestId: string; action: string };
    assert.equal(action, "stop");
    requests += 1;
    chief.events.emit(`${WORKSPACE_CHIEF_RPC_REPLY_PREFIX}${requestId}`, {
      version: 1, requestId, success: true, data: { session: { id: "w1", path: "/sessions/w1.jsonl", title: "跑偏的会话" }, returnedMessages: 0, ...data },
    });
  });
  const stop = async (reply: Record<string, unknown>) => {
    data = reply;
    const result = await tool.execute("s", { action: "stop", sessionId: "w1" }, undefined, undefined, chief.ctx);
    return { text: result.content[0].text, isError: result.isError };
  };

  const missing = await tool.execute("s0", { action: "stop" }, undefined, undefined, chief.ctx);
  assert.equal(missing.isError, true);
  assert.equal(requests, 0);

  const stopped = await stop({
    status: "stopped", returnedMessages: 2, message: { status: "sent" },
    stillRunning: { monitors: ["等构建"], terminals: ["npm run\n dev"], subagents: [] },
  });
  assert.equal(stopped.isError, false);
  assert.match(stopped.text, /^已停止 \[跑偏的会话\]\(coilcoil-session:/);
  assert.match(stopped.text, /2 条排队消息已撤下/);
  assert.match(stopped.text, /后台监控 1 个（「等构建」）；后台终端 1 个（「npm run dev」）/);
  assert.match(stopped.text, /已作为新一轮发送/);

  const idle = await stop({ status: "not_running", stillRunning: { monitors: [], terminals: [], subagents: [] } });
  assert.equal(idle.isError, false);
  assert.match(idle.text, /本来就没有在运行/);
  assert.doesNotMatch(idle.text, /仍在后台运行|新消息/);

  const slow = await stop({ status: "stopping", reason: "20 秒内没有确认停下", message: { status: "not_sent", reason: "会话没有确认停下" } });
  assert.equal(slow.isError, true);
  assert.match(slow.text, /^尚未确认/);
  assert.match(slow.text, /新消息：未发送/);

  const undelivered = await stop({ status: "stopped", message: { status: "not_sent", reason: "模型不可用" } });
  assert.equal(undelivered.isError, true);
  assert.match(undelivered.text, /^已停止[\s\S]*未发送：模型不可用/);

  const prompt = buildWorkspaceChiefPrompt("/workspace/demo", "/memory/LEDGER.md");
  assert.match(prompt, /workspace_sessions\(action="stop"\)/);
  assert.match(prompt, /不要用 `send` 排队代替停止/);
});
