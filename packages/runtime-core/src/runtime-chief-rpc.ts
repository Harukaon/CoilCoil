import type { EventBusController, SessionManager } from "@earendil-works/pi-coding-agent";
import type { SessionOrigin, SessionRole } from "@coilcoil/runtime-protocol";
import { memorySessionRead } from "@coilcoil/workflow/extensions/memory-session-read.ts";
import { basename } from "node:path";
import {
  SESSION_ORIGIN_ENTRY_TYPE,
  SESSION_ROLE_ENTRY_TYPE,
  WORKSPACE_CHIEF_RPC_REPLY_PREFIX,
  WORKSPACE_CHIEF_RPC_REQUEST_CHANNEL,
  WORKSPACE_CHIEF_SESSION_EVENT_CHANNEL,
} from "./runtime-constants.js";
import { SESSION_TITLE_MANUAL_ENTRY_TYPE } from "./session-title.js";
import { errorMessage, isRecord } from "./runtime-utils.js";

export type WorkspaceChiefRpcAction = "list" | "search" | "read" | "create" | "send" | "stop" | "archive" | "restore" | "watch" | "unwatch" | "reconcile";

export interface WorkspaceChiefWatchEvent {
  monitorId: string;
  sessionId: string;
  sessionPath: string;
  title: string;
  status: "completed" | "failed" | "aborted" | "idle";
  reason: string;
  preview: string;
  messageCount?: number;
  at: number;
}

export interface WorkspaceChiefRpcRequest {
  version: 1;
  requestId: string;
  action: WorkspaceChiefRpcAction;
  params?: Record<string, unknown>;
  cwd?: string;
}

export type WorkspaceChiefListStatus = "all" | "running" | "idle";
export type WorkspaceChiefListFormat = "compact" | "full";
export type WorkspaceChiefSearchSort = "relevance" | "recent";

export interface WorkspaceChiefHost {
  listSessions(cwd: string, options?: {
    includeArchived?: boolean;
    limit?: number;
    offset?: number;
    status?: WorkspaceChiefListStatus;
    format?: WorkspaceChiefListFormat;
  }): Promise<unknown>;
  searchSessions(cwd: string, options: {
    query: string;
    includeArchived?: boolean;
    maxMatches?: number;
    sortBy?: WorkspaceChiefSearchSort;
  }): Promise<unknown>;
  readSession(cwd: string, options: {
    sessionPath?: string;
    sessionId?: string;
    tailLines?: number;
    offset?: number;
    limit?: number;
  }): Promise<unknown>;
  createSession(cwd: string, options: {
    title?: string;
    prompt?: string;
    start?: boolean;
    idempotencyKey?: string;
  }): Promise<unknown>;
  sendToSession(cwd: string, options: {
    sessionPath?: string;
    sessionId?: string;
    message: string;
    queue?: boolean;
  }): Promise<unknown>;
  stopSession(cwd: string, options: {
    sessionPath?: string;
    sessionId?: string;
    message?: string;
  }): Promise<unknown>;
  archiveSessions(cwd: string, options: {
    sessionPath?: string;
    sessionId?: string;
    sessionPaths?: string[];
    sessionIds?: string[];
  }): Promise<unknown>;
  restoreSessions(cwd: string, options: {
    sessionPath?: string;
    sessionId?: string;
    sessionPaths?: string[];
    sessionIds?: string[];
  }): Promise<unknown>;
  watchSession(cwd: string, options: {
    watcherId: string;
    monitorId: string;
    sessionPath?: string;
    sessionId?: string;
    repeat?: boolean;
    onEvent: (event: WorkspaceChiefWatchEvent) => void;
  }): Promise<unknown>;
  unwatchSession(watcherId: string, monitorId?: string): Promise<unknown>;
  reconcileWatches?(watcherId: string, monitorIds: string[]): Promise<unknown>;
}

export function workspaceChiefRpcReplyChannel(requestId: string): string {
  return `${WORKSPACE_CHIEF_RPC_REPLY_PREFIX}${requestId}`;
}

export function sessionRoleFromEntries(entries: readonly unknown[]): SessionRole | undefined {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (!isRecord(entry)) continue;
    if (entry.type === "custom" && entry.customType === SESSION_ROLE_ENTRY_TYPE && isRecord(entry.data)) {
      if (entry.data.role === "chief") return "chief";
    }
  }
  return undefined;
}

/** The origin one entry records for the session it is read from; undefined for anything else. */
export function sessionOriginOfEntry(entry: unknown, sessionId: string): SessionOrigin | undefined {
  if (!isRecord(entry) || entry.type !== "custom" || entry.customType !== SESSION_ORIGIN_ENTRY_TYPE) return undefined;
  if (!isRecord(entry.data) || entry.data.sessionId !== sessionId) return undefined;
  return entry.data.origin === "chief" ? "chief" : undefined;
}

export function sessionOriginOf(sessionManager: SessionManager): SessionOrigin | undefined {
  const sessionId = sessionManager.getSessionId();
  for (const entry of sessionManager.getEntries()) {
    const origin = sessionOriginOfEntry(entry, sessionId);
    if (origin) return origin;
  }
  return undefined;
}

export function markSessionOrigin(sessionManager: SessionManager, origin: SessionOrigin): SessionManager {
  sessionManager.appendCustomEntry(SESSION_ORIGIN_ENTRY_TYPE, { version: 1, origin, sessionId: sessionManager.getSessionId() });
  return sessionManager;
}

export function markChiefSessionManager(sessionManager: SessionManager, cwd: string): SessionManager {
  const workspaceName = basename(cwd) || "工作区";
  sessionManager.appendCustomEntry(SESSION_ROLE_ENTRY_TYPE, { version: 1, role: "chief" });
  sessionManager.appendSessionInfo(`${workspaceName} · 总管`);
  sessionManager.appendCustomEntry(SESSION_TITLE_MANUAL_ENTRY_TYPE, { version: 1 });
  return sessionManager;
}

/** Compact JSONL transcript text for Chief search/read (strips base64 images & thinking noise). */
export function compactSessionText(raw: string): string {
  return memorySessionRead(raw);
}

function parseRequest(raw: unknown): WorkspaceChiefRpcRequest | undefined {
  if (!isRecord(raw) || raw.version !== 1) return undefined;
  if (typeof raw.requestId !== "string" || !raw.requestId.trim()) return undefined;
  const action = raw.action;
  if (
    action !== "list" && action !== "search" && action !== "read"
    && action !== "create" && action !== "send" && action !== "stop" && action !== "archive" && action !== "restore"
    && action !== "watch" && action !== "unwatch" && action !== "reconcile"
  ) {
    return undefined;
  }
  return {
    version: 1,
    requestId: raw.requestId.trim(),
    action,
    params: isRecord(raw.params) ? raw.params : undefined,
    cwd: typeof raw.cwd === "string" ? raw.cwd : undefined,
  };
}

function optionalString(params: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = params?.[key];
  return typeof value === "string" ? value : undefined;
}

function optionalNumber(params: Record<string, unknown> | undefined, key: string): number | undefined {
  const value = params?.[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function optionalBoolean(params: Record<string, unknown> | undefined, key: string): boolean | undefined {
  const value = params?.[key];
  return typeof value === "boolean" ? value : undefined;
}

function optionalStringArray(params: Record<string, unknown> | undefined, key: string): string[] | undefined {
  const value = params?.[key];
  if (!Array.isArray(value)) return undefined;
  const items = value
    .filter((entry): entry is string => typeof entry === "string")
    .map((entry) => entry.trim())
    .filter(Boolean);
  return items.length > 0 ? items : undefined;
}

/**
 * Bind Workspace Chief session-coordination RPC onto a Chief session's event bus.
 *
 * `expectedCwd` is always enforced server-side so a Chief session can never cross
 * into another workspace's conversations, regardless of any payload field.
 */
export function installWorkspaceChiefRpc(
  host: WorkspaceChiefHost,
  eventBus: EventBusController,
  expectedCwd: string,
  ensureActive: () => void,
  watcherId = expectedCwd,
): void {
  eventBus.on(WORKSPACE_CHIEF_RPC_REQUEST_CHANNEL, async (raw: unknown) => {
    const request = parseRequest(raw);
    if (!request) return;
    const replyChannel = workspaceChiefRpcReplyChannel(request.requestId);
    const replyOk = (data: unknown): void => {
      eventBus.emit(replyChannel, { version: 1, requestId: request.requestId, success: true, data });
    };
    const replyError = (message: string): void => {
      eventBus.emit(replyChannel, { version: 1, requestId: request.requestId, success: false, error: { message } });
    };
    try {
      ensureActive();
    } catch {
      replyError("工作区总管会话已失效，请重新打开。");
      return;
    }
    const params = request.params;
    try {
      switch (request.action) {
        case "list": {
          const rawStatus = optionalString(params, "status");
          const status: WorkspaceChiefListStatus | undefined = rawStatus === "running" || rawStatus === "idle" || rawStatus === "all"
            ? rawStatus
            : undefined;
          const rawFormat = optionalString(params, "format");
          const format: WorkspaceChiefListFormat | undefined = rawFormat === "compact" || rawFormat === "full"
            ? rawFormat
            : undefined;
          replyOk(await host.listSessions(expectedCwd, {
            includeArchived: optionalBoolean(params, "includeArchived"),
            limit: optionalNumber(params, "limit"),
            offset: optionalNumber(params, "offset"),
            status,
            format,
          }));
          return;
        }
        case "search": {
          const query = optionalString(params, "query")?.trim();
          if (!query) throw new Error("search 需要提供 query 关键词。");
          const rawSortBy = optionalString(params, "sortBy");
          const sortBy: WorkspaceChiefSearchSort | undefined = rawSortBy === "recent" || rawSortBy === "relevance"
            ? rawSortBy
            : undefined;
          replyOk(await host.searchSessions(expectedCwd, {
            query,
            includeArchived: optionalBoolean(params, "includeArchived"),
            maxMatches: optionalNumber(params, "maxMatches"),
            sortBy,
          }));
          return;
        }
        case "read": {
          replyOk(await host.readSession(expectedCwd, {
            sessionPath: optionalString(params, "sessionPath")?.trim() || undefined,
            sessionId: optionalString(params, "sessionId")?.trim() || undefined,
            tailLines: optionalNumber(params, "tailLines"),
            offset: optionalNumber(params, "offset"),
            limit: optionalNumber(params, "limit"),
          }));
          return;
        }
        case "create": {
          replyOk(await host.createSession(expectedCwd, {
            title: optionalString(params, "title")?.trim() || undefined,
            prompt: optionalString(params, "prompt")?.trim() || undefined,
            start: optionalBoolean(params, "start"),
            idempotencyKey: optionalString(params, "idempotencyKey")?.trim() || undefined,
          }));
          return;
        }
        case "send": {
          const message = optionalString(params, "message")?.trim();
          if (!message) throw new Error("send 需要提供 message 内容。");
          replyOk(await host.sendToSession(expectedCwd, {
            sessionPath: optionalString(params, "sessionPath")?.trim() || undefined,
            sessionId: optionalString(params, "sessionId")?.trim() || undefined,
            message,
            queue: optionalBoolean(params, "queue"),
          }));
          return;
        }
        case "stop": {
          replyOk(await host.stopSession(expectedCwd, {
            sessionPath: optionalString(params, "sessionPath")?.trim() || undefined,
            sessionId: optionalString(params, "sessionId")?.trim() || undefined,
            message: optionalString(params, "message")?.trim() || undefined,
          }));
          return;
        }
        case "archive": {
          replyOk(await host.archiveSessions(expectedCwd, {
            sessionPath: optionalString(params, "sessionPath")?.trim() || undefined,
            sessionId: optionalString(params, "sessionId")?.trim() || undefined,
            sessionPaths: optionalStringArray(params, "sessionPaths"),
            sessionIds: optionalStringArray(params, "sessionIds"),
          }));
          return;
        }
        case "restore": {
          replyOk(await host.restoreSessions(expectedCwd, {
            sessionPath: optionalString(params, "sessionPath")?.trim() || undefined,
            sessionId: optionalString(params, "sessionId")?.trim() || undefined,
            sessionPaths: optionalStringArray(params, "sessionPaths"),
            sessionIds: optionalStringArray(params, "sessionIds"),
          }));
          return;
        }
        case "watch": {
          const monitorId = optionalString(params, "monitorId")?.trim();
          if (!monitorId) throw new Error("watch 需要提供 monitorId。");
          replyOk(await host.watchSession(expectedCwd, {
            watcherId,
            monitorId,
            sessionPath: optionalString(params, "sessionPath")?.trim() || undefined,
            sessionId: optionalString(params, "sessionId")?.trim() || undefined,
            repeat: optionalBoolean(params, "repeat"),
            onEvent: (event) => {
              try {
                ensureActive();
                eventBus.emit(WORKSPACE_CHIEF_SESSION_EVENT_CHANNEL, event);
              } catch {
                // Retired chief session; ignore late callbacks.
              }
            },
          }));
          return;
        }
        case "unwatch": {
          const monitorId = optionalString(params, "monitorId")?.trim() || undefined;
          replyOk(await host.unwatchSession(watcherId, monitorId));
          return;
        }
        case "reconcile": {
          const monitorIds = optionalStringArray(params, "monitorIds") ?? [];
          replyOk(host.reconcileWatches ? await host.reconcileWatches(watcherId, monitorIds) : { events: [] });
          return;
        }
      }
    } catch (error) {
      replyError(errorMessage(error));
    }
  });
}
