/**
 * Where an MCP server's OAuth credentials live.
 *
 * pi-mcp-adapter put them in the operating system's credential store, which on
 * macOS means the login keychain. That is the more careful place to keep a
 * token, but it is also why pressing 检查状态 raised a system dialog asking for
 * permission to read `pi-mcp-adapter.oauth`: CoilCoil is signed ad-hoc, so every
 * rebuild is a different application as far as macOS is concerned and the old
 * keychain grant no longer matches. The prompt came back after every build, for
 * a token the app itself had written.
 *
 * So credentials go in a file CoilCoil owns, next to the rest of its agent
 * state, with the same protection the file system gives an SSH private key:
 * readable only by this user. It is written whole and moved into place, so a
 * crash halfway through leaves the previous file intact rather than a truncated
 * one that would log every server out at once.
 *
 * Records are keyed by the server's canonical address rather than by its name.
 * An OAuth grant belongs to the resource, not to whatever the entry happens to
 * be called here, so renaming a server keeps its login and pointing two entries
 * at one address correctly shares it.
 */
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import lockfile from "proper-lockfile";

/** Owner read/write only. These are bearer tokens; nobody else on the box needs them. */
const FILE_MODE = 0o600;
const DIRECTORY_MODE = 0o700;
const STORE_VERSION = 1;
/** A crashed writer's lock is taken over after this; proper-lockfile allows no less. */
const WRITE_LOCK_STALE_MS = 2_000;
const WRITE_LOCK_WAIT_MS = 3_000;
const WRITE_LOCK_RETRY_MS = 5;
/** Renewed while the holder lives, so a slow token endpoint does not make it stale. */
const REFRESH_LOCK_STALE_MS = 10_000;
/** Longer than the stale limit, so a killed holder never blocks a refresh for good. */
const REFRESH_LOCK_WAIT_MS = 30_000;
const REFRESH_LOCK_RETRY_MS = 50;

export interface McpCredentialRecord {
  /** The address the record was filed under, kept legible for debugging. */
  url?: string;
  /** Whatever the SDK handed back from the token endpoint. */
  tokens?: Record<string, unknown>;
  /** Dynamic (or pre-registered) client information for this authorization server. */
  clientInformation?: Record<string, unknown>;
  /** PKCE verifier, alive only between opening the browser and redeeming the code. */
  codeVerifier?: string;
  /** The `state` this attempt was issued under, so a stray redirect is refused. */
  state?: string;
  /** When the record last changed, for the settings panel to show. */
  updatedAt?: number;
}

interface StoreFile {
  version: number;
  servers: Record<string, McpCredentialRecord>;
}

/** Another process kept the refresh lock for the whole wait. */
export class McpRefreshLockBusyError extends Error {}

function isLocked(error: unknown): boolean {
  return error instanceof Error && (error as { code?: unknown }).code === "ELOCKED";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The key one address files its credentials under.
 *
 * Only the parts that identify the resource survive: scheme, host, port and
 * path. A query string or fragment is routinely where a per-user token or a
 * cache-buster is carried, and letting either into the key would strand the
 * grant the moment it changed.
 */
export function credentialKey(url: string): string {
  const trimmed = url.trim();
  let canonical = trimmed.toLowerCase();
  try {
    const parsed = new URL(trimmed);
    const path = parsed.pathname.replace(/\/+$/, "");
    canonical = `${parsed.protocol}//${parsed.host}${path}`.toLowerCase();
  } catch {
    // Not a URL — a stdio server, or something malformed. Hashing the raw text
    // still gives a stable key, which is all this has to be.
  }
  return createHash("sha256").update(canonical).digest("hex").slice(0, 32);
}

export function defaultCredentialFile(agentDir: string): string {
  return join(agentDir, "mcp-credentials.json");
}

export class McpCredentialStore {
  /** Stores are created per session; the file is what they actually share. */
  constructor(readonly file: string) {}

  private read(): StoreFile {
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.file, "utf8"));
      if (!isRecord(parsed) || !isRecord(parsed.servers)) return { version: STORE_VERSION, servers: {} };
      const servers: Record<string, McpCredentialRecord> = {};
      for (const [key, value] of Object.entries(parsed.servers)) {
        if (isRecord(value)) servers[key] = value as McpCredentialRecord;
      }
      return { version: STORE_VERSION, servers };
    } catch {
      // Missing is the ordinary case on first run. Corrupt is not recoverable
      // and must not take the process down: the worst it costs is one more
      // authorization, which is exactly what an empty store asks for.
      return { version: STORE_VERSION, servers: {} };
    }
  }

  private write(store: StoreFile): void {
    mkdirSync(dirname(this.file), { recursive: true, mode: DIRECTORY_MODE });
    const temporary = `${this.file}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporary, `${JSON.stringify(store, null, 2)}\n`, { encoding: "utf8", mode: FILE_MODE });
      renameSync(temporary, this.file);
    } catch (error) {
      rmSync(temporary, { force: true });
      throw error;
    }
  }

  /**
   * Hold the file for one read-modify-write.
   *
   * Every write replaces the whole file, so without this two processes saving
   * different servers at the same moment lose one of the two logins.
   */
  private withWriteLock<T>(work: () => T): T {
    mkdirSync(dirname(this.file), { recursive: true, mode: DIRECTORY_MODE });
    const deadline = Date.now() + WRITE_LOCK_WAIT_MS;
    let release: (() => void) | undefined;
    while (!release) {
      try {
        release = lockfile.lockSync(this.file, {
          realpath: false,
          stale: WRITE_LOCK_STALE_MS,
          onCompromised: () => undefined,
        });
      } catch (error) {
        if (!isLocked(error) || Date.now() >= deadline) throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, WRITE_LOCK_RETRY_MS);
      }
    }
    try {
      return work();
    } finally {
      try { release(); } catch { /* Taken over as stale; there is nothing left to release. */ }
    }
  }

  /**
   * Run one token refresh for one server, across every process using this file.
   *
   * Separate from the write lock because it is held over a network request.
   */
  async withRefreshLock<T>(key: string, work: () => Promise<T>): Promise<T> {
    mkdirSync(dirname(this.file), { recursive: true, mode: DIRECTORY_MODE });
    const deadline = Date.now() + REFRESH_LOCK_WAIT_MS;
    let release: (() => Promise<void>) | undefined;
    while (!release) {
      try {
        release = await lockfile.lock(`${this.file}.${key}.refresh`, {
          realpath: false,
          stale: REFRESH_LOCK_STALE_MS,
          // The default throws from a timer and would take the process down.
          onCompromised: () => undefined,
        });
      } catch (error) {
        if (!isLocked(error)) throw error;
        if (Date.now() >= deadline) throw new McpRefreshLockBusyError("另一个 CoilCoil 正在续期这份登录，等了太久还没有完成，请稍后再试。");
        await delay(REFRESH_LOCK_RETRY_MS);
      }
    }
    try {
      return await work();
    } finally {
      await release().catch(() => undefined);
    }
  }

  get(key: string): McpCredentialRecord | undefined {
    return this.read().servers[key];
  }

  /** Merge fields into one record. Passing `undefined` for a field removes it. */
  update(key: string, patch: McpCredentialRecord): McpCredentialRecord {
    return this.updateIf(key, () => true, patch) as McpCredentialRecord;
  }

  /** `update`, only if the record on disk still passes; undefined when it did not. */
  updateIf(
    key: string,
    matches: (current: McpCredentialRecord | undefined) => boolean,
    patch: McpCredentialRecord,
  ): McpCredentialRecord | undefined {
    return this.withWriteLock(() => {
      const store = this.read();
      if (!matches(store.servers[key])) return undefined;
      const next: McpCredentialRecord = { ...store.servers[key], ...patch, updatedAt: Date.now() };
      for (const [field, value] of Object.entries(patch)) {
        if (value === undefined) delete next[field as keyof McpCredentialRecord];
      }
      store.servers[key] = next;
      this.write(store);
      return next;
    });
  }

  /**
   * Forget one server entirely — the 登出 button.
   *
   * Everything goes, not just the access token: leaving the dynamically
   * registered client behind means the next authorization silently reuses a
   * registration the user believes they threw away.
   */
  clear(key: string): void {
    this.clearIf(key, () => true);
  }

  /** `clear`, only if the record on disk still passes; false when it did not. */
  clearIf(key: string, matches: (current: McpCredentialRecord | undefined) => boolean): boolean {
    if (!this.get(key)) return matches(undefined);
    return this.withWriteLock(() => {
      const store = this.read();
      if (!matches(store.servers[key])) return false;
      if (!(key in store.servers)) return true;
      delete store.servers[key];
      this.write(store);
      return true;
    });
  }

  /** Which servers currently hold a usable token, for the panel to report. */
  authenticatedKeys(): string[] {
    return Object.entries(this.read().servers)
      .filter(([, record]) => isRecord(record.tokens) && typeof record.tokens.access_token === "string")
      .map(([key]) => key);
  }
}
