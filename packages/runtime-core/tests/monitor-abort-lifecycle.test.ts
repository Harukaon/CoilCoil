import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createEventBus, ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { RuntimeEvent, SessionSnapshot } from "@coilcoil/runtime-protocol";
import { BACKGROUND_WAIT_CANCEL_CHANNEL, BACKGROUND_WAIT_STATE_CHANNEL, BACKGROUND_WAKE_FAILURE_CHANNEL,
  type BackgroundWaitCancelRequest } from "@coilcoil/workflow/extensions/background-wait.js";
import { CoilCoilRuntime } from "../src/index.js";
import { installBackgroundWaitState } from "../src/runtime-background-wait.js";
import type { ActiveSession } from "../src/runtime-state.js";

function deferred() {
  let resolve!: () => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<void>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

const flush = async (): Promise<void> => { await new Promise<void>((resolve) => setImmediate(resolve)); };

function mockRuntime() {
  const eventBus = createEventBus();
  const events: RuntimeEvent[] = [];
  let abortCalls = 0;
  const session = {
    isStreaming: false,
    abort: async () => { abortCalls++; },
    abortCompaction: () => undefined,
    abortBranchSummary: () => undefined,
    clearQueue: () => ({ steering: [], followUp: [] }),
    prompt: async (_text: string) => { active.goal = undefined; },
  };
  const active = { session, eventBus, promptQueue: [], steeringMessages: [], tools: new Map() } as unknown as ActiveSession;
  const runtime = Object.assign(Object.create(CoilCoilRuntime.prototype) as CoilCoilRuntime, {
    active, promptStarting: false, log: { info: () => undefined },
    emitEvent: (event: RuntimeEvent) => { events.push(event); },
    snapshot: async () => ({ running: session.isStreaming, aborting: active.aborting,
      backgroundWait: active.backgroundWait } as SessionSnapshot),
  });
  installBackgroundWaitState(eventBus, { installed: () => active, current: () => active,
    emit: (event) => { events.push(event); } });
  return { runtime, active, session, eventBus, events, abortCalls: () => abortCalls };
}

test("idle monitor cancellation revokes the wake-up synchronously and tracks cleanup without a model run", async () => {
  const h = mockRuntime();
  const cleanup = deferred();
  let subscribed = true;
  h.eventBus.emit(BACKGROUND_WAIT_STATE_CHANNEL, { waiting: true, monitorIds: ["monitor-1"] });
  h.eventBus.on(BACKGROUND_WAIT_CANCEL_CHANNEL, (value) => {
    const request = value as BackgroundWaitCancelRequest;
    subscribed = false;
    request.cancelled = true;
    request.completion = cleanup.promise;
    h.eventBus.emit(BACKGROUND_WAIT_STATE_CHANNEL, { waiting: false, monitorIds: [] });
  });

  const pending = h.runtime.abort();
  assert.equal(subscribed, false, "cancellation must land before abort yields to stopping Goal");
  assert.equal(h.active.backgroundWait?.waiting, false);
  assert.deepEqual(await pending, { aborted: true, aborting: true, cancelledQueue: 0 });
  assert.equal(h.abortCalls(), 0, "an idle model has no run to abort");
  assert.equal((await h.runtime.snapshot()).running, false);
  assert.equal(h.active.aborting, true);
  const completion = h.active.abortInFlight;
  cleanup.resolve();
  await completion;
  assert.equal(h.active.aborting, false);
  assert.equal(h.active.abortInFlight, undefined);
});

test("background cleanup failures use the runtime error channel and release the abort state", async () => {
  const h = mockRuntime();
  const cleanup = deferred();
  h.eventBus.on(BACKGROUND_WAIT_CANCEL_CHANNEL, (value) => {
    Object.assign(value as object, { cancelled: true, completion: cleanup.promise });
  });
  await h.runtime.abort();
  const completion = h.active.abortInFlight;
  cleanup.reject(new Error("watcher cleanup failed"));
  await completion;
  assert.equal(h.active.aborting, false);
  const errors = h.events.filter((event) => event.type === "runtime_error");
  assert.equal(errors.length, 1);
  assert.match(errors[0]!.type === "runtime_error" ? errors[0]!.message : "", /watcher cleanup failed/);
});

test("a run abort failure does not hide watcher cleanup still in flight", async () => {
  const h = mockRuntime();
  const cleanup = deferred(), run = deferred();
  h.session.isStreaming = true;
  h.session.abort = () => run.promise;
  h.eventBus.on(BACKGROUND_WAIT_CANCEL_CHANNEL, (value) => {
    Object.assign(value as object, { cancelled: true, completion: cleanup.promise });
  });
  await h.runtime.abort();
  const completion = h.active.abortInFlight;
  run.reject(new Error("agent abort failed"));
  await flush();
  assert.equal(h.active.aborting, true);
  cleanup.resolve();
  await completion;
  assert.equal(h.active.aborting, false);
  assert.ok(h.events.some((event) => event.type === "runtime_error" && /agent abort failed/.test(event.message)));
});

test("stopping Goal cancels its wait, and a later Stop still aborts a live model during watcher cleanup", async () => {
  const h = mockRuntime();
  const cleanup = deferred();
  h.active.goal = { status: "running", goal: "finish", iteration: 1, startedAt: 0, updatedAt: 0 };
  let listening = true;
  h.eventBus.on(BACKGROUND_WAIT_CANCEL_CHANNEL, (value) => {
    Object.assign(value as object, { cancelled: listening, completion: cleanup.promise });
    listening = false;
    h.eventBus.emit(BACKGROUND_WAIT_STATE_CHANNEL, { waiting: false, monitorIds: [] });
  });
  assert.equal((await h.runtime.stopGoal()).stopped, true);
  assert.equal(listening, false);
  assert.ok(h.active.abortInFlight);

  h.session.isStreaming = true;
  await h.runtime.abort();
  assert.equal(h.abortCalls(), 1, "watcher-only cleanup is distinct from having aborted the agent");
  const completion = h.active.abortInFlight;
  cleanup.resolve();
  await completion;
  assert.equal(h.active.aborting, false);
});

test("monitor state and failures project only into their live session", async () => {
  const eventBus = createEventBus();
  const active = {} as ActiveSession;
  let current = active;
  const events: RuntimeEvent[] = [];
  const projection = installBackgroundWaitState(eventBus, { installed: () => active, current: () => current,
    emit: (event) => { events.push(event); } });
  const ids = ["monitor-1"];
  eventBus.emit(BACKGROUND_WAIT_STATE_CHANNEL, { waiting: true, monitorIds: ids });
  ids.push("unrelated");
  assert.deepEqual(projection.getState(), { waiting: true, monitorIds: ["monitor-1"] });
  assert.deepEqual(events, [{ type: "background_wait_updated", backgroundWait: { waiting: true, monitorIds: ["monitor-1"] } }]);
  eventBus.emit(BACKGROUND_WAKE_FAILURE_CHANNEL, { error: "notification rejected" });
  assert.ok(events.some((event) => event.type === "runtime_error" && /notification rejected/.test(event.message)));
  const before = events.length;
  current = {} as ActiveSession;
  eventBus.emit(BACKGROUND_WAIT_STATE_CHANNEL, { waiting: false, monitorIds: [] });
  eventBus.emit(BACKGROUND_WAKE_FAILURE_CHANNEL, { error: "retired notification" });
  await flush();
  assert.equal(events.length, before);
});

test("background waiting updates never publish or overwrite the agent running and aborting state", async () => {
  const eventBus = createEventBus();
  const active = { session: { isStreaming: true }, aborting: true } as ActiveSession;
  const events: RuntimeEvent[] = [];
  installBackgroundWaitState(eventBus, { installed: () => active, current: () => active,
    emit: (event) => { events.push(event); } });
  eventBus.emit(BACKGROUND_WAIT_STATE_CHANNEL, { waiting: true, monitorIds: ["monitor-1"] });
  eventBus.emit(BACKGROUND_WAIT_STATE_CHANNEL, { waiting: false, monitorIds: [] });
  await flush();
  assert.equal(active.aborting, true);
  assert.equal(active.session.isStreaming, true);
  assert.equal(events.length, 2);
  assert.ok(events.every((event) => event.type === "background_wait_updated"));
});

test("rapid wait start and cancellation publish ordered synchronous updates without a delayed snapshot", async () => {
  const eventBus = createEventBus();
  const active = {} as ActiveSession;
  const events: RuntimeEvent[] = [];
  installBackgroundWaitState(eventBus, { installed: () => active, current: () => active,
    emit: (event) => { events.push(event); } });
  eventBus.emit(BACKGROUND_WAIT_STATE_CHANNEL, { waiting: true, monitorIds: ["monitor-1"] });
  assert.equal(events.length, 1);
  eventBus.emit(BACKGROUND_WAIT_STATE_CHANNEL, { waiting: false, monitorIds: [] });
  assert.equal(events.length, 2);
  active.aborting = true;
  await flush();
  assert.deepEqual(events, [
    { type: "background_wait_updated", backgroundWait: { waiting: true, monitorIds: ["monitor-1"] } },
    { type: "background_wait_updated", backgroundWait: { waiting: false, monitorIds: [] } },
  ]);
  assert.equal(active.aborting, true);
});

type MonitorScenario = "explicit_suspend" | "default_continue" | "explicit_wait";

async function realRuntime(t: test.TestContext, scenario: MonitorScenario = "explicit_suspend") {
  const root = mkdtempSync(join(tmpdir(), "coil-monitor-runtime-"));
  const cwd = join(root, "project"), agentDir = join(root, "agent"), workflowDir = join(root, "workflow");
  for (const path of [cwd, agentDir, workflowDir]) mkdirSync(path);
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const releaseFile = join(root, "release-monitor");
  const independentWorkFile = join(cwd, "independent-work.txt");
  const quote = (value: string): string => "'" + value.replace(/'/g, "'\\''") + "'";
  const watcher = 'const fs=require("node:fs"),path=require("node:path");const file=process.argv[1];'
    + 'const finish=()=>{if(fs.existsSync(file)){console.log("ready");watch.close();}};'
    + 'const watch=fs.watch(path.dirname(file),finish);finish();';
  const command = [process.execPath, "-e", watcher, releaseFile].map(quote).join(" ");
  writeFileSync(join(workflowDir, "package.json"), JSON.stringify({ pi: { extensions: ["default-tools", "mcp-tools", "goal", "terminal", "runtime-bridge"]
    .map((name) => fileURLToPath(new URL(`../../workflow/extensions/${name}.ts`, import.meta.url))) } }));
  const authPath = join(agentDir, "auth.json");
  writeFileSync(authPath, JSON.stringify({ anthropic: { type: "api_key", key: "offline-monitor-test" } }));
  const models = await ModelRuntime.create({ authPath, modelsPath: null, refreshOnCreate: false });
  const events: RuntimeEvent[] = [];
  const runtime = new CoilCoilRuntime({ agentDir, sessionDir: join(root, "sessions"), workflowDir,
    modelRuntime: models, checkpoints: false, onEvent: (event) => { events.push(event); } });
  const internal = runtime as unknown as { active: ActiveSession; mcpManager(): unknown };
  t.mock.method(internal, "mcpManager", () => ({ directTools: async () => [], status: async () => ({ servers: [] }) }));
  let requests = 0;
  t.mock.method(globalThis, "fetch", async () => {
    requests++;
    const event = (type: string, value: unknown) => `event: ${type}\ndata: ${JSON.stringify(value)}\n\n`;
    const registration = requests === 1;
    const independentWork = scenario === "default_continue" && requests === 2;
    const explicitWait = scenario === "explicit_wait" && requests === 2;
    const toolCall = registration || independentWork || explicitWait;
    const args = registration
      ? { command, description: "watch readiness", ...(scenario === "explicit_suspend" ? { suspend: true } : {}) }
      : independentWork
        ? { command: `printf 'independent work complete' > ${quote(independentWorkFile)}` }
        : { action: "wait" };
    const text = scenario === "default_continue" && requests === 3 ? "independent work complete" : "resumed";
    return new Response(
      event("message_start", { type: "message_start", message: { id: `msg_monitor_${requests}`, role: "assistant", content: [],
        usage: { input_tokens: 10, output_tokens: 0 } } })
      + event("content_block_start", { type: "content_block_start", index: 0, content_block: toolCall
        ? { type: "tool_use", id: `monitor_call_${requests}`, name: independentWork ? "bash" : "monitor", input: {} }
        : { type: "text", text: "" } })
      + event("content_block_delta", { type: "content_block_delta", index: 0, delta: toolCall
        ? { type: "input_json_delta", partial_json: JSON.stringify(args) }
        : { type: "text_delta", text } })
      + event("content_block_stop", { type: "content_block_stop", index: 0 })
      + event("message_delta", { type: "message_delta", delta: { stop_reason: toolCall ? "tool_use" : "end_turn" }, usage: { output_tokens: 20 } })
      + event("message_stop", { type: "message_stop" }), { headers: { "content-type": "text/event-stream" } });
  });
  t.after(async () => {
    await runtime.dispose();
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(root, { recursive: true, force: true });
  });
  await runtime.createSession(cwd, { provider: "anthropic", modelId: "claude-sonnet-5-5", thinkingLevel: "off" });
  internal.active.titleAttempted = true;
  const waitUntil = async (predicate: () => boolean): Promise<void> => {
    const deadline = Date.now() + 5_000;
    while (!predicate() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(predicate(), "runtime reached the expected state");
  };
  return { runtime, internal, events, waitUntil, independentWorkFile, requests: () => requests,
    release: () => writeFileSync(releaseFile, "ready") };
}

test("default monitor registration continues independent work and its later event wakes a naturally idle session without wait", {
  timeout: 20_000,
}, async (t) => {
  const { runtime, internal, events, waitUntil, requests, release, independentWorkFile } = await realRuntime(t, "default_continue");
  await runtime.prompt("Register readiness monitoring, then finish independent work");
  await waitUntil(() => requests() === 3 && !internal.active.session.isStreaming);
  assert.equal(readFileSync(independentWorkFile, "utf8"), "independent work complete");
  const monitorCall = internal.active.session.messages.find((message) => message.role === "assistant"
    && Array.isArray(message.content) && message.content.some((block) => block.type === "toolCall" && block.name === "monitor"));
  assert.ok(monitorCall?.role === "assistant");
  const registration = monitorCall.content.find((block) => block.type === "toolCall" && block.name === "monitor");
  assert.ok(registration?.type === "toolCall");
  assert.equal(Object.hasOwn(registration.arguments, "suspend"), false, "the real tool call must use the default behavior");
  const monitorResult = internal.active.session.messages.find((message) => message.role === "toolResult" && message.toolName === "monitor");
  assert.equal((monitorResult as { details?: { waiting?: boolean } } | undefined)?.details?.waiting, false);
  assert.equal((await runtime.snapshot()).running, false);
  assert.notEqual(internal.active.backgroundWait?.waiting, true);
  assert.equal(events.some((event) => event.type === "background_wait_updated" && event.backgroundWait.waiting), false,
    "default registration must not temporarily arm a wait or pause Goal");
  assert.ok(internal.active.session.messages.some((message) => message.role === "assistant"
    && Array.isArray(message.content) && message.content.some((block) => block.type === "text" && block.text === "independent work complete")));
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(requests(), 3, "an idle watcher must not poll the model");

  release();
  await waitUntil(() => requests() === 4 && !internal.active.session.isStreaming);
  assert.ok(internal.active.session.messages.some((message) => message.role === "assistant"
    && Array.isArray(message.content) && message.content.some((block) => block.type === "text" && block.text === "resumed")));
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal(requests(), 4, "natural idle still receives one event-driven model turn without an explicit wait");
  assert.equal(events.some((event) => event.type === "runtime_error"), false);
});

test("the model can register a monitor normally and explicitly wait in a later tool call", { timeout: 20_000 }, async (t) => {
  const { runtime, internal, events, waitUntil, requests, release } = await realRuntime(t, "explicit_wait");
  await runtime.prompt("Register a readiness monitor, inspect its registration, then wait for it");
  await waitUntil(() => requests() === 2 && internal.active.backgroundWait?.waiting === true && !internal.active.session.isStreaming);
  const calls = internal.active.session.messages.filter((message) => message.role === "assistant")
    .flatMap((message) => Array.isArray(message.content) ? message.content.filter((block) => block.type === "toolCall" && block.name === "monitor") : []);
  assert.equal(calls.length, 2);
  assert.ok(calls[0]?.type === "toolCall" && calls[1]?.type === "toolCall");
  assert.equal(Object.hasOwn(calls[0].arguments, "suspend"), false);
  assert.deepEqual(calls[1].arguments, { action: "wait" });
  assert.equal((await runtime.snapshot()).running, false);
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(requests(), 2, "the explicit wait stops continuation instead of producing a third response");

  release();
  await waitUntil(() => requests() === 3 && !internal.active.session.isStreaming);
  assert.equal(internal.active.backgroundWait?.waiting, false);
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal(requests(), 3);
  assert.equal(events.some((event) => event.type === "runtime_error"), false);
});

test("real runtime Stop keeps the monitor; stopping the monitor itself prevents its wake-up", {
  timeout: 20_000,
}, async (t) => {
  const { runtime, internal, events, waitUntil, requests, release } = await realRuntime(t);
  await runtime.prompt("Watch the test command and wait for its result");
  await waitUntil(() => internal.active.backgroundWait?.waiting === true && !internal.active.session.isStreaming);
  const waiting = await runtime.snapshot();
  assert.equal(waiting.running, false);
  assert.equal(waiting.backgroundWait?.waiting, true);
  assert.equal(requests(), 1, "explicit suspend=true ends the model loop");
  const monitorResult = [...internal.active.session.messages].reverse().find((message) => message.role === "toolResult" && message.toolName === "monitor");
  const pid = (monitorResult as { details?: { pid?: number } } | undefined)?.details?.pid;
  assert.equal(typeof pid, "number");

  const result = await runtime.abort();
  assert.equal(result.aborted, true);
  assert.equal(internal.active.backgroundWait?.waiting, false);
  await internal.active.abortInFlight;
  assert.doesNotThrow(() => process.kill(pid!, 0), "stopping the reply leaves the watcher running");
  const [monitor] = (await runtime.snapshot()).backgroundMonitors ?? [];
  assert.ok(monitor);
  assert.deepEqual(await runtime.stopBackgroundMonitor(monitor.id, monitor.source), { stopped: true });
  assert.deepEqual((await runtime.snapshot()).backgroundMonitors, []);
  assert.deepEqual(await runtime.stopBackgroundMonitor(monitor.id, monitor.source), { stopped: false });
  await waitUntil(() => { try { process.kill(pid!, 0); return false; } catch { return true; } });
  release();
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal(requests(), 1, "the stopped watcher cannot wake a new model request");
  await runtime.prompt("Continue with a new user request");
  await waitUntil(() => requests() === 2 && !internal.active.session.isStreaming);
  assert.equal((await runtime.snapshot()).running, false);
  assert.equal(requests(), 2);
  assert.equal(events.some((event) => event.type === "runtime_error"), false);
});


test("real monitor output wakes an idle AgentSession exactly once after a silent wait", { timeout: 20_000 }, async (t) => {
  const { runtime, internal, events, waitUntil, requests, release } = await realRuntime(t);
  await runtime.prompt("Watch readiness and resume when it changes");
  await waitUntil(() => internal.active.backgroundWait?.waiting === true && !internal.active.session.isStreaming);
  const waiting = await runtime.snapshot();
  assert.equal(waiting.running, false);
  assert.equal(waiting.backgroundWait?.waiting, true);
  assert.equal(requests(), 1);
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(requests(), 1, "silence must not poll the provider or spend another model turn");

  release();
  await waitUntil(() => requests() >= 2 && !internal.active.session.isStreaming);
  const resumed = await runtime.snapshot();
  assert.equal(resumed.running, false);
  assert.equal(resumed.backgroundWait?.waiting, false);
  assert.ok(internal.active.session.messages.some((message) => message.role === "assistant"
    && Array.isArray(message.content) && message.content.some((block) => block.type === "text" && block.text === "resumed")));
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal(requests(), 2, "stdout and process exit must not cause duplicate wake-ups");
  assert.equal(events.some((event) => event.type === "runtime_error"), false);
});

test("typing /goal stop ends the loop while its monitor still delivers one result", { timeout: 20_000 }, async (t) => {
  const { runtime, internal, events, waitUntil, requests, release } = await realRuntime(t);
  await runtime.prompt("/goal Wait for readiness and inspect the result");
  await waitUntil(() => internal.active.backgroundWait?.waiting === true && !internal.active.session.isStreaming);
  assert.equal(internal.active.goal?.status, "running");
  assert.equal(requests(), 1);
  await runtime.prompt("/goal stop");
  assert.equal(internal.active.goal, undefined);
  assert.equal(internal.active.backgroundWait?.waiting, false);
  assert.equal(internal.active.backgroundMonitors?.length, 1);
  release();
  await waitUntil(() => requests() === 2 && !internal.active.session.isStreaming);
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal(requests(), 2);
  assert.equal(internal.active.goal, undefined);
  assert.equal(events.some((event) => event.type === "runtime_error"), false);
});

test("a new user message starts immediately during monitor wait and the original result later resumes the session", { timeout: 20_000 }, async (t) => {
  const { runtime, internal, events, waitUntil, requests, release } = await realRuntime(t);
  await runtime.prompt("Watch readiness and wait");
  await waitUntil(() => internal.active.backgroundWait?.waiting === true && !internal.active.session.isStreaming);
  assert.equal(requests(), 1);

  await runtime.prompt("Do independent work now");
  await waitUntil(() => requests() === 2 && !internal.active.session.isStreaming);
  assert.equal(internal.active.backgroundWait?.waiting, false);
  assert.equal((await runtime.snapshot()).running, false);
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(requests(), 2, "the user's message is processed before the monitored result exists");

  release();
  await waitUntil(() => requests() === 3 && !internal.active.session.isStreaming);
  const transcript = internal.active.session.messages;
  const userReply = transcript.findIndex((message) => message.role === "assistant" && message.responseId === "msg_monitor_2");
  const notification = transcript.findIndex((message) => message.role === "custom" && message.customType === "terminal-notification");
  const eventReply = transcript.findIndex((message) => message.role === "assistant" && message.responseId === "msg_monitor_3");
  assert.ok(userReply >= 0 && notification > userReply && eventReply > notification,
    "the original watcher keeps running while the user turn completes, then delivers its result in order");
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal(requests(), 3, "the original watcher resumes the conversation once after the intervening user turn");
  assert.equal(events.some((event) => event.type === "runtime_error"), false);
});

test("a monitor stays listed and stoppable after a new user turn releases its explicit wait", { timeout: 20_000 }, async (t) => {
  const { runtime, internal, waitUntil, requests } = await realRuntime(t);
  await runtime.prompt("Watch readiness and wait");
  await waitUntil(() => internal.active.backgroundWait?.waiting === true && !internal.active.session.isStreaming);
  await runtime.prompt("Do independent work now");
  await waitUntil(() => requests() === 2 && !internal.active.session.isStreaming);
  assert.equal(internal.active.backgroundWait?.waiting, false);
  assert.equal((await runtime.snapshot()).running, false);
  const [monitor] = (await runtime.snapshot()).backgroundMonitors ?? [];
  assert.ok(monitor, "the monitor is still shown after the user's message was answered");
  assert.deepEqual(await runtime.stopBackgroundMonitor(monitor.id, monitor.source), { stopped: true });
});
