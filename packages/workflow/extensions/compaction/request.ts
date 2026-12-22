import type { Api, AssistantMessage, AssistantMessageEventStream, Context, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { streamSimple } from "@earendil-works/pi-ai/compat";
import { InputTooLongError, type RequestSummary } from "./summarize.ts";
import type { SummaryPrefix } from "./prefix.ts";
import { addUsage, emptyUsage } from "./usage.ts";
import { nativeSummaryModel } from "./model.ts";
import type { AnthropicCacheController } from "../cache/controller.ts";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { recordCoilUsage } from "../usage-ledger.ts";

/**
 * 真正发一次摘要请求（第 2 层用）。
 *
 * - 低思考：摘要不需要深想。会话开着 max 时，旧做法每一段都要先想好几分钟，思考还吃掉
 *   输出额度，写到一半被截断。
 * - 卡住就断开重来：发出去以后迟迟没有任何返回（开头给得宽一点，模型要先读完一大段材料），
 *   或者中途停住不动，就主动断开，重试。以前没有这一条，服务不回话也不报错时会一直等下去。
 * - 模型说输入太长：交给上一层把这块切小，不在这里重试同样的请求。
 * - 临时错误（断线、超时、限流、5xx）：退避后重试。
 */

export interface RequestAuth {
  apiKey?: string;
  /** 值为 null 表示「删掉这个请求头」（Pi 的约定），发请求前滤掉。 */
  headers?: Record<string, string | null>;
  env?: Record<string, string>;
  baseUrl?: string;
}

function liveHeaders(headers: Record<string, string | null> | undefined): Record<string, string> | undefined {
  if (!headers) return undefined;
  return Object.fromEntries(Object.entries(headers).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
}

export interface StreamRequestOptions {
  model: Model<Api>;
  auth: RequestAuth;
  signal?: AbortSignal;
  prefix?: SummaryPrefix;
  /** Match the session's audited tool schemas before checking the parent hash. */
  projectPrefix?: (payload: unknown) => void;
  /** Include cold fallback/chunk calls in the same ledger without forcing prefix reuse. */
  cache?: AnthropicCacheController;
  /** Use the configured provider's account/model transforms, just like the main request. */
  stream?: (model: Model<Api>, context: Context, options?: SimpleStreamOptions) => AssistantMessageEventStream;
  /** All chunk/retry responses share the parent's metadata, without retaining its conversation. */
  accounting?: { sessionId: string; project: string; filePath?: string; requestIds: string[] };
  /** 发出后多久没有任何返回算卡住。 */
  firstEventMs?: number;
  /** 开始返回以后，多久没有新内容算卡住。 */
  idleMs?: number;
  attempts?: number;
  onProgress?: (event: Record<string, string | number | boolean | undefined>) => void;
}

const OVERFLOW = /context.{0,40}(length|window|limit|overflow|exceed)|input.{0,40}(too long|limit|tokens|exceed)|prompt.{0,40}(too long|limit|tokens|exceed)|too many tokens|maximum context|longer than.{0,40}context|上下文.{0,10}(过长|超出|超过)/i;

export function isInputOverflow(message: string): boolean {
  return OVERFLOW.test(message);
}

/** Invalid credentials and malformed requests cannot improve by resending identical input. */
function permanentRequestError(message: string): boolean {
  return /\b(400|401|402|403|404|405|413|422)\b|invalid_request_error|authentication_error|permission_error|prefix.mismatch/i.test(message);
}

function textOf(message: AssistantMessage): string {
  return message.content.map((block) => block.type === "text" ? block.text : "").join("");
}

const sleep = (ms: number, signal?: AbortSignal): Promise<void> => new Promise((resolve) => {
  const timer = setTimeout(resolve, ms);
  signal?.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
});

class StalledError extends Error {}

export function createStreamRequest(options: StreamRequestOptions): RequestSummary {
  const firstEventMs = options.firstEventMs ?? 180_000;
  const idleMs = options.idleMs ?? 90_000;
  const attempts = options.attempts ?? 3;
  const nativeModel = nativeSummaryModel(options.model, options.auth.apiKey);
  const model = options.auth.baseUrl ? { ...nativeModel, baseUrl: options.auth.baseUrl } : nativeModel;
  const progress = options.onProgress ?? (() => undefined);

  const once = async (system: string, prompt: string, maxTokens: number, label: string, attempt: number, signal?: AbortSignal): Promise<AssistantMessage> => {
    const requestId = randomUUID(), startedAt = performance.now(), timestamp = Date.now();
    const controller = new AbortController();
    const outer = signal;
    const relay = (): void => controller.abort(outer?.reason);
    if (outer?.aborted) relay();
    outer?.addEventListener("abort", relay, { once: true });
    let stalled = false;
    let events = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arm = (ms: number): void => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        stalled = true;
        progress({ phase: "request_stalled", label, attempt, events, waitedMs: ms });
        controller.abort(new Error("stalled"));
      }, ms);
    };
    try {
      arm(firstEventMs);
      const instruction = { role: "user" as const, content: [{ type: "text" as const, text: options.prefix ? `${system}\n\n${prompt}` : prompt }], timestamp: Date.now() };
      const context = options.prefix ? {
        ...options.prefix.context,
        messages: [...options.prefix.context.messages, instruction],
      } : {
        systemPrompt: system,
        messages: [instruction],
      };
      const streamOptions = {
        maxTokens: Math.max(1, Math.min(maxTokens, model.maxTokens > 0 ? model.maxTokens : maxTokens, options.prefix?.maxTokens ?? maxTokens)),
        signal: controller.signal,
        apiKey: options.auth.apiKey,
        headers: liveHeaders(options.auth.headers),
        env: options.auth.env,
        cacheRetention: options.prefix?.cacheRetention ?? "none",
        onPayload: options.prefix ? options.projectPrefix : undefined,
        maxRetries: 0,
        ...(model.reasoning ? { reasoning: "low" as const } : {}),
      };
      const cache = options.cache ?? options.prefix?.cache;
      const prepared = cache?.options(model, streamOptions, "compaction", { requireParent: Boolean(options.prefix) });
      const source = (options.stream ?? streamSimple)(prepared?.model ?? model, context, prepared?.options ?? streamOptions);
      const stream = cache && prepared ? cache.observe(source, prepared.pending, "compaction") : source;
      for await (const _event of stream) {
        events++;
        arm(idleMs);
      }
      const response = await stream.result();
      if (options.accounting && process.env.COILCOIL_USAGE_LEDGER_FILE && recordCoilUsage({
        requestId, sessionId: options.accounting.sessionId, timestamp: response.timestamp ?? timestamp,
        project: options.accounting.project, provider: response.provider ?? model.provider,
        model: response.responseModel ?? response.model ?? model.id, usage: response.usage,
        filePath: options.accounting.filePath, durationMs: Math.max(0, performance.now() - startedAt),
      })) options.accounting.requestIds.push(requestId);
      if (stalled) throw new StalledError(`${label}：${Math.round((events ? idleMs : firstEventMs) / 1000)} 秒没有任何返回，已断开`);
      return response;
    } catch (error) {
      if (stalled) throw new StalledError(`${label}：${Math.round((events ? idleMs : firstEventMs) / 1000)} 秒没有任何返回，已断开`);
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
      outer?.removeEventListener("abort", relay);
    }
  };

  return async ({ system, prompt, maxTokens, label, signal: requestSignal }) => {
    const signal = options.signal && requestSignal ? AbortSignal.any([options.signal, requestSignal]) : requestSignal ?? options.signal;
    const usage = emptyUsage();
    let tokens = maxTokens;
    let lengthRetried = false;
    let lastError = "未知错误";
    for (let attempt = 1; attempt <= attempts; attempt++) {
      if (signal?.aborted) throw new Error("压缩已取消");
      let response: AssistantMessage;
      try {
        response = await once(system, prompt, tokens, label, attempt, signal);
      } catch (error) {
        if (signal?.aborted) throw new Error("压缩已取消");
        lastError = error instanceof Error ? error.message : String(error);
        if (isInputOverflow(lastError)) throw new InputTooLongError(lastError, usage);
        if (permanentRequestError(lastError)) throw new Error(lastError);
        progress({ phase: "request_retry", label, attempt, error: lastError.slice(0, 300) });
        if (attempt < attempts) await sleep(2000 * attempt, signal);
        continue;
      }
      if (signal?.aborted) throw new Error("压缩已取消");
      if (response.usage) addUsage(usage, response.usage);
      progress({ phase: "request_usage", label, attempt, inputTokens: response.usage.input, outputTokens: response.usage.output,
        cacheRead: response.usage.cacheRead, cacheWrite: response.usage.cacheWrite });
      if (response.stopReason === "error" || response.stopReason === "aborted") {
        lastError = response.errorMessage || "请求失败";
        if (isInputOverflow(lastError)) throw new InputTooLongError(lastError, usage);
        if (permanentRequestError(lastError)) throw new Error(lastError);
        progress({ phase: "request_retry", label, attempt, error: lastError.slice(0, 300) });
        if (attempt < attempts) await sleep(2000 * attempt, signal);
        continue;
      }
      if (response.stopReason === "length") {
        // 写到一半被截断：给一次更大的输出额度；还不够，就让上一层把这块切小。
        const larger = Math.min(tokens * 2, model.maxTokens > 0 ? model.maxTokens : tokens * 2, options.prefix?.maxTokens ?? Infinity);
        if (!lengthRetried && larger > tokens) {
          lengthRetried = true;
          tokens = larger;
          progress({ phase: "request_length_retry", label, maxTokens: tokens });
          attempt--;
          continue;
        }
        throw new InputTooLongError(`${label}：摘要写到一半被截断（输出额度 ${tokens}）`, usage);
      }
      if (response.content.some((block) => block.type === "toolCall")) {
        lastError = `${label}：模型想调用工具，没有写摘要`;
        continue;
      }
      return { text: textOf(response), inputTokens: usage.input, outputTokens: usage.output, usage };
    }
    throw new Error(`${label} 失败（已试 ${attempts} 次）：${lastError}`);
  };
}
