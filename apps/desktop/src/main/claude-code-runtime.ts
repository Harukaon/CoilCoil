import { randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { mkdir, rm, stat, writeFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { spawn, type IPty } from "node-pty";
import type {
  ClaudeCodeAvailability, ClaudeCodeDataEvent, ClaudeCodeSession,
  ClaudeCodeSessionsUpdate, ClaudeCodeTerminalSnapshot, ClaudeCodeSshTarget,
  ClaudeCodeAttachmentInput, ClaudeCodeAttachmentResult,
} from "../shared/claude-code";
import { discoverClaudeCode } from "./claude-code-discovery";
import { ClaudeCodeHistory, claudeCodeProjectDirectory, isClaudeCodeSessionId } from "./claude-code-history";
import { resolveClaudeCodeContinuation, type ClaudeContinuationResult } from "./claude-code-continuation";
import { ClaudeCodeHookBridge, MIN_CLAUDE_CODE_VERSION, supportsClaudeCodeLifecycle, type ClaudeCodeHookEvent } from "./claude-code-hooks";
import { TerminalReplayBuffer } from "./terminal-replay";
import { canonicalWorkspacePath } from "./workspace-path";
import { createOwnedPtyProcessTree, type OwnedPtyProcessTree } from "./owned-pty-process-tree";
import { ClaudeCodeOwnedSessions, type ClaudeCodeOwnedSession } from "./claude-code-owned-sessions";
import { startSshClaudeCode, type SshClaudePty, type SshClaudeMetadata } from "./claude-code-ssh";
import { isSshClaudeSessionId, sshClaudeSessionId, validSshTarget } from "./claude-code-target";
import { ClaudeCodeUsageAccounting, type ClaudeUsageRunWindow, type ClaudeRemoteUsage } from "./usage-claude-accounting";
import { claudeAttachmentChunks, createClaudeAttachmentDirectory, saveClaudeAttachment, validateClaudeAttachments } from "./claude-code-attachments";

type Discovery = Awaited<ReturnType<typeof discoverClaudeCode>>;
type Pty = Pick<IPty, "pid" | "write" | "resize" | "kill" | "onData" | "onExit">;

export interface ClaudeCodeRuntimeDependencies {
  discover?: typeof discoverClaudeCode;
  spawn?: (file: string, args: string[], options: Parameters<typeof spawn>[2]) => Pty;
  history?: (configDirectory: string) => Pick<ClaudeCodeHistory, "list">;
  processTree?: typeof createOwnedPtyProcessTree;
  startSsh?: typeof startSshClaudeCode;
  resolveContinuation?: typeof resolveClaudeCodeContinuation;
  /** Title refresh only; this timer is never used to infer activity. */
  refreshMs?: number;
}

export interface ClaudeCodeRuntimeOptions {
  dataDir: string;
  onSessions(event: ClaudeCodeSessionsUpdate): void;
  onState(event: ClaudeCodeTerminalSnapshot): void;
  onData(event: ClaudeCodeDataEvent): void;
  log?(message: string, error?: unknown): void;
  dependencies?: ClaudeCodeRuntimeDependencies;
}

interface RuntimeRecord {
  configDirectory: string;
  transcriptPath?: string;
  session: ClaudeCodeSession;
  generation: string;
  pty: Pty;
  replay: TerminalReplayBuffer;
  /**
   * The PTY's current size. The replay was drawn at it, so a viewer must replay
   * at exactly this size: Claude redraws its input box with relative cursor
   * moves, and at any other width its full-width rules wrap and get erased.
   */
  cols: number;
  rows: number;
  sequence: number;
  status: "running" | "exited";
  exitCode?: number;
  error?: string;
  /** Stop precedes other Stop hooks. Only idle_prompt confirms they really stopped. */
  confirmedIdle: boolean;
  backgroundKnown: boolean;
  background: boolean;
  intendedExit: boolean;
  runDirectory: string;
  tree?: OwnedPtyProcessTree;
  remote?: SshClaudePty;
  exitSettled: Promise<void>;
  finishExit: () => void;
  stopPromise?: Promise<void>;
  cleanupComplete: boolean;
  pidMismatchReported?: boolean;
  continuationError?: string;
  sessionStarted?: boolean;
  unsubmittedInput: boolean;
  usageWindow?: ClaudeUsageRunWindow;
}

const MAX_REPLAYS = 8;
/** The size a PTY starts at, until a viewer reports its own. */
const INITIAL_COLS = 100;
const INITIAL_ROWS = 30;

/** Native CLI processes belong to sessions, independently of the selected view. */
export class ClaudeCodeRuntimeManager {
  private readonly records = new Map<string, RuntimeRecord>();
  private readonly aliases = new Map<string, string>();
  private readonly continuationAliases = new Set<string>();
  private readonly owned: ClaudeCodeOwnedSessions;
  private readonly accounting: ClaudeCodeUsageAccounting;
  private readonly histories = new Map<string, Pick<ClaudeCodeHistory, "list">>();
  /** Failed cleanup stays owned even when its bounded terminal replay is evicted. */
  private readonly processTrees = new Set<OwnedPtyProcessTree>();
  /** Directory to last broadcast, bounded together with the history watcher. */
  private readonly watchedDirectories = new Map<string, string | undefined>();
  private readonly directory: string;
  private readonly bridge: ClaudeCodeHookBridge;
  private bridgeReady: Promise<void> | undefined;
  private installation: Discovery["installation"];
  private latestAvailability: ClaudeCodeAvailability | undefined;
  private discoveryInFlight: Promise<ClaudeCodeAvailability> | undefined;
  private readonly attachments = new Map<string, string>();
  private readonly attachmentDirectories = new Map<string, Promise<string>>();
  private operations: Promise<unknown> = Promise.resolve();
  private refreshTimer: ReturnType<typeof setInterval> | undefined;
  private refreshing = false;
  private membershipRevision = 0;
  private disposed = false;
  private disposal: Promise<void> | undefined;

  constructor(private readonly options: ClaudeCodeRuntimeOptions) {
    this.directory = join(options.dataDir, "claude-code");
    this.bridge = new ClaudeCodeHookBridge(this.directory);
    this.owned = new ClaudeCodeOwnedSessions(this.directory, options.log);
    this.accounting = new ClaudeCodeUsageAccounting(options.dataDir, options.log);
  }

  async availability(): Promise<ClaudeCodeAvailability> {
    this.assertOpen();
    if (this.discoveryInFlight) return this.discoveryInFlight;
    const pending = Promise.resolve().then(async () => {
      const found = await (this.options.dependencies?.discover ?? discoverClaudeCode)();
      this.assertOpen();
      if (found.installation && !supportsClaudeCodeLifecycle(found.installation.version)) {
        this.installation = undefined;
        this.latestAvailability = {
          ...found.availability, available: false,
          reason: `Claude Code ${found.installation.version} 不支持所需会话生命周期 hooks，请更新至 ${MIN_CLAUDE_CODE_VERSION} 或更高版本后重试。`,
        };
      } else {
        this.installation = found.installation;
        this.latestAvailability = found.availability;
        if (found.installation) this.owned.migrateLegacy(found.installation.configDirectory);
      }
      return this.latestAvailability;
    });
    this.discoveryInFlight = pending;
    try { return await pending; }
    finally { if (this.discoveryInFlight === pending) this.discoveryInFlight = undefined; }
  }

  async list(cwd: string): Promise<ClaudeCodeSession[]> {
    this.assertOpen();
    const directory = resolve(cwd);
    this.assertOpen();
    const sessions = await this.readSessions(directory);
    if (sessions.length) this.watchDirectory(directory);
    // A direct read can observe a transient change between broadcasts. Let
    // the next poll resync all windows if they may have seen different lists.
    if (this.watchedDirectories.has(directory) && this.watchedDirectories.get(directory) !== JSON.stringify(sessions)) {
      this.watchedDirectories.set(directory, undefined);
    }
    return sessions;
  }

  open(cwd: string, sessionId?: string, ownerId = "default", ssh?: ClaudeCodeSshTarget): Promise<ClaudeCodeTerminalSnapshot> {
    return this.serialize(async () => {
      this.assertOpen();
      const directory = resolve(cwd);
      if (!existsSync(directory) || !statSync(directory).isDirectory()) throw new Error("Claude Code 工作目录不存在。");
      if (ssh || (sessionId && isSshClaudeSessionId(sessionId))) return this.openSsh(directory, sessionId, ownerId, ssh);
      if (sessionId !== undefined && !isClaudeCodeSessionId(sessionId)) throw new Error("Claude Code 会话 ID 无效。");
      if (!await this.ensureInstallation()) throw new Error(this.latestAvailability?.reason || "未找到 Claude Code CLI。");
      this.assertOpen();
      const installation = this.installation;
      if (!installation) throw new Error("未找到 Claude Code CLI。");
      const configDirectory = installation.configDirectory;
      let registration = sessionId ? this.owned.get(directory, configDirectory, sessionId) : undefined;
      if (sessionId && !registration) throw new Error("此 Claude Code 会话未由 Coil 登记。");
      if (sessionId) {
        const previous = this.findRecord(sessionId);
        if (previous?.intendedExit || previous?.status === "exited") await this.stopRecord(previous);
        if (previous && previous.session.id !== sessionId) {
          sessionId = previous.session.id;
          registration = this.owned.get(directory, configDirectory, sessionId);
        }
        if (registration && previous?.status !== "running") {
          const resolved = await this.resolveLocalRegistration(registration, directory);
          if (resolved.status === "resolved" && resolved.final) {
            if (this.records.get(resolved.final.id)?.status === "running") throw new Error("续接会话已在另一个终端运行，请打开当前会话。");
            const current = this.owned.get(directory, configDirectory, registration.id);
            if (!current) throw new Error("会话登记已变化，请重新打开当前会话。");
            const next = { ...this.registeredSession(current, directory), id: resolved.final.id, path: resolved.final.path };
            this.owned.replace(this.registeredSession(current, directory), next, configDirectory, resolved.final.path);
            this.membershipRevision += 1;
            sessionId = next.id;
            registration = this.owned.get(directory, configDirectory, sessionId);
          }
        }
      }
      const sessions = await this.readSessions(directory, configDirectory);
      this.assertOpen();
      const existing = sessionId ? sessions.find((item) => item.id === sessionId) : undefined;
      if (sessionId && !existing) throw new Error("此目录中找不到该 Claude Code 会话。");
      let running = sessionId ? this.records.get(sessionId) : undefined;
      if (running && canonicalWorkspacePath(running.configDirectory) !== canonicalWorkspacePath(configDirectory)) {
        throw new Error("该 Claude Code 会话属于另一配置目录中的运行进程。");
      }
      if (running?.intendedExit || running?.status === "exited") {
        await this.stopRecord(running);
        running = undefined;
      }
      if (running?.status === "running" && this.attachments.get(ownerId) === running.session.id) {
        running.session.cwd = directory;
        return this.snapshot(running);
      }
      await this.deactivateSelected(ownerId);
      this.assertOpen();
      this.watchDirectory(directory);
      if (running?.status === "running") {
        running.session.cwd = directory;
        this.attachments.set(ownerId, running.session.id);
        return this.snapshot(running);
      }

      this.bridgeReady ??= this.bridge.start().then(() => {
        if (this.disposed) this.bridge.dispose();
      }).catch((error: unknown) => {
        this.bridgeReady = undefined;
        this.bridge.dispose();
        throw error;
      });
      await this.bridgeReady;
      this.assertOpen();
      const id = sessionId ?? randomUUID();
      const generation = randomUUID();
      const now = new Date().toISOString();
      const session: ClaudeCodeSession = {
        id, path: `claude-code:${id}`, title: "Claude Code 新会话",
        createdAt: now, updatedAt: now, messageCount: 0,
        ...existing, cwd: directory, engine: "claude-code", processStatus: "running", activity: "starting",
      };
      const runDirectory = join(this.directory, "runs", generation);
      await mkdir(runDirectory, { recursive: true, mode: 0o700 });
      if (this.disposed) {
        await rm(runDirectory, { recursive: true, force: true });
        this.assertOpen();
      }
      let record: RuntimeRecord | undefined;
      const hook = this.bridge.register(generation, (event) => {
        if (record) this.handleHook(record, event);
      });
      const settingsPath = join(runDirectory, "settings.json");
      let spawnedPty: Pty | undefined;
      let spawnedTree: OwnedPtyProcessTree | undefined;
      try {
        await writeFile(settingsPath, JSON.stringify(hook.settings), { mode: 0o600 });
        this.assertOpen();
        // Empty placeholders do not have a transcript to --resume yet.
        const args = [...(registration?.resumeRequired || existing?.path && !existing.path.startsWith("claude-code:") ? ["--resume", id] : ["--session-id", id]), "--settings", settingsPath];
        const env = Object.fromEntries(Object.entries({
          ...installation.env, TERM: "xterm-256color", COLORTERM: "truecolor",
          COILCOIL_CLAUDE_HOOK_URL: hook.url,
        }).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
        // Coil may itself have been launched from Claude's terminal. This is
        // an independent CLI session, not a recursive invocation of that agent.
        delete env.CLAUDECODE;
        // The new PTY has its own color capabilities. A GUI/dev launcher may
        // disable colors for its captured logs; those switches must not turn
        // this interactive terminal monochrome or force a lower color depth.
        delete env.NO_COLOR;
        delete env.FORCE_COLOR;
        const startedAt = Date.now();
        const pty = (this.options.dependencies?.spawn ?? spawn)(installation.executable, args, {
          name: "xterm-256color", cols: INITIAL_COLS, rows: INITIAL_ROWS, cwd: directory, env,
          useConpty: process.platform === "win32",
        });
        spawnedPty = pty;
        const tree = (this.options.dependencies?.processTree ?? createOwnedPtyProcessTree)({
          pid: pty.pid, startedAt, interrupt: () => pty.write("\u0003"),
          onError: (error) => this.options.log?.("Claude Code 进程身份跟踪失败", error),
        });
        spawnedTree = tree;
        this.processTrees.add(tree);
        let finishExit!: () => void;
        const exitSettled = new Promise<void>((done) => { finishExit = done; });
        record = {
          configDirectory, transcriptPath: registration?.path,
          session, generation, pty, replay: new TerminalReplayBuffer(), cols: INITIAL_COLS, rows: INITIAL_ROWS, sequence: 0,
          status: "running", confirmedIdle: false, backgroundKnown: false,
          background: false, intendedExit: false, runDirectory,
          unsubmittedInput: false, tree, exitSettled, finishExit, cleanupComplete: false,
        };
        this.records.set(id, record);
        this.aliases.delete(id);
        this.continuationAliases.delete(id);
        this.attachments.set(ownerId, id);
        const captured = record;
        pty.onData((data) => this.receiveData(captured, data));
        pty.onExit(({ exitCode, signal }) => this.receiveExit(captured, exitCode, signal));
        this.owned.register(session, configDirectory, "created", registration?.path);
        record.usageWindow = this.accounting.start({ generation, sessionId: id, configDirectory, cwd: directory,
          startedAt: new Date(startedAt).toISOString() });
        this.publish(captured);
        this.pruneReplays();
        void this.refresh(directory);
        return this.snapshot(captured);
      } catch (error) {
        this.bridge.unregister(generation);
        if (record && this.records.get(record.session.id) === record) {
          this.records.delete(record.session.id);
          this.detachSession(record.session.id);
        }
        // Registration failures must not leave a process that has no owner.
        if (spawnedTree) {
          try { await this.stopTree(spawnedTree); }
          catch (cleanupError) { this.options.log?.("Claude Code 启动失败后的进程清理失败", cleanupError); }
        } else if (spawnedPty) {
          try { spawnedPty.kill(); }
          catch (cleanupError) { this.options.log?.("Claude Code 启动失败后的 PTY 关闭失败", cleanupError); }
        }
        void rm(runDirectory, { recursive: true, force: true });
        throw error;
      }
    });
  }

  private async openSsh(directory: string, sessionId: string | undefined, ownerId: string, target?: ClaudeCodeSshTarget): Promise<ClaudeCodeTerminalSnapshot> {
    const registration = sessionId ? this.owned.listSsh(directory).find((entry) => entry.id === sessionId) : undefined;
    if (sessionId && !registration) throw new Error("此远程 Claude Code 会话未由 Coil 登记。");
    const ssh = registration?.ssh ?? target;
    if (!validSshTarget(ssh)) throw new Error("请填写有效的 SSH 主机和远程目录。");
    if (target && registration && (target.hostAlias !== ssh.hostAlias || target.remoteCwd !== ssh.remoteCwd)) {
      throw new Error("已登记会话的 SSH 目标不能更改，请新建会话。");
    }
    let running = sessionId ? this.records.get(sessionId) : undefined;
    if (running?.remote && !running.remote.connected && running.status === "running") await this.stopRecord(running);
    if (running?.intendedExit || running?.status === "exited") { await this.stopRecord(running); running = undefined; }
    if (running?.status === "running" && this.attachments.get(ownerId) === running.session.id) return this.snapshot(running);
    await this.deactivateSelected(ownerId);
    this.assertOpen();
    if (running?.status === "running") {
      this.attachments.set(ownerId, running.session.id);
      return this.snapshot(running);
    }

    let nativeId = registration?.nativeSessionId ?? randomUUID();
    let id = sshClaudeSessionId(ssh.hostAlias, nativeId);
    const generation = randomUUID();
    const pendingEvents: ({ type: "hook"; value: ClaudeCodeHookEvent } | { type: "metadata"; value: SshClaudeMetadata } | { type: "usage"; value: ClaudeRemoteUsage })[] = [];
    let record: RuntimeRecord | undefined;
    const usageStartedAt = new Date().toISOString();
    const remote = await (this.options.dependencies?.startSsh ?? startSshClaudeCode)({
      target: ssh, id: nativeId, resume: registration?.hasTranscript === true || registration?.resumeRequired === true,
      cols: INITIAL_COLS, rows: INITIAL_ROWS,
      continuationAfter: registration?.continuationAfter,
      onHook: (event) => { if (record) this.handleHook(record, event); else pendingEvents.push({ type: "hook", value: event }); },
      onMetadata: (metadata) => { if (record) this.acceptSshMetadata(record, metadata, this.disposed || record.intendedExit); else pendingEvents.push({ type: "metadata", value: metadata }); },
      onUsage: (usage) => {
        if (record?.usageWindow) this.accounting.ingestRemote(record.usageWindow, usage);
        else pendingEvents.push({ type: "usage", value: usage });
      },
      onDisconnect: (reason) => {
        if (!record || !this.current(record)) return;
        record.error = reason;
        record.session.activity = "error";
        this.publish(record);
        void this.refresh(directory);
      },
    });
    try {
      this.assertOpen();
      const metadata = remote.initialMetadata ?? remote.metadata;
      if (metadata.id !== nativeId) {
        if (!registration || !this.validRemoteContinuation(metadata, nativeId)) throw new Error("远端会话身份变化缺少可验证的续接记录。");
        nativeId = metadata.id;
        id = sshClaudeSessionId(ssh.hostAlias, nativeId);
      }
      const actualTarget = { hostAlias: ssh.hostAlias, remoteCwd: metadata.cwd };
      if (registration && (registration.configDirectory !== metadata.configDirectory || registration.ssh?.remoteCwd !== metadata.cwd)) {
        throw new Error("远程目录或 Claude 配置已变化，不能在另一环境恢复原会话。");
      }
      const session: ClaudeCodeSession = {
        id, nativeSessionId: nativeId, path: `claude-code:${id}`, cwd: directory, ssh: actualTarget,
        title: ["Claude Code", "Claude Code 新会话"].includes(metadata.title) ? registration?.title ?? metadata.title : metadata.title,
        createdAt: registration?.createdAt ?? metadata.createdAt,
        updatedAt: metadata.updatedAt, messageCount: metadata.messageCount,
        tokenUsage: metadata.tokenUsage ?? registration?.tokenUsage, requestCount: metadata.requestCount ?? registration?.requestCount,
        engine: "claude-code", processStatus: "running", activity: "starting",
      };
      let finishExit!: () => void;
      const exitSettled = new Promise<void>((done) => { finishExit = done; });
      record = {
        session, generation, configDirectory: metadata.configDirectory,
        transcriptPath: metadata.hasTranscript ? metadata.path : registration?.path,
        pty: remote, remote, replay: new TerminalReplayBuffer(), cols: INITIAL_COLS, rows: INITIAL_ROWS, sequence: 0, status: "running",
        confirmedIdle: false, backgroundKnown: false, background: false, intendedExit: false,
        runDirectory: join(this.directory, "runs", generation), unsubmittedInput: false, exitSettled, finishExit, cleanupComplete: false,
      };
      if (registration && registration.id !== id) {
        this.owned.replace(this.registeredSession(registration, directory), session, metadata.configDirectory, record.transcriptPath, metadata.hasTranscript);
        this.membershipRevision += 1;
      } else this.owned.register(session, metadata.configDirectory, "created", record.transcriptPath, metadata.hasTranscript);
      record.usageWindow = this.accounting.start({ generation, sessionId: id, nativeSessionId: nativeId, configDirectory: metadata.configDirectory,
        cwd: directory, ssh: actualTarget, startedAt: usageStartedAt });
      this.records.set(id, record);
      this.aliases.delete(id);
      this.continuationAliases.delete(id);
      this.attachments.set(ownerId, id);
      const captured = record;
      remote.onData((data) => this.receiveData(captured, data));
      remote.onExit(({ exitCode, signal }) => this.receiveExit(captured, exitCode, signal));
      this.watchDirectory(directory);
      this.publish(record);
      for (const event of pendingEvents) {
        if (event.type === "metadata") this.acceptSshMetadata(record, event.value);
        else if (event.type === "hook") this.handleHook(record, event.value);
        else this.accounting.ingestRemote(record.usageWindow!, event.value);
      }
      this.pruneReplays();
      void this.refresh(directory);
      return this.snapshot(record);
    } catch (error) {
      if (record && this.records.get(record.session.id) === record) {
        this.records.delete(record.session.id);
        this.detachSession(record.session.id);
      }
      try { await remote.close(); }
      catch (cleanupError) { throw new AggregateError([error, cleanupError], "远程 Claude 启动失败，且进程清理未完成。"); }
      throw error;
    }
  }

  private validRemoteContinuation(metadata: SshClaudeMetadata, from: string): boolean {
    const proof = metadata.continuation;
    return Boolean(proof && proof.from === from && Array.isArray(proof.chain) && proof.chain.length >= 2 && proof.chain.length <= 17
      && proof.chain[0] === from && proof.chain.at(-1) === metadata.id && new Set(proof.chain).size === proof.chain.length
      && proof.chain.every(isClaudeCodeSessionId) && metadata.hasTranscript && metadata.path);
  }

  private acceptSshMetadata(record: RuntimeRecord, metadata: SshClaudeMetadata, allowStopped = false): void {
    if (this.records.get(record.session.id) !== record || (!allowStopped && !this.current(record))) return;
    if (metadata.configDirectory !== record.configDirectory || metadata.cwd !== record.session.ssh?.remoteCwd) return;
    if (metadata.id !== record.session.nativeSessionId) {
      if (!this.validRemoteContinuation(metadata, record.session.nativeSessionId!)) return;
      if (!this.switchNativeSession(record, metadata.id, "continuation", metadata.cwd, metadata.path)) return;
    }
    if (metadata.continuationError) record.error = record.continuationError = metadata.continuationError;
    else if (record.continuationError) {
      if (record.error === record.continuationError) record.error = undefined;
      record.continuationError = undefined;
    }
    if (metadata.continuationAfter) this.owned.setContinuationAfter(record.session, record.configDirectory, metadata.continuationAfter);
    record.session = { ...record.session,
      title: ["Claude Code", "Claude Code 新会话"].includes(metadata.title) ? record.session.title : metadata.title,
      createdAt: Date.parse(record.session.createdAt) < Date.parse(metadata.createdAt) ? record.session.createdAt : metadata.createdAt,
      updatedAt: metadata.updatedAt, messageCount: metadata.messageCount,
      tokenUsage: metadata.tokenUsage ?? record.session.tokenUsage, requestCount: metadata.requestCount ?? record.session.requestCount };
    if (metadata.hasTranscript && metadata.path) record.transcriptPath = metadata.path;
    this.owned.update(record.session, record.configDirectory, record.transcriptPath, metadata.hasTranscript);
    this.publish(record);
    if (!this.disposed) void this.refresh(record.session.cwd);
  }

  private async resolveLocalRegistration(entry: ClaudeCodeOwnedSession, cwd: string): Promise<ClaudeContinuationResult> {
    const path = entry.path ?? join(claudeCodeProjectDirectory(entry.configDirectory, cwd), `${entry.id}.jsonl`);
    const result = await (this.options.dependencies?.resolveContinuation ?? resolveClaudeCodeContinuation)({ id: entry.id, path, configDirectory: entry.configDirectory, cwd, after: entry.continuationAfter });
    if (!["resolved", "unchanged", "missing-source"].includes(result.status)) {
      throw new Error(`无法确认 Claude Code 的续接会话（${result.status}），已停止恢复旧记录。`);
    }
    for (const proof of result.files) {
      const current = await stat(proof.path);
      if (current.size !== proof.size || current.mtimeMs !== proof.mtimeMs || current.ctimeMs !== proof.ctimeMs || current.ino !== proof.ino || current.dev !== proof.dev) {
        throw new Error("Claude Code 续接记录仍在变化，请稍后重试。");
      }
    }
    return result;
  }

  private async reconcileLocalContinuation(record: RuntimeRecord): Promise<void> {
    const entry = this.owned.get(record.session.cwd, record.configDirectory, record.session.id);
    if (!entry) return;
    try {
      const result = await this.resolveLocalRegistration(entry, record.session.cwd);
      if (result.status !== "resolved" || !result.final) return;
      if (!this.owned.get(record.session.cwd, record.configDirectory, entry.id)) return;
      const changedAt = result.chain.at(-1)?.timestamp;
      if (this.switchNativeSession(record, result.final.id, "continuation", record.session.cwd, result.final.path, changedAt)) {
        this.owned.update(record.session, record.configDirectory, record.transcriptPath);
        this.publish(record);
        if (!this.disposed) void this.refresh(record.session.cwd);
      }
    } catch (error) {
      record.error = record.continuationError = error instanceof Error ? error.message : String(error);
      this.options.log?.("Claude Code 续接记录未能确认", error);
      this.publish(record);
    }
  }

  deactivate(ownerId = "default"): Promise<void> {
    return this.serialize(() => this.deactivateSelected(ownerId));
  }

  get(sessionId: string): ClaudeCodeTerminalSnapshot | undefined {
    const record = this.findRecord(sessionId);
    return record ? this.snapshot(record) : undefined;
  }

  write(sessionId: string, data: string): void {
    this.assertOpen();
    const record = this.requireRunning(sessionId);
    // Any real input invalidates an earlier idle notification. It does not
    // imply a model turn: login dialogs and key navigation remain native.
    record.confirmedIdle = false;
    record.unsubmittedInput = true;
    record.pty.write(data);
  }

  resize(sessionId: string, cols: number, rows: number): void {
    const record = this.requireRunning(sessionId);
    if (!Number.isFinite(cols) || !Number.isFinite(rows)) throw new Error("终端尺寸无效。");
    const nextCols = Math.min(1_000, Math.max(20, Math.floor(cols)));
    const nextRows = Math.min(500, Math.max(4, Math.floor(rows)));
    record.pty.resize(nextCols, nextRows);
    record.cols = nextCols;
    record.rows = nextRows;
  }

  close(sessionId: string): Promise<void> {
    return this.serialize(async () => {
      const record = this.findRecord(sessionId);
      if (!record) return;
      this.detachSession(record.session.id);
      await this.stopRecord(record);
    });
  }

  async prepareAttachments(sessionId: string, generation: string, inputs: ClaudeCodeAttachmentInput[], ownerId: string): Promise<ClaudeCodeAttachmentResult> {
    const record = this.attachmentRecord(sessionId, generation, ownerId);
    const attachments = await validateClaudeAttachments(inputs, !ownerId.startsWith("remote:"));
    const paths: string[] = [];
    for (const attachment of attachments) {
      this.attachmentRecord(sessionId, generation, ownerId);
      // Screenshots use an OS-managed temporary location. Keep completed files
      // after process exit so resume can read them until the OS clears its tmp.
      let path = attachment.path;
      if (!path) {
        let directory = this.attachmentDirectories.get(generation);
        if (!directory) {
          directory = createClaudeAttachmentDirectory();
          this.attachmentDirectories.set(generation, directory);
          void directory.catch(() => { if (this.attachmentDirectories.get(generation) === directory) this.attachmentDirectories.delete(generation); });
        }
        path = await saveClaudeAttachment(await directory, attachment);
      }
      if (record.remote) {
        const manager = this;
        const checkedChunks = async function* () {
          for await (const chunk of claudeAttachmentChunks({ ...attachment, path, data: undefined })) {
            manager.attachmentRecord(sessionId, generation, ownerId);
            yield chunk;
          }
        };
        paths.push(await record.remote.uploadAttachment(attachment.name, attachment.size, checkedChunks()));
      } else paths.push(path);
    }
    this.attachmentRecord(sessionId, generation, ownerId);
    return { sessionId, generation, paths };
  }

  async prepareClipboardImage(sessionId: string, generation: string, ownerId: string, readPng: () => Buffer | undefined): Promise<ClaudeCodeAttachmentResult | undefined> {
    if (!ownerId.startsWith("window:")) throw new Error("浏览器不能读取桌面主机的剪贴板。");
    this.attachmentRecord(sessionId, generation, ownerId);
    const data = readPng();
    if (!data?.length) return undefined;
    return this.prepareAttachments(sessionId, generation, [{ kind: "data", name: "clipboard-image.png", mimeType: "image/png", dataBase64: data.toString("base64") }], ownerId);
  }

  private attachmentRecord(sessionId: string, generation: string, ownerId: string): RuntimeRecord {
    this.assertOpen();
    const record = this.records.get(sessionId);
    if (!record || record.status !== "running" || record.intendedExit || record.generation !== generation || this.attachments.get(ownerId) !== sessionId) {
      throw new Error("当前终端会话已变化，请在目标会话中重新添加附件。");
    }
    return record;
  }

  /** Stop Coil's process, then durably forget its registration, leaving Claude history intact. */
  remove(cwd: string, sessionId: string): Promise<void> {
    return this.serialize(async () => {
      this.assertOpen();
      if (!isClaudeCodeSessionId(sessionId) && !isSshClaudeSessionId(sessionId)) throw new Error("Claude Code 会话 ID 无效。");
      sessionId = sessionId.toLowerCase();
      const directory = resolve(cwd);
      // A stale /clear or /resume alias belongs to the old history item, not
      // to the replacement session now using the same PTY generation.
      const record = this.records.get(sessionId) ?? (this.continuationAliases.has(sessionId) ? this.findRecord(sessionId) : undefined);
      const ownedRecord = record && canonicalWorkspacePath(record.session.cwd) === canonicalWorkspacePath(directory) ? record : undefined;
      if (ownedRecord) await this.stopRecord(ownedRecord);
      const removedId = ownedRecord?.session.id ?? sessionId;
      this.owned.remove(directory, removedId);
      this.membershipRevision += 1;
      if (ownedRecord) {
        this.detachSession(removedId);
        this.records.delete(removedId);
        for (const [id, generation] of this.aliases) if (generation === ownedRecord.generation) { this.aliases.delete(id); this.continuationAliases.delete(id); }
      }
      this.aliases.delete(sessionId);
      this.continuationAliases.delete(sessionId);
      await this.refresh(directory);
    });
  }

  dispose(): Promise<void> {
    if (this.disposal) return this.disposal;
    this.disposed = true;
    if (this.refreshTimer) clearInterval(this.refreshTimer);
    this.bridge.dispose();
    const records = [...this.records.values()];
    const recordTrees = new Set(records.map((record) => record.tree));
    const orphanedTrees = [...this.processTrees].filter((tree) => !recordTrees.has(tree));
    this.disposal = (async () => {
      const results = await Promise.allSettled([
        ...records.map((record) => this.stopRecord(record)),
        ...orphanedTrees.map((tree) => this.stopTree(tree)),
      ]);
      try { this.owned.flush(); } catch (reason) { results.push({ status: "rejected", reason }); }
      await Promise.all(records.map((record) => rm(record.runDirectory, { recursive: true, force: true })));
      await this.accounting.flush();
      this.records.clear();
      this.aliases.clear();
      this.continuationAliases.clear();
      this.attachments.clear();
      this.attachmentDirectories.clear();
      const errors = results.flatMap((result) => result.status === "rejected" ? [result.reason] : []);
      if (errors.length) throw new AggregateError(errors, "部分 Claude Code 进程未完成退出。");
    })();
    return this.disposal;
  }

  private serialize<T>(operation: () => T | Promise<T>): Promise<T> {
    const result = this.operations.then(operation);
    this.operations = result.catch(() => undefined);
    return result;
  }

  private assertOpen(): void {
    if (this.disposed) throw new Error("Claude Code runtime 已关闭。");
  }

  private async ensureInstallation(): Promise<boolean> {
    if (this.installation) return true;
    if (this.latestAvailability?.available === false) return false;
    const availability = await (this.discoveryInFlight ?? this.availability());
    return availability.available && this.installation !== undefined;
  }

  private findRecord(sessionId: string): RuntimeRecord | undefined {
    const direct = this.records.get(sessionId);
    if (direct) return direct;
    const generation = this.aliases.get(sessionId);
    return generation ? [...this.records.values()].find((item) => item.generation === generation) : undefined;
  }

  private requireRunning(sessionId: string): RuntimeRecord {
    const record = this.findRecord(sessionId);
    if (record?.status !== "running") throw new Error("Claude Code 终端未运行，请重新打开会话。");
    return record;
  }

  private snapshot(record: RuntimeRecord): ClaudeCodeTerminalSnapshot {
    return {
      session: { ...record.session, processStatus: record.status === "running" ? "running" : "stopped" }, generation: record.generation,
      sequence: record.sequence, output: record.replay.text(), cols: record.cols, rows: record.rows, status: record.status,
      ...(record.exitCode !== undefined ? { exitCode: record.exitCode } : {}),
      ...(record.error ? { error: record.error } : {}),
    };
  }

  private current(record: RuntimeRecord): boolean {
    return !this.disposed && this.records.get(record.session.id) === record && record.status === "running";
  }

  private receiveData(record: RuntimeRecord, data: string): void {
    if (!this.current(record)) return;
    record.replay.push(data);
    this.options.onData({ sessionId: record.session.id, generation: record.generation, sequence: ++record.sequence, data });
  }

  private receiveExit(record: RuntimeRecord, exitCode: number, signal?: number): void {
    if (this.records.get(record.session.id) !== record || record.status !== "running") return;
    record.status = "exited";
    record.session.processStatus = "stopped";
    record.tree?.markExited();
    record.finishExit();
    if (record.usageWindow) {
      this.accounting.end(record.usageWindow);
      void this.accounting.capture(record.usageWindow, record.transcriptPath);
    }
    record.exitCode = exitCode;
    if (!record.intendedExit && (exitCode !== 0 || signal)) {
      record.error = `Claude Code 已退出（${signal ? `signal ${signal}` : `exit ${exitCode}`}）。请查看终端输出。`;
      record.session.activity = "error";
    } else {
      record.session.activity = "closed";
      record.error = undefined;
    }
    this.bridge.unregister(record.generation);
    void rm(record.runDirectory, { recursive: true, force: true });
    this.owned.update(record.session, record.configDirectory, record.transcriptPath);
    this.publish(record);
    // A naturally exiting CLI can leave tracked background descendants behind.
    // Reap those with the same verified identity rules as an explicit close.
    void this.stopRecord(record).catch((error) => this.options.log?.("Claude Code 后代进程清理失败", error));
    if (!this.disposed) void this.refresh(record.session.cwd);
    this.pruneReplays();
  }

  private async deactivateSelected(ownerId: string): Promise<void> {
    const previousId = this.attachments.get(ownerId);
    const previous = previousId ? this.records.get(previousId) : undefined;
    this.attachments.delete(ownerId);
    if (previous) await this.converge(previous);
  }

  private detachSession(sessionId: string): void {
    for (const [owner, selectedId] of this.attachments) if (selectedId === sessionId) this.attachments.delete(owner);
  }

  private async converge(record: RuntimeRecord): Promise<void> {
    if (this.current(record) && ![...this.attachments.values()].includes(record.session.id) && record.confirmedIdle
      && record.backgroundKnown && !record.background && !record.unsubmittedInput) await this.stopRecord(record);
  }

  private stopRecord(record: RuntimeRecord): Promise<void> {
    if (record.stopPromise) return record.stopPromise;
    if (this.records.get(record.session.id) !== record) return Promise.resolve();
    if (record.status === "running") record.intendedExit = true;
    // Ignore hooks while signaling and wait for the real PTY exit. A replacement
    // process is not spawned while the old one still owns the transcript.
    record.stopPromise = Promise.resolve().then(async () => {
      try {
        if (record.usageWindow) await this.accounting.capture(record.usageWindow, record.transcriptPath);
        if (record.remote) await record.remote.close();
        else if (record.tree) await this.stopTree(record.tree);
        else throw new Error("Claude Code 进程缺少清理句柄。");
        if (record.status === "running") {
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            await Promise.race([record.exitSettled, new Promise<never>((_done, reject) => {
              timer = setTimeout(() => reject(new Error("PTY 未报告进程退出。")), 1_000);
            })]);
          } finally { if (timer) clearTimeout(timer); }
        }
        record.cleanupComplete = true;
        if (record.remote) this.acceptSshMetadata(record, record.remote.metadata, true);
        else await this.reconcileLocalContinuation(record);
        if (record.usageWindow) {
          this.accounting.end(record.usageWindow);
          await this.accounting.capture(record.usageWindow, record.transcriptPath);
        }
        this.pruneReplays();
      } catch (error) {
        record.intendedExit = false;
        record.error = `Claude Code 进程关闭失败：${error instanceof Error ? error.message : String(error)}`;
        record.session.activity = "error";
        this.publish(record);
        throw error;
      }
    });
    const stopping = record.stopPromise;
    void stopping.catch(() => { if (record.stopPromise === stopping) record.stopPromise = undefined; });
    return record.stopPromise;
  }

  private async stopTree(tree: OwnedPtyProcessTree): Promise<void> {
    const report = await tree.stop();
    if (!report.verified || report.residualPids.length > 0) {
      throw new Error(`进程树清理未完成（residual=${report.residualPids.join(",")}, unverified=${report.unverifiedPids.join(",")}）：${report.errors.join("; ")}`);
    }
    this.processTrees.delete(tree);
  }

  /** Called only after authenticating a hook or verifying an explicit transcript continuation. */
  private switchNativeSession(record: RuntimeRecord, nativeId: string, source: string, cwd?: string, transcriptPath?: string, changedAt?: string): boolean {
    const id = record.session.ssh ? sshClaudeSessionId(record.session.ssh.hostAlias, nativeId) : nativeId;
    if (id === record.session.id) return true;
    const continuation = source === "compact" || source === "continuation";
    const conflict = this.records.get(id);
    if (conflict?.status === "running") {
      record.error = "Claude Code 切换到了另一个正在打开的会话，请关闭其中一个终端。";
      this.publish(record);
      return false;
    }
    const oldId = record.session.id;
    const previousStartedAt = record.usageWindow?.startedAt;
    if (record.usageWindow) {
      this.accounting.end(record.usageWindow);
      void this.accounting.capture(record.usageWindow, record.transcriptPath);
    }
    this.owned.update(record.session, record.configDirectory, record.transcriptPath);
    const nextCwd = !record.remote && cwd && isAbsolute(cwd) ? cwd : record.session.cwd;
    const ssh = record.session.ssh ? { ...record.session.ssh,
      remoteCwd: cwd && isAbsolute(cwd) ? cwd : record.session.ssh.remoteCwd } : undefined;
    const registered = this.owned.get(nextCwd, record.configDirectory, id, ssh);
    const now = new Date().toISOString();
    const next: ClaudeCodeSession = registered ? this.registeredSession(registered, nextCwd) : {
      ...record.session, id, cwd: nextCwd, path: `claude-code:${id}`,
      ...(ssh ? { ssh, nativeSessionId: nativeId } : {}),
      title: continuation ? record.session.title : "Claude Code 新会话",
      messageCount: continuation ? record.session.messageCount : 0,
      createdAt: continuation ? record.session.createdAt : now,
      updatedAt: now, tokenUsage: undefined, requestCount: undefined,
    };
    next.activity = record.status === "running" && source !== "continuation" ? "starting" : record.session.activity;
    next.processStatus = record.status === "running" ? "running" : "stopped";
    const path = transcriptPath && isAbsolute(transcriptPath) ? transcriptPath : registered?.path;
    if (continuation) this.owned.replace(record.session, next, record.configDirectory, path);
    else this.owned.register(next, record.configDirectory, source === "resume" ? "native-resume" : "native-session-change", path);
    this.membershipRevision += 1;
    this.records.delete(oldId);
    record.session = next;
    record.transcriptPath = path;
    record.usageWindow = this.accounting.start({ generation: record.generation, sessionId: next.id,
      ...(next.nativeSessionId ? { nativeSessionId: next.nativeSessionId } : {}), configDirectory: record.configDirectory,
      cwd: next.cwd, startedAt: changedAt && Number.isFinite(Date.parse(changedAt)) ? changedAt : source === "continuation" ? previousStartedAt ?? now : now, ...(ssh ? { ssh } : {}) });
    this.records.set(record.session.id, record);
    this.aliases.delete(record.session.id);
    this.continuationAliases.delete(record.session.id);
    this.aliases.set(oldId, record.generation);
    if (continuation) this.continuationAliases.add(oldId);
    while (this.aliases.size > 128) {
      const oldest = this.aliases.keys().next().value!;
      this.aliases.delete(oldest); this.continuationAliases.delete(oldest);
    }
    for (const [owner, selectedId] of this.attachments) if (selectedId === oldId) this.attachments.set(owner, record.session.id);
    if (source !== "continuation") {
      record.confirmedIdle = false; record.backgroundKnown = false; record.background = false;
    }
    if (record.status !== "running" && record.usageWindow) this.accounting.end(record.usageWindow);
    return true;
  }

  private handleHook(record: RuntimeRecord, event: ClaudeCodeHookEvent): void {
    if (!this.current(record) || record.intendedExit) return;
    // A forked/background Claude process may inherit both settings and env.
    // Its hook must never re-key or mark idle the PTY that launched it.
    const expectedPid = record.remote?.remotePid ?? record.pty.pid;
    if (event.host_pid !== expectedPid) {
      if (!record.pidMismatchReported) {
        record.pidMismatchReported = true;
        this.options.log?.(`Claude Code hook 进程归属不匹配；忽略该来源（session=${record.session.id}, generation=${record.generation}, expectedPid=${expectedPid}, hookPid=${event.host_pid}）。`);
      }
      return;
    }
    if (!isClaudeCodeSessionId(event.session_id)) return;
    const nativeId = event.session_id.toLowerCase();
    const id = record.session.ssh ? sshClaudeSessionId(record.session.ssh.hostAlias, nativeId) : nativeId;
    const explicitResume = event.hook_event_name === "SessionStart" && event.source === "resume" && (id !== record.session.id || record.sessionStarted);
    if (event.hook_event_name === "SessionStart" && id !== record.session.id) {
      if (!["clear", "fork", "resume", "compact"].includes(event.source ?? "")) return;
      if (!this.switchNativeSession(record, nativeId, event.source!, event.cwd, event.transcript_path)) return;
    } else if (id !== record.session.id) return;
    else if (event.hook_event_name === "SessionStart" && event.source === "compact") {
      // Even before the next metadata refresh, a compacted conversation must
      // reopen with --resume, never as a new --session-id placeholder.
      this.owned.replace(record.session, record.session, record.configDirectory, event.transcript_path ?? record.transcriptPath);
    }
    if (event.hook_event_name === "SessionStart") {
      record.sessionStarted = true;
      if (explicitResume) this.owned.setContinuationAfter(record.session, record.configDirectory, event.continuation_after ?? new Date().toISOString());
    }

    if (event.transcript_path && isAbsolute(event.transcript_path)) record.transcriptPath = event.transcript_path;
    if (record.usageWindow && event.transcript_path) void this.accounting.capture(record.usageWindow, record.transcriptPath);

    if (event.session_title?.trim()) record.session.title = event.session_title.trim().slice(0, 160);
    if (event.hook_event_name === "UserPromptSubmit") {
      record.unsubmittedInput = false;
      if (record.session.messageCount === 0 && event.prompt?.trim() && !event.prompt.startsWith("/")) {
        record.session.title = event.prompt.trim().replace(/\s+/g, " ").slice(0, 100);
      }
      record.session.messageCount++;
      record.session.updatedAt = new Date().toISOString();
      record.error = undefined;
    }
    switch (event.hook_event_name) {
      case "SessionStart":
        // Startup may still contain login/trust/permission UI. No idle guess.
        break;
      case "UserPromptSubmit": case "PreToolUse": case "PostToolUse":
      case "PostToolUseFailure":
        record.confirmedIdle = false;
        record.session.activity = "running";
        break;
      case "PermissionRequest":
        record.confirmedIdle = false;
        record.session.activity = "waiting";
        break;
      case "Stop": {
        record.backgroundKnown = Array.isArray(event.background_tasks) && Array.isArray(event.session_crons);
        record.background = !record.backgroundKnown || Boolean(event.background_tasks?.length || event.session_crons?.length);
        record.confirmedIdle = false;
        record.session.activity = record.background ? "waiting" : "idle";
        break;
      }
      case "StopFailure":
        record.confirmedIdle = false;
        record.error = event.error_details || event.error || "Claude Code 请求失败。";
        record.session.activity = "waiting"; // quota auto-resume can still wake this CLI
        break;
      case "Notification":
        if (event.notification_type === "idle_prompt") {
          // Notification hooks can arrive after the next keystroke/turn. They
          // only confirm an existing Stop candidate, never a newer running turn.
          if (record.session.activity === "idle" && !record.unsubmittedInput) record.confirmedIdle = true;
        } else if (["permission_prompt", "elicitation_dialog", "elicitation_url_dialog", "agent_needs_input", "quota_auto_resume_stale"].includes(event.notification_type ?? "")) {
          record.confirmedIdle = false;
          record.session.activity = "waiting";
        } else if (event.notification_type === "quota_auto_resume_fired") {
          record.confirmedIdle = false;
          record.session.activity = "running";
        }
        break;
    }
    this.owned.update(record.session, record.configDirectory, record.transcriptPath);
    this.publish(record);
    // Let the synchronous hook response reach the CLI before any idle cleanup.
    setImmediate(() => {
      void this.serialize(() => this.converge(record)).catch((error) => this.options.log?.("Claude Code 空闲进程收敛失败", error));
    });
    void this.refresh(record.session.cwd);
  }

  private publish(record: RuntimeRecord): void {
    if (!this.disposed) this.options.onState(this.snapshot(record));
  }

  private watchDirectory(cwd: string): void {
    if (!this.watchedDirectories.has(cwd)) this.watchedDirectories.set(cwd, undefined);
    // A single bounded watcher, independent of token output volume. History is
    // incrementally cached by ClaudeCodeHistory; this only updates sidebar titles.
    if (!this.refreshTimer) {
      this.refreshTimer = setInterval(() => {
        if (this.refreshing || this.disposed) return;
        this.refreshing = true;
        Promise.all([...this.watchedDirectories.keys()].map((directory) => this.refresh(directory, true)))
          .finally(() => { this.refreshing = false; });
      }, this.options.dependencies?.refreshMs ?? 3_000);
      this.refreshTimer.unref();
    }
    if (this.watchedDirectories.size > 32) this.watchedDirectories.delete(this.watchedDirectories.keys().next().value!);
  }

  private registeredSession(entry: ClaudeCodeOwnedSession, cwd: string): ClaudeCodeSession {
    return {
      id: entry.id, cwd, path: !entry.ssh && entry.hasTranscript ? entry.path! : `claude-code:${entry.id}`, title: entry.title,
      createdAt: entry.createdAt, updatedAt: entry.updatedAt, messageCount: entry.messageCount,
      tokenUsage: entry.tokenUsage, requestCount: entry.requestCount,
      engine: "claude-code", processStatus: "stopped", activity: "closed",
      ...(entry.ssh ? { ssh: { ...entry.ssh }, nativeSessionId: entry.nativeSessionId } : {}),
    };
  }

  private async readSessions(cwd: string, configDirectory?: string): Promise<ClaudeCodeSession[]> {
    const revision = this.membershipRevision;
    const local = await this.readLocalSessions(cwd, configDirectory);
    if (revision !== this.membershipRevision) return this.readSessions(cwd, configDirectory);
    const entries = this.owned.listSsh(cwd);
    const remote = new Map(entries.map((entry) => [entry.id, this.registeredSession(entry, cwd)]));
    for (const record of this.records.values()) {
      if (record.remote && remote.has(record.session.id)) {
        remote.set(record.session.id, { ...record.session, cwd, processStatus: record.status === "running" ? "running" : "stopped" });
      }
    }
    return [...local, ...remote.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  private async readLocalSessions(cwd: string, configDirectory?: string): Promise<ClaudeCodeSession[]> {
    if (!configDirectory && !await this.ensureInstallation()) return [];
    const config = configDirectory ?? this.installation?.configDirectory;
    if (!config) return [];
    const registrations = this.owned.list(cwd, config);
    // No registration means no official history I/O or directory discovery.
    if (!registrations.length) return [];
    const allowed = new Set(registrations.map((entry) => entry.id));
    let history = this.histories.get(config);
    if (!history) {
      history = this.options.dependencies?.history?.(config) ?? new ClaudeCodeHistory(config);
      this.histories.set(config, history);
    }
    const imported = await history.list(cwd, registrations.map(({ id, path }) => ({ id, ...(path ? { path } : {}) })));
    // A concurrent history read cannot restore a registration deleted while
    // its file I/O was pending, nor update a registration that no longer exists.
    for (const entry of registrations) if (!this.owned.get(cwd, config, entry.id)) allowed.delete(entry.id);
    const merged = new Map(registrations.filter((entry) => allowed.has(entry.id)).map((entry) => [entry.id, this.registeredSession(entry, cwd)]));
    for (const session of imported) {
      // History supplies metadata; it can never grant Coil membership.
      if (!allowed.has(session.id)) continue;
      const previous = merged.get(session.id)!;
      const value: ClaudeCodeSession = { ...session, cwd, engine: "claude-code", processStatus: "stopped", activity: "closed",
        title: ["Claude Code", "Claude Code 新会话"].includes(session.title) ? previous.title : session.title,
        createdAt: Date.parse(previous.createdAt) < Date.parse(session.createdAt) ? previous.createdAt : session.createdAt };
      merged.set(session.id, value);
      this.owned.update(value, config);
    }
    const canonical = canonicalWorkspacePath(cwd);
    for (const record of this.records.values()) {
      if (!allowed.has(record.session.id) || canonicalWorkspacePath(record.session.cwd) !== canonical
        || canonicalWorkspacePath(record.configDirectory) !== canonicalWorkspacePath(config)) continue;
      const official = merged.get(record.session.id);
      if (official?.path && !official.path.startsWith("claude-code:")) {
        record.session = { ...official, cwd: record.session.cwd, activity: record.session.activity,
          processStatus: record.status === "running" ? "running" : "stopped" };
        record.transcriptPath = official.path;
      }
      merged.set(record.session.id, { ...record.session, cwd, processStatus: record.status === "running" ? "running" : "stopped" });
    }
    return [...merged.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  private async refresh(cwd: string, periodic = false): Promise<void> {
    try {
      const revision = this.membershipRevision;
      const sessions = await this.readSessions(cwd);
      if (this.disposed || revision !== this.membershipRevision) return;
      // Lifecycle events always publish. Only suppress identical timer ticks,
      // which otherwise re-render all sidebars and wake remote clients every 3 s.
      const snapshot = JSON.stringify(sessions);
      if (periodic && this.watchedDirectories.get(cwd) === snapshot) return;
      this.options.onSessions({ cwd, sessions });
      if (this.watchedDirectories.has(cwd)) this.watchedDirectories.set(cwd, snapshot);
    } catch (error) {
      this.options.log?.("Claude Code 历史刷新失败", error);
    }
  }

  private pruneReplays(): void {
    const exited = [...this.records.values()].filter((record) => record.status === "exited" && record.cleanupComplete);
    for (const record of exited.slice(0, Math.max(0, exited.length - MAX_REPLAYS))) {
      this.records.delete(record.session.id);
      for (const [id, generation] of this.aliases) if (generation === record.generation) { this.aliases.delete(id); this.continuationAliases.delete(id); }
    }
  }
}
