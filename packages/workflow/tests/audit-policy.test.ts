import assert from "node:assert/strict";
import test from "node:test";
import { validateToolArguments, type Tool } from "@earendil-works/pi-ai";
import { createEventBus, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import auditPolicyExtension, { fallbackPurpose, normalizePurpose, purposeToleranceExtension, requestAuditProjection } from "../extensions/audit-policy.ts";
import { bashParameters } from "../extensions/terminal/types.ts";

type Handler = (event: unknown, ctx: unknown) => unknown;

interface FakeTool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

function strictTool(name = "bash"): FakeTool {
  // Same shape as the terminal extension's bash: extra properties are forbidden.
  return {
    name,
    description: "Run a command",
    parameters: Type.Object({ command: Type.String() }, { additionalProperties: false }) as unknown as Record<string, unknown>,
  };
}

function harness(extension: (pi: ExtensionAPI) => void, tools: FakeTool[]) {
  const handlers = new Map<string, Handler[]>();
  const entries: Array<{ type: string; data: Record<string, unknown> }> = [];
  const pi = {
    events: createEventBus(),
    on: (name: string, handler: Handler) => {
      handlers.set(name, [...(handlers.get(name) ?? []), handler]);
    },
    getAllTools: () => tools,
    appendEntry: (type: string, data: Record<string, unknown>) => {
      entries.push({ type, data });
    },
  } as unknown as ExtensionAPI;
  extension(pi);
  const ctx = {
    hasUI: false,
    ui: { notify: () => undefined },
    sessionManager: { getSessionId: () => "session-a", getEntries: () => [] },
  };
  const emit = (name: string, event: unknown): unknown[] =>
    (handlers.get(name) ?? []).map((handler) => handler(event, ctx));
  return { emit, entries, events: pi.events };
}

function validate(tool: FakeTool, args: Record<string, unknown>): Record<string, unknown> {
  return validateToolArguments(tool as unknown as Tool, { type: "toolCall", id: "call_1", name: tool.name, arguments: args });
}

test("the model is still asked for a purpose while Pi's own validation no longer requires one", () => {
  const tool = strictTool();
  const { emit } = harness(auditPolicyExtension, [tool]);
  emit("session_start", {});

  // Local schema: declared, unbounded, not required.
  const properties = tool.parameters.properties as Record<string, Record<string, unknown>>;
  assert.deepEqual(properties.purpose, { type: "string", description: "本次工具调用的具体目的，1至100字" });
  assert.deepEqual(tool.parameters.required, ["command"]);
  assert.deepEqual(validate(tool, { command: "npm test" }), { command: "npm test" });
  const long = "很".repeat(150);
  assert.equal(validate(tool, { command: "npm test", purpose: long }).purpose, long);

  // Payload schema: required and bounded, exactly what the model saw before.
  const payload = { tools: [{ name: "bash", description: "Run a command", input_schema: tool.parameters }] };
  emit("before_provider_request", { payload });
  const sent = payload.tools[0]!.input_schema as Record<string, unknown>;
  assert.deepEqual(sent.required, ["command", "purpose"]);
  assert.deepEqual((sent.properties as Record<string, unknown>).purpose, {
    type: "string", minLength: 1, maxLength: 100, description: "本次工具调用的具体目的，1至100字",
  });
  assert.equal(sent.additionalProperties, false);

  // Patching the payload must not leak `required` back into the validated schema.
  assert.notEqual(sent, tool.parameters);
  assert.deepEqual(tool.parameters.required, ["command"]);
  assert.deepEqual(validate(tool, { command: "ls" }), { command: "ls" });
});

test("repeated payload patches serialize identically so cached prefixes stay stable", () => {
  const tool = strictTool();
  const { emit } = harness(auditPolicyExtension, [tool]);
  emit("session_start", {});
  const first = { tools: [{ name: "bash", input_schema: tool.parameters }] };
  const second = { tools: [{ name: "bash", input_schema: tool.parameters }] };
  emit("before_provider_request", { payload: first });
  emit("before_provider_request", { payload: second });
  assert.equal(JSON.stringify(first), JSON.stringify(second));
});

test("summary tool projection follows the current session and respects disabled auditing", (t) => {
  const tool = strictTool();
  const { emit, events } = harness(auditPolicyExtension, [tool]);
  emit("session_start", {});
  const project = requestAuditProjection(events)!;
  const payload = () => ({ tools: [{ name: tool.name, input_schema: tool.parameters }] });
  const on = payload();
  project(on);
  assert.deepEqual(on.tools[0].input_schema.required, ["command", "purpose"]);
  assert.equal(requestAuditProjection(harness(purposeToleranceExtension, [tool]).events), undefined);
  const state = Symbol.for("coilcoil-workflow.tool-purpose-policy-state");
  const globals = globalThis as Record<PropertyKey, unknown>;
  const previous = globals[state];
  t.after(() => { if (previous === undefined) delete globals[state]; else globals[state] = previous; });
  globals[state] = new Map([["*", false]]);
  const off = payload();
  project(off);
  assert.deepEqual(off.tools[0].input_schema.required, ["command"]);
  emit("session_shutdown", {});
  assert.equal(requestAuditProjection(events), undefined);
});

test("a call without a purpose runs and is captioned from its arguments", () => {
  const tool = strictTool();
  const { emit, entries } = harness(auditPolicyExtension, [tool]);
  emit("session_start", {});

  const input: Record<string, unknown> = { command: "npm test" };
  const [result] = emit("tool_call", { toolName: "bash", toolCallId: "call_1", input });
  assert.equal(result, undefined, "the call must not be blocked");
  assert.deepEqual(input, { command: "npm test" });
  assert.equal(entries.length, 1);
  assert.equal(entries[0]!.type, "coilcoil-tool-purpose-audit");
  assert.equal(entries[0]!.data.purpose, "bash: npm test");
  assert.equal(entries[0]!.data.auto, true);
});

test("a given purpose is recorded as written, made single-line and cut to 100 characters", () => {
  const tool = strictTool();
  const { emit, entries } = harness(auditPolicyExtension, [tool]);
  emit("session_start", {});

  const ordinary: Record<string, unknown> = { command: "git status", purpose: "  查看工作区改动  " };
  emit("tool_call", { toolName: "bash", toolCallId: "call_1", input: ordinary });
  assert.deepEqual(ordinary, { command: "git status" }, "the purpose never reaches the tool");
  assert.equal(entries[0]!.data.purpose, "查看工作区改动");
  assert.equal("auto" in entries[0]!.data, false);

  const messy: Record<string, unknown> = { command: "ls", purpose: `第一行\n第二行${"长".repeat(200)}` };
  emit("tool_call", { toolName: "bash", toolCallId: "call_2", input: messy });
  const recorded = entries[1]!.data.purpose as string;
  assert.ok(recorded.startsWith("第一行 第二行"));
  assert.equal(Array.from(recorded).length, 100);
  assert.equal("auto" in entries[1]!.data, false);
});

test("fallback captions name the thing the call touches", () => {
  assert.equal(fallbackPurpose("read", { path: "src/app.ts" }), "read: src/app.ts");
  assert.equal(fallbackPurpose("mcp", { action: "call", server: "brain", tool: "search" }), "mcp: brain/search");
  assert.equal(fallbackPurpose("todo", {}), "todo");
  assert.equal(Array.from(fallbackPurpose("bash", { command: "x".repeat(500) })).length, 100);
  assert.equal(fallbackPurpose("bash", { command: "echo a\necho b" }), "bash: echo a echo b");
  assert.equal(normalizePurpose(42), "");
});

test("subagent sessions accept and strip a purpose on tools that forbid extra properties", () => {
  // The real terminal bash schema, which rejected 123 subagent calls in the logs.
  // Pi caches a compiled validator per schema object, and the extension patches at
  // session start before any call is validated, so the "before" case uses its own copy.
  const unpatched = { name: "bash", description: "bash", parameters: structuredClone(bashParameters) as unknown as Record<string, unknown> };
  assert.throws(() => validate(unpatched, { command: "pwd", purpose: "确认目录" }), /purpose/);

  const bash = { name: "bash", description: "bash", parameters: structuredClone(bashParameters) as unknown as Record<string, unknown> };
  const { emit, entries } = harness(purposeToleranceExtension, [bash]);
  emit("session_start", {});
  assert.equal(validate(bash, { command: "pwd", purpose: "确认目录" }).purpose, "确认目录");
  assert.deepEqual(validate(bash, { command: "pwd" }), { command: "pwd" });

  const input: Record<string, unknown> = { command: "pwd", purpose: "确认目录" };
  emit("tool_call", { toolName: "bash", toolCallId: "call_1", input });
  assert.deepEqual(input, { command: "pwd" });
  assert.equal(entries.length, 0, "subagents record nothing");
});
