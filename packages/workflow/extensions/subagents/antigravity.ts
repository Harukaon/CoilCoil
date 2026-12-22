import { spawn } from "node:child_process";
import { SessionManager, type AgentSession, type AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { dirname } from "node:path";
import { COILCOIL_SUBAGENT_GIT_SAFETY } from "../system/engineering-standards.ts";
import { ANTIGRAVITY_MODEL_PREFIX, antigravityCommand, antigravityEnvironment } from "./antigravity-cli.ts";
import { type ChildSessionHandle, childSessionDirectory } from "./child.ts";
import { SUBAGENT_META_ENTRY_TYPE, type SubagentChildMeta } from "./types.ts";

const SESSION_ENTRY = "coilcoil-antigravity-session";
const SETUP_TIMEOUT_MS = 60_000;
const CANCEL_TIMEOUT_MS = 5_000;
const EXIT_TIMEOUT_MS = 2_000;
const AUTH_REQUIRED = -32000;

type Json = Record<string, unknown>;

class RpcError extends Error {
  constructor(message: string, readonly code?: number) { super(message); }
}

const record = (value: unknown): Json => value && typeof value === "object" && !Array.isArray(value) ? value as Json : {};
const text = (value: unknown): string => typeof value === "string" ? value : "";

/** Newline-delimited JSON-RPC with `agy acp`, the interface Antigravity offers to other clients. */
function openConnection(command: string, cwd: string, onUpdate: (update: Json) => void) {
  const child = spawn(command, ["acp", "--process-per-session"], { cwd, env: antigravityEnvironment(), stdio: ["pipe", "pipe", "pipe"] });
  const pending = new Map<number, { resolve(value: Json): void; reject(error: Error): void }>();
  let nextId = 0;
  let buffer = "";
  let stderr = "";
  let ended: Error | undefined;
  const exited = new Promise<void>((resolve) => {
    const end = (reason: string): void => {
      if (ended) return;
      ended = new Error(`反重力已退出（${reason}）。${stderr.trim().slice(-500)}`);
      for (const call of pending.values()) call.reject(ended);
      pending.clear();
      resolve();
    };
    child.once("error", (error) => end(error.message));
    child.once("exit", (code, signal) => end(signal ?? `代码 ${code}`));
  });
  child.stdin.on("error", () => undefined);
  child.stderr.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-2_000); });
  const send = (message: Json): void => { if (!ended) child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`); };

  const receive = (message: Json): void => {
    if (typeof message.method === "string") {
      const params = record(message.params);
      if (message.method === "session/update") onUpdate(record(params.update));
      else if (message.id !== undefined && message.method === "session/request_permission") {
        // The user chose not to be asked by subagents. This answers through Antigravity's own
        // permission request, so deny rules in the user's Antigravity settings still apply.
        const options = (Array.isArray(params.options) ? params.options : []).map(record);
        const allow = options.find((option) => option.kind === "allow_once") ?? options.find((option) => option.kind === "allow_always");
        send({ id: message.id, result: { outcome: allow ? { outcome: "selected", optionId: allow.optionId } : { outcome: "cancelled" } } });
      } else if (message.id !== undefined) send({ id: message.id, error: { code: -32601, message: "Method not found" } });
      return;
    }
    const call = pending.get(Number(message.id));
    if (!call) return;
    pending.delete(Number(message.id));
    if (message.error) call.reject(new RpcError(text(record(message.error).message) || "反重力返回错误。", Number(record(message.error).code)));
    else call.resolve(record(message.result));
  };
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buffer += chunk;
    for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
      const line = buffer.slice(0, at).trim();
      buffer = buffer.slice(at + 1);
      if (!line) continue;
      let message: Json;
      try { message = record(JSON.parse(line)); } catch { continue; }
      receive(message);
    }
  });

  return {
    notify: (method: string, params: Json): void => send({ method, params }),
    request(method: string, params: Json, timeoutMs?: number): Promise<Json> {
      if (ended) return Promise.reject(ended);
      const id = ++nextId;
      return new Promise((resolve, reject) => {
        const timer = timeoutMs === undefined ? undefined : setTimeout(() => {
          pending.delete(id);
          reject(new Error(`反重力没有响应（${method}）。`));
        }, timeoutMs);
        pending.set(id, {
          resolve: (value) => { clearTimeout(timer); resolve(value); },
          reject: (error) => { clearTimeout(timer); reject(error); },
        });
        send({ id, method, params });
      });
    },
    async close(): Promise<void> {
      child.stdin.end();
      const timer = setTimeout(() => child.kill(), EXIT_TIMEOUT_MS);
      const force = setTimeout(() => child.kill("SIGKILL"), EXIT_TIMEOUT_MS * 2);
      await exited;
      clearTimeout(timer);
      clearTimeout(force);
    },
  };
}

/** Text of an ACP tool call: command output, or the files an edit touched. */
function toolOutput(update: Json): string {
  const parts = (Array.isArray(update.content) ? update.content : []).map(record).flatMap((part) => {
    if (part.type === "content") return [text(record(part.content).text)];
    if (part.type === "diff") return [`已修改 ${text(part.path)}`];
    return [];
  }).filter(Boolean);
  if (parts.length) return parts.join("\n");
  return typeof update.rawOutput === "string" ? update.rawOutput : update.rawOutput ? JSON.stringify(update.rawOutput, null, 2) : "";
}

export interface AntigravitySessionOptions {
  cwd: string;
  /** Chosen in settings; a resumed run keeps the model its session was using. */
  modelId?: string;
  systemPrompt?: string;
  onEvent: (event: AgentSessionEvent) => void;
  /** A new run records itself here, so it can be found and resumed like any other subagent. */
  fresh?: { parentSessionDir: string; parentSessionId: string; meta: SubagentChildMeta };
  sessionFile?: string;
}

/** One Antigravity run, behind the same handle as a child session so dispatch, stop and resume need no second path. */
export async function openAntigravitySession(options: AntigravitySessionOptions): Promise<ChildSessionHandle> {
  const command = antigravityCommand();
  if (!command) throw new Error("未安装反重力命令行工具（agy），请在「设置 → 子 Agent」中查看安装方法。");
  const { fresh, sessionFile } = options;
  if (!fresh && !sessionFile) throw new Error("缺少反重力会话记录。");
  const manager = fresh
    ? SessionManager.create(options.cwd, childSessionDirectory(fresh.parentSessionDir, fresh.parentSessionId))
    : SessionManager.open(sessionFile!, dirname(sessionFile!), options.cwd);
  const saved = manager.getBranch().filter((entry) => entry.type === "custom" && entry.customType === SESSION_ENTRY).at(-1);
  const savedId = saved?.type === "custom" ? text(record(saved.data).sessionId) : "";
  if (!fresh && !savedId) throw new Error("这次反重力运行没有可恢复的会话。");

  const emit = (event: unknown): void => options.onEvent(event as AgentSessionEvent);
  let answer = "";
  let thinking = "";
  let lastAnswer = "";
  let tokens = 0;
  let toolCalls = 0;
  let turns = 0;
  const openTools = new Map<string, string>();

  const flushMessage = (): void => {
    if (!answer && !thinking) return;
    if (answer.trim()) lastAnswer = answer;
    emit({ type: "message_end", message: { role: "assistant", content: [
      ...(thinking ? [{ type: "thinking", thinking }] : []), ...(answer ? [{ type: "text", text: answer }] : []),
    ] } });
    answer = "";
    thinking = "";
  };
  const endTool = (id: string, update: Json, failed: boolean): void => {
    const toolName = openTools.get(id);
    if (!toolName) return;
    openTools.delete(id);
    emit({ type: "tool_execution_end", toolCallId: id, toolName, result: { content: [{ type: "text", text: toolOutput(update) }] }, isError: failed });
  };
  const onUpdate = (update: Json): void => {
    const kind = update.sessionUpdate;
    if (kind === "agent_message_chunk") answer += text(record(update.content).text);
    else if (kind === "agent_thought_chunk") thinking += text(record(update.content).text);
    else if (kind === "tool_call" || kind === "tool_call_update") {
      const id = text(update.toolCallId);
      if (kind === "tool_call" && id && !openTools.has(id)) {
        flushMessage();
        toolCalls += 1;
        const toolName = text(update.kind) || "tool";
        openTools.set(id, toolName);
        emit({ type: "tool_execution_start", toolCallId: id, toolName, args: { path: text(update.title), ...record(update.rawInput) } });
      }
      if (update.status === "completed" || update.status === "failed") endTool(id, update, update.status === "failed");
    }
  };

  const connection = openConnection(command, options.cwd, (update) => onUpdate(update));
  let sessionId = savedId;
  try {
    await connection.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: "spark-agent", title: "Spark Agent", version: "1.0.0" },
    }, SETUP_TIMEOUT_MS);
    if (savedId) await connection.request("session/resume", { sessionId, cwd: options.cwd, mcpServers: [] }, SETUP_TIMEOUT_MS);
    else {
      sessionId = text((await connection.request("session/new", { cwd: options.cwd, mcpServers: [] }, SETUP_TIMEOUT_MS)).sessionId);
      if (!sessionId) throw new Error("反重力没有返回会话。");
      if (options.modelId) await connection.request("session/set_model", { sessionId, modelId: options.modelId }, SETUP_TIMEOUT_MS);
    }
  } catch (error) {
    await connection.close();
    if (error instanceof RpcError && error.code === AUTH_REQUIRED) throw new Error("反重力未登录，请在「设置 → 子 Agent」中登录。");
    throw error;
  }
  if (fresh) {
    manager.appendCustomEntry(SUBAGENT_META_ENTRY_TYPE, fresh.meta);
    manager.appendCustomEntry(SESSION_ENTRY, { sessionId });
  }

  const saveTurn = (task: string, stopReason: "stop" | "aborted" | "error"): void => {
    manager.appendMessage({ role: "user", content: task, timestamp: Date.now() });
    // Pi writes the file once an assistant message exists, and resume needs the file.
    manager.appendMessage({
      role: "assistant", content: [{ type: "text", text: lastAnswer }], api: "antigravity-acp", provider: "antigravity",
      model: options.modelId ?? "", stopReason, timestamp: Date.now(),
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    } as unknown as Parameters<SessionManager["appendMessage"]>[0]);
  };

  let first = !savedId;
  let active = false;
  let closing: Promise<void> | undefined;
  const cancel = (): void => { if (active) connection.notify("session/cancel", { sessionId }); };
  const session = {
    abort: async () => cancel(),
    getSessionStats: () => ({ tokens: { total: tokens }, toolCalls, assistantMessages: turns }),
  } as unknown as AgentSession;

  return {
    session,
    sessionFile: manager.getSessionFile(),
    async prompt(task, signal) {
      signal?.throwIfAborted();
      const instructions = [options.systemPrompt, COILCOIL_SUBAGENT_GIT_SAFETY].filter(Boolean).join("\n\n");
      const prompt = first ? `<instructions>\n${instructions}\n</instructions>\n\n<task>\n${task}\n</task>` : task;
      first = false;
      active = true;
      lastAnswer = "";
      let outcome: "stop" | "aborted" | "error" = "error";
      let giveUp: ReturnType<typeof setTimeout> | undefined;
      let onAbort = (): void => undefined;
      const aborted = new Promise<Json>((resolve) => {
        onAbort = () => {
          cancel();
          giveUp = setTimeout(() => resolve({ stopReason: "cancelled" }), CANCEL_TIMEOUT_MS);
        };
      });
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        const result = await Promise.race([
          connection.request("session/prompt", { sessionId, prompt: [{ type: "text", text: prompt }] }), aborted,
        ]);
        flushMessage();
        for (const id of [...openTools.keys()]) endTool(id, {}, result.stopReason === "cancelled");
        const used = Number(record(result.usage).totalTokens);
        if (Number.isFinite(used)) tokens += used;
        turns += 1;
        if (result.stopReason === "cancelled") {
          outcome = "aborted";
          throw new DOMException("反重力运行已停止。", "AbortError");
        }
        if (result.stopReason === "refusal") throw new Error("反重力拒绝了这个任务。");
        outcome = "stop";
      } catch (error) {
        flushMessage();
        if (closing) {
          outcome = "aborted";
          throw new DOMException("反重力运行已停止。", "AbortError");
        }
        throw error;
      } finally {
        active = false;
        clearTimeout(giveUp);
        signal?.removeEventListener("abort", onAbort);
        saveTurn(task, outcome);
      }
    },
    dispose() {
      return closing ??= (async () => {
        cancel();
        await connection.close();
      })();
    },
  };
}

export function antigravityModelId(label: string | undefined): string | undefined {
  return label?.startsWith(ANTIGRAVITY_MODEL_PREFIX) ? label.slice(ANTIGRAVITY_MODEL_PREFIX.length) : undefined;
}
