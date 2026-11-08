import { recordCoilUsage, type CoilUsageLedgerRecord } from "@coilcoil/workflow/extensions/usage-ledger.js";
import type { ActiveSession } from "./runtime-state.js";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { randomUUID } from "node:crypto";

/** Cache warming bypasses assistant message_end, but its live persisted entry is a real API request. */
export function recordRuntimeUsageEntry(entry: unknown, active: Pick<ActiveSession, "session" | "cwd">, file?: string): boolean {
  if (!file && !process.env.COILCOIL_USAGE_LEDGER_FILE) return false;
  if (!entry || typeof entry !== "object") return false;
  const value = entry as Record<string, unknown>;
  if (value.type !== "usage" || typeof value.id !== "string" || typeof value.timestamp !== "string"
    || !Number.isFinite(Date.parse(value.timestamp)) || typeof value.provider !== "string" || typeof value.model !== "string"
    || !value.usage || typeof value.usage !== "object") return false;
  return recordCoilUsage({ requestId: value.id, sessionId: active.session.sessionManager.getSessionId(), timestamp: value.timestamp,
    project: active.cwd, provider: value.provider, model: value.model,
    usage: value.usage as CoilUsageLedgerRecord["usage"], filePath: active.session.sessionManager.getSessionFile(),
    dedupKey: `coil:${value.id}:${new Date(value.timestamp).toISOString()}:${value.provider}:${value.model}` }, file);
}

/** Small background responses such as session naming also bypass message_end. */
export function recordRuntimeModelResponse(message: AssistantMessage, active: Pick<ActiveSession, "session" | "cwd">, purpose: string, file?: string): boolean {
  if (!file && !process.env.COILCOIL_USAGE_LEDGER_FILE) return false;
  return recordCoilUsage({ requestId: `${purpose}:${randomUUID()}`, sessionId: active.session.sessionManager.getSessionId(),
    timestamp: message.timestamp, project: active.cwd, provider: message.provider, model: message.responseModel ?? message.model,
    usage: message.usage, filePath: active.session.sessionManager.getSessionFile(), durationMs: message.durationMs }, file);
}
