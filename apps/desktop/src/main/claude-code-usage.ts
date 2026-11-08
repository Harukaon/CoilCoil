import type { TokenUsage } from "@coilcoil/runtime-protocol";

const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const tokens = (value: unknown): number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;

export function isValidTokenUsage(value: unknown): value is TokenUsage {
  return object(value) && ["input", "output", "cacheRead", "cacheWrite", "total"].every((key) =>
    typeof value[key] === "number" && Number.isSafeInteger(value[key]) && value[key] >= 0)
    && value.total === Number(value.input) + Number(value.output) + Number(value.cacheRead) + Number(value.cacheWrite);
}

export function readClaudeCodeTokenUsage(value: unknown): TokenUsage | undefined {
  if (!object(value)) return undefined;
  const input = tokens(value.input_tokens), output = tokens(value.output_tokens), cacheRead = tokens(value.cache_read_input_tokens);
  const cacheWrite = value.cache_creation_input_tokens === undefined && object(value.cache_creation)
    ? tokens(value.cache_creation.ephemeral_5m_input_tokens) + tokens(value.cache_creation.ephemeral_1h_input_tokens)
    : tokens(value.cache_creation_input_tokens);
  const total = input + output + cacheRead + cacheWrite;
  return Number.isSafeInteger(total) ? { input, output, cacheRead, cacheWrite, total } : undefined;
}

interface RequestUsage { usage: TokenUsage; complete: boolean }

/** Claude writes multiple content blocks for one message; usage is cumulative. */
export class ClaudeCodeUsageAccumulator {
  private readonly requests: Map<string, RequestUsage>;
  private readonly totals: TokenUsage;
  private count: number;

  constructor(previous?: ClaudeCodeUsageAccumulator) {
    this.requests = new Map(previous?.requests);
    this.totals = previous ? { ...previous.totals } : { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
    this.count = previous?.count ?? 0;
  }

  accept(record: Record<string, unknown>): void {
    if (record.type !== "assistant" || !object(record.message)) return;
    const message = record.message;
    if (typeof message.id !== "string" || !message.id || message.model === "<synthetic>") return;
    const usage = readClaudeCodeTokenUsage(message.usage);
    if (!usage || usage.total === 0) return;
    const complete = typeof message.stop_reason === "string" && Boolean(message.stop_reason);
    const previous = this.requests.get(message.id);
    if (previous && (previous.complete && !complete || previous.complete === complete && usage.output <= previous.usage.output)) return;
    const keys = ["input", "output", "cacheRead", "cacheWrite", "total"] as const;
    const next = { ...this.totals };
    for (const key of keys) next[key] += usage[key] - (previous?.usage[key] ?? 0);
    if (!isValidTokenUsage(next)) return;
    Object.assign(this.totals, next);
    if (!previous) this.count++;
    this.requests.set(message.id, { usage, complete });
  }

  summary(): { tokenUsage: TokenUsage; requestCount: number } {
    return { tokenUsage: { ...this.totals }, requestCount: this.count };
  }
}
