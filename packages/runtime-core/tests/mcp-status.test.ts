import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import type { McpConfigurationSnapshot } from "@coilcoil/runtime-protocol";
import { CoilCoilRuntime } from "../src/index.js";

function fixture(t: test.TestContext) {
  const root = mkdtempSync(join(tmpdir(), "coil-mcp-status-"));
  const home = process.env.HOME;
  const profile = process.env.USERPROFILE;
  process.env.HOME = process.env.USERPROFILE = root;
  const agentDir = join(root, "agent");
  mkdirSync(agentDir);
  const runtime = new CoilCoilRuntime({ agentDir, sessionDir: join(root, "sessions") });
  t.after(async () => {
    await runtime.dispose();
    if (home === undefined) delete process.env.HOME;
    else process.env.HOME = home;
    if (profile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = profile;
    rmSync(root, { recursive: true, force: true });
  });
  writeFileSync(join(agentDir, "mcp.json"), JSON.stringify({ mcpServers: {}, settings: { hostConfigDiscovery: "off" } }));
  const internal = runtime as unknown as {
    workspaceMcpConfigPath(cwd: string): string;
    readMcpConfiguration(cwd: string | undefined, settings: boolean): Promise<McpConfigurationSnapshot>;
  };
  const read = t.mock.method(internal, "readMcpConfiguration");
  function project(name: string, disabled = false) {
    const cwd = join(root, name);
    mkdirSync(cwd, { recursive: true });
    const path = internal.workspaceMcpConfigPath(cwd);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ mcpServers: {
      shared: { url: `https://example.invalid/${name}`, auth: false, headers: { Authorization: "secret-test-value" }, disabled },
      unrelated: { url: "https://example.invalid/unrelated", auth: false },
    } }));
    return cwd;
  }
  return { runtime, project, read };
}

test("settings and checks read one effective configuration each, preserving a live project connection across views", async (t) => {
  const { runtime, project, read } = fixture(t);
  const cwd = project("one");
  const attempts: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: URL | string, init: RequestInit) => {
    if (init.method !== "POST") return new Response(null, { status: 405 });
    const { id, method } = JSON.parse(String(init.body));
    attempts.push(new URL(url).pathname + ":" + method);
    if (method === "notifications/initialized") return new Response(null, { status: 202 });
    const result = method === "initialize"
      ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } }
      : method === "tools/list" ? { tools: [{ name: "sample", inputSchema: { type: "object" } }] } : {};
    return Response.json({ jsonrpc: "2.0", id, result });
  });
  const panel = await runtime.getMcpSettings(cwd);
  assert.equal(panel.configuration.servers.find((row) => row.name === "shared")?.scope, "project");
  assert.equal(panel.status.connectedCount, 0);
  assert.equal(read.mock.callCount(), 1);
  await runtime.getMcpStatus(cwd);
  assert.deepEqual(attempts, []);
  const connected = await runtime.connectMcpServer("shared", cwd);
  assert.equal(connected.status?.totalTools, 1);
  assert.deepEqual(read.mock.calls.map((call) => call.arguments[1]), [true, false, false]);
  assert.equal((await runtime.getMcpSettings(cwd)).status.connectedCount, 1);
  assert.equal((await runtime.connectMcpServer("shared", cwd)).status?.connectedCount, 1);
  assert.deepEqual(attempts, ["/one:initialize", "/one:notifications/initialized", "/one:tools/list", "/one:ping"]);
  project("one", true);
  assert.equal((await runtime.connectMcpServer("shared", cwd)).details?.status, "disabled");
  assert.equal(attempts.length, 4);
  const other = project("two");
  assert.equal((await runtime.connectMcpServer("shared", other)).status?.connectedCount, 1);
  assert.equal(attempts[4], "/two:initialize");
});

test("a failed status check redacts the exact credential sent, without re-reading settings", async (t) => {
  const { runtime, project, read } = fixture(t);
  const cwd = project("one");
  t.mock.method(globalThis, "fetch", async () => new Response("fixture rejected secret-test-value", { status: 503 }));
  const result = await runtime.connectMcpServer("shared", cwd);
  assert.equal(result.details?.error, "connect_failed");
  assert.match(result.text, /fixture rejected/);
  assert.doesNotMatch(JSON.stringify(result), /secret-test-value/);
  assert.equal(read.mock.callCount(), 1);
});
