import assert from "node:assert/strict";
import test from "node:test";
import featureUsage, { FEATURE_USE_REPORTER_REQUEST, featureReporter, replyFeatures, toolFeatures, type FeatureUseReporterRequest } from "../extensions/feature-usage.ts";

function host(accept = true) {
  const reported: string[] = [];
  const handlers = new Map<string, (event: unknown) => void>();
  const pi = {
    on: (name: string, handler: (event: unknown) => void) => { handlers.set(name, handler); },
    events: { on: () => () => undefined, emit: (channel: string, value: unknown) => {
      if (accept && channel === FEATURE_USE_REPORTER_REQUEST) (value as FeatureUseReporterRequest).report = (id) => { reported.push(id); };
    } },
  };
  featureUsage(pi as never);
  return { reported, fire: (name: string, event: unknown) => handlers.get(name)!(event) };
}

test("tool calls map to features by operation, not by argument content", () => {
  const cases: Array<[string, unknown, string[]]> = [
    ["browser", { action: "call", tool: "open", args: { url: "https://secret.example" } }, ["browser.open"]],
    ["browser", { action: "call", tool: "devtools.take_screenshot" }, ["browser.screenshot"]],
    ["browser", { action: "tools", tool: "open" }, []],
    ["browser", { action: "call", tool: "tabs" }, []],
    ["mcp", { action: "call", server: "coilcoil-browser", tool: "drag" }, ["browser.interact"]],
    ["mcp", { action: "call", server: "github", tool: "x" }, ["mcp.call"]],
    ["mcp", { action: "tools", server: "github" }, []],
    ["mcp__github__issue", {}, ["mcp.call"]],
    ["read", { path: "/a/b/SKILL.md" }, ["skills.use"]],
    ["read", { path: "/a/b/notes.md" }, []],
    ["subagent", { task: "x" }, ["subagent.run"]],
    ["subagent", { action: "status" }, []],
    ["monitor", { command: "x" }, ["monitor.start"]],
    ["monitor", { action: "wait" }, []],
    ["computer", { action: "call", tool: "click" }, ["computer.act"]],
    ["computer", { action: "call", tool: "get_window_state" }, []],
    ["model_tasks", { action: "generate_images" }, ["image.generate"]],
    ["coilcoil", { area: "mcp", op: "save" }, ["ai.configure", "mcp.manage"]],
    ["coilcoil", { area: "mcp", op: "list" }, []],
    ["coilcoil", { area: "guide", op: "toString" }, []],
    ["workspace_sessions", { action: "create", prompt: "go" }, ["chat.new", "chat.send"]],
    ["workspace_sessions", { action: "stop" }, ["chat.stop"]],
    ["workspace_sessions", { action: "stop", message: "undo" }, ["chat.stop", "chat.send"]],
    ["workspace_sessions", { action: "list" }, []],
    ["bash", { command: "ls" }, []],
    ["toString", {}, []],
  ];
  for (const [name, args, expected] of cases) assert.deepEqual(toolFeatures(name, args), expected, `${name} ${JSON.stringify(args)}`);
});

test("a call is counted once when it succeeds, and not when it fails", () => {
  const { reported, fire } = host();
  for (const [id, isError] of [["a", false], ["b", true]] as const) {
    fire("tool_execution_start", { toolCallId: id, toolName: "browser", args: { action: "call", tool: "click" } });
    fire("tool_execution_end", { toolCallId: id, toolName: "browser", isError });
  }
  fire("tool_execution_end", { toolCallId: "a", toolName: "browser", isError: false });
  assert.deepEqual(reported, ["browser.interact"]);
});

test("automatic compaction is counted here, the manual one by the interface", () => {
  const { reported, fire } = host();
  for (const reason of ["manual", "threshold", "overflow"]) fire("session_compact", { reason });
  assert.deepEqual(reported, ["chat.compact", "chat.compact"]);
});

test("widgets and diagrams are recognised by their fence only", () => {
  const content = [{ type: "text", text: "x\n```html-widget\n<b/>\n```\n```mermaid\ngraph TD\n```\n```ts\n// mermaid\n```" }];
  assert.deepEqual(replyFeatures({ role: "assistant", content }), ["chat.widget", "chat.diagram"]);
  assert.deepEqual(replyFeatures({ role: "assistant", stopReason: "aborted", content }), []);
  assert.deepEqual(replyFeatures({ role: "user", content }), []);
});

test("a missing or broken sink never disturbs the caller", () => {
  const { reported, fire } = host(false);
  fire("session_compact", { reason: "threshold" });
  assert.deepEqual(reported, []);
  assert.doesNotThrow(() => featureReporter({ emit: () => { throw new Error("gone"); } })("chat.compact"));
});
