// Keep a conservative sampling floor so short replies and buffered tail bursts
// do not produce wildly inflated generation speeds.
export const SPEED_MIN_OUTPUT_TOKENS = 100;
export const SPEED_MIN_GENERATION_MS = 100;
export const SPEED_RELIABLE_STREAM_MS = 500;

// When a provider hides reasoning tokens (e.g. Anthropic redacted/adaptive thinking
// or OpenAI Responses reasoning without streamed deltas) or buffers tool-call JSON
// until the end of the turn, `outputTokens` still includes all generated tokens
// while `totalMs - firstTokenMs` only measures the short visible tail.
const HIDDEN_GENERATION_WAIT_RATIO = 0.65;
const HIDDEN_GENERATION_TAIL_TPS = 400;

export interface OutputSpeedOptions {
  /** Monotonic offset from request start when generation began (e.g. thinking_start). */
  generationStartMs?: number;
  /** True when the response billed reasoning tokens that were not streamed as deltas. */
  hiddenReasoning?: boolean;
}

/** Output tokens only; prompt and cache tokens are not generated output. */
export function outputTokensPerSecond(
  outputTokens: number,
  totalMs: number,
  firstTokenMs: number | undefined,
  options?: OutputSpeedOptions,
): number | undefined {
  if (!Number.isSafeInteger(outputTokens) || outputTokens < SPEED_MIN_OUTPUT_TOKENS
    || !Number.isFinite(totalMs) || totalMs < 0 || firstTokenMs === undefined
    || !Number.isFinite(firstTokenMs) || firstTokenMs < 0) return undefined;

  const rawGenerationMs = totalMs - firstTokenMs;
  if (rawGenerationMs < SPEED_MIN_GENERATION_MS) return undefined;

  const startMs = options?.generationStartMs !== undefined
    && Number.isFinite(options.generationStartMs)
    && options.generationStartMs >= 0
    && options.generationStartMs <= firstTokenMs
    ? options.generationStartMs
    : firstTokenMs;
  const generationMs = totalMs - startMs;
  const streamSpeed = outputTokens / (generationMs / 1_000);
  const totalSpeed = totalMs > 0 ? outputTokens / (totalMs / 1_000) : undefined;

  // If the visible streaming window is too short to separate real decode from
  // TCP/gateway burst flushing, or if hidden thinking dominated the pre-delta wait,
  // fall back to end-to-end output throughput (`outputTokens / totalMs`) so we
  // never divide tens of thousands of hidden tokens by a sub-second tail.
  const waitRatio = totalMs > 0 ? startMs / totalMs : 0;
  const distortedTail = options?.hiddenReasoning === true
    || generationMs < SPEED_RELIABLE_STREAM_MS
    || (waitRatio >= HIDDEN_GENERATION_WAIT_RATIO && streamSpeed > HIDDEN_GENERATION_TAIL_TPS);

  const speed = distortedTail && totalSpeed !== undefined ? totalSpeed : streamSpeed;
  return Number.isFinite(speed) && speed > 0 ? speed : undefined;
}
