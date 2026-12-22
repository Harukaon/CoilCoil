import { CoilCoilRuntime, runGitAction, type CoilCoilRuntimeOptions, type WorkspaceChiefHost } from "@coilcoil/runtime-core";
import {
  isRuntimeCommandEnvelope,
  SESSION_OPEN_SUPERSEDED_ERROR,
  type RuntimeCommand,
  type RuntimeCommandEnvelope,
  type RuntimeEvent,
  type RuntimeResponseEnvelope,
  type SessionModelSelection,
  type SessionSnapshot,
  type SessionSummary,
  type RuntimeWireMessage,
  type McpAccessRequest,
  type McpAccessContext,
} from "@coilcoil/runtime-protocol";
import { randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import {
  DIAGNOSTIC_LEVEL_ENV,
  DIAGNOSTIC_LOG_DIRECTORY,
  DiagnosticLog,
  installProcessErrorHandlers,
  levelFromEnvironment,
  processStartupData,
} from "@coilcoil/diagnostics";
import { selectWorkspaceSessionPath } from "./workspace-session.js";
import { SessionImageCleanup } from "./session-image-cleanup.js";
import { startLocalMcpServer, type LocalMcpServer } from "./local-mcp-server.js";
import {
  WorkspaceSessionWatchHub,
  createWorkspaceChiefHost,
  resolveWorkerSessionTarget,
  type WorkspaceChiefSessionItem,
  type WorkspaceChiefStopResult,
} from "./workspace-chief-host.js";

type WireSink = (message: RuntimeWireMessage) => void;
type RuntimeFactory = (options: CoilCoilRuntimeOptions) => CoilCoilRuntime;
type NewSessionCommand = Extract<RuntimeCommand, { type: "prepare_session" | "create_session" }>;
interface SessionDraft {
  pending?: Promise<unknown>;
  promoting?: boolean;
  discarding?: boolean;
}
type SessionMutationCommand = Extract<RuntimeCommand, { type:
  "archive_session" | "delete_session" | "move_session" | "restore_session" | "rename_session" | "pin_session" | "fork_session"
}>;

const MAX_RETAINED_IDLE_SESSION_RUNTIMES = 6;

export interface RuntimeServerDependencies {
  createRuntime?: RuntimeFactory;
  createRuntimeId?: () => string;
  backgroundWaitWakeGraceMs?: number;
  chiefStopTimeoutMs?: number;
}

const DEFAULT_BACKGROUND_WAIT_WAKE_GRACE_MS = 1_500;
/** Leaves room inside the chief's own 30 s request limit to report back and deliver a follow-up message. */
const DEFAULT_CHIEF_STOP_TIMEOUT_MS = 20_000;

/** A turn that was asked to stop, until its end has been reported. */
interface StoppedTurn {
  reason: string;
  ended: Promise<void>;
  end(): void;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Only log runtime commands that take noticeably long, so normal traffic stays quiet. */
const SLOW_COMMAND_THRESHOLD_MS = 300;
const IGNORED_SLOW_COMMANDS = new Set<RuntimeCommand["type"]>([
  "prompt",
  "steer",
  "run_compaction_now",
  "start_mcp_auth",
  "await_mcp_auth",
  "finish_mcp_auth",
  "complete_mcp_auth",
  "start_model_provider_oauth",
]);

function normalizeSessionPath(path: string): string {
  const absolute = resolve(path);
  let existing = absolute;
  const missingSegments: string[] = [];
  while (!existsSync(existing)) {
    const parent = dirname(existing);
    if (parent === existing) return absolute;
    missingSegments.unshift(basename(existing));
    existing = parent;
  }
  try {
    return resolve(realpathSync(existing), ...missingSegments);
  } catch {
    return absolute;
  }
}

/**
 * Reads that answer from the workspace's own configuration files.
 *
 * They name their `cwd` and read it off disk, so the runtime they are addressed
 * to is only a host — any live one gives the same answer. That matters because
 * an idle session runtime is retired behind the renderer's back, and the panels
 * keep the id they were opened with: opening 技能 or MCP after that produced
 * 「所选会话运行时已失效，请重新打开会话」 (74 times in the user's log), asking
 * them to reopen a conversation to read a setting that never belonged to it.
 *
 * Session-scoped commands keep the error. Their answers and their events belong
 * to one conversation, so silently serving them from another runtime would put
 * the renderer on a session it is not showing.
 */
function answersFromWorkspaceConfiguration(command: RuntimeCommand): boolean {
  return command.type === "get_mcp_configuration"
    || command.type === "get_mcp_json"
    || command.type === "get_mcp_settings"
    || command.type === "get_mcp_status"
    || command.type === "get_memory_configuration"
    || command.type === "get_subagent_configuration"
    || command.type === "get_antigravity_status"
    || command.type === "login_antigravity"
    || command.type === "list_subagent_profiles"
    || command.type === "save_subagent_profile"
    || command.type === "delete_subagent_profile"
    || command.type === "save_subagent_configuration"
    || command.type === "get_session_naming_configuration"
    || command.type === "save_session_naming_configuration"
    || command.type === "get_skill_configuration";
}

function eventChangesSnapshot(event: RuntimeEvent): boolean {
  return event.type === "message_started"
    || event.type === "message_steering"
    || event.type === "message_rejected"
    || event.type === "prompt_queue_updated"
    || event.type === "message_delta"
    || event.type === "message_finished"
    || event.type === "tool_started"
    || event.type === "tool_updated"
    || event.type === "tool_finished"
    || event.type === "plan_approval_updated"
    || event.type === "goal_updated"
    || event.type === "background_wait_updated"
    || event.type === "background_monitors_updated"
    || event.type === "subagents_updated"
    || event.type === "project_updated"
    || event.type === "metrics_updated"
    || event.type === "runtime_inspection_updated"
    || event.type === "session_fast_updated"
    || event.type === "run_state";
}

export class RuntimeServer {
  readonly runtime: CoilCoilRuntime;

  /** Shared with every runtime this server owns, so one file holds them all. */
  readonly log: DiagnosticLog;
  private readonly send: WireSink;
  private readonly options: CoilCoilRuntimeOptions;
  private readonly createRuntime: RuntimeFactory;
  private readonly createRuntimeId: () => string;
  private readonly runtimes = new Map<string, CoilCoilRuntime>();
  private readonly sessionPaths = new Map<string, string>();
  private sessionImageCleanup?: SessionImageCleanup;
  private readonly runtimePaths = new Map<string, string>();
  private readonly runtimeWorkspaces = new Map<string, string>();
  private readonly drafts = new Map<string, SessionDraft>();
  private readonly deletingWorkspaces = new Set<string>();
  private readonly sessionMutations = new Map<string, string[]>();
  private readonly runtimeAccess = new Map<string, number>();
  private readonly runningRuntimes = new Set<string>();
  private readonly settlingWorkers = new Set<string>();
  private readonly backgroundWaitRuntimes = new Set<string>();
  /** 还有监控在跑的会话。它们看着空闲，但回收会连监控一起关掉。 */
  private readonly monitoringRuntimes = new Set<string>();
  private readonly wakingWaitWorkers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly stoppedTurns = new Map<string, StoppedTurn>();
  private readonly backgroundWaitWakeGraceMs: number;
  private readonly chiefStopTimeoutMs: number;
  private readonly memoryBusyRuntimes = new Set<string>();
  private readonly subagentBusyRuntimes = new Set<string>();
  private readonly dirtyRuntimes = new Set<string>();
  private readonly runtimeSnapshots = new Map<string, SessionSnapshot>();
  private readonly chiefRuntimes = new Map<string, string>();
  private readonly pinnedUnflushedRuntimes = new Set<string>();
  private readonly openingChiefs = new Map<string, { promise: Promise<SessionSnapshot>; targetRevision: number }>();
  private readonly openingSessions = new Map<string, { promise: Promise<SessionSnapshot>; foregroundOnly: boolean }>();
  private readonly chiefCreateIdempotency = new Map<string, {
    at: number;
    promise: Promise<{ started: boolean; session: WorkspaceChiefSessionItem }>;
  }>();
  private readonly sessionWatchHub = new WorkspaceSessionWatchHub(normalizeSessionPath);
  private readonly workspaceChiefHost: WorkspaceChiefHost;
  private sessionOpenTail: Promise<void> = Promise.resolve();
  private desiredSessionPath?: string;
  private selectionRevision = 0;
  private defaultRuntimeId?: string;
  private disposed = false;
  private disposing?: Promise<void>;
  private localMcp?: Promise<LocalMcpServer>;
  private readonly mcpBusyRuntimes = new Map<string, number>();
  private readonly commandBusyRuntimes = new Map<string, number>();

  constructor(options: CoilCoilRuntimeOptions, send: WireSink, dependencies: RuntimeServerDependencies = {}) {
    this.send = send;
    this.options = options;
    this.log = options.log ?? new DiagnosticLog({
      directory: join(options.agentDir, DIAGNOSTIC_LOG_DIRECTORY),
      process: "runtime",
      level: levelFromEnvironment(process.env[DIAGNOSTIC_LEVEL_ENV]),
    });
    this.createRuntime = dependencies.createRuntime ?? ((runtimeOptions) => new CoilCoilRuntime(runtimeOptions));
    this.createRuntimeId = dependencies.createRuntimeId ?? randomUUID;
    this.backgroundWaitWakeGraceMs = dependencies.backgroundWaitWakeGraceMs ?? DEFAULT_BACKGROUND_WAIT_WAKE_GRACE_MS;
    this.chiefStopTimeoutMs = dependencies.chiefStopTimeoutMs ?? DEFAULT_CHIEF_STOP_TIMEOUT_MS;
    this.workspaceChiefHost = createWorkspaceChiefHost({
      listWorkerSessions: (cwd, includeArchived) => this.listWorkerSessionsForChief(cwd, includeArchived),
      resolveLiveWorkerSession: (cwd, target) => this.resolveLiveWorkerSessionForChief(cwd, target),
      createWorkerSession: (cwd, opts) => this.createWorkerSessionForChief(cwd, opts),
      sendToWorkerSession: (cwd, opts) => this.sendToWorkerSessionForChief(cwd, opts),
      stopWorkerSession: (cwd, opts) => this.stopWorkerSessionForChief(cwd, opts),
      archiveWorkerSessions: (cwd, opts) => this.archiveOrRestoreWorkerSessionsForChief("archive", cwd, opts),
      restoreWorkerSessions: (cwd, opts) => this.archiveOrRestoreWorkerSessionsForChief("restore", cwd, opts),
      isSessionRunning: (sessionPath) => this.isWorkerPathRunning(sessionPath),
      watchHub: this.sessionWatchHub,
      normalizePath: normalizeSessionPath,
      onLog: (level, event, data) => this.log.log(level, "workspace-chief", event, data),
    });
    this.runtime = this.createManagedRuntime();
  }

  async handle(envelope: RuntimeCommandEnvelope): Promise<RuntimeResponseEnvelope> {
    const startedAt = Date.now();
    try {
      const result = await this.dispatch(envelope.command, envelope.runtimeId);
      const durationMs = Date.now() - startedAt;
      if (durationMs >= SLOW_COMMAND_THRESHOLD_MS && !IGNORED_SLOW_COMMANDS.has(envelope.command.type)) {
        this.log.warn("command", "command_slow", {
          commandType: envelope.command.type,
          durationMs,
          activeRuntimes: this.runtimes.size,
        }, { runtimeId: envelope.runtimeId });
      }
      return { id: envelope.id, ok: true, result };
    } catch (error) {
      this.log.error("command", "command_failed", error, {
        commandType: envelope.command.type,
        durationMs: Date.now() - startedAt,
      }, {
        runtimeId: envelope.runtimeId,
      });
      return { id: envelope.id, ok: false, error: errorMessage(error) };
    }
  }

  /** External access does not open a conversation or change the desktop's selected session. */
  startLocalMcpAccess(registryDirectory?: string): Promise<LocalMcpServer> {
    if (this.disposed) return Promise.reject(new Error("CoilCoil 运行时已关闭。"));
    return this.localMcp ??= startLocalMcpServer({
      dataDir: dirname(this.options.agentDir),
      registryDirectory,
      handle: (request, signal) => this.accessMcp(request, signal),
    });
  }

  async accessMcp(request: McpAccessRequest, signal?: AbortSignal): Promise<unknown> {
    if (this.disposed) throw new Error("CoilCoil 运行时已关闭。");
    signal?.throwIfAborted();
    if (request.action === "contexts") {
      return { contexts: [...this.runtimeSnapshots.entries()].map(([runtimeId, snapshot]): McpAccessContext => ({
        runtimeId, sessionId: snapshot.session.id, cwd: snapshot.session.cwd, title: snapshot.session.title,
      })) };
    }
    if (!isAbsolute(request.cwd)) throw new Error("cwd 必须是工作目录的绝对路径。");
    const cwd = normalizeSessionPath(request.cwd);
    let runtimeId = request.runtimeId;
    if (runtimeId) {
      this.runtimeById(runtimeId);
      const snapshot = this.runtimeSnapshots.get(runtimeId);
      if (!snapshot || normalizeSessionPath(snapshot.session.cwd) !== cwd) {
        throw new Error("所选会话不属于请求的工作目录。");
      }
    } else {
      const candidates = [...this.runtimeSnapshots.entries()].filter(([, snapshot]) => normalizeSessionPath(snapshot.session.cwd) === cwd);
      candidates.sort(([a], [b]) => (a === this.defaultRuntimeId ? -1 : b === this.defaultRuntimeId ? 1
        : (this.runtimeAccess.get(b) ?? 0) - (this.runtimeAccess.get(a) ?? 0)));
      runtimeId = candidates[0]?.[0];
    }
    const runtime = runtimeId ? this.runtimeById(runtimeId) : this.runtime;
    if (runtimeId) {
      this.touchRuntime(runtimeId);
      this.mcpBusyRuntimes.set(runtimeId, (this.mcpBusyRuntimes.get(runtimeId) ?? 0) + 1);
    }
    try { return await runtime.accessMcp({ ...request, cwd }, signal); }
    finally {
      if (runtimeId) {
        const pending = (this.mcpBusyRuntimes.get(runtimeId) ?? 1) - 1;
        if (pending) this.mcpBusyRuntimes.set(runtimeId, pending);
        else {
          this.mcpBusyRuntimes.delete(runtimeId);
          if (!this.disposed) this.retireExcessIdleRuntimes(runtimeId);
        }
      }
    }
  }

  private createManagedRuntime(runtimeId?: string, modelRuntimePromise?: CoilCoilRuntimeOptions["modelRuntimePromise"]): CoilCoilRuntime {
    return this.createRuntime({
      ...this.options,
      log: this.log,
      modelRuntimePromise,
      workspaceChiefHost: this.workspaceChiefHost,
      workspaceChiefWatcherId: runtimeId,
      onEvent: (event) => this.sendRuntimeEvent(runtimeId, event),
    });
  }

  private sendRuntimeEvent(runtimeId: string | undefined, event: RuntimeEvent): void {
    if (this.disposed) return;
    if (runtimeId && !this.runtimes.has(runtimeId)) return;
    // A preview owns only the inspector. In particular, do not register a
    // session path, adopt browser tabs, or replace another window's selection.
    if (runtimeId && this.drafts.has(runtimeId)) {
      if (event.type === "runtime_inspection_updated") this.send({ runtimeId, event });
      return;
    }
    if (runtimeId && eventChangesSnapshot(event)) this.dirtyRuntimes.add(runtimeId);
    if (runtimeId && event.type === "run_state") {
      const wasRunning = this.runningRuntimes.has(runtimeId);
      if (event.running) {
        this.clearWakingWaitWorker(runtimeId);
        // A stop never carries over to a turn that starts after it.
        if (!wasRunning && !event.aborting) this.forgetStoppedTurn(runtimeId);
        this.runningRuntimes.add(runtimeId);
      } else {
        this.runningRuntimes.delete(runtimeId);
        // When a worker suspends via `terminal(await)` / `monitor(wait)`, its
        // Pi turn ends (`run_state: false`) while `backgroundWait` is active.
        // That is a suspended continuation, NOT final completion.
        // A snapshot taken while a stop was settling may already have cleared the
        // running flag; the stop itself is still owed its report.
        if ((wasRunning || this.stoppedTurns.has(runtimeId)) && !this.backgroundWaitRuntimes.has(runtimeId)) {
          this.notifyWorkerSettled(runtimeId);
        }
        this.retireExcessIdleRuntimes(runtimeId);
      }
    }
    if (runtimeId && event.type === "background_monitors_updated") {
      if (event.monitors.length > 0) this.monitoringRuntimes.add(runtimeId);
      else if (this.monitoringRuntimes.delete(runtimeId)) this.retireExcessIdleRuntimes(runtimeId);
    }
    if (runtimeId && event.type === "background_wait_updated") {
      if (event.backgroundWait.waiting) {
        this.clearWakingWaitWorker(runtimeId);
        this.backgroundWaitRuntimes.add(runtimeId);
      } else {
        const wasWaiting = this.backgroundWaitRuntimes.delete(runtimeId);
        if (wasWaiting && !this.runningRuntimes.has(runtimeId)) {
          if (this.stoppedTurns.has(runtimeId)) this.notifyWorkerSettled(runtimeId);
          else this.scheduleBackgroundWaitWakeGrace(runtimeId);
        }
        this.retireExcessIdleRuntimes(runtimeId);
      }
    }
    if (runtimeId && event.type === "runtime_inspection_updated" && event.inspection.memory) {
      const memory = event.inspection.memory;
      const wasMemoryBusy = this.memoryBusyRuntimes.has(runtimeId);
      if (memory.state === "running") this.memoryBusyRuntimes.add(runtimeId);
      else if (wasMemoryBusy) {
        this.memoryBusyRuntimes.delete(runtimeId);
        this.retireExcessIdleRuntimes(runtimeId);
      }
      const workspacePath = normalizeSessionPath(memory.cwd);
      for (const [otherRuntimeId, snapshot] of this.runtimeSnapshots) {
        if (otherRuntimeId === runtimeId) continue;
        if (normalizeSessionPath(snapshot.session.cwd) === workspacePath) {
          this.dirtyRuntimes.add(otherRuntimeId);
        }
      }
    }
    if (runtimeId && event.type === "subagents_updated") {
      const wasSubagentBusy = this.subagentBusyRuntimes.has(runtimeId);
      const hasLiveSubagents = event.subagents.some((subagent) =>
        (subagent.status === "pending" || subagent.status === "running") && subagent.controlReady === true,
      );
      if (hasLiveSubagents) this.subagentBusyRuntimes.add(runtimeId);
      else if (wasSubagentBusy) {
        this.subagentBusyRuntimes.delete(runtimeId);
        this.retireExcessIdleRuntimes(runtimeId);
      }
    }
    if (event.type === "model_provider_auth_updated" && event.state.status === "succeeded") {
      // Includes the runtime that just authenticated: it is the one most likely
      // to be holding a connection opened with the credential that just changed.
      this.refreshAllSessionModels(event.state.provider);
    }
    const scopedEvent = runtimeId && event.type === "session_snapshot"
      ? { ...event, snapshot: this.decorateSnapshot(runtimeId, event.snapshot) }
      : event.type === "sessions_updated"
        ? { ...event, sessions: this.mergeLiveWorkspaceSessions(event.cwd, event.sessions) }
        : event;
    this.send(runtimeId ? { runtimeId, event: scopedEvent } : { event: scopedEvent });
  }

  private decorateSnapshot(runtimeId: string, snapshot: SessionSnapshot): SessionSnapshot {
    const decorated = { ...snapshot, runtimeId };
    this.runtimeWorkspaces.set(runtimeId, normalizeSessionPath(snapshot.session.cwd));
    this.runtimeSnapshots.set(runtimeId, decorated);
    this.dirtyRuntimes.delete(runtimeId);
    if (snapshot.running) this.runningRuntimes.add(runtimeId);
    else this.runningRuntimes.delete(runtimeId);
    if (snapshot.backgroundWait?.waiting) this.backgroundWaitRuntimes.add(runtimeId);
    else this.backgroundWaitRuntimes.delete(runtimeId);
    if (snapshot.backgroundMonitors?.length) this.monitoringRuntimes.add(runtimeId);
    else this.monitoringRuntimes.delete(runtimeId);
    if (snapshot.runtimeInspection?.memory?.state === "running") this.memoryBusyRuntimes.add(runtimeId);
    else this.memoryBusyRuntimes.delete(runtimeId);
    // Subagent liveness is process-local. A persisted snapshot may contain a
    // run interrupted by an earlier process, so only live activity events can
    // pin a runtime in memory.
    this.runtimeAccess.set(runtimeId, Date.now());
    if (snapshot.session.path) {
      const normalizedPath = normalizeSessionPath(snapshot.session.path);
      this.sessionPaths.set(normalizedPath, runtimeId);
      this.runtimePaths.set(runtimeId, normalizedPath);
    }
    if (snapshot.session.role === "chief") {
      this.chiefRuntimes.set(normalizeSessionPath(snapshot.session.cwd), runtimeId);
    }
    return decorated;
  }

  private touchRuntime(runtimeId: string): void {
    this.runtimeAccess.set(runtimeId, Date.now());
  }

  /** Pin queued work immediately. A promotion must see all preceding writes,
   * including failures, before it can accept a first prompt. Once the queue
   * settles, the same draft can be corrected and retried. */
  private withDraftCommand<T>(runtimeId: string, action: () => Promise<T>, complete?: (result: T) => T): Promise<T> {
    const draft = this.drafts.get(runtimeId);
    if (!draft) return this.withRuntimeCommand(runtimeId, action, complete);
    const previous = draft.pending;
    const pending = this.withRuntimeCommand(runtimeId, async () => {
      if (previous) await previous;
      if (this.disposed || this.drafts.get(runtimeId) !== draft) throw new Error("草稿运行时已释放。");
      return action();
    }, complete);
    draft.pending = pending;
    const clear = () => { if (draft.pending === pending) draft.pending = undefined; };
    void pending.then(clear, clear);
    return pending;
  }

  private async discardDraft(runtimeId: string): Promise<void> {
    const draft = this.drafts.get(runtimeId);
    if (!draft) return;
    draft.discarding = true;
    // An already accepted promotion owns the runtime if it succeeds. A failed
    // one leaves an abandoned draft that must still be disposed.
    await draft.pending?.catch(() => undefined);
    if (!this.disposed && this.drafts.get(runtimeId) === draft) {
      await this.removeRuntimeReferences(runtimeId)?.dispose();
    }
  }

  /** Async setup/configuration is live work even before run_state becomes true. */
  private async withRuntimeCommand<T>(runtimeId: string, action: () => Promise<T>, complete?: (result: T) => T): Promise<T> {
    this.touchRuntime(runtimeId);
    this.commandBusyRuntimes.set(runtimeId, (this.commandBusyRuntimes.get(runtimeId) ?? 0) + 1);
    try {
      const result = await action();
      if (this.disposed) throw new Error("CoilCoil 运行时已关闭。");
      this.runtimeById(runtimeId);
      // Publish setup results while still pinned: several completions can share
      // a microtask turn, and unpinning before registration lets LRU remove one
      // whose delayed continuation would then recreate stale snapshot indexes.
      return complete ? complete(result) : result;
    } finally {
      const pending = (this.commandBusyRuntimes.get(runtimeId) ?? 1) - 1;
      if (pending > 0) this.commandBusyRuntimes.set(runtimeId, pending);
      else this.commandBusyRuntimes.delete(runtimeId);
      if (!this.disposed) this.retireExcessIdleRuntimes(runtimeId);
    }
  }

  private clearWakingWaitWorker(runtimeId: string): void {
    const timer = this.wakingWaitWorkers.get(runtimeId);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.wakingWaitWorkers.delete(runtimeId);
    }
  }

  /**
   * Bridge the brief handoff between `background_wait_updated(false)` and the
   * woken continuation turn's `run_state(true)` so watches/reconcile never see
   * a false idle gap. If no continuation turn starts within the grace window
   * (e.g. background wait was cancelled without resuming), settle cleanly.
   */
  private scheduleBackgroundWaitWakeGrace(runtimeId: string): void {
    this.clearWakingWaitWorker(runtimeId);
    const timer = setTimeout(() => {
      this.wakingWaitWorkers.delete(runtimeId);
      if (this.disposed || !this.runtimes.has(runtimeId)) return;
      if (this.runningRuntimes.has(runtimeId) || this.backgroundWaitRuntimes.has(runtimeId)) return;
      this.notifyWorkerSettled(runtimeId);
      this.retireExcessIdleRuntimes(runtimeId);
    }, this.backgroundWaitWakeGraceMs);
    timer.unref?.();
    this.wakingWaitWorkers.set(runtimeId, timer);
  }

  private removeRuntimeReferences(runtimeId: string): CoilCoilRuntime | undefined {
    const runtime = this.runtimes.get(runtimeId);
    const wasRunning = this.isWorkerTurnRunning(runtimeId);
    const sessionPath = this.runtimePaths.get(runtimeId);
    if (runtime) this.send({ runtimeId, event: { type: "runtime_released" } });
    this.runtimes.delete(runtimeId);
    this.drafts.delete(runtimeId);
    this.runtimeAccess.delete(runtimeId);
    this.runningRuntimes.delete(runtimeId);
    this.settlingWorkers.delete(runtimeId);
    this.backgroundWaitRuntimes.delete(runtimeId);
    this.monitoringRuntimes.delete(runtimeId);
    this.clearWakingWaitWorker(runtimeId);
    this.forgetStoppedTurn(runtimeId);
    this.pinnedUnflushedRuntimes.delete(runtimeId);
    this.sessionWatchHub.unwatch(runtimeId);
    if (wasRunning && sessionPath) {
      this.sessionWatchHub.notifyRemoved(sessionPath, "目标子会话运行时已关闭");
    }
    this.commandBusyRuntimes.delete(runtimeId);
    this.memoryBusyRuntimes.delete(runtimeId);
    this.subagentBusyRuntimes.delete(runtimeId);
    this.dirtyRuntimes.delete(runtimeId);
    this.runtimeSnapshots.delete(runtimeId);
    const workspace = this.runtimeWorkspaces.get(runtimeId);
    this.runtimePaths.delete(runtimeId);
    this.runtimeWorkspaces.delete(runtimeId);
    if (workspace && this.chiefRuntimes.get(workspace) === runtimeId) this.chiefRuntimes.delete(workspace);
    if (sessionPath && this.sessionPaths.get(sessionPath) === runtimeId) this.sessionPaths.delete(sessionPath);
    if (this.defaultRuntimeId === runtimeId) this.defaultRuntimeId = undefined;
    return runtime;
  }

  private retireExcessIdleRuntimes(protectedRuntimeId: string): void {
    const idleRuntimeIds = [...this.runtimes.keys()]
      .filter((runtimeId) => !this.isRuntimeBusy(runtimeId))
      .sort((left, right) => (this.runtimeAccess.get(left) ?? 0) - (this.runtimeAccess.get(right) ?? 0));
    let excess = idleRuntimeIds.length - MAX_RETAINED_IDLE_SESSION_RUNTIMES;
    if (excess <= 0) return;
    for (const runtimeId of idleRuntimeIds) {
      if (excess <= 0) break;
      if (runtimeId === protectedRuntimeId || runtimeId === this.defaultRuntimeId) continue;
      const runtime = this.removeRuntimeReferences(runtimeId);
      if (!runtime) continue;
      excess -= 1;
      void runtime.dispose().catch((error) => {
        this.send({ event: { type: "runtime_error", message: `旧会话运行时清理失败：${errorMessage(error)}` } });
      });
    }
  }

  private runtimeById(runtimeId: string): CoilCoilRuntime {
    const runtime = this.runtimes.get(runtimeId);
    if (!runtime) throw new Error("所选会话运行时已失效，请重新打开会话。");
    return runtime;
  }

  private selectedRuntime(runtimeId?: string): CoilCoilRuntime {
    if (runtimeId) return this.runtimeById(runtimeId);
    if (this.defaultRuntimeId) return this.runtimeById(this.defaultRuntimeId);
    return this.runtime;
  }

  private assertWorkspaceAvailable(cwd: string): string {
    const workspace = normalizeSessionPath(cwd);
    if (this.deletingWorkspaces.has(workspace)) throw new Error("正在删除该工作区的会话记录，请稍后再试。");
    return workspace;
  }

  private isUnflushedPinned(runtimeId: string): boolean {
    if (!this.pinnedUnflushedRuntimes.has(runtimeId)) return false;
    const path = this.runtimePaths.get(runtimeId);
    if (path && existsSync(path)) {
      this.pinnedUnflushedRuntimes.delete(runtimeId);
      return false;
    }
    return true;
  }

  private mergeLiveWorkspaceSessions(cwd: string, sessions: SessionSummary[]): SessionSummary[] {
    const workspace = normalizeSessionPath(cwd);
    const knownPaths = new Set(sessions.map((item) => item.path ? normalizeSessionPath(item.path) : ""));
    const knownIds = new Set(sessions.map((item) => item.id));
    const extras: SessionSummary[] = [];
    for (const [runtimeId, snapshot] of this.runtimeSnapshots) {
      if (this.drafts.has(runtimeId)) continue;
      const isChief = this.chiefRuntimes.get(workspace) === runtimeId;
      const isPinnedWorker = this.isUnflushedPinned(runtimeId);
      if (!isChief && !isPinnedWorker) continue;
      if (normalizeSessionPath(snapshot.session.cwd) !== workspace) continue;
      const normalized = snapshot.session.path ? normalizeSessionPath(snapshot.session.path) : "";
      if ((normalized && knownPaths.has(normalized)) || knownIds.has(snapshot.session.id)) continue;
      extras.push(snapshot.session);
    }
    if (!extras.length) return sessions;
    return [...extras, ...sessions].sort((left, right) => {
      if (Boolean(left.pinned) !== Boolean(right.pinned)) return left.pinned ? -1 : 1;
      return Date.parse(right.updatedAt) - Date.parse(left.updatedAt);
    });
  }

  /**
   * Whether a worker session's own conversation turn is currently running (or its
   * immediate post-turn settlement snapshot is still in flight).
   *
   * Deliberately excludes background memory extraction (`memoryBusyRuntimes`),
   * MCP lookups, and read-only commands: those protect against LRU eviction,
   * NOT whether the worker will ever emit another `run_state(running: false)`.
   */
  private isWorkerTurnRunning(id: string): boolean {
    return this.runningRuntimes.has(id)
      || this.backgroundWaitRuntimes.has(id)
      || this.wakingWaitWorkers.has(id)
      || this.settlingWorkers.has(id);
  }

  private sessionImages(): SessionImageCleanup {
    return this.sessionImageCleanup ??= new SessionImageCleanup(
      this.runtime.sessionDir,
      (path) => this.sessionPaths.has(normalizeSessionPath(path)),
      (sessionPath, error) => this.log.error("session-storage", "image_cleanup_failed", error, {}, { sessionPath }),
    );
  }

  private isWorkerPathRunning(sessionPath: string): boolean {
    if (!sessionPath) return false;
    const liveId = this.sessionPaths.get(normalizeSessionPath(sessionPath));
    return Boolean(liveId && this.isWorkerTurnRunning(liveId));
  }

  private isRuntimeActivelyBusy(id: string): boolean {
    return this.runningRuntimes.has(id) || this.commandBusyRuntimes.has(id) || this.mcpBusyRuntimes.has(id)
      || this.memoryBusyRuntimes.has(id) || this.subagentBusyRuntimes.has(id);
  }

  private isRuntimeBusy(id: string): boolean {
    return this.isRuntimeActivelyBusy(id)
      || this.backgroundWaitRuntimes.has(id)
      || this.monitoringRuntimes.has(id)
      || this.wakingWaitWorkers.has(id)
      || this.sessionWatchHub.hasWatchers(id)
      || this.isUnflushedPinned(id);
  }

  private notifyWorkerSettled(runtimeId: string): void {
    const runtime = this.runtimes.get(runtimeId);
    const cached = this.runtimeSnapshots.get(runtimeId);
    if (!runtime || cached?.session.role === "chief") return;
    if (this.backgroundWaitRuntimes.has(runtimeId) || this.wakingWaitWorkers.has(runtimeId)) return;
    const stopped = this.stoppedTurns.get(runtimeId);
    this.stoppedTurns.delete(runtimeId);
    this.settlingWorkers.add(runtimeId);
    const deliver = (snapshot: SessionSnapshot | undefined): void => {
      this.settlingWorkers.delete(runtimeId);
      stopped?.end();
      if (!snapshot || snapshot.session.role === "chief") return;
      // A stopped turn is over even when the next one has already begun, and
      // that next one must not be what its watchers hear about.
      if (!stopped && (
        snapshot.running
        || snapshot.backgroundWait?.waiting
        || this.runningRuntimes.has(runtimeId)
        || this.backgroundWaitRuntimes.has(runtimeId)
        || this.wakingWaitWorkers.has(runtimeId)
      )) {
        return;
      }
      const delivered = this.sessionWatchHub.notifySettled(snapshot, stopped?.reason);
      if (delivered > 0) {
        this.log.info("workspace-chief", "watch_notified", {
          targetSessionId: snapshot.session.id,
          delivered,
          hasPromptError: Boolean(snapshot.lastPromptError),
        }, { runtimeId, sessionPath: snapshot.session.path });
      }
    };
    void this.withRuntimeCommand(
      runtimeId,
      () => runtime.snapshot(),
      (snapshot) => this.decorateSnapshot(runtimeId, snapshot),
    ).then(deliver, () => deliver(cached ? { ...cached, running: false } : undefined));
  }

  private forgetStoppedTurn(runtimeId: string): void {
    this.stoppedTurns.get(runtimeId)?.end();
    this.stoppedTurns.delete(runtimeId);
  }

  /** The one way a conversation is stopped, whether by the stop button or by the workspace chief. */
  private async abortTurn(runtime: CoilCoilRuntime): Promise<{ aborted: boolean; aborting: boolean; cancelledQueue: number; ended?: Promise<void> }> {
    const runtimeId = [...this.runtimes].find(([, candidate]) => candidate === runtime)?.[0];
    let turn: StoppedTurn | undefined;
    if (runtimeId && this.runtimeSnapshots.get(runtimeId)?.session.role !== "chief"
      && (this.runningRuntimes.has(runtimeId) || this.backgroundWaitRuntimes.has(runtimeId) || this.wakingWaitWorkers.has(runtimeId))) {
      turn = this.stoppedTurns.get(runtimeId);
      if (!turn) {
        let end = (): void => undefined;
        const ended = new Promise<void>((resolveEnded) => { end = resolveEnded; });
        const suspended = !this.runningRuntimes.has(runtimeId);
        turn = { reason: suspended ? "目标子会话的后台等待已手动停止" : "子会话本轮已中断", ended, end };
        this.stoppedTurns.set(runtimeId, turn);
      }
    }
    // Nothing was stopped: however that turn ends, it was not interrupted.
    const discard = (): void => {
      if (runtimeId && turn && this.stoppedTurns.get(runtimeId) === turn) this.forgetStoppedTurn(runtimeId);
    };
    try {
      const result = await runtime.abort();
      if (!result.aborted && !result.aborting) discard();
      return { ...result, ended: turn?.ended };
    } catch (error) {
      discard();
      throw error;
    }
  }

  private assertSessionAvailable(sessionPath: string): string {
    const path = normalizeSessionPath(sessionPath);
    if (this.sessionMutations.has(path)) throw new Error("该会话正在修改，请稍后再试。");
    return path;
  }

  private async mutateSession(command: SessionMutationCommand, addressedId?: string): Promise<unknown> {
    const workspaces = [this.assertWorkspaceAvailable(command.cwd)];
    if (command.type === "move_session") workspaces.push(this.assertWorkspaceAvailable(command.targetCwd));
    const path = this.assertSessionAvailable(command.sessionPath);
    if (this.openingSessions.has(path)) throw new Error("该会话正在打开，请稍后再试。");
    const writerId = this.sessionPaths.get(path);
    if (writerId && this.runtimeWorkspaces.get(writerId) !== workspaces[0]) throw new Error("所选会话不属于当前工作区。");
    const release = command.type === "archive_session" || command.type === "delete_session" || command.type === "move_session";
    const unflushedLive = Boolean(writerId && this.isUnflushedPinned(writerId) && !existsSync(path));
    if (release && writerId && (unflushedLive ? this.isRuntimeActivelyBusy(writerId) : this.isRuntimeBusy(writerId))) {
      throw new Error("该会话仍在运行，请先停止后再修改。");
    }
    this.sessionMutations.set(path, workspaces);
    try {
      if (unflushedLive && writerId) {
        if (command.type === "rename_session") {
          const worker = this.runtimeById(writerId);
          await this.withRuntimeCommand(writerId, async () => {
            worker.setActiveSessionTitle(command.name);
            return worker.snapshot();
          }, (snapshot) => this.decorateSnapshot(writerId, snapshot));
          const merged = this.mergeLiveWorkspaceSessions(command.cwd, await this.runtime.listSessions(command.cwd));
          this.send({ event: { type: "sessions_updated", cwd: workspaces[0], sessions: merged } });
          return merged;
        }
        if (command.type === "delete_session" || command.type === "archive_session") {
          this.sessionWatchHub.notifyRemoved(path, command.type === "delete_session" ? "目标子会话已删除" : "目标子会话已归档");
          await this.releaseSession(path);
          const merged = this.mergeLiveWorkspaceSessions(command.cwd, await this.runtime.listSessions(command.cwd));
          this.send({ event: { type: "sessions_updated", cwd: workspaces[0], sessions: merged } });
          return merged;
        }
      }
      // Hold the path through shutdown and disk I/O: reopening it in either gap
      // would leave another live writer on the file being removed or relocated.
      if (release) await this.releaseSession(path);
      if (this.disposed) throw new Error("CoilCoil 运行时已关闭。");
      const selectedId = release || command.type === "restore_session" ? undefined : addressedId ?? this.defaultRuntimeId;
      const runtime = selectedId ? this.runtimeById(selectedId) : this.runtime;
      const result = await (selectedId
        ? this.withRuntimeCommand(selectedId, () => this.dispatchTo(runtime, command))
        : this.dispatchTo(runtime, command));
      if (release) {
        const reason = command.type === "delete_session"
          ? "目标子会话已删除"
          : command.type === "archive_session"
            ? "目标子会话已归档"
            : "目标子会话已移动到其他工作区";
        this.sessionWatchHub.notifyRemoved(path, reason);
      }
      return result;
    } finally {
      this.sessionMutations.delete(path);
    }
  }

  private async deleteWorkspaceSessions(cwd: string): Promise<{ deleted: number }> {
    const workspace = this.assertWorkspaceAvailable(cwd);
    this.deletingWorkspaces.add(workspace);
    try {
      if ([...this.sessionMutations.values()].some((workspaces) => workspaces.includes(workspace))) {
        throw new Error("该工作区的会话记录正在修改，请稍后再删除。");
      }
      const runtimeIds = [...this.runtimeWorkspaces.keys()].filter((id) => this.runtimeWorkspaces.get(id) === workspace);
      if (runtimeIds.some((id) => this.isRuntimeActivelyBusy(id))) {
        throw new Error("该工作区里还有正在运行的会话，请先停止后再删除。");
      }
      // Release every writer before deleting files, including archived sessions
      // retained in memory. Keep the workspace locked across asynchronous dispose.
      const closing = runtimeIds.map((id) => this.removeRuntimeReferences(id)?.dispose());
      const results = await Promise.allSettled(closing);
      const failed = results.find((result) => result.status === "rejected");
      if (failed?.status === "rejected") throw failed.reason;
      if (this.disposed) throw new Error("CoilCoil 运行时已关闭。");
      return await this.runtime.deleteWorkspaceSessions(cwd);
    } finally {
      this.deletingWorkspaces.delete(workspace);
    }
  }

  private async openWorkspace(cwd: string): Promise<{ sessions: SessionSummary[]; snapshot?: SessionSnapshot }> {
    this.assertWorkspaceAvailable(cwd);
    const revision = ++this.selectionRevision;
    const sessions = this.mergeLiveWorkspaceSessions(cwd, await this.runtime.listSessions(cwd));
    if (revision !== this.selectionRevision) return { sessions };
    const current = this.defaultRuntimeId ? this.runtimeSnapshots.get(this.defaultRuntimeId) : undefined;
    const sessionPath = selectWorkspaceSessionPath(sessions, current, cwd, normalizeSessionPath);
    if (!sessionPath) {
      // A workspace restore without a valid current session is intentionally an
      // empty composer state. Never let the pinned-first list order turn this
      // into an unexpected navigation to a historical conversation.
      this.defaultRuntimeId = undefined;
      this.desiredSessionPath = undefined;
      return { sessions };
    }
    return { sessions, snapshot: await this.openSession(cwd, sessionPath) };
  }

  private async createSession(command: NewSessionCommand, preparedId?: string): Promise<SessionSnapshot> {
    const { cwd, model, agentMode } = command;
    const workspace = this.assertWorkspaceAvailable(cwd);
    const preview = command.type === "prepare_session";
    const draft = preparedId !== undefined ? this.drafts.get(preparedId) : undefined;
    if (preparedId !== undefined && (!draft || draft.promoting || draft.discarding
      || this.runtimeWorkspaces.get(preparedId) !== workspace)) {
      throw new Error("新对话的运行时已失效或与工作区不匹配，请重新打开运行时检查配置。");
    }
    const revision = preview ? undefined : ++this.selectionRevision;
    if (!preview) this.desiredSessionPath = undefined;
    const runtimeId = preparedId ?? this.createRuntimeId();
    const runtime = preparedId !== undefined ? this.runtimeById(preparedId)
      : this.createManagedRuntime(runtimeId, this.runtime.sharedModelRuntime());
    if (preparedId === undefined) {
      this.runtimes.set(runtimeId, runtime);
      this.runtimeWorkspaces.set(runtimeId, workspace);
      if (preview) this.drafts.set(runtimeId, {});
    } else if (draft && !preview) draft.promoting = true;
    try {
      return await this.withDraftCommand(runtimeId, async () => {
        let snapshot = preparedId === undefined ? await runtime.createSession(cwd, model, agentMode) : await runtime.snapshot();
        if (preparedId !== undefined) {
          // Model / mode can change with the inspector closed. Commit the
          // captured selection before Fast, and before accepting any prompt.
          if (model && (snapshot.model?.provider !== model.provider || snapshot.model.id !== model.modelId
            || snapshot.thinkingLevel !== model.thinkingLevel)) await runtime.setSessionModel(model);
          if (agentMode && snapshot.agentMode !== agentMode) await runtime.setDraftAgentMode(agentMode);
          snapshot = await runtime.snapshot();
        }
        if (command.type === "create_session" && command.fast !== undefined && command.fast !== Boolean(snapshot.fast)) {
          await runtime.setSessionFast(command.fast);
          snapshot = await runtime.snapshot();
        }
        return snapshot;
      }, (snapshot) => {
        if (preview) return { ...snapshot, runtimeId };
        this.drafts.delete(runtimeId);
        const decorated = this.decorateSnapshot(runtimeId, snapshot);
        if (revision === this.selectionRevision) this.defaultRuntimeId = runtimeId;
        // The browser bridge learns the session scope from this event. The
        // original createSession event was deliberately hidden during preview.
        if (draft) this.send({ runtimeId, event: { type: "session_snapshot", snapshot: decorated } });
        return decorated;
      });
    } catch (error) {
      if (preparedId !== undefined) throw error;
      this.removeRuntimeReferences(runtimeId);
      await runtime.dispose().catch((cleanupError) => {
        this.log.error("process", "session_initialization_cleanup_failed", cleanupError, { commandType: command.type, cwd }, { runtimeId });
      });
      throw error;
    } finally {
      if (draft && !preview) draft.promoting = false;
    }
  }

  private openSessionInternal(
    cwd: string,
    sessionPath: string,
    mode: "foreground" | "background",
  ): Promise<SessionSnapshot> {
    const workspace = this.assertWorkspaceAvailable(cwd);
    const normalizedPath = this.assertSessionAvailable(sessionPath);
    if (mode === "foreground") {
      this.selectionRevision++;
      this.desiredSessionPath = normalizedPath;
    }
    const existingId = this.sessionPaths.get(normalizedPath);
    if (existingId && this.runtimes.has(existingId)) {
      if (mode === "foreground") this.defaultRuntimeId = existingId;
      this.touchRuntime(existingId);
      const cached = this.runtimeSnapshots.get(existingId);
      if (cached && !this.dirtyRuntimes.has(existingId)) return Promise.resolve(cached);
      return this.withRuntimeCommand(
        existingId,
        () => this.runtimeById(existingId).snapshot(),
        (snapshot) => this.decorateSnapshot(existingId, snapshot),
      );
    }
    const opening = this.openingSessions.get(normalizedPath);
    if (opening) {
      if (mode === "background") {
        opening.foregroundOnly = false;
        return opening.promise;
      }
      return opening.promise.then((snapshot) => {
        if (this.desiredSessionPath === normalizedPath && snapshot.runtimeId && this.runtimes.has(snapshot.runtimeId)) {
          this.defaultRuntimeId = snapshot.runtimeId;
        }
        return snapshot;
      });
    }

    let releaseSlot = (): void => undefined;
    const slot = new Promise<void>((resolveSlot) => { releaseSlot = resolveSlot; });
    const predecessor = this.sessionOpenTail.catch(() => undefined);
    this.sessionOpenTail = predecessor.then(() => slot);

    const entry = {
      foregroundOnly: mode === "foreground",
      promise: undefined as unknown as Promise<SessionSnapshot>,
    };
    entry.promise = (async () => {
      await predecessor;
      if (this.disposed || (entry.foregroundOnly && this.desiredSessionPath !== normalizedPath)) {
        throw new Error(SESSION_OPEN_SUPERSEDED_ERROR);
      }
      this.assertWorkspaceAvailable(cwd);
      this.assertSessionAvailable(sessionPath);

      const runtimeId = this.createRuntimeId();
      const runtime = this.createManagedRuntime(runtimeId, this.runtime.sharedModelRuntime());
      this.runtimes.set(runtimeId, runtime);
      this.runtimeWorkspaces.set(runtimeId, workspace);
      this.touchRuntime(runtimeId);
      try {
        return await this.withRuntimeCommand(runtimeId, () => runtime.openSession(cwd, sessionPath), (snapshot) => {
          const decorated = this.decorateSnapshot(runtimeId, snapshot);
          if (this.desiredSessionPath === normalizedPath) this.defaultRuntimeId = runtimeId;
          return decorated;
        });
      } catch (error) {
        this.removeRuntimeReferences(runtimeId);
        await runtime.dispose().catch((cleanupError) => {
          this.log.error("process", "session_initialization_cleanup_failed", cleanupError, { commandType: "open_session", cwd }, { runtimeId, sessionPath });
        });
        throw error;
      }
    })().finally(() => {
      if (this.openingSessions.get(normalizedPath) === entry) this.openingSessions.delete(normalizedPath);
      releaseSlot();
    });
    this.openingSessions.set(normalizedPath, entry);
    return entry.promise;
  }

  private openSession(cwd: string, sessionPath: string): Promise<SessionSnapshot> {
    return this.openSessionInternal(cwd, sessionPath, "foreground");
  }

  private async releaseSession(sessionPath: string): Promise<void> {
    const normalizedPath = normalizeSessionPath(sessionPath);
    const runtimeId = this.sessionPaths.get(normalizedPath);
    if (!runtimeId) return;
    const wasDefault = this.defaultRuntimeId === runtimeId;
    const runtime = this.removeRuntimeReferences(runtimeId);
    if (wasDefault) this.defaultRuntimeId = this.runtimeSnapshots.keys().next().value;
    await runtime?.dispose();
  }

  private async openWorkspaceChief(cwd: string, model?: SessionModelSelection): Promise<SessionSnapshot> {
    const workspace = this.assertWorkspaceAvailable(cwd);
    const pending = this.openingChiefs.get(workspace);
    if (pending) {
      pending.targetRevision = ++this.selectionRevision;
      this.desiredSessionPath = undefined;
      return pending.promise;
    }

    const entry = {
      targetRevision: ++this.selectionRevision,
      promise: undefined as unknown as Promise<SessionSnapshot>,
    };
    this.desiredSessionPath = undefined;

    entry.promise = (async (): Promise<SessionSnapshot> => {
      const existingChiefId = this.chiefRuntimes.get(workspace);
      if (existingChiefId && this.runtimes.has(existingChiefId)) {
        if (entry.targetRevision === this.selectionRevision) this.defaultRuntimeId = existingChiefId;
        this.touchRuntime(existingChiefId);
        const cached = this.runtimeSnapshots.get(existingChiefId);
        if (cached && !this.dirtyRuntimes.has(existingChiefId)) return cached;
        return this.withRuntimeCommand(
          existingChiefId,
          () => this.runtimeById(existingChiefId).snapshot(),
          (snapshot) => this.decorateSnapshot(existingChiefId, snapshot),
        );
      }

      const persisted = await this.runtime.listSessions(cwd);
      if (this.disposed || entry.targetRevision !== this.selectionRevision) {
        throw new Error(SESSION_OPEN_SUPERSEDED_ERROR);
      }
      const existingChief = persisted.find((session) => session.role === "chief");
      if (existingChief) {
        const snapshot = await this.openSession(cwd, existingChief.path);
        if (snapshot.runtimeId) this.chiefRuntimes.set(workspace, snapshot.runtimeId);
        return snapshot;
      }

      const runtimeId = this.createRuntimeId();
      const runtime = this.createManagedRuntime(runtimeId, this.runtime.sharedModelRuntime());
      this.runtimes.set(runtimeId, runtime);
      this.runtimeWorkspaces.set(runtimeId, workspace);
      this.chiefRuntimes.set(workspace, runtimeId);
      this.touchRuntime(runtimeId);
      try {
        return await this.withRuntimeCommand(
          runtimeId,
          () => runtime.createChiefSession(cwd, model),
          (snapshot) => {
            const decorated = this.decorateSnapshot(runtimeId, snapshot);
            if (entry.targetRevision === this.selectionRevision) this.defaultRuntimeId = runtimeId;
            return decorated;
          },
        );
      } catch (error) {
        this.removeRuntimeReferences(runtimeId);
        await runtime.dispose().catch((cleanupError) => {
          this.log.error("process", "session_initialization_cleanup_failed", cleanupError, { commandType: "open_workspace_chief", cwd }, { runtimeId });
        });
        throw error;
      }
    })().finally(() => {
      if (this.openingChiefs.get(workspace) === entry) this.openingChiefs.delete(workspace);
    });
    this.openingChiefs.set(workspace, entry);
    return entry.promise;
  }

  private async listWorkerSessionsForChief(cwd: string, includeArchived: boolean): Promise<WorkspaceChiefSessionItem[]> {
    const workspace = this.assertWorkspaceAvailable(cwd);
    const activeSessions = await this.runtime.listSessions(cwd);
    const archivedSessions = includeArchived ? await this.runtime.listArchivedSessions(cwd) : [];
    const byPath = new Map<string, WorkspaceChiefSessionItem>();

    const register = (summary: SessionSummary): void => {
      if (summary.role === "chief") return;
      const key = summary.path ? normalizeSessionPath(summary.path) : summary.id;
      if (!key || byPath.has(key)) return;
      const liveId = summary.path ? this.sessionPaths.get(normalizeSessionPath(summary.path)) : undefined;
      byPath.set(key, {
        ...summary,
        running: Boolean(liveId && this.isWorkerTurnRunning(liveId)),
      });
    };

    for (const summary of activeSessions) register(summary);
    for (const [runtimeId, snapshot] of this.runtimeSnapshots) {
      if (this.drafts.has(runtimeId)) continue;
      if (snapshot.session.role === "chief") continue;
      if (normalizeSessionPath(snapshot.session.cwd) !== workspace) continue;
      const key = snapshot.session.path ? normalizeSessionPath(snapshot.session.path) : snapshot.session.id;
      if (!byPath.has(key)) {
        byPath.set(key, { ...snapshot.session, running: this.isWorkerTurnRunning(runtimeId) });
      }
    }
    for (const summary of archivedSessions) register(summary);

    return [...byPath.values()].sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt));
  }

  private resolveLiveWorkerSessionForChief(
    cwd: string,
    target: { sessionPath?: string; sessionId?: string },
  ): WorkspaceChiefSessionItem | undefined {
    const workspace = this.assertWorkspaceAvailable(cwd);
    const matchesLive = (runtimeId: string): WorkspaceChiefSessionItem | undefined => {
      if (this.drafts.has(runtimeId)) return undefined;
      const snapshot = this.runtimeSnapshots.get(runtimeId);
      if (!snapshot || snapshot.session.role === "chief") return undefined;
      if (normalizeSessionPath(snapshot.session.cwd) !== workspace) return undefined;
      return { ...snapshot.session, running: this.isWorkerTurnRunning(runtimeId) };
    };
    if (target.sessionPath?.trim()) {
      const normalizedTarget = normalizeSessionPath(target.sessionPath.trim());
      const runtimeId = this.sessionPaths.get(normalizedTarget);
      if (runtimeId) {
        const matched = matchesLive(runtimeId);
        if (matched) return matched;
      }
    }
    if (target.sessionId?.trim()) {
      const id = target.sessionId.trim();
      for (const [runtimeId, snapshot] of this.runtimeSnapshots) {
        if (snapshot.session.id !== id) continue;
        const matched = matchesLive(runtimeId);
        if (matched) return matched;
      }
    }
    return undefined;
  }

  private async broadcastWorkspaceSessions(cwd: string, extra?: SessionSummary): Promise<void> {
    if (this.disposed) return;
    const workspace = normalizeSessionPath(cwd);
    const sessions = await this.runtime.listSessions(cwd).catch(() => [] as SessionSummary[]);
    if (this.disposed) return;
    const merged = this.mergeLiveWorkspaceSessions(cwd, sessions);
    if (!extra) return;
    const extraPath = extra.path ? normalizeSessionPath(extra.path) : "";
    const alreadyPresent = merged.some((item) => (
      (extraPath && item.path && normalizeSessionPath(item.path) === extraPath) || item.id === extra.id
    ));
    this.send({ event: { type: "sessions_updated", cwd: workspace, sessions: alreadyPresent ? merged : [extra, ...merged] } });
  }

  private scheduleBroadcastWorkspaceSessions(cwd: string, extra: SessionSummary, action: "create" | "send", runtimeId: string): void {
    void this.broadcastWorkspaceSessions(cwd, extra).catch((error) => {
      this.log.warn("workspace-chief", "broadcast_sessions_failed", {
        action,
        message: errorMessage(error),
      }, { runtimeId, sessionPath: extra.path });
    });
  }

  private async openWorkerSessionInBackground(cwd: string, sessionPath: string): Promise<{ runtimeId: string; runtime: CoilCoilRuntime }> {
    const snapshot = await this.openSessionInternal(cwd, sessionPath, "background");
    if (!snapshot.runtimeId) throw new Error("未能打开目标子会话。");
    return { runtimeId: snapshot.runtimeId, runtime: this.runtimeById(snapshot.runtimeId) };
  }

  private createWorkerSessionForChief(
    cwd: string,
    options: { title?: string; prompt?: string; start?: boolean; idempotencyKey?: string },
  ): Promise<{ started: boolean; deduplicated?: boolean; session: WorkspaceChiefSessionItem }> {
    const workspace = this.assertWorkspaceAvailable(cwd);
    const rawKey = options.idempotencyKey?.trim();
    const dedupKey = rawKey ? `${workspace}\u0000${rawKey}` : undefined;
    const now = Date.now();
    const ttlMs = 5 * 60_000;
    for (const [key, entry] of this.chiefCreateIdempotency) {
      if (now - entry.at > ttlMs) this.chiefCreateIdempotency.delete(key);
    }
    if (dedupKey) {
      const existing = this.chiefCreateIdempotency.get(dedupKey);
      if (existing) {
        this.log.info("workspace-chief", "worker_create_deduplicated", { idempotencyKey: rawKey });
        return existing.promise.then((result) => ({
          ...result,
          deduplicated: true,
          session: {
            ...result.session,
            running: this.isWorkerPathRunning(result.session.path),
          },
        }));
      }
    }

    const promise = this.createWorkerSessionForChiefInternal(cwd, workspace, options);
    if (dedupKey) {
      this.chiefCreateIdempotency.set(dedupKey, { at: now, promise });
      void promise.catch(() => {
        if (this.chiefCreateIdempotency.get(dedupKey)?.promise === promise) {
          this.chiefCreateIdempotency.delete(dedupKey);
        }
      });
    }
    return promise;
  }

  private async createWorkerSessionForChiefInternal(
    cwd: string,
    workspace: string,
    options: { title?: string; prompt?: string; start?: boolean },
  ): Promise<{ started: boolean; session: WorkspaceChiefSessionItem }> {
    const runtimeId = this.createRuntimeId();
    const runtime = this.createManagedRuntime(runtimeId, this.runtime.sharedModelRuntime());
    this.runtimes.set(runtimeId, runtime);
    this.runtimeWorkspaces.set(runtimeId, workspace);
    this.pinnedUnflushedRuntimes.add(runtimeId);
    this.touchRuntime(runtimeId);
    try {
      const decorated = await this.withRuntimeCommand(
        runtimeId,
        async () => {
          await runtime.createSession(cwd, undefined, undefined, "chief");
          if (options.title?.trim()) runtime.setActiveSessionTitle(options.title.trim());
          return runtime.snapshot();
        },
        (snapshot) => this.decorateSnapshot(runtimeId, snapshot),
      );
      const shouldStart = options.start !== false && Boolean(options.prompt?.trim());
      if (shouldStart) {
        this.sessionWatchHub.noteDispatched(decorated.session.path);
        await this.withRuntimeCommand(runtimeId, () => runtime.prompt(options.prompt!.trim()));
      }
      this.scheduleBroadcastWorkspaceSessions(cwd, decorated.session, "create", runtimeId);
      this.log.info("workspace-chief", "worker_created", {
        targetSessionId: decorated.session.id,
        started: shouldStart,
      }, { runtimeId, sessionPath: decorated.session.path });
      return {
        started: shouldStart,
        session: {
          ...decorated.session,
          running: shouldStart || this.isWorkerTurnRunning(runtimeId),
        },
      };
    } catch (error) {
      this.removeRuntimeReferences(runtimeId);
      await runtime.dispose().catch(() => undefined);
      throw error;
    }
  }

  private async sendToWorkerSessionForChief(
    cwd: string,
    options: { sessionPath?: string; sessionId?: string; message: string; queue?: boolean },
  ): Promise<{ accepted: boolean; running?: boolean; queued?: boolean; message?: string; session: WorkspaceChiefSessionItem }> {
    this.assertWorkspaceAvailable(cwd);
    const liveTarget = this.resolveLiveWorkerSessionForChief(cwd, options);
    const target = liveTarget ?? resolveWorkerSessionTarget(
      await this.listWorkerSessionsForChief(cwd, true),
      options,
      normalizeSessionPath,
    );
    if (!target) {
      throw new Error("未在当前工作区找到目标普通会话（不能向总管自身或其他工作区发消息）。");
    }
    if (target.archivedAt && target.path) {
      await this.runtime.restoreSession(cwd, target.path);
    }
    const normalizedPath = target.path ? normalizeSessionPath(target.path) : "";
    const existingId = normalizedPath ? this.sessionPaths.get(normalizedPath) : undefined;
    const wasBusy = Boolean(existingId && this.isWorkerTurnRunning(existingId));
    if (wasBusy && options.queue !== true) {
      return {
        accepted: false,
        running: true,
        session: { ...target, running: true },
        message: "目标会话当前正在运行中，未发送以避免打断进行中的轮次。要让它停下或改变方向，请用 stop（可附 message）；如确认需要排队投递，请明确传 queue: true。",
      };
    }
    const worker = existingId && this.runtimes.has(existingId)
      ? { runtimeId: existingId, runtime: this.runtimeById(existingId) }
      : await this.openWorkerSessionInBackground(cwd, target.path);
    const payload = `[工作区总管派发]\n\n${options.message.trim()}`;
    this.sessionWatchHub.noteDispatched(target.path);
    await this.withRuntimeCommand(worker.runtimeId, () => worker.runtime.prompt(payload));
    this.scheduleBroadcastWorkspaceSessions(cwd, target, "send", worker.runtimeId);
    this.log.info("workspace-chief", "worker_dispatched", {
      targetSessionId: target.id,
      queued: wasBusy,
      restoredFromArchive: Boolean(target.archivedAt),
    }, { runtimeId: worker.runtimeId, sessionPath: target.path });
    return {
      accepted: true,
      queued: wasBusy,
      session: { ...target, running: true },
    };
  }

  /** Stop a live worker and report only what was confirmed. */
  private async stopWorkerTurn(runtimeId: string): Promise<Omit<WorkspaceChiefStopResult, "session" | "message">> {
    const runtime = this.runtimeById(runtimeId);
    // Between two rounds of a goal nothing is running, but the next round is coming.
    const busy = (snapshot: SessionSnapshot): boolean => snapshot.running || snapshot.goal?.status === "running"
      || snapshot.backgroundWait?.waiting === true;
    if (!busy(await runtime.snapshot()) && !this.wakingWaitWorkers.has(runtimeId)) {
      return { status: "not_running", returnedMessages: 0, stillRunning: await runtime.workAfterStop() };
    }
    const { aborted, aborting, cancelledQueue, ended } = await this.abortTurn(runtime);
    if (!aborted && !aborting) {
      return busy(await runtime.snapshot())
        ? { status: "failed", reason: "会话没有响应停止，仍在运行", returnedMessages: cancelledQueue }
        // It finished by itself just before the stop arrived.
        : { status: "not_running", returnedMessages: cancelledQueue, stillRunning: await runtime.workAfterStop() };
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<undefined>((resolveTimeout) => {
      timer = setTimeout(() => resolveTimeout(undefined), this.chiefStopTimeoutMs);
    });
    try {
      // `ended` also means the watchers have been told, so a message sent next
      // cannot be mistaken for the turn they were watching.
      const stillRunning = await Promise.race([Promise.all([ended, runtime.workAfterStop()]), timeout]);
      if (stillRunning) return { status: "stopped", returnedMessages: cancelledQueue, stillRunning: await runtime.workAfterStop() };
    } finally {
      clearTimeout(timer);
    }
    return {
      status: "stopping",
      reason: `停止请求已送达，但 ${Math.round(this.chiefStopTimeoutMs / 1_000)} 秒内没有确认停下`,
      returnedMessages: cancelledQueue,
    };
  }

  private async stopWorkerSessionForChief(
    cwd: string,
    options: { sessionPath?: string; sessionId?: string; message?: string },
  ): Promise<WorkspaceChiefStopResult> {
    this.assertWorkspaceAvailable(cwd);
    const target = this.resolveLiveWorkerSessionForChief(cwd, options) ?? resolveWorkerSessionTarget(
      await this.listWorkerSessionsForChief(cwd, true),
      options,
      normalizeSessionPath,
    );
    if (!target) throw new Error("未在当前工作区找到目标普通会话（不能停止总管自身或其他工作区的会话）。");
    const runtimeId = target.path ? this.sessionPaths.get(normalizeSessionPath(target.path)) : undefined;
    // A session nobody has open cannot be running, and is not opened just to stop it.
    const stop = runtimeId && this.runtimes.has(runtimeId)
      ? await this.withRuntimeCommand(runtimeId, () => this.stopWorkerTurn(runtimeId))
      : { status: "not_running" as const, returnedMessages: 0, stillRunning: { monitors: [], terminals: [], subagents: [] } };
    this.log.info("workspace-chief", "worker_stop", {
      targetSessionId: target.id, status: stop.status, returnedMessages: stop.returnedMessages, redirected: Boolean(options.message),
    }, { runtimeId, sessionPath: target.path });
    const settled = stop.status === "stopped" || stop.status === "not_running";
    let message: WorkspaceChiefStopResult["message"];
    if (options.message && !settled) message = { status: "not_sent", reason: "会话没有确认停下" };
    else if (options.message) {
      try {
        const sent = await this.sendToWorkerSessionForChief(cwd, {
          sessionPath: target.path, sessionId: target.id, message: options.message, queue: true,
        });
        message = { status: sent.queued ? "queued" : "sent" };
      } catch (error) {
        // The stop already happened; losing that fact would be worse than the failed message.
        message = { status: "not_sent", reason: errorMessage(error) };
      }
    }
    const liveId = target.path ? this.sessionPaths.get(normalizeSessionPath(target.path)) : undefined;
    return {
      ...stop,
      session: { ...target, running: Boolean(liveId && this.isWorkerTurnRunning(liveId)) },
      ...(message ? { message } : {}),
    };
  }

  private async archiveOrRestoreWorkerSessionsForChief(
    action: "archive" | "restore",
    cwd: string,
    options: { sessionPath?: string; sessionId?: string; sessionPaths?: string[]; sessionIds?: string[] },
  ): Promise<{
    succeeded: Array<{ id: string; path: string; title: string }>;
    skipped: Array<{ id: string; path: string; title: string; reason: string }>;
    failed: Array<{ id?: string; path?: string; title?: string; target?: string; reason: string }>;
  }> {
    const workspace = this.assertWorkspaceAvailable(cwd);
    const requestedTargets: Array<{ sessionPath?: string; sessionId?: string; raw: string }> = [];
    const seenRaw = new Set<string>();
    const pushPath = (rawPath: string | undefined): void => {
      const trimmed = rawPath?.trim();
      if (!trimmed) return;
      const key = `path:${normalizeSessionPath(trimmed)}`;
      if (seenRaw.has(key)) return;
      seenRaw.add(key);
      requestedTargets.push({ sessionPath: trimmed, raw: trimmed });
    };
    const pushId = (rawId: string | undefined): void => {
      const trimmed = rawId?.trim();
      if (!trimmed) return;
      const key = `id:${trimmed}`;
      if (seenRaw.has(key)) return;
      seenRaw.add(key);
      requestedTargets.push({ sessionId: trimmed, raw: trimmed });
    };
    for (const item of options.sessionPaths ?? []) pushPath(item);
    pushPath(options.sessionPath);
    for (const item of options.sessionIds ?? []) pushId(item);
    pushId(options.sessionId);
    if (requestedTargets.length === 0) {
      throw new Error(`${action} 需要提供 sessionPath、sessionId，或非空的 sessionPaths / sessionIds。`);
    }

    const sessions = await this.listWorkerSessionsForChief(cwd, true);
    const handledPaths = new Set<string>();
    const succeeded: Array<{ id: string; path: string; title: string }> = [];
    const skipped: Array<{ id: string; path: string; title: string; reason: string }> = [];
    const failed: Array<{ id?: string; path?: string; title?: string; target?: string; reason: string }> = [];

    for (const req of requestedTargets) {
      const target = resolveWorkerSessionTarget(sessions, req, normalizeSessionPath);
      if (!target || !target.path) {
        failed.push({
          target: req.raw,
          reason: "未在当前工作区找到目标普通会话（不能操作总管自身或其他工作区的会话）。",
        });
        continue;
      }
      const normalizedPath = normalizeSessionPath(target.path);
      if (handledPaths.has(normalizedPath)) continue;
      handledPaths.add(normalizedPath);

      if (action === "archive") {
        if (target.archivedAt) {
          skipped.push({ id: target.id, path: target.path, title: target.title, reason: "已在归档列表中" });
          continue;
        }
        const liveId = this.sessionPaths.get(normalizedPath);
        const busy = target.running || Boolean(liveId && this.isRuntimeBusy(liveId));
        if (busy) {
          failed.push({
            id: target.id,
            path: target.path,
            title: target.title,
            reason: "该会话仍在运行中，请等待运行结束后再归档",
          });
          continue;
        }
        try {
          await this.mutateSession({ type: "archive_session", cwd, sessionPath: target.path });
          succeeded.push({ id: target.id, path: target.path, title: target.title });
          this.log.info("workspace-chief", "worker_archived", {
            targetSessionId: target.id,
          }, { sessionPath: target.path });
        } catch (error) {
          failed.push({
            id: target.id,
            path: target.path,
            title: target.title,
            reason: error instanceof Error ? error.message : String(error),
          });
        }
      } else {
        if (!target.archivedAt) {
          skipped.push({ id: target.id, path: target.path, title: target.title, reason: "已在活跃会话列表中" });
          continue;
        }
        try {
          await this.mutateSession({ type: "restore_session", cwd, sessionPath: target.path });
          succeeded.push({ id: target.id, path: target.path, title: target.title });
          this.log.info("workspace-chief", "worker_restored", {
            targetSessionId: target.id,
          }, { sessionPath: target.path });
        } catch (error) {
          failed.push({
            id: target.id,
            path: target.path,
            title: target.title,
            reason: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }

    if (succeeded.length > 0) {
      const merged = this.mergeLiveWorkspaceSessions(cwd, await this.runtime.listSessions(cwd));
      this.send({ event: { type: "sessions_updated", cwd: workspace, sessions: merged } });
    }
    return { succeeded, skipped, failed };
  }

  private async dispatch(command: RuntimeCommand, runtimeId?: string): Promise<unknown> {
    if (this.disposed) throw new Error("CoilCoil 运行时已关闭。");
    if (command.type === "create_session") return this.createSession(command, command.draftRuntimeId);
    if (command.type === "prepare_session") return this.createSession(command, runtimeId);
    if (command.type === "discard_session_draft") {
      return runtimeId ? this.discardDraft(runtimeId) : undefined;
    }
    const draft = runtimeId ? this.drafts.get(runtimeId) : undefined;
    if (runtimeId && draft) {
      if (draft.promoting || draft.discarding) throw new Error("草稿正在发送或释放，无法再修改配置。");
      // Only the new conversation inspector can use an unclaimed runtime.
      switch (command.type) {
        case "set_tool_purpose_audit_enabled":
          return this.withDraftCommand(runtimeId, () => this.runtime.setToolPurposeAuditEnabled(command.enabled));
        case "get_runtime_inspection": case "get_session_cache_settings": case "set_session_cache_settings":
        case "set_session_system_prompt": case "set_session_skill_enabled": case "set_session_mcp_server_enabled":
        case "save_session_naming_configuration": case "save_summarization_model_configuration":
        case "set_mcp_server_enabled":
          if ("cwd" in command && normalizeSessionPath(command.cwd) !== this.runtimeWorkspaces.get(runtimeId)) {
            throw new Error("草稿不属于请求的工作目录。");
          }
          return this.withDraftCommand(runtimeId, () => this.dispatchTo(this.runtimeById(runtimeId), command));
        default:
          throw new Error("请先完成新对话的运行时配置。");
      }
    }
    if (command.type === "delete_workspace_sessions") return this.deleteWorkspaceSessions(command.cwd);
    // Git 面板的操作只认工作区，不借用任何会话的运行时：会话被回收了也照样能用。
    if (command.type === "git") return runGitAction(command.cwd, command.action);
    if (command.type === "get_session_storage") return this.sessionImages().status();
    if (command.type === "start_session_image_cleanup") return this.sessionImages().start();
    if (command.type === "open_session") return this.openSession(command.cwd, command.sessionPath);
    if (command.type === "open_workspace") return this.openWorkspace(command.cwd);
    if (command.type === "open_workspace_chief") return this.openWorkspaceChief(command.cwd, command.model);
    switch (command.type) {
      case "archive_session": case "delete_session": case "move_session": case "restore_session":
      case "rename_session": case "pin_session": case "fork_session":
        return this.mutateSession(command, runtimeId);
    }

    const alwaysControl = command.type === "bootstrap"
      || command.type === "list_sessions"
      || command.type === "list_archived_sessions"
      || command.type === "configure_model"
      || command.type === "create_subscription_account"
      || command.type === "remove_model_provider_configuration"
      || command.type === "remove_provider_auth"
      || command.type === "start_model_provider_oauth"
      || command.type === "respond_model_provider_oauth"
      || command.type === "cancel_model_provider_oauth";
    if ((command.type === "set_session_model" || command.type === "set_session_fast") && !runtimeId) {
      throw new Error("修改当前会话模型参数时缺少会话标识，请重新打开会话后再试。");
    }
    const addressedRuntimeGone = runtimeId !== undefined && !this.runtimes.has(runtimeId);
    const targetId = runtimeId ?? this.defaultRuntimeId;
    // A settings panel can outlive the current conversation. Never run a
    // project's checks or OAuth flow against another project's live client.
    const mcpCwd = "cwd" in command && command.type.includes("_mcp_") ? command.cwd : undefined;
    const useControlRuntime = alwaysControl
      || (addressedRuntimeGone && answersFromWorkspaceConfiguration(command))
      || (mcpCwd && targetId && this.runtimeWorkspaces.get(targetId) !== normalizeSessionPath(mcpCwd));
    const runtime = useControlRuntime ? this.runtime : this.selectedRuntime(runtimeId);
    const selectedId = useControlRuntime ? undefined : runtimeId ?? this.defaultRuntimeId;
    const result = await (selectedId
      ? this.withRuntimeCommand(selectedId, () => this.dispatchTo(runtime, command))
      : this.dispatchTo(runtime, command));
    if (
      command.type === "save_openai_responses_ws_configuration"
      || command.type === "save_model_provider_configuration"
      || command.type === "remove_model_provider_configuration"
      || command.type === "remove_provider_auth"
      // configure_model persists the context-window override, which open
      // sessions carry on their own Model snapshot.
      || command.type === "configure_model"
    ) {
      const provider = command.type === "remove_provider_auth" || command.type === "remove_model_provider_configuration"
        ? command.provider : command.type === "save_model_provider_configuration" ? command.input.provider.id : undefined;
      this.refreshAllSessionModels(provider);
    }
    return result;
  }

  /**
   * Rebind every open session to the saved configuration.
   *
   * This deliberately includes the runtime that handled the save. Settings sends
   * the current runtimeId, so excluding the handler meant the conversation the
   * user was editing config from was the only one left on the stale model — the
   * exact opposite of what they were asking for.
   */
  private refreshAllSessionModels(provider?: string): void {
    this.runtime.refreshSessionModelFromRegistry(provider);
    for (const sessionRuntime of this.runtimes.values()) {
      if (sessionRuntime === this.runtime) continue;
      sessionRuntime.refreshSessionModelFromRegistry(provider);
    }
  }

  private dispatchTo(runtime: CoilCoilRuntime, command: Exclude<RuntimeCommand, NewSessionCommand | { type: "discard_session_draft" | "open_session" | "open_workspace" | "open_workspace_chief" }>): Promise<unknown> {
    switch (command.type) {
      case "bootstrap":
        return runtime.initialize();
      case "get_configuration":
        return runtime.getConfiguration();
      case "get_openai_responses_ws_configuration":
        return runtime.getOpenAIResponsesWsConfiguration();
      case "save_openai_responses_ws_configuration":
        return runtime.saveOpenAIResponsesWsConfiguration(command.input);
      case "get_model_provider_configuration":
        return runtime.getModelProviderConfiguration();
      case "create_subscription_account":
        return runtime.createSubscriptionAccount(command.input);
      case "save_model_provider_configuration":
        return runtime.saveModelProviderConfiguration(command.input);
      case "remove_model_provider_configuration":
        return runtime.removeModelProviderConfiguration(command.provider);
      case "configure_model":
        return runtime.configureModel(command);
      case "set_session_model":
        return runtime.setSessionModel(command);
      case "set_session_fast":
        return runtime.setSessionFast(command.enabled);
      case "set_tool_purpose_audit_enabled":
        return runtime.setToolPurposeAuditEnabled(command.enabled);
      case "remove_provider_auth":
        return runtime.removeProviderAuth(command.provider);
      case "start_model_provider_oauth":
        return runtime.startModelProviderOAuth(command.provider);
      case "respond_model_provider_oauth":
        return runtime.respondModelProviderOAuth(command.flowId, command.promptId, command.value);
      case "cancel_model_provider_oauth":
        return runtime.cancelModelProviderOAuth(command.flowId);
      case "fetch_provider_models":
        return runtime.fetchProviderModels(command.input);
      case "test_provider_connection":
        return runtime.testProviderConnection(command.input);
      case "get_model_provider_quota":
        return runtime.getModelProviderQuota(command.provider, command.refresh);
      case "get_mcp_configuration":
        return runtime.getMcpConfiguration(command.cwd);
      case "get_mcp_json":
        return runtime.getMcpJson();
      case "save_mcp_json":
        return runtime.saveMcpJson(command.content, command.cwd);
      case "get_mcp_settings":
        return runtime.getMcpSettings(command.cwd);
      case "get_mcp_status":
        return runtime.getMcpStatus(command.cwd);
      case "save_mcp_server":
        return runtime.saveMcpServer(command.server, command.previousName, command.cwd);
      case "remove_mcp_server":
        return runtime.removeMcpServer(command.name, command.scope, command.cwd);
      case "set_mcp_server_enabled":
        return runtime.setMcpServerEnabled(command.name, command.enabled, command.cwd);
      case "enable_mcp_imports":
        return runtime.enableMcpImports(command.imports, command.cwd);
      case "discover_mcp_servers":
        return runtime.discoverMcpServers(command.cwd);
      case "import_mcp_servers":
        return runtime.importMcpServers(command.input);
      case "connect_mcp_server":
        return runtime.connectMcpServer(command.name, command.cwd);
      case "start_mcp_auth":
        return runtime.startMcpAuth(command.name, command.cwd);
      case "await_mcp_auth":
        return runtime.awaitMcpAuthCallback(command.name, command.cwd);
      case "finish_mcp_auth":
        return runtime.finishMcpAuth(command.name, command.cwd);
      case "cancel_mcp_auth":
        return runtime.cancelMcpAuth(command.name, command.cwd);
      case "complete_mcp_auth":
        return runtime.completeMcpAuth(command.name, command.input, command.cwd);
      case "logout_mcp_server":
        return runtime.logoutMcpServer(command.name, command.cwd);
      case "get_memory_configuration":
        return runtime.getMemoryConfiguration(command.cwd);
      case "save_memory_configuration":
        return runtime.saveMemoryConfiguration(command.input, command.cwd);
      case "get_subagent_configuration":
        return runtime.getSubagentConfiguration();
      case "get_antigravity_status":
        return runtime.getAntigravityStatus();
      case "login_antigravity":
        return runtime.loginAntigravity();
      case "list_subagent_profiles":
        return runtime.listSubagentProfiles(command.cwd);
      case "save_subagent_profile":
        return runtime.saveSubagentProfile(command.input, command.cwd);
      case "delete_subagent_profile":
        return runtime.deleteSubagentProfile(command.name, command.scope, command.cwd);
      case "get_session_naming_configuration":
        return runtime.getSessionNamingConfiguration();
      case "get_summarization_model_configuration":
        return runtime.getSummarizationModelConfiguration();
      case "save_summarization_model_configuration":
        return runtime.saveSummarizationModelConfiguration(command.input);
      case "save_session_naming_configuration":
        return runtime.saveSessionNamingConfiguration(command.input);
      case "save_subagent_configuration":
        return runtime.saveSubagentConfiguration(command.input);
      case "get_skill_configuration":
        return runtime.getSkillConfiguration(command.cwd);
      case "set_skill_enabled":
        return runtime.setSkillEnabled(command.filePath, command.enabled, command.cwd);
      case "remove_skill":
        return runtime.removeSkill(command.filePath, command.cwd);
      case "delete_skill":
        return runtime.deleteSkill(command.filePath, command.cwd);
      case "add_skill_path":
        return runtime.addSkillPath(command.path, command.cwd);
      case "remove_skill_path":
        return runtime.removeSkillPath(command.path, command.cwd);
      case "set_enable_skill_commands":
        return runtime.setEnableSkillCommands(command.enabled, command.cwd);
      case "get_runtime_inspection":
        return runtime.getRuntimeInspection();
      case "get_session_cache_settings":
        return runtime.getSessionCacheSettings();
      case "set_session_cache_settings":
        return runtime.setSessionCacheSettings(command.patch);
      case "set_session_system_prompt":
        return runtime.setSessionSystemPrompt(command.prompt);
      case "set_session_skill_enabled":
        return runtime.setSessionSkillEnabled(command.filePath, command.enabled);
      case "set_session_mcp_server_enabled":
        return runtime.setSessionMcpServerEnabled(command.name, command.enabled);
      case "approve_plan":
        return runtime.approvePlan(command.planId, command.target, command.agent);
      case "reject_plan":
        return runtime.rejectPlan(command.planId);
      case "run_memory_now":
        return runtime.runMemoryNow();
      case "run_compaction_now":
        return runtime.compactNow(command.instructions);
      case "remove_original_session_item":
        return runtime.removeOriginalSessionItem(command.entryId);
      case "stop_background_monitor":
        return runtime.stopBackgroundMonitor(command.id, command.source);
      case "stop_subagent":
        return runtime.stopSubagent(command.id, command.background);
      case "resume_subagent":
        return runtime.resumeSubagent(command.id);
      case "list_sessions":
        return runtime.listSessions(command.cwd).then((sessions) => this.mergeLiveWorkspaceSessions(command.cwd, sessions));
      case "list_archived_sessions":
        return runtime.listArchivedSessions(command.cwd);
      case "archive_session":
        return runtime.archiveSession(command.cwd, command.sessionPath);
      case "delete_session":
        return runtime.deleteSession(command.cwd, command.sessionPath);
      case "delete_workspace_sessions":
        return runtime.deleteWorkspaceSessions(command.cwd);
      case "restore_session":
        return runtime.restoreSession(command.cwd, command.sessionPath);
      case "rename_session":
        return runtime.renameSession(command.cwd, command.sessionPath, command.name);
      case "pin_session":
        return runtime.pinSession(command.cwd, command.sessionPath, command.pinned);
      case "fork_session":
        return runtime.forkSession(command.cwd, command.sessionPath);
      case "move_session":
        return runtime.moveSession(command.cwd, command.sessionPath, command.targetCwd);
      case "prompt":
        return runtime.prompt(command.text, command.images, command.clientMessageId, command.promptDocument);
      case "rewind_prompt":
        return runtime.rewindPrompt(command.entryId, command.text, command.images, command.clientMessageId, command.promptDocument, command.restoreCode === true);
      case "rewind_preview":
        return runtime.rewindPreview(command.entryId);
      case "steer":
        return runtime.steer(command.text, command.images, command.clientMessageId, command.promptDocument);
      case "abort": {
        return this.abortTurn(runtime).then(({ aborted, aborting, cancelledQueue }) => ({ aborted, aborting, cancelledQueue }));
      }
      case "stop_goal":
        return runtime.stopGoal();
      case "cancel_queued_prompt":
        return runtime.cancelQueuedPrompt(command.id);
      case "promote_queued_prompt":
        return runtime.promoteQueuedPrompt(command.id);
      case "refresh_project":
        return runtime.refreshProject();
      case "list_directory":
        return runtime.listProjectDirectory(command.path);
      case "read_file":
        return runtime.readProjectFile(command.path, command.maxBytes);
      case "git":
        return runGitAction(command.cwd, command.action);
      case "get_session_storage":
        return this.sessionImages().status();
      case "start_session_image_cleanup":
        return this.sessionImages().start();
      default: {
        const exhaustive: never = command;
        throw new Error(`未知运行时命令：${(exhaustive as { type?: string }).type ?? "unknown"}`);
      }
    }
  }

  async receive(value: unknown): Promise<void> {
    if (!isRuntimeCommandEnvelope(value)) return;
    this.send(await this.handle(value));
  }

  async warmup(): Promise<void> {
    if (this.disposed) throw new Error("CoilCoil 运行时已关闭。");
    await this.runtime.initialize();
  }

  dispose(): Promise<void> {
    return this.disposing ??= this.disposeRuntimes();
  }

  private async disposeRuntimes(): Promise<void> {
    this.disposed = true;
    await this.localMcp?.then((access) => access.close()).catch((error) => {
      this.log.warn("mcp", "local_access_close_failed", { message: errorMessage(error) });
    });
    this.desiredSessionPath = undefined;
    for (const runtimeId of this.runtimes.keys()) {
      // Telling clients is a courtesy; closing the runtimes is the job. A sink
      // that fails here (the parent is usually already gone by shutdown) must
      // not stop the disposal below.
      try {
        this.send({ runtimeId, event: { type: "runtime_released" } });
      } catch (error) {
        this.log.warn("process", "release_notice_failed", { runtimeId, message: errorMessage(error) });
      }
    }
    await Promise.allSettled([
      this.runtime.dispose(),
      ...[...this.runtimes.values()].map((runtime) => runtime.dispose()),
    ]);
    this.runtimes.clear();
    this.sessionPaths.clear();
    this.runtimePaths.clear();
    this.runtimeWorkspaces.clear();
    this.drafts.clear();
    this.runtimeAccess.clear();
    this.runningRuntimes.clear();
    this.settlingWorkers.clear();
    this.backgroundWaitRuntimes.clear();
    this.monitoringRuntimes.clear();
    for (const timer of this.wakingWaitWorkers.values()) clearTimeout(timer);
    this.wakingWaitWorkers.clear();
    for (const turn of this.stoppedTurns.values()) turn.end();
    this.stoppedTurns.clear();
    this.sessionWatchHub.clear();
    this.commandBusyRuntimes.clear();
    this.mcpBusyRuntimes.clear();
    this.memoryBusyRuntimes.clear();
    this.subagentBusyRuntimes.clear();
    this.dirtyRuntimes.clear();
    this.runtimeSnapshots.clear();
    this.chiefRuntimes.clear();
    this.pinnedUnflushedRuntimes.clear();
    this.openingChiefs.clear();
    this.openingSessions.clear();
    this.chiefCreateIdempotency.clear();
    this.defaultRuntimeId = undefined;
  }
}

export function runtimeOptionsFromEnvironment(): CoilCoilRuntimeOptions {
  const agentDir = process.env.COILCOIL_AGENT_DIR;
  const sessionDir = process.env.COILCOIL_SESSION_DIR;
  if (!agentDir || !sessionDir) {
    throw new Error("COILCOIL_AGENT_DIR and COILCOIL_SESSION_DIR are required.");
  }
  return {
    agentDir,
    sessionDir,
    workflowDir: process.env.COILCOIL_WORKFLOW_DIR,
    legacyAgentDir: process.env.COILCOIL_LEGACY_AGENT_DIR,
  };
}

/**
 * Write to the parent over IPC, tolerating a channel that is already gone.
 *
 * Shutdown starts from `disconnect`: by the time we run, the channel is closed —
 * and `dispose()` still has to tell clients their runtimes were released, so it
 * writes into it. `process.send()` without a callback reports that failure by
 * emitting `error` on `process`, which has no listener, so it arrived as an
 * uncaught exception; with `exitOnUncaught` that killed the process in the
 * middle of `dispose()`, skipping the very cleanup dispose exists to do. It
 * happened on every quit — 53 entries in the user's log before this was fixed.
 *
 * Passing a callback keeps the failure local to the call, and checking
 * `connected` first skips the write entirely once the parent is gone.
 */
function sendOverProcessIpc(message: RuntimeWireMessage): void {
  if (!process.connected || typeof process.send !== "function") return;
  try {
    process.send(message, undefined, undefined, () => undefined);
  } catch {
    // The channel closed between the check and the write; nothing to deliver to.
  }
}

export function attachProcessIpc(options = runtimeOptionsFromEnvironment()): RuntimeServer {
  if (typeof process.send !== "function") throw new Error("The runtime process requires an IPC channel.");
  const server = new RuntimeServer(options, sendOverProcessIpc);
  // An uncaught exception here already ended the process and told the user only
  // "runtime exited with code 1"; keep that ending, and add the reason.
  installProcessErrorHandlers(server.log, { exitOnUncaught: true });
  server.log.info("process", "runtime_started", processStartupData({
    agentDir: options.agentDir,
    // Set by the desktop main process; lets every runtime log and daily digest name its release.
    ...(process.env.COILCOIL_APP_VERSION ? { appVersion: process.env.COILCOIL_APP_VERSION } : {}),
  }));
  void server.startLocalMcpAccess().catch((error) => {
    server.log.error("mcp", "local_access_start_failed", error);
    process.stderr.write(`[coilcoil-runtime] local MCP access failed: ${errorMessage(error)}\n`);
  });
  void server.warmup().catch((error) => {
    server.log.error("process", "warmup_failed", error);
    process.stderr.write(`[coilcoil-runtime] warmup failed: ${errorMessage(error)}\n`);
  });
  process.on("message", (message) => {
    void server.receive(message);
  });
  const shutdown = (): void => {
    // A dispose that throws used to vanish into an unhandled rejection while the
    // process exited anyway; the runtimes it failed to close left no trace.
    void server.dispose()
      .catch((error) => server.log.error("process", "shutdown_failed", error))
      .finally(async () => { await server.log.flush(); process.exit(0); });
  };
  process.once("disconnect", shutdown);
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
  return server;
}

export function attachJsonlStdio(options = runtimeOptionsFromEnvironment()): RuntimeServer {
  const server = new RuntimeServer(options, (message) => {
    process.stdout.write(`${JSON.stringify(message)}\n`);
  });
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  void server.startLocalMcpAccess().catch((error) => {
    server.log.error("mcp", "local_access_start_failed", error);
    process.stderr.write(`[coilcoil-runtime] local MCP access failed: ${errorMessage(error)}\n`);
  });
  input.on("line", (line) => {
    try {
      void server.receive(JSON.parse(line));
    } catch (error) {
      process.stdout.write(
        `${JSON.stringify({ id: "invalid", ok: false, error: `Invalid JSON: ${errorMessage(error)}` })}\n`,
      );
    }
  });
  input.once("close", () => {
    void server.dispose();
  });
  return server;
}
