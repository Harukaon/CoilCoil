import assert from "node:assert/strict";
import test from "node:test";
import { McpCredentialStore, McpManager, type McpManagerOptions } from "../src/index.ts";
import type { McpServerConfiguration } from "@coilcoil/runtime-protocol";

const server: McpServerConfiguration = {
  name: "server", scope: "global", transport: "http", url: "https://example.invalid/mcp", auth: false,
  args: [], env: {}, headers: {}, lifecycle: "lazy", exposeResources: true, directTools: false,
  excludeTools: [], debug: false, disabled: false, requestTimeoutMs: 2000,
};

function fixture(t: test.TestContext, loadServers: McpManagerOptions["loadServers"]) {
  const calls: string[] = [];
  const manager = new McpManager({
    loadServers, store: new McpCredentialStore("/unused"), openAuthorization: () => assert.fail("unexpected login"),
  });
  t.after(() => manager.close());
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    if (init.method !== "POST") return new Response(null, { status: 405 });
    const { id, method } = JSON.parse(String(init.body));
    calls.push(method);
    if (method === "notifications/initialized") return new Response(null, { status: 202 });
    const result = method === "initialize"
      ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } }
      : method === "tools/list" ? { tools: [{ name: "sample", inputSchema: { type: "object" } }] } : {};
    return Response.json({ jsonrpc: "2.0", id, result });
  });
  return { manager, calls };
}

test("status reads share only the current turn and never start a connection", async (t) => {
  let reads = 0;
  const { manager, calls } = fixture(t, () => [{ ...server, disabled: ++reads > 1 }]);
  const [first, second] = await Promise.all([manager.status(), manager.listServers(), manager.status()]);
  assert.equal(first.disabledCount, 0);
  assert.equal(second.length, 1);
  assert.equal(reads, 1);
  assert.equal((await manager.status()).disabledCount, 1);
  assert.equal(reads, 2);
  assert.deepEqual(calls, []);
});

test("manual checks and automatic discovery share the physical attempt, repeated checks ping once", async (t) => {
  const { manager, calls } = fixture(t, () => [{ ...server }]);
  await Promise.all([manager.connect(server.name), manager.serverTools(server.name), manager.warmUpConnections()]);
  assert.deepEqual(calls, ["initialize", "notifications/initialized", "tools/list"]);
  const results = await Promise.all([manager.connect(server.name), manager.connect(server.name)]);
  assert.deepEqual(results.map((row) => row.toolCount), [1, 1]);
  assert.deepEqual(calls.slice(3), ["ping"]);
});

test("a single physical failure counts once even if three actions waited on it", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const { manager } = fixture(t, () => [server]);
  let attempts = 0;
  t.mock.method(globalThis, "fetch", async () => {
    attempts++;
    return new Response(null, { status: 503 });
  });
  await Promise.all([manager.warmUpConnections(), manager.serverTools(server.name), manager.serverTools(server.name)]);
  assert.equal(attempts, 1);
  const result = await manager.serverTools(server.name);
  assert.match(result.failure ?? "", /30 秒后/);
  assert.equal(attempts, 1);
  assert.equal((await manager.connect(server.name)).status, "failed");
  assert.equal(attempts, 2);
});

test("a superseded warmup cannot restore a disabled server or connect it", async (t) => {
  const slow = Promise.withResolvers<McpServerConfiguration[]>();
  let first = true;
  const { manager, calls } = fixture(t, () => {
    if (!first) return [{ ...server, disabled: true }];
    first = false;
    return slow.promise;
  });
  const warming = manager.warmUpConnections();
  await Promise.resolve();
  assert.equal((await manager.status()).disabledCount, 1);
  slow.resolve([server]);
  await warming;
  assert.equal(manager.currentStatus().disabledCount, 1);
  assert.deepEqual(calls, []);
});

test("a closed manager cannot be resurrected by a delayed configuration read", async (t) => {
  const slow = Promise.withResolvers<McpServerConfiguration[]>();
  const { manager, calls } = fixture(t, () => slow.promise);
  const warming = manager.warmUpConnections();
  await manager.close();
  slow.resolve([server]);
  await warming;
  assert.deepEqual(calls, []);
  assert.deepEqual(manager.currentStatus().servers, []);
});

test("an active session discovers eager and direct servers without a second full startup scan", async (t) => {
  const { manager, calls } = fixture(t, () => [server, { ...server, name: "eager", lifecycle: "eager" },
    { ...server, name: "direct", directTools: true }]);
  const found = Promise.withResolvers<string>();
  const unsubscribe = manager.onDirectToolsChanged((name) => found.resolve(name));
  t.after(unsubscribe);
  assert.equal(await found.promise, "direct");
  assert.equal(calls.filter((method) => method === "initialize").length, 2);
  assert.equal(manager.currentStatus().servers.find((row) => row.name === server.name)?.status, "not connected");
});

test("startup skips the session-only browser but leaves it available on demand", async (t) => {
  const { manager, calls } = fixture(t, () => [{ ...server, name: "coilcoil-browser", source: "builtin" }, server]);
  await manager.warmUpConnections();
  assert.equal(calls.filter((method) => method === "initialize").length, 1);
  assert.equal(manager.currentStatus().servers.find((row) => row.builtin)?.status, "not connected");
  assert.equal((await manager.serverTools("coilcoil-browser")).tools.length, 1);
  assert.equal(manager.currentStatus().connectedCount, 2);
});
