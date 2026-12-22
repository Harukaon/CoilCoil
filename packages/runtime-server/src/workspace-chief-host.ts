import {
  compactSessionText,
  type BackgroundWork,
  type WorkspaceChiefHost,
  type WorkspaceChiefListFormat,
  type WorkspaceChiefListStatus,
  type WorkspaceChiefSearchSort,
  type WorkspaceChiefWatchEvent,
} from "@coilcoil/runtime-core";
import type { SessionSnapshot, SessionSummary } from "@coilcoil/runtime-protocol";
import { createReadStream, existsSync } from "node:fs";
import { createInterface } from "node:readline";

export interface WorkspaceChiefSessionItem extends SessionSummary {
  running: boolean;
}

export interface WorkspaceChiefSearchMatch extends WorkspaceChiefSessionItem {
  snippets: string[];
}

export interface WorkspaceChiefReadResult {
  session: WorkspaceChiefSessionItem;
  totalLines: number;
  startLine: number;
  endLine: number;
  content: string;
}

export interface WorkspaceChiefListResult {
  sessions: WorkspaceChiefSessionItem[];
  total: number;
  filteredTotal: number;
  runningCount: number;
  offset: number;
  limit: number;
  hasMore: boolean;
  status: WorkspaceChiefListStatus;
  format: WorkspaceChiefListFormat;
}

export interface WorkspaceChiefSearchResult {
  query: string;
  matches: WorkspaceChiefSearchMatch[];
  hasMore: boolean;
  sortBy: WorkspaceChiefSearchSort;
  limit: number;
}

export interface WorkspaceChiefStopResult {
  session: WorkspaceChiefSessionItem;
  /**
   * - `stopped`: the running turn has ended.
   * - `not_running`: there was nothing to stop.
   * - `stopping`: the stop was delivered, but the turn had not ended when the wait ran out.
   * - `failed`: the stop did not take.
   */
  status: "stopped" | "not_running" | "stopping" | "failed";
  reason?: string;
  /** Messages still queued when the stop landed. Like the stop button, it hands them back to that session's composer. */
  returnedMessages: number;
  /** Absent when the stop is unconfirmed: what survives it is not known yet. */
  stillRunning?: BackgroundWork;
  /** Present only when a message was asked for. */
  message?: { status: "sent" | "queued" | "not_sent"; reason?: string };
}

export interface WorkspaceChiefHostDeps {
  listWorkerSessions(cwd: string, includeArchived: boolean): Promise<WorkspaceChiefSessionItem[]>;
  resolveLiveWorkerSession?(cwd: string, target: { sessionPath?: string; sessionId?: string }): WorkspaceChiefSessionItem | undefined;
  createWorkerSession(cwd: string, options: {
    title?: string;
    prompt?: string;
    start?: boolean;
    idempotencyKey?: string;
  }): Promise<unknown>;
  sendToWorkerSession(cwd: string, options: {
    sessionPath?: string;
    sessionId?: string;
    message: string;
    queue?: boolean;
  }): Promise<unknown>;
  stopWorkerSession(cwd: string, options: { sessionPath?: string; sessionId?: string; message?: string }): Promise<WorkspaceChiefStopResult>;
  archiveWorkerSessions(cwd: string, options: {
    sessionPath?: string;
    sessionId?: string;
    sessionPaths?: string[];
    sessionIds?: string[];
  }): Promise<unknown>;
  restoreWorkerSessions(cwd: string, options: {
    sessionPath?: string;
    sessionId?: string;
    sessionPaths?: string[];
    sessionIds?: string[];
  }): Promise<unknown>;
  isSessionRunning(sessionPath: string): boolean;
  watchHub: WorkspaceSessionWatchHub;
  normalizePath(path: string): string;
  onLog?(level: "info" | "warn", event: string, data: Record<string, unknown>): void;
}

export interface WorkspaceChiefSettledRecord {
  sessionId: string;
  sessionPath: string;
  title: string;
  status: WorkspaceChiefWatchEvent["status"];
  reason: string;
  preview: string;
  messageCount: number;
  at: number;
}

interface SessionWatchEntry {
  watcherId: string;
  monitorId: string;
  workspace: string;
  sessionPath: string;
  sessionId: string;
  title: string;
  repeat: boolean;
  onEvent: (event: WorkspaceChiefWatchEvent) => void;
}

const MAX_SETTLED_PREVIEW_CHARS = 2_000;

export function summarizeSettledSnapshot(
  snapshot: SessionSnapshot,
  minTimestamp?: number,
): WorkspaceChiefSettledRecord {
  const promptError = snapshot.lastPromptError?.trim();
  if (promptError) {
    return {
      sessionId: snapshot.session.id,
      sessionPath: snapshot.session.path,
      title: snapshot.session.title,
      status: "failed",
      reason: "子会话本轮启动或执行失败",
      preview: promptError.slice(0, MAX_SETTLED_PREVIEW_CHARS),
      messageCount: snapshot.session.messageCount,
      at: Date.now(),
    };
  }
  const messages = snapshot.messages ?? [];
  // Restrict summary lookup strictly to the latest user turn so we can never
  // leak a previous turn's assistant reply if the current turn hasn't emitted text.
  let lastUserIndex = -1;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]?.role === "user") {
      lastUserIndex = index;
      break;
    }
  }
  let lastAssistant: SessionSnapshot["messages"][number] | undefined;
  let lastAssistantWithText: SessionSnapshot["messages"][number] | undefined;
  for (let index = messages.length - 1; index > lastUserIndex; index -= 1) {
    const candidate = messages[index];
    if (candidate?.role !== "assistant") continue;
    if (lastUserIndex === -1 && minTimestamp !== undefined && typeof candidate.timestamp === "number" && candidate.timestamp < minTimestamp) {
      break;
    }
    if (!lastAssistant) lastAssistant = candidate;
    if (!lastAssistantWithText && candidate.text?.trim()) {
      lastAssistantWithText = candidate;
      break;
    }
  }
  const status: WorkspaceChiefWatchEvent["status"] = lastAssistant?.status === "failed" || lastAssistant?.isError
    ? "failed"
    : lastAssistant?.status === "aborted"
      ? "aborted"
      : "completed";
  const reason = status === "failed"
    ? "子会话本轮执行失败"
    : status === "aborted"
      ? "子会话本轮已中断"
      : "子会话本轮已结束";
  const rawText = (lastAssistant?.text?.trim() || lastAssistantWithText?.text?.trim()) ?? "";
  const preview = rawText
    ? rawText.slice(0, MAX_SETTLED_PREVIEW_CHARS)
    : lastAssistant && snapshot.tools.length > 0
      ? `已完成 ${snapshot.tools.length} 次工具调用`
      : "";
  return {
    sessionId: snapshot.session.id,
    sessionPath: snapshot.session.path,
    title: snapshot.session.title,
    status,
    reason,
    preview,
    messageCount: snapshot.session.messageCount,
    at: Date.now(),
  };
}

/**
 * Tracks Chief -> worker-session watches and fast-settlement handoffs in one
 * workspace-scoped hub so RuntimeServer stays concise.
 */
export class WorkspaceSessionWatchHub {
  private readonly watches = new Map<string, SessionWatchEntry>();
  private readonly dispatchedAt = new Map<string, number>();
  private readonly lastSettled = new Map<string, WorkspaceChiefSettledRecord>();

  constructor(private readonly normalizePath: (path: string) => string) {}

  private key(watcherId: string, monitorId: string): string {
    return `${watcherId}\u0000${monitorId}`;
  }

  noteDispatched(sessionPath: string): void {
    if (!sessionPath) return;
    this.dispatchedAt.set(this.normalizePath(sessionPath), Date.now());
  }

  watch(entry: SessionWatchEntry, currentlyRunning: boolean): { alreadySettled?: WorkspaceChiefSettledRecord } {
    const normalizedPath = entry.sessionPath ? this.normalizePath(entry.sessionPath) : "";
    const recentDispatch = normalizedPath ? this.dispatchedAt.get(normalizedPath) : undefined;
    const settled = normalizedPath ? this.lastSettled.get(normalizedPath) : undefined;
    const alreadySettled = !currentlyRunning && settled && recentDispatch !== undefined && settled.at >= recentDispatch
      ? settled
      : undefined;
    if (alreadySettled && !entry.repeat) {
      if (normalizedPath) this.dispatchedAt.delete(normalizedPath);
      return { alreadySettled };
    }
    this.watches.set(this.key(entry.watcherId, entry.monitorId), {
      ...entry,
      sessionPath: normalizedPath,
    });
    if (alreadySettled && normalizedPath) this.dispatchedAt.delete(normalizedPath);
    return alreadySettled ? { alreadySettled } : {};
  }

  unwatch(watcherId: string, monitorId?: string): number {
    if (monitorId) {
      return this.watches.delete(this.key(watcherId, monitorId)) ? 1 : 0;
    }
    let removed = 0;
    for (const [watchKey, watch] of this.watches) {
      if (watch.watcherId !== watcherId) continue;
      this.watches.delete(watchKey);
      removed += 1;
    }
    return removed;
  }

  hasWatchers(watcherId: string): boolean {
    for (const watch of this.watches.values()) {
      if (watch.watcherId === watcherId) return true;
    }
    return false;
  }

  /** `stopReason` is set when the turn was stopped: the transcript alone can look like a normal ending. */
  notifySettled(snapshot: SessionSnapshot, stopReason?: string): number {
    if (snapshot.session.role === "chief") return 0;
    const normalizedPath = snapshot.session.path ? this.normalizePath(snapshot.session.path) : "";
    const recentDispatch = normalizedPath ? this.dispatchedAt.get(normalizedPath) : undefined;
    const summary = summarizeSettledSnapshot(snapshot, recentDispatch);
    const record: WorkspaceChiefSettledRecord = stopReason ? { ...summary, status: "aborted", reason: stopReason } : summary;
    if (normalizedPath) this.lastSettled.set(normalizedPath, record);

    const matched: Array<[string, SessionWatchEntry]> = [];
    for (const pair of this.watches.entries()) {
      const watch = pair[1];
      if ((normalizedPath && watch.sessionPath === normalizedPath) || (snapshot.session.id && watch.sessionId === snapshot.session.id)) {
        matched.push(pair);
      }
    }
    for (const [watchKey, watch] of matched) {
      if (!watch.repeat) this.watches.delete(watchKey);
      try {
        watch.onEvent({
          monitorId: watch.monitorId,
          sessionId: record.sessionId,
          sessionPath: record.sessionPath,
          title: record.title,
          status: record.status,
          reason: record.reason,
          preview: record.preview,
          messageCount: record.messageCount,
          at: record.at,
        });
      } catch {
        this.watches.delete(watchKey);
      }
    }
    if (matched.length > 0 && normalizedPath) this.dispatchedAt.delete(normalizedPath);
    return matched.length;
  }

  /** Unwind watches when a worker session is deleted, archived, or moved out. */
  notifyRemoved(sessionPath: string, reason: string): number {
    if (!sessionPath) return 0;
    const normalizedPath = this.normalizePath(sessionPath);
    this.dispatchedAt.delete(normalizedPath);
    this.lastSettled.delete(normalizedPath);
    const matched: Array<[string, SessionWatchEntry]> = [];
    for (const pair of this.watches.entries()) {
      if (pair[1].sessionPath === normalizedPath) matched.push(pair);
    }
    const at = Date.now();
    for (const [watchKey, watch] of matched) {
      this.watches.delete(watchKey);
      try {
        watch.onEvent({
          monitorId: watch.monitorId,
          sessionId: watch.sessionId,
          sessionPath: watch.sessionPath,
          title: watch.title,
          status: "aborted",
          reason,
          preview: "",
          at,
        });
      } catch {
        // Already removed from watches.
      }
    }
    return matched.length;
  }

  /**
   * Reconcile active watches right before Chief suspends in `wait`.
   *
   * Any watched session whose worker turn is no longer running (nor in the middle
   * of delivering a settlement snapshot) is resolved immediately with either its
   * last settled record or an explicit `idle` event so Chief can never hang forever.
   */
  reconcile(
    watcherId: string,
    monitorIds: readonly string[],
    isSessionRunning: (sessionPath: string) => boolean,
  ): WorkspaceChiefWatchEvent[] {
    const wanted = monitorIds.length > 0 ? new Set(monitorIds) : undefined;
    const events: WorkspaceChiefWatchEvent[] = [];
    const now = Date.now();
    for (const [watchKey, watch] of [...this.watches.entries()]) {
      if (watch.watcherId !== watcherId) continue;
      if (wanted && !wanted.has(watch.monitorId)) continue;
      if (watch.sessionPath && isSessionRunning(watch.sessionPath)) continue;

      const settled = watch.sessionPath ? this.lastSettled.get(watch.sessionPath) : undefined;
      const recentDispatch = watch.sessionPath ? this.dispatchedAt.get(watch.sessionPath) : undefined;
      const hasFreshSettlement = Boolean(
        settled && (recentDispatch === undefined || settled.at >= recentDispatch),
      );
      if (!watch.repeat) this.watches.delete(watchKey);
      if (watch.sessionPath) this.dispatchedAt.delete(watch.sessionPath);

      if (hasFreshSettlement && settled) {
        events.push({
          monitorId: watch.monitorId,
          sessionId: settled.sessionId,
          sessionPath: settled.sessionPath,
          title: settled.title,
          status: settled.status,
          reason: settled.reason,
          preview: settled.preview,
          messageCount: settled.messageCount,
          at: settled.at,
        });
      } else {
        events.push({
          monitorId: watch.monitorId,
          sessionId: watch.sessionId,
          sessionPath: watch.sessionPath,
          title: watch.title,
          status: "idle",
          reason: "目标子会话当前未在运行，已自动结束等待以避免挂起",
          preview: "",
          at: now,
        });
      }
    }
    return events;
  }

  clear(): void {
    this.watches.clear();
    this.dispatchedAt.clear();
    this.lastSettled.clear();
  }
}

const DEFAULT_LIST_LIMIT = 20;
const MAX_LIST_LIMIT = 100;
const DEFAULT_SEARCH_MATCHES = 15;
const MAX_SEARCH_MATCHES = 50;
const MAX_SNIPPETS_PER_SESSION = 3;
const SNIPPET_RADIUS = 80;
const DEFAULT_READ_TAIL_LINES = 60;
const DEFAULT_READ_LIMIT = 80;
const MAX_READ_LIMIT = 200;

function extractSnippet(text: string, lowerQuery: string): string {
  const singleLine = text.replace(/\s+/g, " ").trim();
  const lower = singleLine.toLowerCase();
  const index = lower.indexOf(lowerQuery);
  if (index < 0) return singleLine.slice(0, SNIPPET_RADIUS * 2);
  const start = Math.max(0, index - SNIPPET_RADIUS);
  const end = Math.min(singleLine.length, index + lowerQuery.length + SNIPPET_RADIUS);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < singleLine.length ? "…" : "";
  return `${prefix}${singleLine.slice(start, end)}${suffix}`;
}

function classifyCompactedLineTier(cleaned: string): number {
  if (cleaned.includes('"message":{"role":"user"')) return 2;
  if (cleaned.includes('"message":{"role":"assistant"')) return 3;
  return 4;
}

async function scanSessionBodyForQuery(
  sessionPath: string,
  lowerQuery: string,
  maxSnippets: number,
  canFastPreFilter: boolean,
): Promise<{ snippets: string[]; bestTier: number }> {
  if (!sessionPath || maxSnippets <= 0 || !existsSync(sessionPath)) {
    return { snippets: [], bestTier: Infinity };
  }
  const stream = createReadStream(sessionPath, { encoding: "utf8" });
  const reader = createInterface({ input: stream, crlfDelay: Infinity });
  const collected: Array<{ snippet: string; tier: number }> = [];
  let bestTier = Infinity;
  let tier2Snippets = 0;
  try {
    for await (const line of reader) {
      if (!line.trim()) continue;
      if (canFastPreFilter && !line.toLowerCase().includes(lowerQuery)) continue;
      const cleaned = compactSessionText(line).trim();
      if (!cleaned) continue;
      if (!cleaned.toLowerCase().includes(lowerQuery)) continue;
      const tier = classifyCompactedLineTier(cleaned);
      if (tier < bestTier) bestTier = tier;
      const snippet = extractSnippet(cleaned, lowerQuery);
      if (collected.length < maxSnippets) {
        collected.push({ snippet, tier });
        if (tier <= 2) tier2Snippets += 1;
      } else {
        let worstIndex = -1;
        let worstTier = tier;
        for (let idx = 0; idx < collected.length; idx += 1) {
          if (collected[idx]!.tier > worstTier) {
            worstTier = collected[idx]!.tier;
            worstIndex = idx;
          }
        }
        if (worstIndex >= 0) {
          collected[worstIndex] = { snippet, tier };
          if (tier <= 2) tier2Snippets += 1;
        }
      }
      if (collected.length >= maxSnippets && tier2Snippets >= maxSnippets) break;
    }
  } catch {
    // Skip unreadable/corrupt file rather than failing the whole workspace search.
  } finally {
    reader.close();
    stream.destroy();
  }
  collected.sort((left, right) => left.tier - right.tier);
  return { snippets: collected.map((entry) => entry.snippet), bestTier };
}

export async function readCompactedSessionLines(sessionPath: string): Promise<string[]> {
  if (!sessionPath || !existsSync(sessionPath)) return [];
  const stream = createReadStream(sessionPath, { encoding: "utf8" });
  const reader = createInterface({ input: stream, crlfDelay: Infinity });
  const compacted: string[] = [];
  try {
    for await (const line of reader) {
      if (!line.trim()) continue;
      const cleaned = compactSessionText(line).trim();
      if (cleaned) compacted.push(cleaned);
    }
  } finally {
    reader.close();
    stream.destroy();
  }
  return compacted;
}

export async function searchWorkspaceSessionItems(
  sessions: readonly WorkspaceChiefSessionItem[],
  query: string,
  options: number | { maxMatches?: number; sortBy?: WorkspaceChiefSearchSort } = DEFAULT_SEARCH_MATCHES,
): Promise<{
  matches: WorkspaceChiefSearchMatch[];
  hasMore: boolean;
  sortBy: WorkspaceChiefSearchSort;
  limit: number;
}> {
  const normalizedOptions = typeof options === "number" ? { maxMatches: options } : options;
  const sortBy: WorkspaceChiefSearchSort = normalizedOptions.sortBy === "recent" ? "recent" : "relevance";
  const limit = Math.max(
    1,
    Math.min(Math.floor(normalizedOptions.maxMatches ?? DEFAULT_SEARCH_MATCHES) || DEFAULT_SEARCH_MATCHES, MAX_SEARCH_MATCHES),
  );
  const trimmed = query.trim();
  if (!trimmed) return { matches: [], hasMore: false, sortBy, limit };
  const lowerQuery = trimmed.toLowerCase();
  // Safe raw-line pre-filter skips JSON.parse on non-matching lines when query
  // has no characters that JSON string serialization escapes.
  const canFastPreFilter = !/["\\\r\n]/.test(lowerQuery);

  if (sortBy === "recent") {
    const matches: WorkspaceChiefSearchMatch[] = [];
    let hasMore = false;
    for (const session of sessions) {
      const snippets: string[] = [];
      const titleMatched = session.title.toLowerCase().includes(lowerQuery);
      if (titleMatched) snippets.push(`标题命中：${session.title}`);
      const bodyLimit = MAX_SNIPPETS_PER_SESSION - snippets.length;
      if (bodyLimit > 0) {
        const body = await scanSessionBodyForQuery(session.path, lowerQuery, bodyLimit, canFastPreFilter);
        snippets.push(...body.snippets);
      }
      if (snippets.length === 0) continue;
      if (matches.length >= limit) {
        hasMore = true;
        break;
      }
      matches.push({ ...session, snippets });
    }
    return { matches, hasMore, sortBy, limit };
  }

  // Relevance mode: Tier 0 (exact title) > Tier 1 (title contains) >
  // Tier 2 (user message) > Tier 3 (assistant message) > Tier 4 (tool/other),
  // tie-broken by updatedAt desc (preserving incoming session order).
  const exactTitle: WorkspaceChiefSessionItem[] = [];
  const containsTitle: WorkspaceChiefSessionItem[] = [];
  const bodyCandidates: WorkspaceChiefSessionItem[] = [];
  for (const session of sessions) {
    const normalizedTitle = session.title.trim().toLowerCase();
    if (normalizedTitle === lowerQuery) exactTitle.push(session);
    else if (normalizedTitle.includes(lowerQuery)) containsTitle.push(session);
    else bodyCandidates.push(session);
  }

  const titleCandidates = [...exactTitle, ...containsTitle];
  const buildTitleMatch = async (session: WorkspaceChiefSessionItem): Promise<WorkspaceChiefSearchMatch> => {
    const snippets = [`标题命中：${session.title}`];
    const body = await scanSessionBodyForQuery(session.path, lowerQuery, MAX_SNIPPETS_PER_SESSION - 1, canFastPreFilter);
    snippets.push(...body.snippets);
    return { ...session, snippets };
  };

  if (titleCandidates.length > limit) {
    const matches: WorkspaceChiefSearchMatch[] = [];
    for (const session of titleCandidates.slice(0, limit)) {
      matches.push(await buildTitleMatch(session));
    }
    return { matches, hasMore: true, sortBy, limit };
  }

  const titleMatches: WorkspaceChiefSearchMatch[] = [];
  for (const session of titleCandidates) {
    titleMatches.push(await buildTitleMatch(session));
  }

  const remaining = limit - titleMatches.length;
  if (remaining === 0) {
    let hasMore = false;
    for (const session of bodyCandidates) {
      const body = await scanSessionBodyForQuery(session.path, lowerQuery, 1, canFastPreFilter);
      if (body.snippets.length > 0) {
        hasMore = true;
        break;
      }
    }
    return { matches: titleMatches, hasMore, sortBy, limit };
  }

  const bodyMatches: Array<{ match: WorkspaceChiefSearchMatch; tier: number }> = [];
  let tier2Count = 0;
  let hasMore = false;
  for (const session of bodyCandidates) {
    const body = await scanSessionBodyForQuery(session.path, lowerQuery, MAX_SNIPPETS_PER_SESSION, canFastPreFilter);
    if (body.snippets.length === 0) continue;
    bodyMatches.push({ match: { ...session, snippets: body.snippets }, tier: body.bestTier });
    if (body.bestTier <= 2) {
      tier2Count += 1;
      if (tier2Count > remaining) {
        hasMore = true;
        break;
      }
    }
  }

  bodyMatches.sort((left, right) => left.tier - right.tier);
  if (bodyMatches.length > remaining) hasMore = true;
  const matches = [...titleMatches, ...bodyMatches.slice(0, remaining).map((entry) => entry.match)];
  return { matches, hasMore, sortBy, limit };
}

export async function readWorkspaceSessionItem(
  session: WorkspaceChiefSessionItem,
  options: { tailLines?: number; offset?: number; limit?: number },
): Promise<WorkspaceChiefReadResult> {
  const lines = await readCompactedSessionLines(session.path);
  const totalLines = lines.length;
  if (totalLines === 0) {
    return { session, totalLines: 0, startLine: 0, endLine: 0, content: "" };
  }

  const limit = Math.max(1, Math.min(Math.floor(options.limit ?? DEFAULT_READ_LIMIT) || DEFAULT_READ_LIMIT, MAX_READ_LIMIT));
  let startIndex: number;
  let endIndex: number;

  if (typeof options.offset === "number" && Number.isFinite(options.offset) && options.offset >= 1) {
    startIndex = Math.min(totalLines, Math.floor(options.offset) - 1);
    endIndex = Math.min(totalLines, startIndex + limit);
  } else {
    const tail = Math.max(1, Math.min(Math.floor(options.tailLines ?? DEFAULT_READ_TAIL_LINES) || DEFAULT_READ_TAIL_LINES, MAX_READ_LIMIT));
    startIndex = Math.max(0, totalLines - tail);
    endIndex = totalLines;
  }

  const slice = lines.slice(startIndex, endIndex);
  const numbered = slice.map((line, index) => `${startIndex + index + 1}: ${line}`).join("\n");
  return {
    session,
    totalLines,
    startLine: slice.length ? startIndex + 1 : 0,
    endLine: slice.length ? startIndex + slice.length : 0,
    content: numbered,
  };
}

export function resolveWorkerSessionTarget(
  sessions: readonly WorkspaceChiefSessionItem[],
  target: { sessionPath?: string; sessionId?: string },
  normalizePath: (path: string) => string,
): WorkspaceChiefSessionItem | undefined {
  if (target.sessionPath?.trim()) {
    const normalizedTarget = normalizePath(target.sessionPath.trim());
    const byPath = sessions.find((item) => item.path && normalizePath(item.path) === normalizedTarget);
    if (byPath) return byPath;
  }
  if (target.sessionId?.trim()) {
    const id = target.sessionId.trim();
    return sessions.find((item) => item.id === id);
  }
  return undefined;
}

export function createWorkspaceChiefHost(deps: WorkspaceChiefHostDeps): WorkspaceChiefHost {
  const resolveTarget = async (
    cwd: string,
    target: { sessionPath?: string; sessionId?: string },
  ): Promise<WorkspaceChiefSessionItem | undefined> => {
    const live = deps.resolveLiveWorkerSession?.(cwd, target);
    if (live) return live;
    const sessions = await deps.listWorkerSessions(cwd, true);
    return resolveWorkerSessionTarget(sessions, target, deps.normalizePath);
  };

  return {
    async listSessions(cwd, options): Promise<WorkspaceChiefListResult> {
      const includeArchived = options?.includeArchived === true;
      const status: WorkspaceChiefListStatus = options?.status === "running" || options?.status === "idle"
        ? options.status
        : "all";
      const format: WorkspaceChiefListFormat = options?.format === "full" ? "full" : "compact";
      const offset = typeof options?.offset === "number" && Number.isFinite(options.offset)
        ? Math.max(0, Math.floor(options.offset))
        : 0;
      const limit = typeof options?.limit === "number" && Number.isFinite(options.limit)
        ? Math.max(1, Math.min(Math.floor(options.limit), MAX_LIST_LIMIT))
        : DEFAULT_LIST_LIMIT;
      const allSessions = await deps.listWorkerSessions(cwd, includeArchived);
      const runningCount = allSessions.filter((item) => item.running).length;
      const filtered = status === "running"
        ? allSessions.filter((item) => item.running)
        : status === "idle"
          ? allSessions.filter((item) => !item.running)
          : allSessions;
      const sessions = filtered.slice(offset, offset + limit);
      return {
        sessions,
        total: allSessions.length,
        filteredTotal: filtered.length,
        runningCount,
        offset,
        limit,
        hasMore: offset + sessions.length < filtered.length,
        status,
        format,
      };
    },
    async searchSessions(cwd, options): Promise<WorkspaceChiefSearchResult> {
      const sessions = await deps.listWorkerSessions(cwd, options.includeArchived !== false);
      const result = await searchWorkspaceSessionItems(sessions, options.query, {
        maxMatches: options.maxMatches,
        sortBy: options.sortBy,
      });
      return {
        query: options.query,
        matches: result.matches,
        hasMore: result.hasMore,
        sortBy: result.sortBy,
        limit: result.limit,
      };
    },
    async readSession(cwd, options) {
      const target = await resolveTarget(cwd, options);
      if (!target) {
        throw new Error("未在当前工作区找到目标普通会话（不支持跨工作区或读取总管自身）。");
      }
      return readWorkspaceSessionItem(target, options);
    },
    async createSession(cwd, options) {
      return deps.createWorkerSession(cwd, options);
    },
    async sendToSession(cwd, options) {
      return deps.sendToWorkerSession(cwd, options);
    },
    async stopSession(cwd, options) {
      return deps.stopWorkerSession(cwd, options);
    },
    async archiveSessions(cwd, options) {
      return deps.archiveWorkerSessions(cwd, options);
    },
    async restoreSessions(cwd, options) {
      return deps.restoreWorkerSessions(cwd, options);
    },
    async watchSession(cwd, options) {
      const target = await resolveTarget(cwd, options);
      if (!target) {
        throw new Error("未在当前工作区找到可监控的目标普通会话（不支持跨工作区或监控总管自身）。");
      }
      // Sample live turn-running state synchronously on the exact tick we insert
      // into watchHub — never trust the pre-await `target.running` snapshot.
      const currentlyRunning = Boolean(target.path && deps.isSessionRunning(target.path));
      const liveTarget: WorkspaceChiefSessionItem = { ...target, running: currentlyRunning };
      const { alreadySettled } = deps.watchHub.watch({
        watcherId: options.watcherId,
        monitorId: options.monitorId,
        workspace: deps.normalizePath(cwd),
        sessionPath: liveTarget.path,
        sessionId: liveTarget.id,
        title: liveTarget.title,
        repeat: options.repeat === true,
        onEvent: options.onEvent,
      }, currentlyRunning);
      deps.onLog?.("info", "watch_registered", {
        watcherId: options.watcherId,
        monitorId: options.monitorId,
        targetSessionId: liveTarget.id,
        targetRunning: currentlyRunning,
        repeat: options.repeat === true,
        alreadySettled: Boolean(alreadySettled),
      });
      return {
        session: liveTarget,
        ...(alreadySettled ? { alreadySettled } : {}),
      };
    },
    async unwatchSession(watcherId, monitorId) {
      const removed = deps.watchHub.unwatch(watcherId, monitorId);
      deps.onLog?.("info", "watch_removed", {
        watcherId,
        ...(monitorId ? { monitorId } : {}),
        removed,
      });
      return { removed };
    },
    async reconcileWatches(watcherId, monitorIds) {
      const events = deps.watchHub.reconcile(watcherId, monitorIds, deps.isSessionRunning);
      if (events.length > 0) {
        deps.onLog?.("warn", "watch_reconciled_idle", {
          watcherId,
          count: events.length,
          statuses: events.map((ev) => ev.status),
        });
      }
      return { events };
    },
  };
}
