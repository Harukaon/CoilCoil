// Keep the same sampling floor as cc-switch: short replies and buffered bursts
// do not provide a meaningful measurement of model generation speed.
export const SPEED_MIN_OUTPUT_TOKENS = 100;
export const SPEED_MIN_GENERATION_MS = 100;

/** Output tokens only; prompt and cache tokens are not generated output. */
export function outputTokensPerSecond(
  outputTokens: number,
  totalMs: number,
  firstTokenMs: number | undefined,
): number | undefined {
  if (!Number.isSafeInteger(outputTokens) || outputTokens < SPEED_MIN_OUTPUT_TOKENS
    || !Number.isFinite(totalMs) || totalMs < 0 || firstTokenMs === undefined
    || !Number.isFinite(firstTokenMs) || firstTokenMs < 0) return undefined;
  const generationMs = totalMs - firstTokenMs;
  if (generationMs < SPEED_MIN_GENERATION_MS) return undefined;
  const speed = outputTokens / (generationMs / 1_000);
  return Number.isFinite(speed) && speed > 0 ? speed : undefined;
}
