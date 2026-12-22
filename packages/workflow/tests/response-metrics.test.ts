import assert from "node:assert/strict";
import test from "node:test";
import responseMetricsExtension, { formatTurnDuration } from "../extensions/response-metrics.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { performance } from "node:perf_hooks";
import { outputTokensPerSecond } from "../extensions/response-speed.ts";

test("generation speed excludes first-token wait, input, and cache and rejects undersized samples", () => {
  assert.equal(outputTokensPerSecond(300, 5_000, 2_000), 100);
  // Short sub-500ms burst tail falls back to end-to-end throughput instead of spiking to 1,000+ tok/s.
  assert.equal(outputTokensPerSecond(100, 200, 100), 500);
  // Genuine ultra-fast model (e.g. Groq/Cerebras: 1,500 tok in 1s after 250ms TTFT) keeps full decode speed.
  assert.equal(outputTokensPerSecond(1_500, 1_250, 250), 1_500);
  // DeepSeek-like long prefill (10s TTFT) + normal 1s stream (170 tok) keeps real decode speed.
  assert.equal(outputTokensPerSecond(170, 11_000, 10_000), 170);
  // Hidden thinking / buffered tool-call burst (42.65s silent + 0.31s visible tail for 4,409 tokens)
  // falls back to totalMs instead of spiking to 14,000+ tok/s.
  assert.equal(Math.round(outputTokensPerSecond(4_409, 42_964, 42_648)!), 103);
  // Hidden thinking where visible tail lasts 1.0s (33,212 tokens over 386s, 385s silent) also falls back.
  assert.equal(Math.round(outputTokensPerSecond(33_212, 386_321, 385_321)!), 86);
  // When thinking_start was observed early (generationStartMs = 1_500ms), speed uses the real generation window.
  assert.equal(Math.round(outputTokensPerSecond(4_409, 42_964, 42_648, { generationStartMs: 1_500 })!), 106);
  // Explicit hiddenReasoning flag falls back to totalMs even if tail exceeds 500ms and speed is moderate.
  assert.equal(Math.round(outputTokensPerSecond(2_000, 20_000, 15_000, { hiddenReasoning: true })!), 100);
  for (const [output, total, first] of [
    [99, 5_000, 1_000], [10_000, 1_001, 1_000], [100, 1_000, 1_000],
    [100, 1_000, 2_000], [100, 5_000, undefined], [100, 5_000, -1],
    [Infinity, 5_000, 1_000], [100, NaN, 1_000], [100, 5_000, NaN],
    [100.5, 5_000, 1_000], [Number.MAX_SAFE_INTEGER + 1, 5_000, 1_000], [100, -5_000, 1_000],
  ] as const) assert.equal(outputTokensPerSecond(output, total, first), undefined);
});

test("one buffered response has no speed; streaming uses final usage once and restarts timing per request", (context) => {
  let now = 0;
  context.mock.method(performance, "now", () => now);
  const handlers = new Map<string, (event?: any, context?: any) => void>();
  const entries: Array<{ averageTokensPerSecond?: number; firstTokenMs?: number; outputTokens: number }> = [];
  responseMetricsExtension({
    on(name: string, handler: (event?: any, context?: any) => void) { handlers.set(name, handler); },
    appendEntry(_type: string, data: typeof entries[number]) { entries.push(data); },
  } as unknown as ExtensionAPI);
  const emit = (name: string, event?: unknown) => handlers.get(name)?.(event, { hasUI: false });
  const delta = (type: string, output: number) => ({ assistantMessageEvent: { type, delta: "chunk", partial: { usage: { output } } } });
  const end = { message: { role: "assistant", usage: { input: 100_000, output: 600, cacheRead: 200_000, cacheWrite: 300_000 } } };
  emit("before_agent_start");
  emit("before_provider_request");
  now = 10_000;
  emit("message_update", delta("text_delta", 600));
  now = 10_001;
  emit("message_end", end);
  assert.equal(entries[0]!.averageTokensPerSecond, undefined);
  assert.equal(entries[0]!.firstTokenMs, 10_000);

  now = 20_000;
  emit("before_provider_request");
  now = 22_000;
  emit("message_update", delta("thinking_delta", 100));
  now = 23_000;
  emit("message_update", delta("text_delta", 300));
  now = 24_000;
  emit("message_update", delta("toolcall_delta", 600));
  now = 25_000;
  emit("message_end", end);
  emit("message_end", end);
  assert.equal(entries.length, 2);
  assert.equal(entries[1]!.firstTokenMs, 2_000);
  assert.equal(entries[1]!.outputTokens, 600);
  assert.equal(entries[1]!.averageTokensPerSecond, 200);
});

test("hidden thinking uses thinking_start when available and falls back to totalMs when reasoning is withheld", (context) => {
  let now = 0;
  context.mock.method(performance, "now", () => now);
  const handlers = new Map<string, (event?: any, context?: any) => void>();
  const entries: Array<{
    averageTokensPerSecond?: number;
    firstTokenMs?: number;
    generationStartMs?: number;
    hiddenReasoning?: boolean;
    outputTokens: number;
  }> = [];
  responseMetricsExtension({
    on(name: string, handler: (event?: any, context?: any) => void) { handlers.set(name, handler); },
    appendEntry(_type: string, data: typeof entries[number]) { entries.push(data); },
  } as unknown as ExtensionAPI);
  const emit = (name: string, event?: unknown) => handlers.get(name)?.(event, { hasUI: false });

  // Case 1: Anthropic emits thinking_start at t=1.5s, thinks silently for 38.5s, then streams final text over 1s.
  emit("before_agent_start");
  emit("before_provider_request");
  now = 1_500;
  emit("message_update", { assistantMessageEvent: { type: "thinking_start" } });
  now = 40_000;
  emit("message_update", { assistantMessageEvent: { type: "text_delta", delta: "done" } });
  now = 41_500;
  emit("message_end", {
    message: { role: "assistant", usage: { input: 100, output: 4_000, reasoning: 3_900, cacheRead: 0, cacheWrite: 0 } },
  });
  assert.equal(entries[0]!.firstTokenMs, 40_000);
  assert.equal(entries[0]!.generationStartMs, 1_500);
  assert.equal(entries[0]!.hiddenReasoning, undefined);
  assert.equal(entries[0]!.averageTokensPerSecond, 100);

  // Case 2: Provider withholds thinking_start too; silent for 20s then dumps 2,200 billed output tokens in 1s.
  now = 50_000;
  emit("before_provider_request");
  now = 70_000;
  emit("message_update", { assistantMessageEvent: { type: "text_start" } });
  emit("message_update", { assistantMessageEvent: { type: "text_delta", delta: "done" } });
  now = 72_000;
  emit("message_end", {
    message: { role: "assistant", usage: { input: 100, output: 2_200, reasoning: 1_900, cacheRead: 0, cacheWrite: 0 } },
  });
  assert.equal(entries[1]!.hiddenReasoning, true);
  assert.equal(entries[1]!.averageTokensPerSecond, 100);
});

test("conversation duration stays compact across seconds, minutes, and hours", () => {
  assert.equal(formatTurnDuration(8_680), "8.68s");
  assert.equal(formatTurnDuration(64_400), "1m4s");
  assert.equal(formatTurnDuration(3_754_000), "1h3m");
});

test("each provider response is published before the complete agent run settles", () => {
  const handlers = new Map<string, Array<(event?: any, context?: any) => void>>();
  const entries: unknown[] = [];
  const pi = {
    on(name: string, handler: (event?: any, context?: any) => void) {
      const current = handlers.get(name) ?? [];
      current.push(handler);
      handlers.set(name, current);
    },
    appendEntry(type: string, data: unknown) {
      entries.push({ type, data });
    },
  } as unknown as ExtensionAPI;
  responseMetricsExtension(pi);
  const emit = (name: string, event?: unknown): void => {
    for (const handler of handlers.get(name) ?? []) handler(event, { hasUI: false });
  };
  const assistant = { message: { role: "assistant", usage: { input: 10, output: 5, cacheRead: 3, cacheWrite: 0 } } };

  emit("before_agent_start");
  emit("before_provider_request");
  emit("message_end", assistant);
  assert.equal(entries.length, 1);
  emit("before_provider_request");
  emit("message_end", assistant);
  assert.equal(entries.length, 2);
  emit("agent_settled");
  assert.equal(entries.length, 2);
});

test("each response records the app release that produced it", (t) => {
  const previous = process.env.COILCOIL_APP_VERSION;
  t.after(() => {
    if (previous === undefined) delete process.env.COILCOIL_APP_VERSION;
    else process.env.COILCOIL_APP_VERSION = previous;
  });
  const handlers = new Map<string, (event?: any, context?: any) => void>();
  const entries: Array<{ appVersion?: string }> = [];
  responseMetricsExtension({
    on: (name: string, handler: (event?: any, context?: any) => void) => { handlers.set(name, handler); },
    appendEntry: (_type: string, data: { appVersion?: string }) => { entries.push(data); },
  } as unknown as ExtensionAPI);
  const respond = (): void => {
    handlers.get("before_provider_request")!();
    handlers.get("message_end")!({ message: { role: "assistant", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } } }, { hasUI: false });
  };

  process.env.COILCOIL_APP_VERSION = "0.1.0-beta.170";
  respond();
  delete process.env.COILCOIL_APP_VERSION;
  respond();
  assert.equal(entries[0]!.appVersion, "0.1.0-beta.170");
  assert.equal("appVersion" in entries[1]!, false, "CLI and tests without the variable record no version");
});
