import assert from "node:assert/strict";
import test from "node:test";
import { createServer, type Server } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { McpServerConfiguration } from "@coilcoil/runtime-protocol";
import { McpAuthCallbackServer } from "../src/auth-callback.ts";
import { McpCredentialStore, defaultCredentialFile } from "../src/credential-store.ts";
import { McpManager } from "../src/manager.ts";
import { AUTO_RETRY_MAX_MS, SseReconnectBackoff, autoRetryDelay, waitUnlessAborted } from "../src/retry-policy.ts";

function definition(overrides: Partial<McpServerConfiguration>): McpServerConfiguration {
  return {
    name: "flaky",
    scope: "global",
    transport: "stdio",
    command: "coilcoil-definitely-not-a-command",
    args: [],
    env: {},
    headers: {},
    lifecycle: "lazy",
    exposeResources: false,
    directTools: false,
    excludeTools: [],
    debug: false,
    disabled: false,
    requestTimeoutMs: 5_000,
    ...overrides,
  } as McpServerConfiguration;
}

function managerFor(server: McpServerConfiguration): { mcp: McpManager; attempts: () => number } {
  const directory = mkdtempSync(join(tmpdir(), "coilcoil-mcp-retry-"));
  const events: string[] = [];
  const mcp = new McpManager({
    loadServers: () => [server],
    store: new McpCredentialStore(defaultCredentialFile(join(directory, "agent"))),
    callback: new McpAuthCallbackServer([0]),
    openAuthorization: () => undefined,
    diagnostic: (_level, event) => { events.push(event); },
  });
  return { mcp, attempts: () => events.filter((event) => event === "mcp_connect_started").length };
}

test("自动重试的等待从 30 秒起翻倍，封顶 30 分钟", () => {
  assert.equal(autoRetryDelay(1), 30_000);
  assert.equal(autoRetryDelay(2), 60_000);
  assert.equal(autoRetryDelay(3), 120_000);
  assert.equal(autoRetryDelay(40), AUTO_RETRY_MAX_MS);
});

test("SSE 流活不过一分钟就加倍等待，活得久了就清零", () => {
  const backoff = new SseReconnectBackoff();
  let now = 0;
  const open = (afterMs: number): number => {
    now += afterMs;
    const delay = backoff.next(now);
    now += delay;
    backoff.started(now);
    return delay;
  };
  assert.equal(open(0), 0, "第一条直接开");
  assert.equal(open(8_000), 1_000);
  assert.equal(open(8_000), 2_000);
  assert.equal(open(8_000), 4_000);
  for (let index = 0; index < 20; index += 1) open(8_000);
  assert.equal(open(8_000), 5 * 60_000, "封顶 5 分钟");
  assert.equal(open(10 * 60_000), 0, "这一条活了十分钟，说明恢复了");
});

test("等待中传输关闭会立刻结束等待", async () => {
  const controller = new AbortController();
  const waiting = waitUnlessAborted(60_000, controller.signal);
  controller.abort(new Error("closed"));
  await assert.rejects(waiting, /closed/);
  await waitUnlessAborted(0, undefined);
});

test("连不上的服务器，自动路径在退避期内不再去连，手动检查照样会连", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const { mcp, attempts } = managerFor(definition({}));
  t.after(() => mcp.close());

  await mcp.warmUpConnections();
  assert.equal(attempts(), 1);
  const held = await mcp.serverTools("flaky");
  assert.equal(held.status, "failed");
  assert.match(held.failure ?? "", /秒后会自动再试/);
  await assert.rejects(mcp.callTool("flaky", "anything", {}), /秒后会自动再试/);
  assert.equal(attempts(), 1, "退避期内的自动路径不碰网络");

  t.mock.timers.tick(31_000);
  await mcp.serverTools("flaky");
  assert.equal(attempts(), 2, "过了 30 秒自动再试一次");
  t.mock.timers.tick(31_000);
  await mcp.serverTools("flaky");
  assert.equal(attempts(), 2, "第二次失败后要等 60 秒");

  const explicit = await mcp.connect("flaky");
  assert.equal(explicit.status, "failed");
  assert.equal(attempts(), 3, "「检查状态」不受退避限制");
});

test("服务器拒绝凭据（401）后，自动路径一直等用户重新认证", async (t) => {
  const unauthorized: Server = createServer((_request, response) => {
    response.writeHead(401, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: "invalid_token" }));
  });
  await new Promise<void>((resolve) => unauthorized.listen(0, "127.0.0.1", resolve));
  t.after(() => unauthorized.close());
  const port = (unauthorized.address() as { port: number }).port;
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  // Bearer auth: no browser flow, so the 401 surfaces as a plain HTTP failure.
  const { mcp, attempts } = managerFor(definition({
    transport: "http", url: `http://127.0.0.1:${port}/mcp`, command: undefined, auth: "bearer",
    headers: { Authorization: "Bearer expired" },
  }));
  t.after(() => mcp.close());

  await mcp.warmUpConnections();
  const status = (await mcp.status()).servers[0]!;
  assert.equal(status.failureHttpStatus, 401);
  t.mock.timers.tick(AUTO_RETRY_MAX_MS * 2);
  const held = await mcp.serverTools("flaky");
  assert.match(held.failure ?? "", /重新「认证」/);
  assert.equal(attempts(), 1, "过了多久都不自动重连");

  await mcp.connect("flaky");
  assert.equal(attempts(), 2, "用户手动检查时照样去连");
});
