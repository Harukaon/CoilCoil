import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import type { RuntimeEvent } from "@coilcoil/runtime-protocol";
import { CoilCoilRuntime } from "../src/index.js";
import { ToolRunIds } from "../src/tool-run-ids.js";

interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
}

function deferred(): Deferred {
  let resolvePromise = (): void => undefined;
  const promise = new Promise<void>((resolve) => { resolvePromise = resolve; });
  return { promise, resolve: resolvePromise };
}

interface RuntimeInternals {
  active?: Record<string, any>;
  handleSessionEvent(event: unknown): void;
}

async function settleMicrotasks(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));
}

function createQueueHarness(root: string, failures = new Set<number>()) {
  const events: RuntimeEvent[] = [];
  const calls: string[] = [];
  const steers: string[] = [];
  const gates: Deferred[] = [];
  const runtime = new CoilCoilRuntime({
    agentDir: join(root, "agent"),
    sessionDir: join(root, "sessions"),
    checkpoints: false,
    onEvent: (event) => events.push(event),
  });
  const internals = runtime as unknown as RuntimeInternals;
  let callNumber = 0;
  const session = {
    isStreaming: false,
    messages: [],
    setSessionName: () => undefined,
    abort: async () => { gates.at(-1)?.resolve(); },
    clearQueue: () => ({ steering: steers.splice(0), followUp: [] }),
    prompt: async (text: string, options?: { preflightResult?: (ok: boolean) => void; streamingBehavior?: string }) => {
      if (options?.streamingBehavior === "steer") {
        steers.push(text);
        return;
      }
      const index = callNumber++;
      calls.push(text);
      options?.preflightResult?.(true);
      session.isStreaming = true;
      internals.handleSessionEvent({
        type: "message_start",
        message: { role: "user", content: [{ type: "text", text }], timestamp: Date.now() },
      });
      if (failures.has(index)) {
        session.isStreaming = false;
        throw new Error(`模拟第 ${index + 1} 条失败`);
      }
      const gate = deferred();
      gates.push(gate);
      return gate.promise.finally(() => { session.isStreaming = false; });
    },
  };
  internals.active = {
    cwd: root,
    session: session as unknown as AgentSession,
    unsubscribe: () => undefined,
    tools: new Map(),
    subagents: new Map(),
    terminals: new Map(),
    project: { cwd: root, files: [], changes: [], terminals: [], refreshedAt: 0 },
    messageIds: new WeakMap(),
    messageRevision: 0,
    pendingUserPrompts: [],
    promptQueue: [],
    steeringMessages: [],
    promptDrainInProgress: false,
    nextTimelineOrder: 0,
    toolRunIds: new ToolRunIds(),
    responseMetricsHistory: [],
    sessionRevision: 1,
    eventBus: { on: () => undefined, emit: () => undefined } as never,
  };
  return { runtime, events, calls, gates, session, steers };
}

test("messages submitted during a run execute strictly FIFO after each run settles", async (context) => {
  const root = mkdtempSync(join(tmpdir(), "coilcoil-prompt-queue-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const harness = createQueueHarness(root);

  await harness.runtime.prompt("第一条", undefined, "client-1");
  await harness.runtime.prompt("第二条", undefined, "client-2");
  await harness.runtime.prompt("第三条", undefined, "client-3");
  assert.deepEqual(harness.calls, ["第一条"]);
  assert.deepEqual(harness.events.filter((event) => event.type === "prompt_queue_updated").map((event) => event.queue.map((item) => item.text)), [["第二条"], ["第二条", "第三条"]]);

  harness.gates[0]!.resolve();
  await settleMicrotasks();
  assert.deepEqual(harness.calls, ["第一条", "第二条"]);
  assert.equal(harness.session.isStreaming, true);

  harness.gates[1]!.resolve();
  await settleMicrotasks();
  assert.deepEqual(harness.calls, ["第一条", "第二条", "第三条"]);
  harness.gates[2]!.resolve();
  await settleMicrotasks();
  assert.equal(harness.session.isStreaming, false);
  assert.equal(harness.events.filter((event) => event.type === "prompt_queue_updated").at(-1)?.type, "prompt_queue_updated");
  assert.deepEqual(harness.events.filter((event) => event.type === "prompt_queue_updated").at(-1)?.queue, []);
});

test("a queued turn can receive the next waiting message exactly once", async (context) => {
  const root = mkdtempSync(join(tmpdir(), "coilcoil-queued-turn-steer-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const { runtime, gates, calls, steers } = createQueueHarness(root);

  await runtime.prompt("第一条", undefined, "first");
  await runtime.prompt("第二条", undefined, "second");
  gates[0]!.resolve();
  await settleMicrotasks();
  assert.deepEqual(calls, ["第一条", "第二条"]);

  await runtime.prompt("补充", undefined, "next");
  const [result] = await Promise.all([runtime.promoteQueuedPrompt("next"), runtime.promoteQueuedPrompt("next")]);
  assert.deepEqual(result, { promoted: true, steered: true });
  assert.deepEqual(steers, ["补充"]);
  gates[1]!.resolve();
  await settleMicrotasks();
  assert.deepEqual(calls, ["第一条", "第二条"]);
});

test("withdraw and stop can remove the new head during a queued turn", async (context) => {
  const root = mkdtempSync(join(tmpdir(), "coilcoil-queued-turn-stop-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const { runtime, gates, calls } = createQueueHarness(root);

  await runtime.prompt("第一条", undefined, "first");
  await runtime.prompt("第二条", undefined, "second");
  await runtime.prompt("撤回这条", undefined, "withdraw");
  await runtime.prompt("停止时清除", undefined, "drop");
  gates[0]!.resolve();
  await settleMicrotasks();
  assert.deepEqual(await runtime.cancelQueuedPrompt("withdraw"), { cancelled: true });
  assert.equal((await runtime.abort()).cancelledQueue, 1);
  await settleMicrotasks();
  assert.deepEqual(calls, ["第一条", "第二条"]);
});

test("stopping hands every queued message back with its images, last one first", async (context) => {
  const root = mkdtempSync(join(tmpdir(), "coilcoil-queue-return-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const { runtime, events } = createQueueHarness(root);
  const image = { id: "shot", mimeType: "image/png", data: "AAAA" };
  await runtime.prompt("第一条", undefined, "first");
  await runtime.prompt("第二条", undefined, "second");
  await runtime.prompt("第三条", [image], "third");
  assert.equal((await runtime.abort()).cancelledQueue, 2);
  const returned = events.filter((event) => event.type === "message_rejected").filter((event) => event.returned);
  assert.deepEqual(returned.map((event) => [event.id, event.text, event.images]), [
    ["third", "第三条", [image]], ["second", "第二条", undefined],
  ]);
});

test("a promotion racing dispatch leaves the claimed message first and sends it once", async (context) => {
  const root = mkdtempSync(join(tmpdir(), "coilcoil-queue-dispatch-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const { runtime, session, events, calls, gates, steers } = createQueueHarness(root);
  const preflight = deferred();
  const prompt = session.prompt;
  session.prompt = async (text, options) => {
    if (text === "正在启动") await preflight.promise;
    return prompt(text, options);
  };
  await runtime.prompt("第一条", undefined, "first");
  await runtime.prompt("正在启动", undefined, "sending");
  await runtime.prompt("稍后", undefined, "later");
  await runtime.prompt("优先", undefined, "priority");
  gates[0]!.resolve();
  await settleMicrotasks();

  assert.deepEqual(await runtime.promoteQueuedPrompt("sending"), { promoted: false, steered: false });
  await assert.rejects(runtime.cancelQueuedPrompt("sending"), /已经开始发送/);
  assert.deepEqual(await runtime.promoteQueuedPrompt("priority"), { promoted: true, steered: false });
  const queue = events.filter((event) => event.type === "prompt_queue_updated").at(-1)?.queue;
  assert.deepEqual(queue?.map((item) => [item.id, !!item.sending]), [
    ["sending", true], ["priority", false], ["later", false],
  ]);

  preflight.resolve();
  await settleMicrotasks();
  gates[1]!.resolve();
  await settleMicrotasks();
  gates[2]!.resolve();
  await settleMicrotasks();
  assert.deepEqual(calls, ["第一条", "正在启动", "优先", "稍后"]);
  assert.deepEqual(steers, []);
  gates[3]!.resolve();
  await settleMicrotasks();
});

test("a failed queued prompt is removed and does not block later messages", async (context) => {
  const root = mkdtempSync(join(tmpdir(), "coilcoil-prompt-queue-failure-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const harness = createQueueHarness(root, new Set([1]));

  await harness.runtime.prompt("第一条", undefined, "client-1");
  await harness.runtime.prompt("失败的第二条", undefined, "client-2");
  await harness.runtime.prompt("继续的第三条", undefined, "client-3");
  harness.gates[0]!.resolve();
  await settleMicrotasks();
  await settleMicrotasks();

  assert.deepEqual(harness.calls, ["第一条", "失败的第二条", "继续的第三条"]);
  assert.ok(harness.events.some((event) => event.type === "runtime_error" && event.message.includes("模拟第 2 条失败")));
  assert.deepEqual(harness.events.filter((event) => event.type === "prompt_queue_updated").at(-1)?.queue, []);
  harness.gates[1]!.resolve();
});

test("a prompt accepted after its predecessor settled is still sent", async (context) => {
  const root = mkdtempSync(join(tmpdir(), "coilcoil-prompt-queue-late-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const harness = createQueueHarness(root);

  await harness.runtime.prompt("第一条", undefined, "client-1");
  harness.gates[0]!.resolve();
  await settleMicrotasks();

  // The owning run has finished and its `finally` has already been and gone,
  // but `isStreaming` still reads true — the exact window in which the queue
  // used to deadlock, because nothing was left to drain it.
  harness.session.isStreaming = true;
  await harness.runtime.prompt("第二条", undefined, "client-2");
  await settleMicrotasks();
  assert.deepEqual(harness.calls, ["第一条"], "must not start while Pi reports streaming");

  harness.session.isStreaming = false;
  // Nothing else will wake the queue here, so the bounded re-check is the only
  // thing that can start it. Wait past one retry interval.
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.deepEqual(harness.calls, ["第一条", "第二条"]);
});

test("a queued prompt can be withdrawn before it starts", async (context) => {
  const root = mkdtempSync(join(tmpdir(), "coilcoil-prompt-queue-cancel-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const harness = createQueueHarness(root);

  await harness.runtime.prompt("第一条", undefined, "client-1");
  await harness.runtime.prompt("第二条", undefined, "client-2");
  await harness.runtime.prompt("第三条", undefined, "client-3");

  assert.deepEqual(await harness.runtime.cancelQueuedPrompt("client-2"), { cancelled: true });
  assert.deepEqual(
    harness.events.filter((event) => event.type === "prompt_queue_updated").at(-1)?.queue.map((item) => item.text),
    ["第三条"],
  );
  // Withdrawing must also retract the optimistic bubble the renderer showed.
  assert.ok(harness.events.some((event) => event.type === "message_rejected" && event.id === "client-2"));

  harness.gates[0]!.resolve();
  await settleMicrotasks();
  assert.deepEqual(harness.calls, ["第一条", "第三条"]);

  assert.deepEqual(await harness.runtime.cancelQueuedPrompt("client-2"), { cancelled: false });
});
