import { randomUUID } from "node:crypto";
import { appendFileSync, createReadStream, mkdirSync } from "node:fs";
import { open, readdir, type FileHandle } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import type { ClaudeCodeSshTarget } from "../shared/claude-code";
import type { UsageRequest } from "../shared/usage-statistics";
import { claudeCodeProjectDirectory } from "./claude-code-history";
import { consumeLines, fingerprint } from "./usage-log-lines";
import { initialUsageParserState, parseUsageRecord, usageLocalDate, type IndexedUsageRequest, type UsageParserState } from "./usage-statistics-parser";
import { canonicalWorkspacePath } from "./workspace-path";

export interface ClaudeUsageRunWindow {
  version: 1;
  windowId: string;
  generation: string;
  sessionId: string;
  nativeSessionId?: string;
  configDirectory: string;
  cwd: string;
  startedAt: string;
  /** Latest verified observation; an unclosed window never owns all future history after a crash. */
  observedThrough: string;
  endedAt?: string;
  ssh?: ClaudeCodeSshTarget;
}
export type ClaudeAccountedRequest = IndexedUsageRequest & { origin: "coil"; scope?: "coil"; runWindowId: string };
export interface ClaudeRemoteUsage {
  sessionId: string;
  messageId: string;
  timestamp: string;
  model: string;
  provider?: string;
  project: string;
  usage: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
  complete: boolean;
  subagent?: boolean;
}

export async function readClaudeUsageRunWindows(dataDir: string): Promise<ClaudeUsageRunWindow[]> {
  const windows = new Map<string, ClaudeUsageRunWindow>();
  const accept = (line: Buffer): void => {
    try {
      const value = JSON.parse(line.toString("utf8")) as ClaudeUsageRunWindow;
      if (value.version === 1 && typeof value.windowId === "string" && typeof value.sessionId === "string"
        && typeof value.generation === "string" && typeof value.cwd === "string" && isAbsolute(value.cwd)
        && typeof value.configDirectory === "string" && isAbsolute(value.configDirectory)
        && typeof value.startedAt === "string" && typeof value.observedThrough === "string"
        && Number.isFinite(Date.parse(value.startedAt)) && Number.isFinite(Date.parse(value.observedThrough))
        && Date.parse(value.observedThrough) >= Date.parse(value.startedAt)
        && (value.endedAt === undefined || typeof value.endedAt === "string" && Number.isFinite(Date.parse(value.endedAt))
          && Date.parse(value.endedAt) >= Date.parse(value.startedAt))) windows.set(value.windowId, value);
    } catch { /* An interrupted final append does not erase earlier windows. */ }
  };
  let pending = Buffer.alloc(0), dropping = false;
  try {
    for await (const chunk of createReadStream(join(dataDir, "usage-claude-runs.jsonl")) as AsyncIterable<Buffer>) {
      let offset = 0;
      while (offset < chunk.length) {
        const newline = chunk.indexOf(10, offset), end = newline < 0 ? chunk.length : newline;
        if (!dropping) {
          const part = chunk.subarray(offset, end);
          if (pending.length + part.length > 256 * 1024) { pending = Buffer.alloc(0); dropping = true; }
          else pending = pending.length ? Buffer.concat([pending, part]) : Buffer.from(part);
        }
        if (newline < 0) break;
        if (!dropping) accept(pending);
        pending = Buffer.alloc(0); dropping = false; offset = newline + 1;
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return [...windows.values()];
}

type UsageIdentity = Pick<UsageRequest, "sessionId" | "timestamp" | "filePath">;

export function claudeUsageRunMatches(window: ClaudeUsageRunWindow, record: UsageIdentity): boolean {
  return matchesRun(window, record, canonicalWorkspacePath);
}

function matchesRun(window: ClaudeUsageRunWindow, record: UsageIdentity, canonical: (path: string) => string): boolean {
  if (window.ssh) return false; // Remote ownership is asserted by its live supervisor, never a local path guess.
  const at = Date.parse(record.timestamp), start = Date.parse(window.startedAt), end = Date.parse(window.endedAt ?? window.observedThrough);
  if (![at, start, end].every(Number.isFinite) || end < start || at < start || at > end) return false;
  const projectRoot = `${canonical(resolve(window.configDirectory, "projects"))}/`;
  if (!canonical(resolve(record.filePath)).startsWith(projectRoot)) return false;
  const id = window.nativeSessionId ?? window.sessionId;
  return record.sessionId === id || record.filePath.replaceAll("\\", "/").includes(`/${id}/subagents/`);
}

interface TranscriptCache {
  reconciledWindow?: string;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  ino: number;
  dev: number;
  head: string;
  edge: string;
  offset: number;
  dropping: boolean;
  state: UsageParserState;
  records: Map<string, IndexedUsageRequest>;
}

/** Durable, content-free accounting survives history deletion and Coil membership changes. */
export class ClaudeCodeUsageAccounting {
  private readonly lastWindowWrite = new Map<string, number>();
  private readonly saved = new Map<string, string>();
  private queue: Promise<void> = Promise.resolve();
  private readonly cache = new Map<string, TranscriptCache>();
  constructor(private readonly dataDir: string, private readonly log?: (message: string, error?: unknown) => void) {}

  start(details: Omit<ClaudeUsageRunWindow, "version" | "windowId" | "observedThrough" | "endedAt">): ClaudeUsageRunWindow {
    const window: ClaudeUsageRunWindow = { ...details, version: 1, windowId: randomUUID(), observedThrough: details.startedAt };
    this.lastWindowWrite.set(window.windowId, Date.parse(window.startedAt));
    this.append("usage-claude-runs.jsonl", window);
    return window;
  }

  end(window: ClaudeUsageRunWindow, endedAt = new Date().toISOString()): void {
    if (window.endedAt) return;
    window.endedAt = endedAt; window.observedThrough = endedAt;
    this.lastWindowWrite.delete(window.windowId);
    this.append("usage-claude-runs.jsonl", window);
  }

  capture(window: ClaudeUsageRunWindow, transcriptPath?: string): Promise<void> {
    if (window.ssh) return this.queue;
    const pending = this.queue.then(async () => {
      if (!window.endedAt) {
        const now = Date.now();
        window.observedThrough = new Date(now).toISOString();
        if (now - (this.lastWindowWrite.get(window.windowId) ?? 0) >= 5_000) {
          this.append("usage-claude-runs.jsonl", window); this.lastWindowWrite.set(window.windowId, now);
        }
      }
      const id = window.nativeSessionId ?? window.sessionId;
      const path = transcriptPath && isAbsolute(transcriptPath) ? transcriptPath : join(claudeCodeProjectDirectory(window.configDirectory, window.cwd), `${id}.jsonl`);
      const files = [path];
      const children = async (directory: string, depth = 0): Promise<void> => {
        if (depth > 4) return;
        let entries;
        try { entries = await readdir(directory, { withFileTypes: true }); }
        catch (error) { if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return; throw error; }
        for (const entry of entries) {
          if (entry.isSymbolicLink()) continue;
          const child = join(directory, entry.name);
          if (entry.isDirectory()) await children(child, depth + 1);
          else if (entry.isFile() && entry.name.endsWith(".jsonl")) files.push(child);
        }
      };
      if (path.endsWith(".jsonl")) await children(join(path.slice(0, -6), "subagents"));
      // A transcript can contain thousands of records with the same two paths.
      // Limit reuse to this capture so a symlink change is seen next time.
      const paths = new Map<string, string>();
      const canonical = (path: string) => {
        const known = paths.get(path);
        if (known !== undefined) return known;
        const value = canonicalWorkspacePath(path);
        paths.set(path, value);
        return value;
      };
      const finalWindow = window.endedAt ? window.windowId : undefined;
      for (const file of files) {
        // Resolve before reading. After rotation, realpath may no longer
        // resolve a /var alias to the same /private/var project directory.
        const resolved = canonical(resolve(file));
        for (const record of await this.readMetadata(file, resolved, finalWindow)) {
          if (matchesRun(window, record, canonical)) this.persist({ ...record, origin: "coil", runWindowId: window.windowId });
        }
      }
    }).catch((error) => { this.log?.("Claude Code 用量记账失败", error); });
    this.queue = pending;
    return pending;
  }

  ingestRemote(window: ClaudeUsageRunWindow, value: ClaudeRemoteUsage): void {
    if (!window.ssh || value.sessionId !== (window.nativeSessionId ?? window.sessionId)) return;
    const records = new Map<string, IndexedUsageRequest>();
    const state = initialUsageParserState(`ssh://${window.ssh.hostAlias}/${value.sessionId}.jsonl`, "claude-code");
    state.sessionId = value.sessionId; state.project = value.project; state.subagent = value.subagent === true;
    parseUsageRecord({ type: "assistant", sessionId: value.sessionId, timestamp: value.timestamp,
      message: { id: value.messageId, model: value.model, provider: value.provider ?? "Claude Code · 会话日志",
        stop_reason: value.complete ? "end_turn" : null, usage: { input_tokens: value.usage.input, output_tokens: value.usage.output,
          cache_read_input_tokens: value.usage.cacheRead, cache_creation_input_tokens: value.usage.cacheWrite } } }, state,
    `ssh://${window.ssh.hostAlias}/${value.sessionId}.jsonl`, records);
    for (const row of records.values()) {
      // Hosts can produce the same native UUID. Scope only the remote identity.
      row.sessionId = window.sessionId;
      row.dedupKey = `ssh:${window.ssh.hostAlias}:${row.dedupKey}`;
      row.id = `ssh:${window.ssh.hostAlias}:${row.id}`;
      row.date = usageLocalDate(row.timestamp);
      this.persist({ ...row, origin: "coil", runWindowId: window.windowId });
    }
  }

  flush(): Promise<void> { return this.queue; }

  private persist(record: ClaudeAccountedRequest): void {
    const signature = JSON.stringify([record.inputTokens, record.outputTokens, record.cacheReadTokens, record.cacheWriteTokens, record.complete]);
    if (this.saved.get(record.dedupKey) === signature) return;
    if (this.append("usage-claude-requests.jsonl", record)) this.saved.set(record.dedupKey, signature);
  }

  private append(file: string, value: unknown): boolean {
    try {
      mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
      appendFileSync(join(this.dataDir, file), `${JSON.stringify(value)}\n`, { mode: 0o600 });
      return true;
    } catch (error) {
      this.log?.("无法保存 Claude Code 用量账本", error);
      return false;
    }
  }

  private async readMetadata(path: string, resolved: string, finalWindow?: string): Promise<Iterable<IndexedUsageRequest>> {
    // Pin the inode for stat, both fingerprints and parsing. A rename or
    // unlink mid-read must not discard completed records or mix files.
    let file;
    try { file = await open(resolved, "r"); } catch (error) {
      this.cache.delete(path);
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    try { return await this.readTranscript(file, path, finalWindow); }
    finally { await file.close(); }
  }

  private async readTranscript(file: FileHandle, path: string, finalWindow?: string): Promise<Iterable<IndexedUsageRequest>> {
    const info = await file.stat();
    const cached = this.cache.get(path);
    // An in-place edit to the middle may preserve both fingerprints.
    // Reconcile once on exit, including when the last live read saw the same size.
    const sameFile = cached && cached.ino === info.ino && cached.dev === info.dev
      && (!finalWindow || cached.reconciledWindow === finalWindow);
    if (sameFile && cached.size === info.size && cached.mtimeMs === info.mtimeMs && cached.ctimeMs === info.ctimeMs) {
      return cached.records.values();
    }

    // Same append checks as the usage index. A replaced or compacted transcript
    // must start with fresh parser state, even if its new size is larger.
    const append = sameFile && info.size > cached.size
      && cached.head === await fingerprint(file, 0, Math.min(128, cached.size))
      && cached.edge === await fingerprint(file, Math.max(0, cached.size - 128), Math.min(128, cached.size));
    const state = append ? cached.state : initialUsageParserState(path, "claude-code");
    const records = append ? cached.records : new Map<string, IndexedUsageRequest>();
    // Capture runs on a serialized queue. Invalidate first so a read error
    // cannot leave partially parsed records attached to the old offset.
    this.cache.delete(path);
    const tail = await consumeLines(path, append ? cached.offset : 0, info.size - 1, Buffer.alloc(0),
      append ? cached.dropping : false, (line) => {
        try { parseUsageRecord(JSON.parse(line.toString("utf8")), state, path, records); }
        catch { /* Skip malformed metadata. */ }
      }, () => { /* Ignore an oversized record until its newline. */ }, undefined, file);
    // Keep only an offset, never a fragment of a prompt. A partial line is
    // reread when it grows and becomes eligible only after its newline.
    const length = Math.min(128, info.size);
    this.cache.set(path, {
      size: info.size, mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs, ino: info.ino, dev: info.dev,
      head: await fingerprint(file, 0, length), edge: await fingerprint(file, info.size - length, length),
      reconciledWindow: finalWindow,
      offset: info.size - tail.pending.length, dropping: tail.dropping, state, records,
    });
    return records.values();
  }
}
