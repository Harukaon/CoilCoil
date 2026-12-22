import { createHash } from "node:crypto";
import { basename } from "node:path";
import type { UsageRequest, UsageSource } from "../shared/usage-statistics";
import { outputTokensPerSecond } from "@coilcoil/workflow/extensions/response-speed.js";

export interface IndexedUsageRequest extends UsageRequest {
  /** Distinct from the displayed session: copied Pi fork entries retain one identity. */
  dedupKey: string;
  complete: boolean;
  cacheWrite1hTokens?: number;
  copied?: boolean;
  generationStartMs?: number;
  hiddenReasoning?: boolean;
}
export interface UsageParserState {
  sessionId: string;
  project: string;
  provider: string;
  model: string;
  source: UsageSource | "auto";
  subagent: boolean;
  lastAssistantKey?: string;
  pendingRequestId?: string;
  pendingMetrics?: { outputTokens: number; totalMs?: number; firstTokenMs?: number; generationStartMs?: number; hiddenReasoning?: boolean };
  forkTimestamp?: string;
}
export const usageObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const number = (value: unknown): number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
const text = (value: unknown): string | undefined => typeof value === "string" && value.trim() ? value : undefined;
const finite = (value: unknown): number | undefined => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
const formatters = new Map<string, Intl.DateTimeFormat>();

export function usageLocalDate(timestamp: string | number | Date, timezone?: string): string {
  const key = timezone ?? "local";
  let formatter = formatters.get(key);
  if (!formatter) { formatter = new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" }); formatters.set(key, formatter); }
  const parts = formatter.formatToParts(new Date(timestamp));
  return `${parts.find((part) => part.type === "year")!.value}-${parts.find((part) => part.type === "month")!.value}-${parts.find((part) => part.type === "day")!.value}`;
}

/** Validate untrusted ledger/index data before any arithmetic or aggregation. */
export function validUsageRequest(value: unknown): value is UsageRequest {
  if (!usageObject(value) || !["claude-code", "coil", "pi", "codex", "gemini", "opencode"].includes(String(value.source))
    || !["id", "sessionId", "messageId", "timestamp", "project", "provider", "model", "filePath"].every((key) => typeof value[key] === "string")
    || !Number.isFinite(Date.parse(value.timestamp as string))
    || !["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "totalTokens"].every((key) => typeof value[key] === "number" && Number.isSafeInteger(value[key]) && (value[key] as number) >= 0)) return false;
  const total = (value.inputTokens as number) + (value.outputTokens as number) + (value.cacheReadTokens as number) + (value.cacheWriteTokens as number);
  return Number.isSafeInteger(total) && total === value.totalTokens && (value.costUSD === undefined || finite(value.costUSD) !== undefined)
    && (value.origin === undefined || value.origin === "coil" || value.origin === "external");
}

export function normalizeIndexedUsage(value: UsageRequest & Partial<IndexedUsageRequest>, timezone?: string): IndexedUsageRequest {
  const result: IndexedUsageRequest = { ...value, dedupKey: value.dedupKey ?? value.id, complete: value.complete ?? true,
    date: usageLocalDate(value.timestamp, timezone), origin: value.origin ?? "external", costKind: value.costUSD === undefined ? "unknown" : value.costKind === "estimated" ? "estimated" : "reported" };
  result.durationMs = finite(value.durationMs); result.firstTokenMs = finite(value.firstTokenMs);
  result.generationStartMs = finite(value.generationStartMs);
  result.hiddenReasoning = value.hiddenReasoning === true ? true : undefined;
  result.tokensPerSecond = result.durationMs !== undefined && result.firstTokenMs !== undefined
    ? outputTokensPerSecond(result.outputTokens, result.durationMs, result.firstTokenMs, {
      generationStartMs: result.generationStartMs,
      hiddenReasoning: result.hiddenReasoning,
    })
    : undefined;
  return result;
}
export function initialUsageParserState(path: string, source: UsageSource | "auto"): UsageParserState {
  return { sessionId: basename(path, ".jsonl"), project: "（未知项目）", provider: "unknown", model: "unknown", source,
    subagent: /(?:^|[/\\])(?:subagents?|children)(?:[/\\]|$)/i.test(path) };
}

function instant(value: unknown, fallback?: unknown): string | undefined {
  const at = typeof value === "number" || typeof value === "string" ? new Date(value) : typeof fallback === "number" || typeof fallback === "string" ? new Date(fallback) : undefined;
  return at && Number.isFinite(at.getTime()) ? at.toISOString() : undefined;
}
function reportedCost(usage: Record<string, unknown>, record: Record<string, unknown>, message: Record<string, unknown>): number | undefined {
  if (usageObject(usage.cost)) {
    const total = finite(usage.cost.total);
    if (total !== undefined) return total;
    const parts = [usage.cost.input, usage.cost.output, usage.cost.cacheRead, usage.cost.cacheWrite];
    if (parts.some((value) => finite(value) !== undefined)) return parts.reduce<number>((sum, value) => sum + (finite(value) ?? 0), 0);
  }
  return finite(record.costUSD) ?? finite(message.costUSD) ?? finite(record.cost_usd);
}

/** Only metadata is retained. Neither prompts, tool output, nor assistant text enter the index. */
export function parseUsageRecord(record: unknown, state: UsageParserState, path: string, records: Map<string, IndexedUsageRequest>, timezone?: string): void {
  if (!usageObject(record)) return;
  if (record.type === "coil-usage-request" || typeof record.dedupKey === "string" && record.origin === "coil") {
    if (!validUsageRequest(record)) return;
    const value = normalizeIndexedUsage(record, timezone);
    value.origin = "coil";
    records.set(value.dedupKey, chooseUsageSnapshot(records.get(value.dedupKey), value));
    return;
  }
  if (text(record.cwd)) state.project = text(record.cwd)!;
  if (record.type === "session") {
    state.sessionId = text(record.id) ?? state.sessionId;
    if (state.source === "auto") state.source = "pi";
    state.forkTimestamp = text(record.parentSession) ? instant(record.timestamp) : undefined;
  }
  if (record.type === "model_change") {
    state.provider = text(record.provider) ?? state.provider;
    state.model = text(record.modelId) ?? text(record.model) ?? state.model;
    return;
  }
  if ((record.type === "custom" || record.type === "custom_message") && /subagent.*meta|child.*meta/.test(String(record.customType ?? ""))) state.subagent = true;
  if (record.type === "custom" && record.customType === "coilcoil-response-metrics" && usageObject(record.data)) {
    const metrics = record.data;
    const previous = state.lastAssistantKey ? records.get(state.lastAssistantKey) : undefined;
    // Pi emits extension message_end handlers before persisting the assistant:
    // metrics therefore normally precede the response they describe.
    // Modern request IDs are emitted before their assistant message, even if
    // the previous leaf happens to be an untimed response of the same size.
    // Only legacy, ID-less metrics can describe an already persisted response.
    if (!text(metrics.requestId) && previous && record.parentId === previous.messageId && previous.durationMs === undefined && number(metrics.outputTokens) === previous.outputTokens) {
      previous.durationMs = finite(metrics.totalMs);
      previous.firstTokenMs = finite(metrics.firstTokenMs);
      previous.generationStartMs = finite(metrics.generationStartMs);
      previous.hiddenReasoning = metrics.hiddenReasoning === true ? true : undefined;
      previous.tokensPerSecond = outputTokensPerSecond(previous.outputTokens, previous.durationMs ?? 0, previous.firstTokenMs, {
        generationStartMs: previous.generationStartMs,
        hiddenReasoning: previous.hiddenReasoning,
      });
    } else {
      state.pendingRequestId = text(metrics.requestId);
      state.pendingMetrics = {
        outputTokens: number(metrics.outputTokens),
        totalMs: finite(metrics.totalMs),
        firstTokenMs: finite(metrics.firstTokenMs),
        generationStartMs: finite(metrics.generationStartMs),
        hiddenReasoning: metrics.hiddenReasoning === true ? true : undefined,
      };
    }
    return;
  }
  const claude = record.type === "assistant" && usageObject(record.message);
  const piMessage = record.type === "message" && usageObject(record.message) && record.message.role === "assistant";
  const piUsage = ["usage", "compaction", "branch_summary"].includes(String(record.type)) && usageObject(record.usage);
  if (!claude && !piMessage && !piUsage) return;
  const message = usageObject(record.message) ? record.message : record;
  const usage = usageObject(message.usage) ? message.usage : undefined;
  if (!usage) return;
  const source = claude ? "claude-code" : state.source === "pi" ? "pi" : "coil";
  if (state.source === "auto") state.source = source;
  const timestamp = instant(message.timestamp, record.timestamp);
  if (!timestamp) return;
  const details = usageObject(record.details) ? record.details : {};
  const coilDetails = usageObject(details.coilcoil) ? details.coilcoil : {};
  const summaryIdentity = piUsage ? text(coilDetails.model) : undefined;
  const slash = summaryIdentity?.indexOf("/") ?? -1;
  const model = summaryIdentity && slash >= 0 ? summaryIdentity.slice(slash + 1) : text(message.model) ?? text(record.model) ?? state.model;
  if (model === "<synthetic>") return;
  const provider = summaryIdentity && slash >= 0 ? summaryIdentity.slice(0, slash) : text(message.provider) ?? text(record.provider) ?? (claude ? "Claude Code · 会话日志" : state.provider);
  const sessionId = text(record.sessionId) ?? state.sessionId;
  // Pi stores usage on API requests outside the visible conversation as well
  // (cache warming, compaction and branch summaries); those are real requests.
  const messageId = text(message.id) ?? text(record.id) ?? text(record.uuid)
    ?? createHash("sha256").update(JSON.stringify([timestamp, model, provider, usage])).digest("hex").slice(0, 24);
  const inputTokens = number(claude ? usage.input_tokens : usage.input);
  const outputTokens = number(claude ? usage.output_tokens : usage.output);
  const cacheReadTokens = number(claude ? usage.cache_read_input_tokens : usage.cacheRead);
  const creation = usageObject(usage.cache_creation) ? usage.cache_creation : {};
  const fields = claude ? [usage.input_tokens, usage.output_tokens, usage.cache_read_input_tokens, usage.cache_creation_input_tokens,
    creation.ephemeral_5m_input_tokens, creation.ephemeral_1h_input_tokens] : [usage.input, usage.output, usage.cacheRead, usage.cacheWrite];
  if (fields.some((value) => value !== undefined && (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0))) return;
  const cacheWrite1hTokens = claude ? number(creation.ephemeral_1h_input_tokens) : 0;
  const cacheWriteTokens = claude ? usage.cache_creation_input_tokens !== undefined ? number(usage.cache_creation_input_tokens)
    : number(creation.ephemeral_5m_input_tokens) + cacheWrite1hTokens : number(usage.cacheWrite);
  const totalTokens = inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens;
  if (!Number.isSafeInteger(totalTokens)) return;
  if (!totalTokens && !Object.keys(usage).some((key) => /input|output|totalTokens/.test(key))) return;
  const requestId = piMessage && state.pendingMetrics?.outputTokens === outputTokens ? state.pendingRequestId : undefined;
  const dedupKey = claude ? `${source}:${sessionId}:${messageId}` : requestId ? `coil:${requestId}`
    // Pi forks copy the original entries verbatim but create a new session
    // header. Timestamp/model disambiguate the short entry ids across clients.
    : `${source}:${messageId}:${timestamp}:${provider}:${model}`;
  if (piUsage && Array.isArray(details.componentUsageIds) && details.componentUsageIds.length
    && details.componentUsageIds.every((value) => typeof value === "string" && value.length > 0)) {
    // Successful summaries roll up the same already-accounted chunk requests.
    // Failed/cancelled chunks live only in the permanent per-request ledger.
    records.delete(dedupKey);
    return;
  }
  const costUSD = reportedCost(usage, record, message);
  const complete = !claude || message.stop_reason !== undefined && message.stop_reason !== null;
  const value: IndexedUsageRequest = {
    id: createHash("sha256").update(dedupKey).digest("hex").slice(0, 32), dedupKey, complete,
    source, sessionId, messageId, timestamp, date: usageLocalDate(timestamp, timezone), project: state.project,
    model, provider, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, totalTokens,
    costUSD, costKind: costUSD === undefined ? "unknown" : "reported", filePath: path, subagent: state.subagent,
    origin: source === "coil" ? "coil" : "external",
    ...(state.forkTimestamp && timestamp < state.forkTimestamp ? { copied: true } : {}),
    ...(cacheWrite1hTokens ? { cacheWrite1hTokens } : {}),
  };
  if (piMessage && state.pendingMetrics?.outputTokens === outputTokens) {
    value.durationMs = state.pendingMetrics.totalMs; value.firstTokenMs = state.pendingMetrics.firstTokenMs;
    value.generationStartMs = state.pendingMetrics.generationStartMs;
    value.hiddenReasoning = state.pendingMetrics.hiddenReasoning;
    value.tokensPerSecond = outputTokensPerSecond(outputTokens, value.durationMs ?? 0, value.firstTokenMs, {
      generationStartMs: value.generationStartMs,
      hiddenReasoning: value.hiddenReasoning,
    });
  }
  records.set(dedupKey, chooseUsageSnapshot(records.get(dedupKey), value));
  if (piMessage) { state.lastAssistantKey = dedupKey; state.pendingRequestId = undefined; state.pendingMetrics = undefined; }
}

export function chooseUsageSnapshot(previous: IndexedUsageRequest | undefined, candidate: IndexedUsageRequest): IndexedUsageRequest {
  if (!previous) return candidate;
  const origin = previous.origin === "coil" || candidate.origin === "coil" ? "coil" : "external";
  if (previous.complete !== candidate.complete) return { ...(candidate.complete ? candidate : previous), origin };
  if (candidate.outputTokens !== previous.outputTokens) return { ...(candidate.outputTokens > previous.outputTokens ? candidate : previous), origin };
  // Preserve timing metadata found only in the original session if a fork
  // copy carries the same usage without the matching custom metrics entry.
  const preferred = previous.copied && !candidate.copied ? candidate : previous;
  return { ...preferred, origin, ...(candidate.costUSD !== undefined && preferred.costUSD === undefined ? { costUSD: candidate.costUSD, costKind: candidate.costKind } : {}),
    ...(candidate.tokensPerSecond !== undefined && previous.tokensPerSecond === undefined ? { durationMs: candidate.durationMs, firstTokenMs: candidate.firstTokenMs, tokensPerSecond: candidate.tokensPerSecond } : {}) };
}
