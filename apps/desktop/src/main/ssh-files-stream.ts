import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { isAbsolute } from "node:path";
import type { Writable } from "node:stream";
import { SSH_FILES_HELPER_SOURCE } from "./ssh-files-helper";
import { validateSshHostAlias } from "./ssh-config";

export type SshFilesHelperRequest =
  | { mode: "service" }
  /** `token` names the remote temp files, so a killed upload can be swept up afterwards. */
  | { mode: "upload"; path: string; overwrite: boolean; token: string }
  | { mode: "download"; path: string };

export type HelperFrame = Record<string, unknown> & { type: string };

const PREFIX = Buffer.from("COIL_FILES_V1 ");
const BOOTSTRAP = "import base64,sys;source=base64.b64decode(sys.argv.pop(1));exec(compile(source,'<coil-files>','exec'),{'__name__':'__main__'})";
const STARTUP_LIMIT = 65_536;
const FRAME_LIMIT = 32 * 1024 * 1024;
const quote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;

/**
 * Same OpenSSH invocation as the Claude Code SSH channel (see claude-code-ssh.ts):
 * the user's ssh config, agent and ProxyJump apply; no password prompt can block it.
 * Without a pseudo-terminal the session is transparent, so raw bytes are safe on stdio.
 */
export interface SshFilesProcess {
  child: ChildProcessWithoutNullStreams;
  /** Settles once, on close or on a spawn failure; never rejects. */
  exited: Promise<number | null>;
  stderr(): string;
}

export function spawnSshFilesHelper(hostAlias: string, request: SshFilesHelperRequest): SshFilesProcess {
  const child = spawnSsh(hostAlias, request);
  let spawnError = "";
  const exited = new Promise<number | null>((resolve) => {
    child.once("close", (code) => resolve(code));
    child.once("error", (error) => { spawnError = error.message; resolve(null); });
  });
  let text = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => { text = (text + chunk).slice(-16_384); });
  return { child, exited, stderr: () => (text.trim() || spawnError) };
}

function spawnSsh(hostAlias: string, request: SshFilesHelperRequest): ChildProcessWithoutNullStreams {
  validateSshHostAlias(hostAlias);
  const command = ["python3", "-u", "-c", BOOTSTRAP, Buffer.from(SSH_FILES_HELPER_SOURCE).toString("base64"),
    Buffer.from(JSON.stringify(request)).toString("base64")].map(quote).join(" ");
  const args = ["-T", "-e", "none", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "-o", "ServerAliveInterval=15",
    "-o", "ServerAliveCountMax=3", "-o", "RemoteCommand=none", "--", hostAlias, command];
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^(?:ANTHROPIC_|OPENAI_|CLAUDE_|CLAUDECODE$|CODEX_|COILCOIL_CLAUDE_|ELECTRON_RUN_AS_NODE$)/.test(key)) delete env[key];
  const executable = process.env.COILCOIL_SSH_EXECUTABLE;
  if (executable !== undefined && (!executable.trim() || !isAbsolute(executable))) throw new Error("指定的 SSH 路径必须是绝对路径。");
  const child = spawn(executable ?? "ssh", args, { env, stdio: ["pipe", "pipe", "pipe"] });
  // A closed pipe is reported through the helper's own frames and the exit code.
  child.stdin.on("error", () => undefined);
  return child;
}

/** OpenSSH puts the useful reason ("Permission denied", "Could not resolve") on stderr. */
export function sshFailure(stderr: string, fallback = "SSH 连接已断开。"): Error {
  const detail = stderr.split("\n").map((line) => line.trim()).filter(Boolean).slice(-3).join("\n");
  if (!detail) return new Error(fallback);
  const hint = /python3/.test(detail) && /not found|No such file/.test(detail) ? "\n远端需要安装 Python 3。"
    : /Permission denied|Host key|Could not resolve|Connection refused|timed out/i.test(detail) ? "\n请先确认本机 ssh <主机别名> 可以直接免密连接。" : "";
  return new Error(`${detail}${hint}`);
}

const ERROR_LABELS: Record<string, string> = {
  EACCES: "没有权限",
  EPERM: "没有权限",
  ENOENT: "不存在",
  ENOTDIR: "不是文件夹",
  EISDIR: "同名文件夹已存在",
  EEXIST: "同名项目已存在",
  ENOSPC: "远端磁盘空间不足",
  EDQUOT: "远端磁盘配额不足",
  EROFS: "远端是只读文件系统",
};

export function helperError(frame: HelperFrame): Error {
  const message = typeof frame.message === "string" && frame.message ? frame.message.slice(0, 4096) : "远程文件操作失败。";
  const label = typeof frame.code === "string" ? ERROR_LABELS[frame.code] : undefined;
  return new Error(label ? `${label}（${message}）` : message);
}

/** Sequential reader over a child's stdout: lines for control frames, exact byte counts for file bodies. */
export class StreamReader {
  private pending: Buffer = Buffer.alloc(0);
  private readonly iterator: AsyncIterator<Buffer>;
  private ended = false;

  constructor(stream: NodeJS.ReadableStream) {
    this.iterator = (stream as AsyncIterable<Buffer>)[Symbol.asyncIterator]();
  }

  private async pull(): Promise<boolean> {
    if (this.ended) return false;
    const next = await this.iterator.next();
    if (next.done) { this.ended = true; return false; }
    const chunk = Buffer.isBuffer(next.value) ? next.value : Buffer.from(next.value as string);
    this.pending = this.pending.length ? Buffer.concat([this.pending, chunk]) : chunk;
    return true;
  }

  async line(limit: number): Promise<Buffer | undefined> {
    let scanned = 0;
    for (;;) {
      const index = this.pending.indexOf(10, scanned);
      if (index >= 0) {
        const line = this.pending.subarray(0, index);
        this.pending = this.pending.subarray(index + 1);
        return line;
      }
      scanned = this.pending.length;
      if (scanned > limit) throw new Error("SSH 文件通道的控制帧超过大小限制。");
      if (!(await this.pull())) {
        if (!this.pending.length) return undefined;
        const rest = this.pending;
        this.pending = Buffer.alloc(0);
        return rest;
      }
    }
  }

  /** Hands exactly `size` bytes to `sink`, awaiting it between chunks so disk speed paces the network. */
  async exact(size: number, sink: (chunk: Buffer) => Promise<void>): Promise<void> {
    let remaining = size;
    while (remaining > 0) {
      if (!this.pending.length && !(await this.pull())) throw new Error("SSH 连接在传输中途断开。");
      const take = Math.min(remaining, this.pending.length);
      const part = this.pending.subarray(0, take);
      this.pending = this.pending.subarray(take);
      remaining -= take;
      await sink(part);
    }
  }

  /**
   * The next control frame, or undefined at end of stream. Before the helper's
   * first frame a login shell may print banners; those lines are skipped.
   */
  async frame(startup = false): Promise<HelperFrame | undefined> {
    let skipped = 0;
    for (;;) {
      const line = await this.line(FRAME_LIMIT);
      if (line === undefined) return undefined;
      const index = startup ? line.indexOf(PREFIX) : line.subarray(0, PREFIX.length).equals(PREFIX) ? 0 : -1;
      if (index < 0) {
        if (!startup) throw new Error("SSH 文件通道出现非协议输出。");
        skipped += line.length + 1;
        if (skipped > STARTUP_LIMIT) throw new Error("SSH 启动输出超过大小限制。");
        continue;
      }
      const value: unknown = JSON.parse(line.subarray(index + PREFIX.length).toString("utf8"));
      if (!value || typeof value !== "object" || Array.isArray(value) || typeof (value as { type?: unknown }).type !== "string") {
        throw new Error("SSH 文件通道的控制帧格式无效。");
      }
      return value as HelperFrame;
    }
  }
}

export class ChannelClosedError extends Error {}

/** Writes with backpressure; rejects as soon as the pipe closes instead of waiting for a drain that never comes. */
export async function writeAll(stream: Writable, data: Buffer | string): Promise<void> {
  if (stream.destroyed || !stream.writable) throw new ChannelClosedError("SSH 连接已关闭。");
  if (stream.write(data)) return;
  await new Promise<void>((resolve, reject) => {
    const cleanup = (): void => {
      stream.off("drain", drained);
      stream.off("close", closed);
      stream.off("error", closed);
    };
    const drained = (): void => { cleanup(); resolve(); };
    const closed = (): void => { cleanup(); reject(new ChannelClosedError("SSH 连接已关闭。")); };
    stream.on("drain", drained);
    stream.on("close", closed);
    stream.on("error", closed);
  });
}

export function withTimeout<T>(promise: Promise<T>, ms: number, message: string, onTimeout: () => void): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => { onTimeout(); reject(new Error(message)); }, ms);
      timer.unref?.();
    }),
  ]).finally(() => { if (timer) clearTimeout(timer); });
}
