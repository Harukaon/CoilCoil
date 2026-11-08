import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import type { TokenUsage } from "@coilcoil/runtime-protocol";
import type { ClaudeCodeSession, ClaudeCodeSshTarget } from "../shared/claude-code";
import { isClaudeCodeSessionId } from "./claude-code-history";
import { canonicalWorkspacePath } from "./workspace-path";
import { sshClaudeSessionId, sshConfigIdentity, validSshTarget } from "./claude-code-target";
import { isValidTokenUsage } from "./claude-code-usage";

export type ClaudeCodeSessionOrigin = "created" | "native-resume" | "native-session-change" | "legacy-placeholder" | "preview-migration";

export interface ClaudeCodeOwnedSession {
  id: string;
  cwd: string;
  configDirectory: string;
  source: "coil";
  origin: ClaudeCodeSessionOrigin;
  registeredAt: string;
  /** Exact official transcript, when known. A placeholder has no path. */
  path?: string;
  /** Set only after the history reader returned an actual transcript. */
  hasTranscript: boolean;
  /** A compact continuation must never be relaunched as a fresh placeholder. */
  resumeRequired?: boolean;
  /** Explicit native /resume supersedes older continued-in markers. */
  continuationAfter?: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
  tokenUsage?: TokenUsage;
  requestCount?: number;
  ssh?: ClaudeCodeSshTarget;
  nativeSessionId?: string;
}

export interface ClaudeCodeOwnedSessionFile {
  version: 1;
  source: "coil";
  sessions: ClaudeCodeOwnedSession[];
}

const ORIGINS = new Set<ClaudeCodeSessionOrigin>(["created", "native-resume", "native-session-change", "legacy-placeholder", "preview-migration"]);
const MAX_FILE_BYTES = 32 * 1024 * 1024;
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const timestamp = (value: unknown): value is string => typeof value === "string" && Number.isFinite(Date.parse(value));

function validMetadata(value: unknown): value is ClaudeCodeSession {
  return object(value) && typeof value.id === "string"
    && (value.ssh === undefined ? isClaudeCodeSessionId(value.id)
      : validSshTarget(value.ssh) && typeof value.nativeSessionId === "string" && isClaudeCodeSessionId(value.nativeSessionId)
        && value.id === sshClaudeSessionId(value.ssh.hostAlias, value.nativeSessionId))
    && typeof value.cwd === "string" && isAbsolute(value.cwd)
    && typeof value.title === "string" && timestamp(value.createdAt) && timestamp(value.updatedAt)
    && typeof value.messageCount === "number" && Number.isSafeInteger(value.messageCount) && value.messageCount >= 0
    && (value.tokenUsage === undefined || isValidTokenUsage(value.tokenUsage))
    && (value.requestCount === undefined || typeof value.requestCount === "number" && Number.isSafeInteger(value.requestCount) && value.requestCount >= 0);
}

function transcript(path: string | undefined): string | undefined {
  return path && isAbsolute(path) ? path : undefined;
}

function identity(path: string): string {
  const absolute = resolve(path);
  const canonical = canonicalWorkspacePath(absolute);
  if (existsSync(absolute) || dirname(absolute) === absolute) return canonical;
  // The first CLI launch may create its config directory. Resolve its existing
  // ancestor now so /var and /private/var do not become different scopes later.
  return join(identity(dirname(absolute)), basename(absolute));
}

/** Durable membership, separate from the read-only official history metadata. */
export class ClaudeCodeOwnedSessions {
  private readonly entries = new Map<string, ClaudeCodeOwnedSession>();
  private readonly file: string;
  private legacy: ClaudeCodeSession[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly directory: string, private readonly log?: (message: string, error?: unknown) => void) {
    this.file = join(directory, "owned-sessions.json");
    if (existsSync(this.file)) this.load();
    else this.loadLegacy();
  }

  /** Bind only Coil's old placeholder file to the first discovered config scope. */
  migrateLegacy(configDirectory: string): void {
    if (!this.legacy.length) return;
    for (const session of this.legacy) this.put(session, configDirectory, "legacy-placeholder");
    this.flush();
    this.legacy = [];
  }

  list(cwd: string, configDirectory: string, ssh?: ClaudeCodeSshTarget): ClaudeCodeOwnedSession[] {
    const workspace = identity(cwd);
    const config = ssh ? sshConfigIdentity(configDirectory) : identity(configDirectory);
    return [...this.entries.values()].filter((entry) => entry.cwd === workspace && entry.configDirectory === config
      && (ssh ? entry.ssh?.hostAlias === ssh.hostAlias && entry.ssh.remoteCwd === ssh.remoteCwd : !entry.ssh))
      .map((entry) => ({ ...entry }));
  }

  listSsh(cwd: string): ClaudeCodeOwnedSession[] {
    const workspace = identity(cwd);
    return [...this.entries.values()].filter((entry) => entry.cwd === workspace && entry.ssh)
      .map((entry) => ({ ...entry, ssh: { ...entry.ssh! } }));
  }

  get(cwd: string, configDirectory: string, id: string, ssh?: ClaudeCodeSshTarget): ClaudeCodeOwnedSession | undefined {
    const value = this.entries.get(this.key(cwd, configDirectory, id, ssh));
    return value ? { ...value } : undefined;
  }

  /** Remove Coil membership only. Official transcripts are never written or deleted. */
  remove(cwd: string, id: string): void {
    const workspace = identity(cwd);
    const removed = [...this.entries].filter(([, entry]) => entry.cwd === workspace && entry.id === id.toLowerCase());
    if (!removed.length) return;
    for (const [key] of removed) this.entries.delete(key);
    try { this.flush(); }
    catch (error) {
      for (const [key, entry] of removed) this.entries.set(key, entry);
      throw error;
    }
  }

  register(session: ClaudeCodeSession, configDirectory: string, origin: ClaudeCodeSessionOrigin, path?: string, transcriptVerified = false): void {
    this.put(session, configDirectory, origin, path, transcriptVerified);
    // Membership must survive a crash immediately after a successful launch.
    this.flush();
  }

  /** A compact continuation replaces one Coil entry, without altering either transcript. */
  replace(previous: ClaudeCodeSession, session: ClaudeCodeSession, configDirectory: string, path?: string, transcriptVerified = false): void {
    const oldKey = this.key(previous.cwd, configDirectory, previous.id, previous.ssh);
    const old = this.entries.get(oldKey);
    if (!old) throw new Error("不能替换未由 Coil 登记的 Claude Code 会话。");
    const saved = new Map(this.entries);
    try {
      const entry = this.put(session, configDirectory, old.origin, path, transcriptVerified);
      const nextKey = this.key(session.cwd, configDirectory, session.id, session.ssh);
      this.entries.set(nextKey, { ...entry, registeredAt: old.registeredAt, resumeRequired: true,
        ...(old.continuationAfter ? { continuationAfter: old.continuationAfter } : {}) });
      if (oldKey !== nextKey) this.entries.delete(oldKey);
      this.flush();
    } catch (error) {
      this.entries.clear();
      for (const [key, entry] of saved) this.entries.set(key, entry);
      throw error;
    }
  }

  setContinuationAfter(session: ClaudeCodeSession, configDirectory: string, after: string): void {
    if (!timestamp(after)) throw new Error("原生会话续接时间无效。");
    const key = this.key(session.cwd, configDirectory, session.id, session.ssh), previous = this.entries.get(key);
    if (!previous) throw new Error("不能更新未登记会话的续接时间。");
    if (previous.continuationAfter && Date.parse(previous.continuationAfter) >= Date.parse(after)) return;
    this.entries.set(key, { ...previous, continuationAfter: after });
    try { this.flush(); } catch (error) { this.entries.set(key, previous); throw error; }
  }

  update(session: ClaudeCodeSession, configDirectory: string, path?: string, transcriptVerified = false): void {
    const previous = this.entries.get(this.key(session.cwd, configDirectory, session.id, session.ssh));
    if (!previous) throw new Error("不能更新未由 Coil 登记的 Claude Code 会话。");
    const value = this.put(session, configDirectory, previous.origin, path, transcriptVerified);
    if (JSON.stringify(previous) === JSON.stringify(value) || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      try { this.flush(); } catch (error) { this.log?.("Claude Code 归属元数据保存失败", error); }
    }, 150);
    this.timer.unref();
  }

  flush(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.entries.size && !existsSync(this.file)) return;
    const data: ClaudeCodeOwnedSessionFile = { version: 1, source: "coil", sessions: [...this.entries.values()] };
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    writeFileSync(`${this.file}.tmp`, JSON.stringify(data), { mode: 0o600 });
    renameSync(`${this.file}.tmp`, this.file);
  }

  private key(cwd: string, configDirectory: string, id: string, ssh?: ClaudeCodeSshTarget): string {
    return JSON.stringify([ssh ? ["ssh", ssh.hostAlias, ssh.remoteCwd, sshConfigIdentity(configDirectory)] : identity(configDirectory), identity(cwd), id.toLowerCase()]);
  }

  private put(session: ClaudeCodeSession, configDirectory: string, origin: ClaudeCodeSessionOrigin, path?: string, transcriptVerified = false): ClaudeCodeOwnedSession {
    if (!validMetadata(session) || !isAbsolute(configDirectory)) throw new Error("Claude Code 会话登记数据无效。");
    const key = this.key(session.cwd, configDirectory, session.id, session.ssh);
    const previous = this.entries.get(key);
    const officialPath = transcript(path ?? session.path) ?? previous?.path;
    const entry: ClaudeCodeOwnedSession = {
      id: session.id.toLowerCase(), cwd: identity(session.cwd), configDirectory: session.ssh ? sshConfigIdentity(configDirectory) : identity(configDirectory),
      source: "coil", origin: previous?.origin ?? origin, registeredAt: previous?.registeredAt ?? new Date().toISOString(),
      ...(officialPath ? { path: officialPath } : {}),
      hasTranscript: previous?.hasTranscript === true || (session.ssh ? transcriptVerified && Boolean(officialPath) : isAbsolute(session.path)),
      ...(previous?.resumeRequired ? { resumeRequired: true } : {}),
      ...(previous?.continuationAfter ? { continuationAfter: previous.continuationAfter } : {}),
      title: session.title, createdAt: session.createdAt, updatedAt: session.updatedAt, messageCount: session.messageCount,
      ...(session.tokenUsage ? { tokenUsage: { ...session.tokenUsage } } : {}),
      ...(session.requestCount !== undefined ? { requestCount: session.requestCount } : {}),
      ...(session.ssh ? { ssh: { ...session.ssh }, nativeSessionId: session.nativeSessionId } : {}),
    };
    this.entries.set(key, entry);
    return entry;
  }

  private read(path: string): unknown {
    if (statSync(path).size > MAX_FILE_BYTES) throw new Error("Claude Code 归属文件超过大小限制。");
    return JSON.parse(readFileSync(path, "utf8"));
  }

  private load(): void {
    const data = this.read(this.file);
    if (!object(data) || data.version !== 1 || data.source !== "coil" || !Array.isArray(data.sessions)) {
      throw new Error("Claude Code 归属文件格式无效。");
    }
    for (const value of data.sessions) {
      if (!validMetadata(value) || !object(value) || value.source !== "coil"
        || typeof value.configDirectory !== "string" || !isAbsolute(value.configDirectory)
        || !ORIGINS.has(value.origin as ClaudeCodeSessionOrigin) || !timestamp(value.registeredAt)
        || (value.path !== undefined && (typeof value.path !== "string" || !isAbsolute(value.path)))
        || (value.hasTranscript !== undefined && typeof value.hasTranscript !== "boolean")
        || (value.resumeRequired !== undefined && typeof value.resumeRequired !== "boolean")
        || (value.continuationAfter !== undefined && !timestamp(value.continuationAfter))
        || (value.hasTranscript === true && typeof value.path !== "string")) {
        throw new Error("Claude Code 归属文件含无效会话。");
      }
      const entry = value as unknown as ClaudeCodeOwnedSession;
      this.entries.set(this.key(entry.cwd, entry.configDirectory, entry.id, entry.ssh), {
        ...entry, cwd: identity(entry.cwd), configDirectory: entry.ssh ? sshConfigIdentity(entry.configDirectory) : identity(entry.configDirectory), hasTranscript: entry.hasTranscript === true,
      });
    }
  }

  private loadLegacy(): void {
    const path = join(this.directory, "sessions.json");
    if (!existsSync(path)) return;
    const data = this.read(path);
    if (!Array.isArray(data)) throw new Error("旧 Claude Code placeholder 元数据格式无效。");
    // The old manager wrote placeholders here and removed them once official
    // history appeared. Official paths/unknown markers are never import hints.
    this.legacy = data.filter((value): value is ClaudeCodeSession => validMetadata(value) && object(value)
      && value.engine === "claude-code" && (value.path === "" || value.path === `claude-code:${value.id}`));
  }
}
