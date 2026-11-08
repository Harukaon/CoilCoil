import { randomUUID } from "node:crypto";
import { appendFileSync, createReadStream, mkdirSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import type { ClaudeCodeSshTarget } from "../shared/claude-code";
import type { UsageRequest } from "../shared/usage-statistics";
import { claudeCodeProjectDirectory } from "./claude-code-history";
import { chooseUsageSnapshot, initialUsageParserState, parseUsageRecord, usageLocalDate, type IndexedUsageRequest } from "./usage-statistics-parser";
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

export function claudeUsageRunMatches(window: ClaudeUsageRunWindow, record: Pick<UsageRequest, "sessionId" | "timestamp" | "filePath">): boolean {
  if (window.ssh) return false; // Remote ownership is asserted by its live supervisor, never a local path guess.
  const at = Date.parse(record.timestamp), start = Date.parse(window.startedAt), end = Date.parse(window.endedAt ?? window.observedThrough);
  if (![at, start, end].every(Number.isFinite) || end < start || at < start || at > end) return false;
  const projectRoot = `${canonicalWorkspacePath(resolve(window.configDirectory, "projects"))}/`;
  if (!canonicalWorkspacePath(resolve(record.filePath)).startsWith(projectRoot)) return false;
  const id = window.nativeSessionId ?? window.sessionId;
  return record.sessionId === id || record.filePath.replaceAll("\\", "/").includes(`/${id}/subagents/`);
}

/** Durable, content-free accounting survives history deletion and Coil membership changes. */
export class ClaudeCodeUsageAccounting {
  private readonly windows = new Map<string, ClaudeUsageRunWindow>();
  private readonly lastWindowWrite = new Map<string, number>();
  private readonly saved = new Map<string, string>();
  private queue: Promise<void> = Promise.resolve();
  private readonly cache = new Map<string, { size: number; mtimeMs: number; records: Map<string, IndexedUsageRequest> }>();
  constructor(private readonly dataDir: string, private readonly log?: (message: string, error?: unknown) => void) {}

  start(details: Omit<ClaudeUsageRunWindow, "version" | "windowId" | "observedThrough" | "endedAt">): ClaudeUsageRunWindow {
    const window: ClaudeUsageRunWindow = { ...details, version: 1, windowId: randomUUID(), observedThrough: details.startedAt };
    this.windows.set(window.windowId, window);
    this.lastWindowWrite.set(window.windowId, Date.parse(window.startedAt));
    this.append("usage-claude-runs.jsonl", window);
    return window;
  }

  end(window: ClaudeUsageRunWindow, endedAt = new Date().toISOString()): void {
    if (window.endedAt) return;
    window.endedAt = endedAt; window.observedThrough = endedAt;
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
      for (const file of files) for (const record of await this.readMetadata(file)) {
        if (claudeUsageRunMatches(window, record)) this.persist({ ...record, origin: "coil", runWindowId: window.windowId });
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
    this.append("usage-claude-requests.jsonl", record);
    this.saved.set(record.dedupKey, signature);
  }

  private append(file: string, value: unknown): void {
    try {
      mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
      appendFileSync(join(this.dataDir, file), `${JSON.stringify(value)}\n`, { mode: 0o600 });
    } catch (error) { this.log?.("无法保存 Claude Code 用量账本", error); }
  }

  private async readMetadata(path: string): Promise<IndexedUsageRequest[]> {
    let info;
    try { info = await stat(path); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
    const cached = this.cache.get(path);
    if (cached && cached.size === info.size && cached.mtimeMs === info.mtimeMs) return [...cached.records.values()];
    const records = new Map<string, IndexedUsageRequest>(), state = initialUsageParserState(path, "claude-code");
    let pending = Buffer.alloc(0), dropping = false;
    for await (const chunk of createReadStream(path) as AsyncIterable<Buffer>) {
      let offset = 0;
      while (offset < chunk.length) {
        const newline = chunk.indexOf(10, offset), end = newline < 0 ? chunk.length : newline;
        const part = chunk.subarray(offset, end);
        if (!dropping) {
          if (pending.length + part.length > 8 * 1024 * 1024) { pending = Buffer.alloc(0); dropping = true; }
          else pending = pending.length ? Buffer.concat([pending, part]) : Buffer.from(part);
        }
        if (newline < 0) break;
        if (!dropping) {
          try { parseUsageRecord(JSON.parse(pending.toString("utf8")), state, path, records); } catch { /* Skip malformed metadata. */ }
        }
        pending = Buffer.alloc(0); dropping = false; offset = newline + 1;
      }
    }
    const selected = new Map<string, IndexedUsageRequest>();
    for (const row of records.values()) selected.set(row.dedupKey, chooseUsageSnapshot(selected.get(row.dedupKey), row));
    this.cache.set(path, { size: info.size, mtimeMs: info.mtimeMs, records: selected });
    return [...selected.values()];
  }
}
