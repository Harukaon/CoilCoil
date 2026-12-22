import assert from "node:assert/strict";
import test from "node:test";
import { responseMetricsFromData } from "../src/session-values.js";

const metrics = {
  outputTokens: 400, totalMs: 5_000, turnDurationMs: 8_000, timestamp: 1_000,
  firstTokenMs: 1_000, averageTokensPerSecond: 4_000_000,
};

test("restoring response metrics recomputes legacy speed from its generation window", () => {
  assert.equal(responseMetricsFromData(metrics)?.averageTokensPerSecond, 100);
  assert.equal(responseMetricsFromData({ ...metrics, averageTokensPerSecond: undefined })?.averageTokensPerSecond, 100);
  // Historical hidden-thinking spike (33,212 tokens with 385.3s wait and 1.0s visible tail)
  // recomputes to ~86 tok/s instead of restoring 33,235 tok/s.
  const spike = responseMetricsFromData({
    outputTokens: 33_212, totalMs: 386_321, turnDurationMs: 386_321, timestamp: 2_000,
    firstTokenMs: 385_321, averageTokensPerSecond: 33_235.2,
  });
  assert.equal(Math.round(spike?.averageTokensPerSecond ?? 0), 86);
});

test("short or missing timing cannot reintroduce legacy speed spikes", () => {
  for (const patch of [
    { totalMs: 1_001 }, { outputTokens: 15 }, { firstTokenMs: undefined },
    { firstTokenMs: null }, { firstTokenMs: -1 }, { firstTokenMs: 6_000 },
  ]) assert.equal(responseMetricsFromData({ ...metrics, ...patch })?.averageTokensPerSecond, undefined);
  assert.equal(responseMetricsFromData({ ...metrics, totalMs: -1 }), undefined);
});

test("restoring rejects malformed required values instead of coercing them into a speed", () => {
  for (const outputTokens of ["1000000000000000000000", Number.MAX_SAFE_INTEGER + 1, 100.5, null, true, NaN, Infinity, -1]) {
    assert.equal(responseMetricsFromData({ ...metrics, outputTokens }), undefined);
  }
  for (const key of ["totalMs", "turnDurationMs", "timestamp"]) {
    for (const value of ["1000", null, true, NaN, Infinity, -1]) {
      assert.equal(responseMetricsFromData({ ...metrics, [key]: value }), undefined);
    }
  }
});

test("invalid optional token counts stay unknown while fractional monotonic timings remain usable", () => {
  for (const value of ["10", null, true, NaN, Infinity, -1, 10.5, Number.MAX_SAFE_INTEGER + 1]) {
    const restored = responseMetricsFromData({ ...metrics, inputTokens: value, cacheReadTokens: value, cacheWriteTokens: value });
    assert.equal(restored?.inputTokens, undefined);
    assert.equal(restored?.cacheReadTokens, undefined);
    assert.equal(restored?.cacheWriteTokens, undefined);
  }
  const restored = responseMetricsFromData({ ...metrics, totalMs: 5_000.25, firstTokenMs: 1_000.25,
    inputTokens: 0, cacheReadTokens: 100, cacheWriteTokens: 20 });
  assert.equal(restored?.averageTokensPerSecond, 100);
  assert.equal(restored?.inputTokens, 0);
  assert.equal(restored?.cacheReadTokens, 100);
  assert.equal(restored?.cacheWriteTokens, 20);
});
