import { spawn as spawnChild, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import { isAbsolute, posix } from "node:path";
import { MIN_CLAUDE_CODE_VERSION, type ClaudeCodeHookEvent } from "./claude-code-hooks";
import { SSH_CLAUDE_HELPER_SOURCE } from "./claude-code-ssh-helper";
import type { TokenUsage } from "@coilcoil/runtime-protocol";
import { isValidTokenUsage } from "./claude-code-usage";
import type { ClaudeRemoteUsage } from "./usage-claude-accounting";

export interface SshClaudeTarget { hostAlias: string; remoteCwd: string }
export interface SshClaudeInstallation {
  available: boolean;
  reason?: string;
  version?: string;
  executable?: string;
  remoteCwd?: string;
  configDirectory?: string;
}
export interface SshClaudeMetadata {
  id: string;
  cwd: string;
  configDirectory: string;
  path?: string;
  hasTranscript: boolean;
  title: string;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
  tokenUsage?: TokenUsage;
  requestCount?: number;
  /** Proof read by the owned supervisor from exact native continued-in records. */
  continuation?: { from: string; chain: string[] };
  continuationError?: string;
  /** Remote-clock boundary set by an explicit native /resume selection. */
  continuationAfter?: string;
}
export interface SshClaudeExit {
  exitCode: number;
  signal?: number;
  /** False means the SSH channel ended without authoritative remote exit. */
  remoteConfirmed: boolean;
  cleanup?: { verified: boolean; residualPids: number[]; errors: string[] };
  error?: string;
}
export interface StartSshClaudeOptions {
  target: SshClaudeTarget;
  id: string;
  resume: boolean;
  continuationAfter?: string;
  cols?: number;
  rows?: number;
  onHook(event: ClaudeCodeHookEvent): void;
  onMetadata(metadata: SshClaudeMetadata): void;
  /** Accounting-only metadata from requests observed during this owned remote run. */
  onUsage?(usage: ClaudeRemoteUsage): void;
  onDisconnect?(reason: string): void;
}
export interface SshClaudeTransportDependencies {
  /** Dependency injection only; production always invokes the system OpenSSH client. */
  spawn?: (file: string, args: string[], options: { env: NodeJS.ProcessEnv; stdio: ["pipe", "pipe", "pipe"] }) => ChildProcessWithoutNullStreams;
  handshakeMs?: number;
  closeMs?: number;
}
interface RunIdentity { token: string; root: { pid: number; birth: string }; supervisor: { pid: number; birth: string } }
interface Request { mode: "inspect" | "start" | "cleanup"; target: SshClaudeTarget; id?: string; resume?: boolean; continuationAfter?: string; cols?: number; rows?: number; runToken?: string; runIdentity?: RunIdentity }
type Dispose = { dispose(): void };
type RemoteFrame = Record<string, unknown> & { type: string };
const PREFIX = "COIL_SSH_V1 ";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BOOTSTRAP = "import base64,sys;source=base64.b64decode(sys.argv.pop(1));exec(compile(source,'<coil-ssh>','exec'),{'__name__':'__main__','_SOURCE':source})";
const quote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;
const object = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const instant = (value: unknown): value is string => typeof value === "string" && value.length <= 64
  && /^\d{4}-\d{2}-\d{2}T.+(?:Z|[+-]\d{2}:\d{2})$/.test(value) && Number.isFinite(Date.parse(value));

function validateTarget(target: SshClaudeTarget): void {
  if (!target || typeof target.hostAlias !== "string" || !/^[^\s\0-\x1f-][^\s\0-\x1f]*$/.test(target.hostAlias) || target.hostAlias.length > 255) {
    throw new Error("无效的 SSH 主机别名。");
  }
  if (typeof target.remoteCwd !== "string" || !target.remoteCwd.trim() || target.remoteCwd.includes("\0") || target.remoteCwd.length > 32_768) {
    throw new Error("无效的远程工作目录。");
  }
}

function launch(request: Request, dependencies: SshClaudeTransportDependencies): ChildProcessWithoutNullStreams {
  validateTarget(request.target);
  const command = ["python3", "-u", "-c", BOOTSTRAP, Buffer.from(SSH_CLAUDE_HELPER_SOURCE).toString("base64"),
    Buffer.from(JSON.stringify({ ...request, minimumVersion: MIN_CLAUDE_CODE_VERSION })).toString("base64")].map(quote).join(" ");
  const args = ["-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3", "-o", "RemoteCommand=none", "--", request.target.hostAlias, command];
  // SSH_AUTH_SOCK, HOME and user-configured ProxyJump/ProxyCommand remain available.
  // Never propagate the desktop's model account environment to a remote CLI.
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^(?:ANTHROPIC_|OPENAI_|CLAUDE_|CLAUDECODE$|CODEX_|COILCOIL_CLAUDE_|ELECTRON_RUN_AS_NODE$)/.test(key)) delete env[key];
  const executable = process.env.COILCOIL_SSH_EXECUTABLE;
  if (executable !== undefined && (!executable.trim() || !isAbsolute(executable))) throw new Error("指定的 SSH 路径必须是绝对路径。");
  return (dependencies.spawn ?? ((file, argv, options) => spawnChild(file, argv, options)))(executable ?? "ssh", args, { env, stdio: ["pipe", "pipe", "pipe"] });
}

function installation(value: unknown): SshClaudeInstallation {
  if (!object(value) || value.available !== true || typeof value.version !== "string" || typeof value.executable !== "string"
    || typeof value.remoteCwd !== "string" || typeof value.configDirectory !== "string") throw new Error("远程 Claude 检测响应无效。");
  return { available: true, version: value.version, executable: value.executable, remoteCwd: value.remoteCwd, configDirectory: value.configDirectory };
}
function metadata(value: unknown): SshClaudeMetadata {
  if (!object(value) || typeof value.id !== "string" || !UUID.test(value.id) || typeof value.cwd !== "string"
    || typeof value.configDirectory !== "string" || typeof value.title !== "string" || typeof value.hasTranscript !== "boolean"
    || typeof value.createdAt !== "string" || !Number.isFinite(Date.parse(value.createdAt))
    || typeof value.updatedAt !== "string" || !Number.isFinite(Date.parse(value.updatedAt)) || typeof value.messageCount !== "number"
    || !Number.isSafeInteger(value.messageCount) || value.messageCount < 0
    || !isAbsolute(value.cwd) || !isAbsolute(value.configDirectory)
    || (value.hasTranscript && typeof value.path !== "string")
    || (value.path !== undefined && (typeof value.path !== "string" || !value.path.startsWith(`${value.configDirectory}/projects/`)
      || value.path.split("/").at(-1)?.toLowerCase() !== `${value.id.toLowerCase()}.jsonl`
      || value.path.slice(`${value.configDirectory}/projects/`.length).split("/").length !== 2 || value.path.includes("/../")))) {
    throw new Error("远程 Claude 会话元数据无效。");
  }
  if (value.tokenUsage !== undefined) {
    if (!isValidTokenUsage(value.tokenUsage)) {
      throw new Error("远程 Claude Token 用量无效。");
    }
  }
  if (value.requestCount !== undefined && (typeof value.requestCount !== "number" || !Number.isSafeInteger(value.requestCount) || value.requestCount < 0)) {
    throw new Error("远程 Claude 请求次数无效。");
  }
  if (value.continuation !== undefined) {
    const proof = value.continuation;
    if (!object(proof) || typeof proof.from !== "string" || !UUID.test(proof.from) || !Array.isArray(proof.chain)
      || proof.chain.length < 2 || proof.chain.length > 17 || proof.chain.some((id) => typeof id !== "string" || !UUID.test(id))
      || new Set(proof.chain.map((id) => String(id).toLowerCase())).size !== proof.chain.length
      || String(proof.chain[0]).toLowerCase() !== proof.from.toLowerCase() || String(proof.chain.at(-1)).toLowerCase() !== value.id.toLowerCase()) throw new Error("远程 Claude 续接证明无效。");
  }
  if (value.continuationError !== undefined && (typeof value.continuationError !== "string" || value.continuationError.length > 4096)) throw new Error("远程 Claude 续接状态无效。");
  if (value.continuationAfter !== undefined && !instant(value.continuationAfter)) throw new Error("远程 Claude 恢复选择时间无效。");
  return value as unknown as SshClaudeMetadata;
}

class Channel {
  readonly child: ChildProcessWithoutNullStreams;
  private buffer = "";
  private stderr = "";
  private startupBytes = 0;
  private connected = false;
  private finished = false;
  private handshakeTimer: ReturnType<typeof setTimeout>;
  private readyResolve!: (value: RemoteFrame) => void;
  private readyReject!: (error: Error) => void;
  readonly ready: Promise<RemoteFrame>;
  private finishResolve!: () => void;
  readonly ended: Promise<void>;
  error?: string;
  onFrame?: (frame: RemoteFrame) => void;
  onEnd?: (code: number | null, signal: NodeJS.Signals | null) => void;

  constructor(request: Request, dependencies: SshClaudeTransportDependencies) {
    this.ready = new Promise((resolve, reject) => { this.readyResolve = resolve; this.readyReject = reject; });
    this.ended = new Promise((resolve) => { this.finishResolve = resolve; });
    this.child = launch(request, dependencies);
    this.handshakeTimer = setTimeout(() => this.fail(new Error("SSH 连接或远程 Claude 初始化超时。")), dependencies.handshakeMs ?? 35_000);
    this.handshakeTimer.unref();
    this.child.stdout.setEncoding("utf8");
    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (chunk: string) => { this.stderr = (this.stderr + chunk).slice(-16_384); });
    this.child.stdout.on("data", (chunk: string) => {
      try {
        this.buffer += chunk;
        if (this.buffer.length > 2_097_152) throw new Error("SSH 控制帧超过大小限制。");
        let newline: number;
        while ((newline = this.buffer.indexOf("\n")) >= 0) {
          const line = this.buffer.slice(0, newline); this.buffer = this.buffer.slice(newline + 1);
          if (!line.startsWith(PREFIX)) {
            if (this.connected) throw new Error("SSH 控制通道出现非协议输出。");
            this.startupBytes += line.length;
            if (this.startupBytes > 65_536) throw new Error("SSH 启动输出超过大小限制。");
            continue;
          }
          const value: unknown = JSON.parse(line.slice(PREFIX.length));
          if (!object(value) || typeof value.type !== "string") throw new Error("SSH 控制帧格式无效。");
          const frame = value as RemoteFrame;
          if (frame.type === "error") {
            this.error = typeof frame.message === "string" ? frame.message.slice(0, 4096) : "远程 Claude 运行失败。";
            if (!this.connected) this.readyReject(new Error(this.error));
          } else if (frame.type === "ready" || frame.type === "inspection" || frame.type === "cleanup") {
            if (this.connected) throw new Error("SSH 握手重复。");
            this.connected = true; clearTimeout(this.handshakeTimer);
          }
          this.onFrame?.(frame);
          if (frame.type === "ready" || frame.type === "inspection" || frame.type === "cleanup") this.readyResolve(frame);
        }
      } catch (error) { this.fail(error instanceof Error ? error : new Error(String(error))); }
    });
    this.child.stdin.on("error", (error: Error) => { this.error ??= error.message; });
    this.child.once("error", (error) => { this.fail(error); this.finish(null, null); });
    this.child.once("close", (code, signal) => this.finish(code, signal));
  }

  private finish(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.finished) return;
    this.finished = true; clearTimeout(this.handshakeTimer);
    if (!this.connected) {
      const detail = this.error ?? this.stderr.trim() ?? "";
      this.error = detail || `SSH 已退出（${signal ?? code ?? "unknown"}）。`;
      this.readyReject(new Error(`${this.error}\n请先确认本机 ssh ${"<主机别名>"} 可直接连接，且远端已安装 Python 3 和 Claude Code。`));
    }
    if (this.connected && code !== 0) this.error ??= this.stderr.trim() || undefined;
    this.onEnd?.(code, signal); this.finishResolve();
  }
  fail(error: Error): void {
    this.error = error.message; this.readyReject(error); clearTimeout(this.handshakeTimer);
    this.child.stdin.end();
    this.child.kill("SIGTERM");
  }
  send(frame: Record<string, unknown>): void {
    if (this.finished || !this.child.stdin.writable) throw new Error("SSH 连接已关闭。");
    const data = JSON.stringify(frame) + "\n";
    if (Buffer.byteLength(data) + this.child.stdin.writableLength > 2_097_152) throw new Error("SSH 输入队列超过大小限制。");
    this.child.stdin.write(data);
  }
}

/** The SSH process is local; remotePid is the actual Claude identity for lifecycle events. */
export class SshClaudePty {
  readonly pid: number;
  remotePid = 0;
  connected = true;
  installation!: SshClaudeInstallation;
  metadata!: SshClaudeMetadata;
  private readyMetadata!: SshClaudeMetadata;
  /** Immutable handshake identity, even when metadata frames arrive in the same read. */
  get initialMetadata(): SshClaudeMetadata { return this.readyMetadata; }
  private readonly decoder = new StringDecoder("utf8");
  private readonly dataListeners = new Set<(data: string) => void>();
  private readonly exitListeners = new Set<(event: SshClaudeExit) => void>();
  private pendingData: string[] = [];
  private pendingBytes = 0;
  private remoteExit?: SshClaudeExit;
  private exit?: SshClaudeExit;
  private heartbeat?: ReturnType<typeof setInterval>;
  private closing?: Promise<void>;
  private runIdentity?: RunIdentity;
  private remoteAttachmentRoot?: string;
  /** Private remote system tmp directory, supplied by this owned supervisor. */
  get attachmentRoot(): string | undefined { return this.remoteAttachmentRoot; }
  private readonly attachmentRequests = new Map<string, { phase: string; resolve(value: RemoteFrame): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }>();
  private attachmentQueue: Promise<unknown> = Promise.resolve();
  get error(): string | undefined { return this.exit?.remoteConfirmed ? this.exit.error : this.exit?.error ?? this.channel.error; }

  constructor(private readonly channel: Channel, private readonly options: StartSshClaudeOptions, private readonly dependencies: SshClaudeTransportDependencies) {
    this.pid = channel.child.pid ?? 0;
    channel.onFrame = (frame) => {
      switch (frame.type) {
        case "ready":
          if (!Number.isSafeInteger(frame.remotePid) || (frame.remotePid as number) < 1) throw new Error("远程 Claude PID 无效。");
          if (!object(frame.runIdentity) || typeof frame.runIdentity.token !== "string" || !/^[0-9a-f]{48}$/.test(frame.runIdentity.token)
            || !object(frame.runIdentity.root) || frame.runIdentity.root.pid !== frame.remotePid || typeof frame.runIdentity.root.birth !== "string"
            || !object(frame.runIdentity.supervisor) || !Number.isSafeInteger(frame.runIdentity.supervisor.pid) || typeof frame.runIdentity.supervisor.birth !== "string") throw new Error("远程进程归属确认无效。");
          this.runIdentity = frame.runIdentity as unknown as RunIdentity;
          if (typeof frame.attachmentRoot !== "string" || !posix.isAbsolute(frame.attachmentRoot)
            || posix.normalize(frame.attachmentRoot) !== frame.attachmentRoot || /[\x00-\x1f\x7f]/.test(frame.attachmentRoot)
            || !new RegExp(`^coilcoil-claude-attachments-[0-9]+-${this.runIdentity.token.slice(0, 12)}-[A-Za-z0-9_-]+$`).test(posix.basename(frame.attachmentRoot))) throw new Error("远程附件临时目录无效。");
          this.remoteAttachmentRoot = frame.attachmentRoot;
          this.remotePid = frame.remotePid as number; this.installation = installation(frame.installation); this.metadata = metadata(frame.metadata);
          this.readyMetadata = this.metadata;
          break;
        case "data": {
          if (typeof frame.data !== "string" || frame.data.length > 131_072) throw new Error("SSH 终端数据帧无效。");
          this.deliverData(this.decoder.write(Buffer.from(frame.data, "base64")));
          break;
        }
        case "hook": {
          const event = frame.event;
          if (!object(event) || event.host_pid !== this.remotePid || typeof event.session_id !== "string" || !UUID.test(event.session_id)
            || typeof event.hook_event_name !== "string" || (event.continuation_after !== undefined && !instant(event.continuation_after))) throw new Error("SSH hook 进程身份无效。");
          options.onHook(event as unknown as ClaudeCodeHookEvent);
          break;
        }
        case "metadata": this.metadata = metadata(frame.metadata); options.onMetadata(this.metadata); break;
        case "attachment": {
          if (typeof frame.id !== "string" || typeof frame.phase !== "string" || typeof frame.ok !== "boolean") throw new Error("SSH 附件响应无效。");
          const waiting = this.attachmentRequests.get(frame.id);
          if (!waiting) break;
          this.attachmentRequests.delete(frame.id); clearTimeout(waiting.timer);
          if (frame.ok !== true || frame.phase !== waiting.phase) waiting.reject(new Error(typeof frame.error === "string" ? frame.error.slice(0, 4096) : "SSH 附件传输失败。"));
          else waiting.resolve(frame);
          break;
        }
        case "usage": {
          const usage = frame.usage;
          if (!object(usage) || typeof usage.sessionId !== "string" || !UUID.test(usage.sessionId)
            || typeof usage.messageId !== "string" || !usage.messageId || usage.messageId.length > 512
            || typeof usage.timestamp !== "string" || !Number.isFinite(Date.parse(usage.timestamp))
            || typeof usage.model !== "string" || usage.model.length > 512
            || typeof usage.project !== "string" || !isAbsolute(usage.project)
            || typeof usage.complete !== "boolean" || !isValidTokenUsage(usage.usage)
            || (usage.provider !== undefined && (typeof usage.provider !== "string" || usage.provider.length > 512))
            || (usage.subagent !== undefined && typeof usage.subagent !== "boolean")) throw new Error("SSH 用量元数据无效。");
          options.onUsage?.(usage as unknown as ClaudeRemoteUsage);
          break;
        }
        case "exit": {
          const cleanup = frame.cleanup;
          if (!Number.isInteger(frame.exitCode) || !object(cleanup) || typeof cleanup.verified !== "boolean"
            || !Array.isArray(cleanup.residualPids) || !Array.isArray(cleanup.errors)) throw new Error("SSH 退出确认无效。");
          if (frame.rootExited !== true) { this.channel.error = "远程 Claude 根进程仍在运行，清理尚未完成。"; break; }
          const code = frame.exitCode as number;
          this.remoteExit = { exitCode: code < 0 ? 128 - code : code, ...(code < 0 ? { signal: -code } : {}), remoteConfirmed: true,
            cleanup: cleanup as unknown as SshClaudeExit["cleanup"], ...(!cleanup.verified ? { error: "远程 Claude 进程树清理未完成。" } : {}) };
          break;
        }
        case "error": break;
        default: throw new Error("未知的 SSH 控制帧。");
      }
    };
    channel.onEnd = (code) => {
      this.connected = false;
      for (const request of this.attachmentRequests.values()) { clearTimeout(request.timer); request.reject(new Error("SSH 已断开，附件未完成传输。")); }
      this.attachmentRequests.clear();
      if (this.heartbeat) clearInterval(this.heartbeat);
      this.deliverData(this.decoder.end());
      this.exit = this.remoteExit ?? { exitCode: code ?? 255, remoteConfirmed: false,
        error: channel.error || "SSH 连接已断开；远端 supervisor 将在连接租约到期后清理该进程。" };
      if (this.exit.remoteConfirmed) for (const listener of this.exitListeners) listener(this.exit);
      else options.onDisconnect?.(this.exit.error!);
    };
  }
  async initialize(): Promise<void> {
    const ready = await this.channel.ready;
    if (ready.type !== "ready" || !this.remotePid) throw new Error("SSH 未返回终端启动确认。");
    this.heartbeat = setInterval(() => {
      try { this.channel.send({ type: "heartbeat" }); }
      catch (error) { this.channel.fail(error instanceof Error ? error : new Error(String(error))); }
    }, 10_000);
    this.heartbeat.unref();
  }
  private deliverData(data: string): void {
    if (!data) return;
    if (this.dataListeners.size) for (const listener of this.dataListeners) listener(data);
    else {
      this.pendingData.push(data); this.pendingBytes += Buffer.byteLength(data);
      if (this.pendingBytes > 1_048_576) throw new Error("SSH 终端连接前输出超过大小限制。");
    }
  }
  onData(listener: (data: string) => void): Dispose {
    this.dataListeners.add(listener);
    const pending = this.pendingData; this.pendingData = []; this.pendingBytes = 0;
    for (const data of pending) listener(data);
    return { dispose: () => this.dataListeners.delete(listener) };
  }
  onExit(listener: (event: SshClaudeExit) => void): Dispose {
    this.exitListeners.add(listener);
    if (this.exit?.remoteConfirmed) queueMicrotask(() => { if (this.exitListeners.has(listener) && this.exit?.remoteConfirmed) listener(this.exit); });
    return { dispose: () => this.exitListeners.delete(listener) };
  }
  write(data: string): void { this.channel.send({ type: "input", data: Buffer.from(data).toString("base64") }); }
  /** Small acknowledged frames share the authenticated, already-open SSH channel. */
  uploadAttachment(name: string, size: number, chunks: AsyncIterable<Buffer>): Promise<string> {
    const sessionId = this.metadata.id;
    const operation = this.attachmentQueue.then(async () => {
      if (!this.connected || this.closing || this.metadata.id !== sessionId) throw new Error("SSH 会话已变化，请重新添加附件。");
      if (!Number.isSafeInteger(size) || size < 0 || size > 20 * 1024 * 1024 || !name || Buffer.byteLength(name) > 180 || /[\x00-\x1f\x7f/\\]/.test(name)) throw new Error("SSH 附件名称或大小无效。");
      const id = randomUUID(), digest = createHash("sha256"); let bytes = 0;
      try {
        await this.attachmentRequest(id, "begin", sessionId, { name, size });
        for await (const chunk of chunks) {
          if (this.metadata.id !== sessionId || !this.connected) throw new Error("SSH 会话已变化，附件未插入。");
          if (!Buffer.isBuffer(chunk) || chunk.length > 48 * 1024 || bytes + chunk.length > size) throw new Error("附件在传输时发生变化。");
          await this.attachmentRequest(id, "chunk", sessionId, { offset: bytes, data: chunk.toString("base64") });
          digest.update(chunk); bytes += chunk.length;
        }
        if (bytes !== size) throw new Error("附件在传输时发生变化。");
        const result = await this.attachmentRequest(id, "end", sessionId, { sha256: digest.digest("hex") });
        if (typeof result.path !== "string" || !result.path.startsWith("/") || /[\x00-\x1f\x7f]/.test(result.path)
          || !this.remoteAttachmentRoot || posix.dirname(result.path) !== this.remoteAttachmentRoot
          || !posix.basename(result.path).startsWith(`${id}-`)) throw new Error("远端未确认有效的附件路径。");
        return result.path;
      } catch (error) {
        try { this.channel.send({ type: "attachment", phase: "cancel", id, sessionId }); } catch { /* disconnected */ }
        throw error;
      }
    });
    this.attachmentQueue = operation.catch(() => undefined);
    return operation;
  }
  private attachmentRequest(id: string, phase: string, sessionId: string, data: Record<string, unknown>): Promise<RemoteFrame> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.attachmentRequests.delete(id); reject(new Error("SSH 附件传输确认超时。")); }, 15_000);
      timer.unref();
      this.attachmentRequests.set(id, { phase, resolve, reject, timer });
      try { this.channel.send({ type: "attachment", id, phase, sessionId, ...data }); }
      catch (error) { clearTimeout(timer); this.attachmentRequests.delete(id); reject(error); }
    });
  }
  resize(cols: number, rows: number): void {
    if (!Number.isFinite(cols) || !Number.isFinite(rows)) throw new Error("无效的远程终端尺寸。");
    this.channel.send({ type: "resize", cols: Math.min(1000, Math.max(20, Math.floor(cols))), rows: Math.min(500, Math.max(4, Math.floor(rows))) });
  }
  kill(): void { void this.close().catch(() => undefined); }
  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closing = this.closeOwnedProcess().catch((error) => { this.closing = undefined; throw error; });
    return this.closing;
  }
  private async closeOwnedProcess(): Promise<void> {
    if (!this.exit) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        this.channel.send({ type: "close" });
        await Promise.race([this.channel.ended, new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => { this.channel.fail(new Error("远程进程退出确认超时。")); reject(new Error("远程进程退出确认超时。")); }, this.dependencies.closeMs ?? 7_000);
        })]);
      } catch (error) {
        this.channel.fail(error instanceof Error ? error : new Error(String(error)));
        await this.channel.ended;
      } finally { if (timer) clearTimeout(timer); }
    }
    if (this.exit?.remoteConfirmed && this.exit.cleanup?.verified === true) return;
    if (!this.runIdentity) throw new Error("缺少远程进程归属，无法确认退出。");
    const recovery = new Channel({ mode: "cleanup", target: this.options.target, runIdentity: this.runIdentity }, this.dependencies);
    try {
      const frame = await recovery.ready;
      await recovery.ended;
      if (recovery.error) throw new Error(recovery.error);
      if (frame.type !== "cleanup" || !Number.isInteger(frame.exitCode) || !object(frame.cleanup) || frame.cleanup.verified !== true
        || !Array.isArray(frame.cleanup.residualPids) || frame.cleanup.residualPids.length || !Array.isArray(frame.cleanup.errors)) throw new Error("远程进程清理未获确认。");
      const wasConfirmed = this.exit?.remoteConfirmed;
      const code = frame.exitCode as number;
      this.exit = { exitCode: code < 0 ? 128 - code : code, ...(code < 0 ? { signal: -code } : {}), remoteConfirmed: true, cleanup: frame.cleanup as unknown as SshClaudeExit["cleanup"] };
      if (!wasConfirmed) for (const listener of this.exitListeners) listener(this.exit);
    } catch (error) {
      recovery.child.stdin.end(); recovery.child.kill("SIGTERM");
      throw error;
    }
  }
}

export async function inspectSshClaudeCode(target: SshClaudeTarget, dependencies: SshClaudeTransportDependencies = {}): Promise<SshClaudeInstallation> {
  let channel: Channel | undefined;
  try {
    channel = new Channel({ mode: "inspect", target }, dependencies);
    const frame = await channel.ready;
    if (frame.type !== "inspection") throw new Error("SSH 检测响应无效。");
    const result = installation(frame.installation);
    await channel.ended;
    if (channel.error) throw new Error(channel.error);
    return result;
  } catch (error) {
    channel?.child.stdin.end(); channel?.child.kill("SIGTERM");
    return { available: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

export async function startSshClaudeCode(options: StartSshClaudeOptions, dependencies: SshClaudeTransportDependencies = {}): Promise<SshClaudePty> {
  validateTarget(options.target);
  if (!UUID.test(options.id)) throw new Error("无效的远程 Claude 会话 ID。");
  if (options.continuationAfter !== undefined && !instant(options.continuationAfter)) throw new Error("无效的远程 Claude 恢复选择时间。");
  const channel = new Channel({ mode: "start", target: options.target, id: options.id, resume: options.resume, continuationAfter: options.continuationAfter, cols: options.cols, rows: options.rows, runToken: randomBytes(24).toString("hex") }, dependencies);
  const pty = new SshClaudePty(channel, options, dependencies);
  try { await pty.initialize(); return pty; }
  catch (error) { channel.child.stdin.end(); channel.child.kill("SIGTERM"); throw error; }
}
