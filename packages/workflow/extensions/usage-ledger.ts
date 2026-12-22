import { appendFileSync, mkdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname } from "node:path";

interface Usage { input: number; output: number; cacheRead: number; cacheWrite: number; cost?: { total?: number } }
export interface CoilUsageLedgerRecord {
  requestId: string;
  sessionId: string;
  timestamp: number | string;
  project: string;
  provider: string;
  model: string;
  usage: Usage;
  filePath?: string;
  durationMs?: number;
  firstTokenMs?: number;
  generationStartMs?: number;
  hiddenReasoning?: boolean;
  tokensPerSecond?: number;
  /** Summary calls have their own persisted entry identity. */
  dedupKey?: string;
}

/** Append accounting metadata independently of the deletable conversation log. */
export function recordCoilUsage(record: CoilUsageLedgerRecord, file = process.env.COILCOIL_USAGE_LEDGER_FILE): boolean {
  if (!file) return false;
  const at = new Date(record.timestamp);
  const usage = record.usage;
  if (!record.requestId || !record.sessionId || !Number.isFinite(at.getTime())
    || ![usage.input, usage.output, usage.cacheRead, usage.cacheWrite].every(value => Number.isSafeInteger(value) && value >= 0)) return false;
  const total = usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
  if (!Number.isSafeInteger(total)) return false;
  const costUSD = typeof usage.cost?.total === "number" && Number.isFinite(usage.cost.total) && usage.cost.total >= 0 ? usage.cost.total : undefined;
  const dedupKey = record.dedupKey ?? `coil:${record.requestId}`;
  const value = {
    type: "coil-usage-request", id: createHash("sha256").update(dedupKey).digest("hex").slice(0, 32),
    requestId: record.requestId, dedupKey, source: "coil", origin: "coil", sessionId: record.sessionId, messageId: record.requestId,
    timestamp: at.toISOString(), project: record.project, provider: record.provider, model: record.model,
    inputTokens: usage.input, outputTokens: usage.output, cacheReadTokens: usage.cacheRead, cacheWriteTokens: usage.cacheWrite, totalTokens: total,
    costUSD, costKind: costUSD === undefined ? "unknown" : "reported", filePath: record.filePath ?? "",
    subagent: /(?:^|[/\\])subagents(?:[/\\]|$)/.test(record.filePath ?? ""),
    ...(Number.isFinite(record.durationMs) && record.durationMs! >= 0 ? { durationMs: record.durationMs } : {}),
    ...(Number.isFinite(record.firstTokenMs) && record.firstTokenMs! >= 0 ? { firstTokenMs: record.firstTokenMs } : {}),
    ...(Number.isFinite(record.generationStartMs) && record.generationStartMs! >= 0 ? { generationStartMs: record.generationStartMs } : {}),
    ...(record.hiddenReasoning ? { hiddenReasoning: true } : {}),
    ...(Number.isFinite(record.tokensPerSecond) && record.tokensPerSecond! > 0 ? { tokensPerSecond: record.tokensPerSecond } : {}),
  };
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    appendFileSync(file, `${JSON.stringify(value)}\n`, { encoding: "utf8", mode: 0o600 });
    return true;
  } catch {
    // Accounting failures must not interrupt a provider response or the agent.
    console.warn("Coil request usage could not be saved to the accounting ledger.");
    return false;
  }
}
