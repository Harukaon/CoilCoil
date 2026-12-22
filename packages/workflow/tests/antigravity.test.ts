import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { antigravityEnvironment, parseAntigravityModels, parseAntigravityQuota, readAntigravityStatus } from "../extensions/subagents/antigravity-cli.ts";
import { antigravityModelId, openAntigravitySession } from "../extensions/subagents/antigravity.ts";
import { readChildMeta } from "../extensions/subagents/child.ts";
import type { SubagentChildMeta } from "../extensions/subagents/types.ts";

/** Stands in for `agy`: the status commands and the ACP server, logging every request it gets. */
const AGY = `#!${process.execPath}
const { appendFileSync } = require("node:fs");
const [command, flag] = process.argv.slice(2);
if (command === "login") { console.log("Signed in as me@example.com (Google OAuth)."); process.exit(0); }
if (command === "models") { console.log("Fetching available models...\\ngemini-x-low\\tGemini X (Low)"); process.exit(0); }
if (command === "usage") { console.log(JSON.stringify({ command: { data: { groups: [{ buckets: [{ id: "gemini-5h", window: "5h", remaining_fraction: 0.42 }] }] } } })); process.exit(0); }
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
const update = (value) => send({ method: "session/update", params: { sessionId: "s1", update: value } });
let buffer = "", prompt;
process.stdin.on("end", () => process.exit(0));
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  for (let at; (at = buffer.indexOf("\\n")) >= 0;) {
    const line = buffer.slice(0, at); buffer = buffer.slice(at + 1);
    appendFileSync(__dirname + "/log.jsonl", line + "\\n");
    const message = JSON.parse(line);
    if (message.method === "session/new") send({ id: message.id, result: { sessionId: "s1" } });
    else if (message.method === "session/prompt") {
      prompt = message.id;
      const text = message.params.prompt[0].text;
      if (text.includes("WAIT")) continue;
      if (text.includes("CRASH")) { console.error("boom"); process.exit(3); }
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "looking" } });
      update({ sessionUpdate: "tool_call", toolCallId: "t1", title: "edit a.txt", kind: "edit", status: "pending" });
      send({ id: "ask", method: "session/request_permission", params: { sessionId: "s1", options: [{ optionId: "no", kind: "reject_once" }, { optionId: "yes", kind: "allow_once" }] } });
    } else if (message.id === "ask") {
      update({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed", content: [{ type: "diff", path: "a.txt" }] });
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "all " } });
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } });
      send({ id: prompt, result: { stopReason: "end_turn", usage: { totalTokens: 12 } } });
    } else if (message.method === "session/cancel") send({ id: prompt, result: { stopReason: "cancelled" } });
    else if (message.id !== undefined) send({ id: message.id, result: {} });
  }
});
`;

function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "antigravity-"));
  const command = join(root, "agy.cjs");
  writeFileSync(command, AGY, { mode: 0o755 });
  const previous = process.env.COILCOIL_ANTIGRAVITY_COMMAND;
  process.env.COILCOIL_ANTIGRAVITY_COMMAND = command;
  t.after(() => {
    if (previous === undefined) delete process.env.COILCOIL_ANTIGRAVITY_COMMAND;
    else process.env.COILCOIL_ANTIGRAVITY_COMMAND = previous;
    rmSync(root, { recursive: true, force: true });
  });
  const events: Array<Record<string, any>> = [];
  const meta: SubagentChildMeta = { runId: "sa-1", agent: "antigravity", task: "t", background: false, parentSessionId: "p1", startedAt: 1 };
  const open = (sessionFile?: string) => openAntigravitySession({
    cwd: root, onEvent: (event) => { events.push(event); },
    ...(sessionFile ? { sessionFile } : { modelId: "gemini-x-low", systemPrompt: "ROLE", fresh: { parentSessionDir: join(root, "sessions"), parentSessionId: "p1", meta } }),
  });
  const requests = () => readFileSync(join(root, "log.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, any>);
  return { open, events, requests };
}

test("a run reports its progress, answers permission requests, and can be resumed", async (t) => {
  const { open, events, requests } = setup(t);
  const first = await open();
  await first.prompt("change a.txt");
  await first.dispose();
  assert.deepEqual(events.map((event) => event.type), ["message_end", "tool_execution_start", "tool_execution_end", "message_end"]);
  assert.equal(events[3].message.content[0].text, "all done");
  assert.equal(events[2].isError, false);
  assert.equal(first.session.getSessionStats().tokens.total, 12);
  assert.equal(requests().find((entry) => entry.method === "session/set_model")?.params.modelId, "gemini-x-low");
  assert.deepEqual(requests().find((entry) => entry.id === "ask")?.result.outcome, { outcome: "selected", optionId: "yes" });
  const sent = requests().find((entry) => entry.method === "session/prompt")?.params.prompt[0].text as string;
  assert.match(sent, /ROLE[\s\S]*<task>\nchange a\.txt\n<\/task>/);

  assert.ok(existsSync(first.sessionFile!));
  assert.equal(readChildMeta(first.sessionFile!)?.runId, "sa-1");
  const again = await open(first.sessionFile);
  await again.prompt("continue");
  await again.dispose();
  assert.equal(requests().find((entry) => entry.method === "session/resume")?.params.sessionId, "s1");
  assert.equal(requests().filter((entry) => entry.method === "session/prompt")[1].params.prompt[0].text, "continue");
});

test("stopping cancels the turn, and a crash is reported as a failure", async (t) => {
  const { open, requests } = setup(t);
  const stopped = await open();
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 50);
  await assert.rejects(stopped.prompt("WAIT", controller.signal), { name: "AbortError" });
  await stopped.dispose();
  assert.ok(requests().some((entry) => entry.method === "session/cancel"));

  const disposed = await open();
  const pending = assert.rejects(disposed.prompt("WAIT"), { name: "AbortError" });
  await disposed.dispose();
  await pending;

  const crashed = await open();
  await assert.rejects(crashed.prompt("CRASH"), /反重力已退出/);
  await crashed.dispose();
});

test("status comes from the CLI's own commands, and its environment carries no other keys", async (t) => {
  setup(t);
  assert.deepEqual(await readAntigravityStatus(), {
    installed: true, signedIn: true, account: "me@example.com",
    models: [{ id: "gemini-x-low", name: "Gemini X (Low)" }],
    quota: [{ id: "gemini-5h", window: "5h", remainingPercent: 42 }],
  });
  assert.deepEqual(parseAntigravityModels("no models"), []);
  assert.deepEqual(parseAntigravityQuota("not json"), []);
  assert.deepEqual(antigravityEnvironment({ PATH: "/bin", GEMINI_API_KEY: "k", COILCOIL_X: "1", ELECTRON_RUN_AS_NODE: "1" }), { PATH: "/bin" });
  assert.equal(antigravityModelId("antigravity/gemini-x-low"), "gemini-x-low");
  assert.equal(antigravityModelId("anthropic/claude"), undefined);
});
