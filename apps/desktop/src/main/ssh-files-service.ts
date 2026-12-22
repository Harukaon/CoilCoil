import { posix } from "node:path";
import type { SshDirectoryListing, SshFileEntry, SshFileKind } from "../shared/ssh-files";
import { ChannelClosedError, helperError, spawnSshFilesHelper, sshFailure, StreamReader, withTimeout, writeAll, type HelperFrame, type SshFilesProcess } from "./ssh-files-stream";

const HANDSHAKE_MS = 35_000;
const REQUEST_MS = 30_000;
/** A quiet panel should not hold an SSH session open forever. */
const IDLE_MS = 3 * 60_000;
const KINDS = new Set<SshFileKind>(["file", "directory", "other"]);

interface Pending {
  resolve(value: Record<string, unknown>): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

/** One long-lived helper per host: browsing reuses an authenticated connection instead of a handshake per click. */
class ServiceChannel {
  private readonly process: SshFilesProcess;
  private readonly pending = new Map<number, Pending>();
  private nextId = 1;
  private idleTimer?: ReturnType<typeof setTimeout>;
  private failure?: string;
  closed = false;
  connected = false;
  readonly ready: Promise<void>;

  constructor(readonly hostAlias: string, private readonly onClosed: (channel: ServiceChannel) => void) {
    this.process = spawnSshFilesHelper(hostAlias, { mode: "service" });
    const reader = new StreamReader(this.process.child.stdout);
    this.ready = withTimeout(this.handshake(reader), HANDSHAKE_MS, "SSH 连接超时，无法读取远程文件。", () => this.dispose());
    this.ready.then(() => this.readLoop(reader), () => this.dispose());
    void this.process.exited.then(() => this.finish());
  }

  private async handshake(reader: StreamReader): Promise<void> {
    const hello = await reader.frame(true);
    if (!hello) {
      await this.process.exited;
      throw sshFailure(this.process.stderr(), "SSH 连接失败，无法读取远程文件。");
    }
    if (hello.type === "error") throw helperError(hello);
    if (hello.type !== "ready") throw new Error("远程文件服务握手无效。");
    this.connected = true;
    this.touch();
  }

  private async readLoop(reader: StreamReader): Promise<void> {
    try {
      for (;;) {
        const frame = await reader.frame();
        if (!frame) break;
        if (frame.type === "error") { this.failure = helperError(frame).message; continue; }
        if (frame.type !== "result" || typeof frame.id !== "number") continue;
        const waiting = this.pending.get(frame.id);
        if (!waiting) continue;
        this.pending.delete(frame.id);
        clearTimeout(waiting.timer);
        if (frame.ok === true && frame.result && typeof frame.result === "object") waiting.resolve(frame.result as Record<string, unknown>);
        else waiting.reject(helperError({ ...frame, message: frame.error } as HelperFrame));
        this.touch();
      }
    } catch (error) {
      this.failure = error instanceof Error ? error.message : String(error);
    }
    this.dispose();
  }

  async request(op: string, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    await this.ready;
    if (this.closed) throw new ChannelClosedError(this.failure ?? "SSH 文件连接已断开。");
    const id = this.nextId++;
    const result = new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error("读取远程目录超时。"));
        // A request that never answers means the connection is wedged; start fresh next time.
        this.dispose();
      }, REQUEST_MS);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
    });
    if (this.idleTimer) clearTimeout(this.idleTimer);
    try {
      await writeAll(this.process.child.stdin, `${JSON.stringify({ ...payload, id, op })}\n`);
    } catch (error) {
      const waiting = this.pending.get(id);
      if (waiting) { this.pending.delete(id); clearTimeout(waiting.timer); }
      void result.catch(() => undefined);
      throw error;
    }
    return result;
  }

  private touch(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (this.closed) return;
    this.idleTimer = setTimeout(() => { if (!this.pending.size) this.dispose(); else this.touch(); }, IDLE_MS);
    this.idleTimer.unref?.();
  }

  private finish(): void {
    if (!this.closed) this.dispose();
    const reason = this.failure ?? (sshFailure(this.process.stderr(), "SSH 文件连接已断开。").message);
    for (const waiting of this.pending.values()) {
      clearTimeout(waiting.timer);
      waiting.reject(new ChannelClosedError(reason));
    }
    this.pending.clear();
  }

  dispose(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.onClosed(this);
    this.process.child.stdin.end();
    this.process.child.kill("SIGTERM");
  }
}

function number(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

function entry(directory: string, value: unknown): SshFileEntry | undefined {
  if (!value || typeof value !== "object") return undefined;
  const item = value as Record<string, unknown>;
  if (typeof item.name !== "string" || !item.name || item.name.includes("/") || !KINDS.has(item.kind as SshFileKind)) return undefined;
  return {
    name: item.name,
    path: posix.join(directory, item.name),
    kind: item.kind as SshFileKind,
    size: number(item.size),
    modifiedAt: number(item.mtime),
    ...(typeof item.mode === "number" ? { mode: item.mode } : {}),
    symlink: item.link === true,
    broken: item.broken === true,
  };
}

export class SshFileService {
  private readonly channels = new Map<string, ServiceChannel>();

  private channel(hostAlias: string): ServiceChannel {
    const current = this.channels.get(hostAlias);
    if (current && !current.closed) return current;
    const created = new ServiceChannel(hostAlias, (closed) => {
      if (this.channels.get(hostAlias) === closed) this.channels.delete(hostAlias);
    });
    this.channels.set(hostAlias, created);
    return created;
  }

  /** A channel that was working and then dropped (sleep, network change) is retried once on a new connection. */
  private async request(hostAlias: string, op: string, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    const channel = this.channel(hostAlias);
    try {
      return await channel.request(op, payload);
    } catch (error) {
      if (!(error instanceof ChannelClosedError) || !channel.connected) throw error;
      return this.channel(hostAlias).request(op, payload);
    }
  }

  async list(hostAlias: string, path: string): Promise<SshDirectoryListing> {
    const result = await this.request(hostAlias, "list", { path });
    if (typeof result.path !== "string" || !posix.isAbsolute(result.path) || !Array.isArray(result.entries)) throw new Error("远程目录响应无效。");
    const directory = result.path;
    const entries = result.entries.map((value) => entry(directory, value)).filter((value): value is SshFileEntry => Boolean(value));
    return { path: directory, entries, total: Math.max(number(result.total), entries.length), truncated: result.truncated === true };
  }

  /** Top-level names that already exist in `directory`. */
  async existing(hostAlias: string, directory: string, names: string[]): Promise<string[]> {
    const result = await this.request(hostAlias, "exists", { path: directory, names });
    if (!Array.isArray(result.existing)) throw new Error("远程目录响应无效。");
    return result.existing.flatMap((value) => value && typeof value === "object" && typeof (value as { name?: unknown }).name === "string"
      ? [(value as { name: string }).name] : []);
  }

  /** Deletes the temp files an interrupted upload left in `directories`; returns how many went. */
  async cleanup(hostAlias: string, token: string, directories: string[]): Promise<number> {
    const result = await this.request(hostAlias, "cleanup", { token, dirs: directories });
    return number(result.removed);
  }

  dispose(): void {
    for (const channel of [...this.channels.values()]) channel.dispose();
    this.channels.clear();
  }
}
