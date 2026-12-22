import type { SessionOrigin, SessionRole } from "@coilcoil/runtime-protocol";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { dirname, join, resolve as resolvePath } from "node:path";
import {
  readSessionDetail,
  readSessionHeaderCwd,
  sessionBelongsTo,
  type SessionListEntry,
} from "./session-index.js";

/** Bump when an entry gains a field, or files indexed before keep answering without it. */
const INDEX_CACHE_VERSION = 2;
const PERSIST_DEBOUNCE_MS = 300;
const STAT_CONCURRENCY = 32;
const PARSE_CONCURRENCY = 16;
const MAX_CACHED_FIRST_MESSAGE_CHARS = 2_000;

interface SerializedSessionListEntry {
  id: string;
  cwd: string;
  name?: string;
  role?: SessionRole;
  origin?: SessionOrigin;
  parentSessionPath?: string;
  createdMs: number;
  modifiedMs: number;
  messageCount: number;
  firstMessage: string;
}

interface CachedFileRecord {
  size: number;
  mtimeMs: number;
  ino: number;
  /** Header cwd string, or undefined when the file is not a valid session header. */
  headerCwd?: string;
  /**
   * - `undefined`: only the header line has been read (belongs to another workspace not yet detailed).
   * - `null`: full read proved the file is invalid / unreadable.
   * - object: full parsed summary for this exact `(size, mtimeMs, ino)`.
   */
  entry?: SerializedSessionListEntry | null;
}

interface PersistedIndexFile {
  version: number;
  sessionDir: string;
  files: Record<string, CachedFileRecord>;
}

interface FileStamp {
  name: string;
  path: string;
  size: number;
  mtimeMs: number;
  ino: number;
}

async function mapLimited<T, R>(items: T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let cursor = 0;
  const workerCount = Math.min(limit, items.length);
  const runners = Array.from({ length: workerCount }, async () => {
    while (true) {
      const index = cursor++;
      if (index >= items.length) return;
      results[index] = await work(items[index]);
    }
  });
  await Promise.all(runners);
  return results;
}

function isNewerStamp(existing: CachedFileRecord | undefined, candidate: FileStamp): boolean {
  if (!existing) return false;
  if (existing.mtimeMs !== candidate.mtimeMs) return existing.mtimeMs > candidate.mtimeMs;
  return existing.size > candidate.size;
}

function sameStamp(record: CachedFileRecord | undefined, stamp: FileStamp): boolean {
  return Boolean(
    record
    && record.size === stamp.size
    && record.mtimeMs === stamp.mtimeMs
    && record.ino === stamp.ino,
  );
}

function stampKey(stamp: FileStamp): string {
  return `${stamp.name}:${stamp.size}:${stamp.mtimeMs}:${stamp.ino}`;
}

function serializeEntry(entry: SessionListEntry): SerializedSessionListEntry {
  const firstMessage = entry.firstMessage.length > MAX_CACHED_FIRST_MESSAGE_CHARS
    ? entry.firstMessage.slice(0, MAX_CACHED_FIRST_MESSAGE_CHARS)
    : entry.firstMessage;
  return {
    id: entry.id,
    cwd: entry.cwd,
    ...(entry.name ? { name: entry.name } : {}),
    ...(entry.role ? { role: entry.role } : {}),
    ...(entry.origin ? { origin: entry.origin } : {}),
    ...(entry.parentSessionPath ? { parentSessionPath: entry.parentSessionPath } : {}),
    createdMs: entry.created.getTime(),
    modifiedMs: entry.modified.getTime(),
    messageCount: entry.messageCount,
    firstMessage,
  };
}

function deserializeEntry(path: string, record: SerializedSessionListEntry): SessionListEntry {
  return {
    path,
    id: record.id,
    cwd: record.cwd,
    name: record.name,
    ...(record.role ? { role: record.role } : {}),
    ...(record.origin ? { origin: record.origin } : {}),
    parentSessionPath: record.parentSessionPath,
    created: new Date(record.createdMs),
    modified: new Date(record.modifiedMs),
    messageCount: record.messageCount,
    firstMessage: record.firstMessage,
  };
}

function isValidSerializedEntry(value: unknown): value is SerializedSessionListEntry {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.id === "string"
    && typeof candidate.cwd === "string"
    && typeof candidate.createdMs === "number"
    && typeof candidate.modifiedMs === "number"
    && typeof candidate.messageCount === "number"
    && typeof candidate.firstMessage === "string";
}

function isValidCachedRecord(value: unknown): value is CachedFileRecord {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  if (
    typeof candidate.size !== "number"
    || typeof candidate.mtimeMs !== "number"
    || typeof candidate.ino !== "number"
  ) return false;
  if (candidate.headerCwd !== undefined && typeof candidate.headerCwd !== "string") return false;
  if (candidate.entry !== undefined && candidate.entry !== null && !isValidSerializedEntry(candidate.entry)) {
    return false;
  }
  return true;
}

/**
 * Per-file incremental + disk-persisted session index shared across all runtimes.
 *
 * Replaces whole-directory cache invalidation: when one active session grows by a
 * line, the other hundreds of unchanged historical JSONL files (gigabytes on busy
 * machines) are served directly from memory/disk cache via `(size, mtimeMs, ino)`
 * validation instead of re-reading and re-parsing every line on disk.
 */
export class SessionIndexStore {
  private readonly resolvedSessionDir: string;
  private readonly records = new Map<string, CachedFileRecord>();
  private readonly inFlightHeaders = new Map<string, Promise<void>>();
  private readonly inFlightDetails = new Map<string, Promise<void>>();
  private loadedFromDisk = false;
  private dirty = false;
  private persistTimer?: ReturnType<typeof setTimeout>;

  constructor(
    private readonly sessionDir: string,
    private readonly cacheFilePath?: string,
  ) {
    this.resolvedSessionDir = resolvePath(sessionDir);
  }

  private ensureLoaded(): void {
    if (this.loadedFromDisk) return;
    this.loadedFromDisk = true;
    if (!this.cacheFilePath) return;
    try {
      const raw = readFileSync(this.cacheFilePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<PersistedIndexFile>;
      if (
        !parsed
        || parsed.version !== INDEX_CACHE_VERSION
        || parsed.sessionDir !== this.resolvedSessionDir
        || !parsed.files
        || typeof parsed.files !== "object"
      ) return;
      for (const [name, record] of Object.entries(parsed.files)) {
        if (name.endsWith(".jsonl") && isValidCachedRecord(record)) {
          this.records.set(name, record);
        }
      }
    } catch {
      // Missing or corrupt cache file: rebuild cleanly on demand.
    }
  }

  private schedulePersist(): void {
    if (!this.cacheFilePath || !this.dirty) return;
    if (this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = undefined;
      this.flush();
    }, PERSIST_DEBOUNCE_MS);
    this.persistTimer.unref?.();
  }

  /** Write any dirty index updates to disk atomically (best-effort). */
  flush(): void {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = undefined;
    }
    if (!this.cacheFilePath || !this.dirty) return;
    this.dirty = false;
    const files: Record<string, CachedFileRecord> = {};
    for (const [name, record] of this.records) {
      files[name] = record;
    }
    const payload: PersistedIndexFile = {
      version: INDEX_CACHE_VERSION,
      sessionDir: this.resolvedSessionDir,
      files,
    };
    const tempPath = `${this.cacheFilePath}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
    try {
      mkdirSync(dirname(this.cacheFilePath), { recursive: true });
      writeFileSync(tempPath, JSON.stringify(payload), "utf8");
      renameSync(tempPath, this.cacheFilePath);
    } catch {
      try { rmSync(tempPath, { force: true }); } catch { /* ignore cleanup error */ }
    }
  }

  /** Drop in-memory records (used by tests or explicit reset). */
  invalidate(): void {
    this.records.clear();
    this.dirty = false;
  }

  private async ensureHeader(stamp: FileStamp): Promise<void> {
    if (sameStamp(this.records.get(stamp.name), stamp)) return;
    const key = stampKey(stamp);
    let pending = this.inFlightHeaders.get(key);
    if (!pending) {
      pending = (async () => {
        const headerCwd = await readSessionHeaderCwd(stamp.path).catch(() => undefined);
        const current = this.records.get(stamp.name);
        // Never overwrite a newer stamp or an already-completed full detail for this stamp.
        if (isNewerStamp(current, stamp) || (sameStamp(current, stamp) && current?.entry !== undefined)) return;
        this.records.set(stamp.name, {
          size: stamp.size,
          mtimeMs: stamp.mtimeMs,
          ino: stamp.ino,
          ...(headerCwd ? { headerCwd } : { entry: null }),
        });
        this.dirty = true;
      })().finally(() => {
        if (this.inFlightHeaders.get(key) === pending) this.inFlightHeaders.delete(key);
      });
      this.inFlightHeaders.set(key, pending);
    }
    await pending;
  }

  private async ensureDetail(stamp: FileStamp): Promise<void> {
    const existing = this.records.get(stamp.name);
    if (sameStamp(existing, stamp) && existing?.entry !== undefined) return;
    const key = stampKey(stamp);
    let pending = this.inFlightDetails.get(key);
    if (!pending) {
      pending = (async () => {
        const detail = await readSessionDetail(stamp.path).catch(() => undefined);
        const current = this.records.get(stamp.name);
        if (isNewerStamp(current, stamp)) return;
        this.records.set(stamp.name, {
          size: stamp.size,
          mtimeMs: stamp.mtimeMs,
          ino: stamp.ino,
          ...(detail ? { headerCwd: detail.cwd, entry: serializeEntry(detail) } : { entry: null }),
        });
        this.dirty = true;
      })().finally(() => {
        if (this.inFlightDetails.get(key) === pending) this.inFlightDetails.delete(key);
      });
      this.inFlightDetails.set(key, pending);
    }
    await pending;
  }

  /**
   * List all sessions for `cwd` newest-first, reading disk only for files whose
   * `(size, mtimeMs, ino)` changed since they were last indexed.
   */
  async listForCwd(cwd: string): Promise<SessionListEntry[]> {
    this.ensureLoaded();
    const resolvedCwd = resolvePath(cwd);

    let names: string[];
    try {
      names = (await readdir(this.sessionDir)).filter((name) => name.endsWith(".jsonl"));
    } catch {
      return [];
    }

    const presentNames = new Set(names);
    for (const cachedName of this.records.keys()) {
      if (!presentNames.has(cachedName)) {
        this.records.delete(cachedName);
        this.dirty = true;
      }
    }

    if (names.length === 0) {
      if (this.dirty) this.schedulePersist();
      return [];
    }

    const rawStamps = await mapLimited(names, STAT_CONCURRENCY, async (name): Promise<FileStamp | undefined> => {
      const path = join(this.sessionDir, name);
      try {
        const stats = await stat(path);
        return { name, path, size: stats.size, mtimeMs: stats.mtimeMs, ino: stats.ino };
      } catch {
        return undefined;
      }
    });
    const stamps = rawStamps.filter((item): item is FileStamp => Boolean(item));

    // Pass 1: Read only the 1-line header for brand-new or modified files.
    const needHeader = stamps.filter((stamp) => !sameStamp(this.records.get(stamp.name), stamp));
    if (needHeader.length > 0) {
      await mapLimited(needHeader, PARSE_CONCURRENCY, (stamp) => this.ensureHeader(stamp));
    }

    // Pass 2: Read full details ONLY for matching-workspace files whose detail is missing or stale.
    const matching = stamps.filter((stamp) => {
      const record = this.records.get(stamp.name);
      return Boolean(record && sessionBelongsTo(record.headerCwd, resolvedCwd));
    });
    const needDetail = matching.filter((stamp) => {
      const record = this.records.get(stamp.name);
      if (isNewerStamp(record, stamp) && record?.entry !== undefined) return false;
      return !sameStamp(record, stamp) || record?.entry === undefined;
    });
    if (needDetail.length > 0) {
      await mapLimited(needDetail, PARSE_CONCURRENCY, (stamp) => this.ensureDetail(stamp));
    }

    if (this.dirty) this.schedulePersist();

    const entries: SessionListEntry[] = [];
    for (const stamp of matching) {
      const record = this.records.get(stamp.name);
      if (record?.entry) entries.push(deserializeEntry(stamp.path, record.entry));
    }
    return entries.sort((first, second) => second.modified.getTime() - first.modified.getTime());
  }
}

const sharedStores = new Map<string, SessionIndexStore>();

export function sharedSessionIndexStore(sessionDir: string, cacheFilePath?: string): SessionIndexStore {
  const key = `${resolvePath(sessionDir)}::${cacheFilePath ? resolvePath(cacheFilePath) : ""}`;
  let store = sharedStores.get(key);
  if (!store) {
    store = new SessionIndexStore(sessionDir, cacheFilePath);
    sharedStores.set(key, store);
  }
  return store;
}
