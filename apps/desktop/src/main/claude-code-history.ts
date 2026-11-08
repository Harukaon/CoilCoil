import { createReadStream } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ClaudeCodeSession } from "../shared/claude-code";
import { canonicalWorkspacePath } from "./workspace-path";
import { ClaudeCodeUsageAccumulator } from "./claude-code-usage";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_LINE_BYTES = 2 * 1024 * 1024;
const MAX_PENDING_CACHE_BYTES = 16 * 1024 * 1024;
const HEADER_BYTES = 4 * 1024;

export const isClaudeCodeSessionId = (id: string): boolean => UUID.test(id);

export function claudeCodeProjectDirectory(configDirectory: string, cwd: string): string {
  return join(configDirectory, "projects", resolve(cwd).replace(/[^a-zA-Z0-9-]/g, "-"));
}

interface Metadata {
  cwd?: string;
  customTitle?: string;
  aiTitle?: string;
  firstPrompt?: string;
  created?: number;
  updated?: number;
  messageCount: number;
  invalid: boolean;
  usage: ClaudeCodeUsageAccumulator;
}

interface FileCache {
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  ino: number;
  dev: number;
  header: Buffer;
  pending: Buffer;
  droppingLine: boolean;
  metadata: Metadata;
}

export interface ClaudeCodeSessionRegistration { id: string; path?: string; }

const missing = (error: unknown): boolean => ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "");
const object = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const title = (value: unknown): string | undefined => typeof value === "string" && value.trim()
  ? [...value.trim().replace(/\s+/g, " ")].slice(0, 160).join("") : undefined;

function recordFrom(line: Buffer | string): Record<string, unknown> | undefined {
  try { const value: unknown = JSON.parse(line.toString()); return object(value) ? value : undefined; }
  catch (error) { if (error instanceof SyntaxError) return undefined; throw error; }
}

function applyRecord(metadata: Metadata, id: string, record: Record<string, unknown>): void {
  if (record.isSidechain === true || (typeof record.sessionId === "string" && record.sessionId.toLowerCase() !== id.toLowerCase())) {
    metadata.invalid = true;
    return;
  }
  if (!metadata.cwd && typeof record.cwd === "string" && record.cwd.length < 32_768) metadata.cwd = record.cwd;
  if (record.type === "custom-title") metadata.customTitle = title(record.customTitle);
  if (record.type === "ai-title") metadata.aiTitle = title(record.aiTitle);
  if (record.type !== "user" && record.type !== "assistant") return;
  metadata.usage.accept(record);
  metadata.messageCount++;
  if (typeof record.timestamp === "string") {
    const at = Date.parse(record.timestamp);
    if (Number.isFinite(at)) {
      metadata.created = Math.min(metadata.created ?? at, at);
      metadata.updated = Math.max(metadata.updated ?? at, at);
    }
  }
  if (metadata.firstPrompt || record.type !== "user" || record.isMeta === true || record.isCompactSummary === true || !object(record.message)) return;
  const content = record.message.content;
  const text = typeof content === "string" ? content : Array.isArray(content)
    ? content.filter((block) => object(block) && block.type === "text" && typeof block.text === "string").map((block) => (block as { text: string }).text).join(" ") : "";
  if (!/^\s*<(?:local-command|command-name|command-message|task-notification)/.test(text)) metadata.firstPrompt = title(text);
}

async function prefix(path: string, bytes: number): Promise<Buffer> {
  const file = await open(path, "r");
  try {
    const buffer = Buffer.alloc(bytes);
    const { bytesRead } = await file.read(buffer, 0, bytes, 0);
    return buffer.subarray(0, bytesRead);
  } finally { await file.close(); }
}

function isMainSessionPath(path: string, root: string, id: string): boolean {
  const child = relative(root, path);
  const parts = child.split(sep);
  return !isAbsolute(child) && parts.length === 2 && parts[0] !== ".." && parts[0] !== ""
    && parts[1]!.toLowerCase() === `${id}.jsonl`.toLowerCase();
}

/** Read metadata only for sessions already registered by Coil; never enumerate official history. */
export class ClaudeCodeHistory {
  private readonly projectsDirectory: string;
  private readonly maxCacheEntries: number;
  private readonly files = new Map<string, FileCache>();
  private pendingBytes = 0;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(configDirectory: string, options: { maxCacheEntries?: number } = {}) {
    this.projectsDirectory = join(resolve(configDirectory), "projects");
    this.maxCacheEntries = options.maxCacheEntries ?? 256;
    if (!Number.isInteger(this.maxCacheEntries) || this.maxCacheEntries < 1) throw new Error("History cache size must be a positive integer");
  }

  list(cwd: string, registrations: readonly ClaudeCodeSessionRegistration[]): Promise<ClaudeCodeSession[]> {
    const selected = registrations.filter((entry) => UUID.test(entry.id)).map(({ id, path }) => ({ id, path }));
    // An empty Coil registry must not access even the official history root.
    if (!selected.length) return Promise.resolve([]);
    const request = this.queue.then(() => this.scan(cwd, selected));
    this.queue = request.catch(() => undefined);
    return request;
  }

  private cache(path: string, value: FileCache): void {
    this.pendingBytes -= this.files.get(path)?.pending.length ?? 0;
    this.files.delete(path);
    this.files.set(path, value);
    this.pendingBytes += value.pending.length;
    while (this.files.size > this.maxCacheEntries || this.pendingBytes > MAX_PENDING_CACHE_BYTES) {
      const oldest = this.files.keys().next().value!;
      this.pendingBytes -= this.files.get(oldest)!.pending.length;
      this.files.delete(oldest);
    }
  }

  private async readSession(path: string, id: string, cwd: string): Promise<ClaudeCodeSession | undefined> {
    const info = await stat(path);
    if (!info.isFile()) return undefined;
    let cached = this.files.get(path);
    if (!cached || cached.size !== info.size || cached.mtimeMs !== info.mtimeMs || cached.ctimeMs !== info.ctimeMs || cached.ino !== info.ino || cached.dev !== info.dev) {
      const header = await prefix(path, Math.min(HEADER_BYTES, info.size));
      const append = cached && cached.ino === info.ino && cached.dev === info.dev && info.size > cached.size
        && header.subarray(0, cached.header.length).equals(cached.header);
      const metadata: Metadata = append ? { ...cached!.metadata, usage: new ClaudeCodeUsageAccumulator(cached!.metadata.usage) }
        : { messageCount: 0, invalid: false, usage: new ClaudeCodeUsageAccumulator() };
      let pending = append ? cached!.pending : Buffer.alloc(0);
      let droppingLine = append ? cached!.droppingLine : false;
      const start = append ? cached!.size : 0;
      if (info.size > start) {
        const stream = createReadStream(path, { start, end: info.size - 1, highWaterMark: 64 * 1024 });
        for await (const chunk of stream as AsyncIterable<Buffer>) {
          let offset = 0;
          while (offset < chunk.length) {
            const newline = chunk.indexOf(10, offset);
            const end = newline < 0 ? chunk.length : newline;
            if (!droppingLine) {
              const segment = chunk.subarray(offset, end);
              if (pending.length + segment.length > MAX_LINE_BYTES) { pending = Buffer.alloc(0); droppingLine = true; }
              else pending = pending.length ? Buffer.concat([pending, segment]) : Buffer.from(segment);
            }
            if (newline < 0) break;
            if (!droppingLine) {
              const record = recordFrom(pending);
              if (record) applyRecord(metadata, id, record);
            }
            pending = Buffer.alloc(0);
            droppingLine = false;
            offset = newline + 1;
          }
        }
      }
      cached = { size: info.size, mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs, ino: info.ino, dev: info.dev,
        header, pending, droppingLine, metadata };
      this.cache(path, cached);
    } else this.cache(path, cached);
    const metadata = cached.metadata;
    if (metadata.invalid || !metadata.cwd || canonicalWorkspacePath(metadata.cwd) !== cwd) return undefined;
    return {
      id, path, cwd, engine: "claude-code", processStatus: "stopped", activity: "closed",
      title: metadata.customTitle ?? metadata.aiTitle ?? metadata.firstPrompt ?? "Claude Code",
      createdAt: new Date(metadata.created ?? (info.birthtimeMs || info.mtimeMs)).toISOString(),
      updatedAt: new Date(Math.max(metadata.updated ?? 0, info.mtimeMs)).toISOString(),
      messageCount: metadata.messageCount,
      ...metadata.usage.summary(),
    };
  }

  private async scan(inputCwd: string, registrations: readonly ClaudeCodeSessionRegistration[]): Promise<ClaudeCodeSession[]> {
    const cwd = canonicalWorkspacePath(inputCwd);
    let projectsRoot: string;
    try { projectsRoot = await realpath(this.projectsDirectory); }
    catch (error) { if (missing(error)) return []; throw error; }
    const directories = [...new Set([resolve(inputCwd), cwd])]
      .map((path) => join(this.projectsDirectory, path.replace(/[^a-zA-Z0-9-]/g, "-")));
    const sessions = new Map<string, ClaudeCodeSession>();
    const visited = new Set<string>();
    for (const { id, path: registeredPath } of registrations) {
      const candidates = new Set([...(registeredPath ? [registeredPath] : []), ...directories.map((directory) => join(directory, `${id}.jsonl`))]);
      for (const candidate of candidates) {
        if (!isAbsolute(candidate) || (!isMainSessionPath(candidate, this.projectsDirectory, id)
          && !isMainSessionPath(candidate, projectsRoot, id))) continue;
        try {
          const path = await realpath(candidate);
          if (!isMainSessionPath(path, projectsRoot, id) || visited.has(path)) continue;
          visited.add(path);
          const session = await this.readSession(path, id, cwd);
          if (session && (!sessions.has(id) || session.updatedAt > sessions.get(id)!.updatedAt)) sessions.set(id, session);
        } catch (error) { if (!missing(error)) throw error; }
      }
    }
    return [...sessions.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
  }
}
