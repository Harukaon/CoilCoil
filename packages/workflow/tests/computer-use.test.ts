import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import computerUseExtension from "../extensions/computer-use.ts";

const CJK = /[\u3000-\u9fff\uff00-\uffef]/;

/** A tiny MCP server standing in for `cua-driver mcp`. */
const DRIVER = `#!${process.execPath}
let buffer = "";
const tool = (name) => ({ name, description: name, inputSchema: { type: "object", properties: { text: { type: "string" } }, required: name === "type_text" ? ["text"] : [] } });
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  for (let at; (at = buffer.indexOf("\\n")) >= 0;) {
    const message = JSON.parse(buffer.slice(0, at)); buffer = buffer.slice(at + 1);
    if (message.id === undefined) continue;
    const result = message.method === "initialize"
      ? { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } }
      : message.method === "tools/list" ? { tools: [tool("type_text"), tool("list_apps"), tool("kill_app")] }
      : { content: [{ type: "text", text: message.params.name + ":" + process.pid + ":" + (message.params.arguments.text ?? "") }] };
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }) + "\\n");
    if (message.params?.arguments?.text === "exit") setTimeout(() => process.exit(0), 20);
  }
});
`;

type Result = { content: Array<{ text: string }>; isError?: boolean };
type Tool = { name: string; description: string; execute(id: string, params: unknown): Promise<Result> };

function setup(on: boolean) {
  const root = mkdtempSync(join(tmpdir(), "computer-use-"));
  const driver = join(root, "driver.cjs");
  const settingsFile = join(root, "computer-use.json");
  writeFileSync(driver, DRIVER, { mode: 0o755 });
  const setEnabled = (enabled: boolean): void => writeFileSync(settingsFile, JSON.stringify({ enabled }));
  setEnabled(on);
  const previous = process.env.COILCOIL_COMPUTER_USE;
  process.env.COILCOIL_COMPUTER_USE = JSON.stringify({ driver, socket: join(root, "s"), settingsFile, env: {} });
  const tools: Tool[] = [];
  let shutdown: () => Promise<void> = async () => undefined;
  computerUseExtension({
    on: (event: string, handler: () => Promise<void>) => { if (event === "session_shutdown") shutdown = handler; },
    registerTool: (tool: Tool) => { tools.push(tool); },
  } as never);
  if (previous === undefined) delete process.env.COILCOIL_COMPUTER_USE;
  else process.env.COILCOIL_COMPUTER_USE = previous;
  return { tools, setEnabled, cleanup: async () => { await shutdown(); rmSync(root, { recursive: true, force: true }); } };
}

test("the tool exists only when the user turned it on", async () => {
  const off = setup(false);
  assert.equal(off.tools.length, 0);
  await off.cleanup();
  const on = setup(true);
  assert.deepEqual(on.tools.map((tool) => tool.name), ["computer"]);
  assert.doesNotMatch(on.tools[0].description, CJK);
  await on.cleanup();
});

test("calls reach the driver, reconnect after it restarts, and stop when turned off", async () => {
  const { tools: [tool], setEnabled, cleanup } = setup(true);
  try {
    const call = (name: string, args = {}) => tool.execute("1", { action: "call", tool: name, args });
    const first = (await call("type_text", { text: "exit" })).content[0].text;
    assert.match(first, /^type_text:\d+:exit$/);
    await new Promise((resolve) => setTimeout(resolve, 300));
    const second = (await call("type_text", { text: "again" })).content[0].text;
    assert.match(second, /^type_text:\d+:again$/);
    assert.notEqual(first.split(":")[1], second.split(":")[1]);

    const invalid = await call("type_text", {});
    assert.equal(invalid.isError, true);
    setEnabled(false);
    assert.equal((await call("list_apps")).isError, true);
  } finally {
    await cleanup();
  }
});

test("every driver operation is reachable, and unknown names list what exists", async () => {
  const { tools: [tool], cleanup } = setup(true);
  try {
    const killed = await tool.execute("1", { action: "call", tool: "kill_app", args: {} });
    assert.match(killed.content[0].text, /^kill_app:/);
    const listed = await tool.execute("1", { action: "tools" });
    assert.match(listed.content[0].text, /type_text, list_apps, kill_app/);
    const unknown = await tool.execute("1", { action: "call", tool: "nope", args: {} });
    assert.equal(unknown.isError, true);
    assert.match(unknown.content[0].text, /Available: type_text/);
  } finally {
    await cleanup();
  }
});
