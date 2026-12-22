import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { performance } from "node:perf_hooks";
import { randomUUID } from "node:crypto";
import { outputTokensPerSecond } from "./response-speed.js";
import { recordCoilUsage } from "./usage-ledger.js";

interface ResponseTiming {
  requestStartedAt: number;
  generationStartedAt?: number;
  firstTokenAt?: number;
  streamedThinkingChars: number;
}

interface ConversationTiming {
  startedAt: number;
}

interface ResponseMetricsEntry {
  requestId: string;
  firstTokenMs?: number;
  generationStartMs?: number;
  hiddenReasoning?: boolean;
  averageTokensPerSecond?: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalMs: number;
  turnDurationMs: number;
  timestamp: number;
  /**
   * The release that produced this response (set by the desktop app). A
   * conversation can span several releases when it is resumed after an update,
   * so the stamp goes on each response rather than once per session.
   */
  appVersion?: string;
}

const RESPONSE_METRICS_ENTRY_TYPE = "coilcoil-response-metrics";

function formatSeconds(milliseconds: number): string {
  return (Math.max(0, milliseconds) / 1_000).toFixed(2);
}

export function formatTurnDuration(milliseconds: number): string {
  const totalSeconds = Math.max(0, milliseconds) / 1_000;
  if (totalSeconds < 60) return `${totalSeconds.toFixed(2)}s`;

  const totalWholeSeconds = Math.round(totalSeconds);
  const seconds = totalWholeSeconds % 60;
  const totalMinutes = Math.floor(totalWholeSeconds / 60);
  if (totalMinutes < 60) return `${totalMinutes}m${seconds}s`;

  const roundedMinutes = Math.round(totalSeconds / 60);
  const hours = Math.floor(roundedMinutes / 60);
  const minutes = roundedMinutes % 60;
  return `${hours}h${minutes}m`;
}

function formatTokens(tokens: number): string {
  if (tokens < 1_000) return String(tokens);
  if (tokens < 10_000) return `${(tokens / 1_000).toFixed(1)}k`;
  return `${Math.round(tokens / 1_000)}k`;
}

function isStreamStart(type: string): boolean {
  return type === "thinking_start" || type === "text_start" || type === "toolcall_start";
}

function isTokenDelta(type: string, delta: unknown): boolean {
  return (
    (type === "text_delta" ||
      type === "thinking_delta" ||
      type === "toolcall_delta") &&
    typeof delta === "string" &&
    delta.length > 0
  );
}

export default function responseMetricsExtension(pi: ExtensionAPI): void {
  let current: ResponseTiming | undefined;
  let conversation: ConversationTiming | undefined;
  let lastResponseMetrics: string | undefined;

  pi.on("before_agent_start", () => {
    conversation = { startedAt: performance.now() };
    lastResponseMetrics = undefined;
  });

  pi.on("before_provider_request", () => {
    current = { requestStartedAt: performance.now(), streamedThinkingChars: 0 };
  });

  pi.on("message_update", (event) => {
    if (!current) return;
    const streamEvent = event.assistantMessageEvent;
    const delta = "delta" in streamEvent ? streamEvent.delta : undefined;
    if (streamEvent.type === "thinking_delta" && typeof delta === "string") {
      current.streamedThinkingChars += delta.trim().length;
    }
    if (current.generationStartedAt === undefined && (isStreamStart(streamEvent.type) || isTokenDelta(streamEvent.type, delta))) {
      current.generationStartedAt = performance.now();
    }
    if (current.firstTokenAt === undefined && isTokenDelta(streamEvent.type, delta)) {
      current.firstTokenAt = performance.now();
    }
  });

  pi.on("message_end", (event, ctx) => {
    if (event.message.role !== "assistant" || !current) return;

    const endedAt = performance.now();
    const outputTokens = event.message.usage.output;
    const reasoningTokens = typeof event.message.usage.reasoning === "number" && Number.isSafeInteger(event.message.usage.reasoning)
      ? event.message.usage.reasoning
      : 0;
    const firstTokenAt = current.firstTokenAt;
    const generationStartedAt = current.generationStartedAt;
    const totalMs = Math.max(0, endedAt - current.requestStartedAt);
    const firstTokenMs = firstTokenAt === undefined ? undefined : firstTokenAt - current.requestStartedAt;
    const generationStartMs = generationStartedAt === undefined ? undefined : generationStartedAt - current.requestStartedAt;
    // Detect unstreamed/redacted reasoning tokens when the stream did not open
    // an earlier thinking block before the visible tail arrived.
    const capturedEarlierThinkingStart = generationStartMs !== undefined
      && firstTokenMs !== undefined
      && firstTokenMs - generationStartMs >= 250;
    const hiddenReasoning = reasoningTokens >= 50
      && current.streamedThinkingChars < Math.max(20, reasoningTokens * 0.5)
      && !capturedEarlierThinkingStart;
    const averageTokensPerSecond = outputTokensPerSecond(outputTokens, totalMs, firstTokenMs, {
      generationStartMs,
      hiddenReasoning,
    });

    const metrics: ResponseMetricsEntry = {
      requestId: randomUUID(),
      firstTokenMs,
      ...(generationStartMs !== undefined && generationStartMs !== firstTokenMs ? { generationStartMs } : {}),
      ...(hiddenReasoning ? { hiddenReasoning: true } : {}),
      averageTokensPerSecond,
      inputTokens: event.message.usage.input,
      outputTokens,
      cacheReadTokens: event.message.usage.cacheRead,
      cacheWriteTokens: event.message.usage.cacheWrite,
      totalMs,
      turnDurationMs: conversation ? Math.max(0, endedAt - conversation.startedAt) : totalMs,
      timestamp: Date.now(),
      ...(process.env.COILCOIL_APP_VERSION ? { appVersion: process.env.COILCOIL_APP_VERSION } : {}),
    };

    // Persist each provider response as soon as it finishes. The desktop
    // runtime projects custom entries immediately, so request history and
    // token usage no longer wait for the complete agent/tool loop to settle.
    pi.appendEntry<ResponseMetricsEntry>(RESPONSE_METRICS_ENTRY_TYPE, metrics);
    if (process.env.COILCOIL_USAGE_LEDGER_FILE) recordCoilUsage({
      requestId: metrics.requestId, sessionId: ctx.sessionManager.getSessionId(),
      timestamp: event.message.timestamp ?? metrics.timestamp, project: ctx.cwd,
      provider: event.message.provider, model: event.message.responseModel ?? event.message.model, usage: event.message.usage,
      filePath: ctx.sessionManager.getSessionFile(), durationMs: totalMs, firstTokenMs,
      generationStartMs: generationStartMs !== undefined && generationStartMs !== firstTokenMs ? generationStartMs : undefined,
      hiddenReasoning: hiddenReasoning || undefined,
      tokensPerSecond: averageTokensPerSecond,
    });

    if (ctx.hasUI) {
      const firstToken = firstTokenAt === undefined
        ? "—"
        : `${formatSeconds(firstTokenAt - current.requestStartedAt)}s`;
      const average = averageTokensPerSecond === undefined
        ? "—"
        : `${averageTokensPerSecond.toFixed(1)}t/s`;
      lastResponseMetrics =
        `${firstToken} ${average} ${formatTokens(outputTokens)}t/${formatSeconds(totalMs)}s`;
      ctx.ui.setStatus(
        "response-metrics",
        lastResponseMetrics,
      );
    }

    current = undefined;
  });

  pi.on("agent_settled", (_event, ctx) => {
    if (!conversation) return;

    const turnDurationMs = performance.now() - conversation.startedAt;

    const turnDuration = `轮${formatTurnDuration(
      turnDurationMs,
    )}`;
    if (ctx.hasUI) {
      ctx.ui.setStatus(
        "response-metrics",
        lastResponseMetrics
          ? `${lastResponseMetrics} ${turnDuration}`
          : turnDuration,
      );
    }

    conversation = undefined;
  });

  pi.on("session_shutdown", () => {
    current = undefined;
    conversation = undefined;
    lastResponseMetrics = undefined;
  });

  const recordSummary = (entry: { id: string; timestamp: string; usage?: Parameters<typeof recordCoilUsage>[0]["usage"]; details?: unknown }, ctx: ExtensionContext) => {
    if (!process.env.COILCOIL_USAGE_LEDGER_FILE || !entry.usage) return;
    const details = entry.details && typeof entry.details === "object" ? entry.details as Record<string, unknown> : {};
    if (Array.isArray(details.componentUsageIds) && details.componentUsageIds.length
      && details.componentUsageIds.every((id) => typeof id === "string" && id.length > 0)) return;
    const coilcoil = details.coilcoil && typeof details.coilcoil === "object" ? details.coilcoil as Record<string, unknown> : {};
    const actual = typeof coilcoil.model === "string" && coilcoil.model.includes("/") ? coilcoil.model : undefined;
    const split = actual?.indexOf("/") ?? -1;
    const provider = actual ? actual.slice(0, split) : ctx.model?.provider ?? "unknown", model = actual ? actual.slice(split + 1) : ctx.model?.id ?? "unknown";
    recordCoilUsage({ requestId: entry.id, sessionId: ctx.sessionManager.getSessionId(), timestamp: entry.timestamp,
      project: ctx.cwd, provider, model, usage: entry.usage, filePath: ctx.sessionManager.getSessionFile(),
      dedupKey: `coil:${entry.id}:${new Date(entry.timestamp).toISOString()}:${provider}:${model}` });
  };
  pi.on("session_compact", (event, ctx) => recordSummary(event.compactionEntry, ctx));
  pi.on("session_tree", (event, ctx) => { if (event.summaryEntry) recordSummary(event.summaryEntry, ctx); });
}
