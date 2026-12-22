import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setImmediate } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { MCP_STATELESS_PROTOCOL, type McpServerConfiguration } from "@coilcoil/runtime-protocol";
import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";
import { McpCredentialStore, defaultCredentialFile } from "../src/credential-store.ts";
import { McpConnection, type McpConnectionOptions } from "../src/connection.ts";
import { ToolCatalogClient } from "../src/tool-catalog-client.ts";

const here = dirname(fileURLToPath(import.meta.url));
const SMOKE_SERVER = resolve(here, "../../../scripts/fixtures/mcp-smoke-server.mjs");
const SLOW_SERVER = resolve(here, "../../../scripts/fixtures/mcp-slow-server.mjs");
const LIFECYCLE_SERVER = resolve(here, "../../../scripts/fixtures/mcp-lifecycle-server.mjs");
const CHANGING_TOOLS_SERVER = resolve(here, "../../../scripts/fixtures/mcp-changing-tools-server.mjs");

function server(overrides: Partial<McpServerConfiguration> = {}): McpServerConfiguration {
  return {
    name: "smoke",
    scope: "global",
    transport: "stdio",
    command: process.execPath,
    args: [SMOKE_SERVER],
    env: {},
    headers: {},
    lifecycle: "lazy",
    exposeResources: false,
    directTools: false,
    excludeTools: [],
    debug: false,
    disabled: false,
    requestTimeoutMs: 20_000,
    ...overrides,
  } as McpServerConfiguration;
}

function connection(definition: McpServerConfiguration, diagnostic?: McpConnectionOptions["diagnostic"]): McpConnection {
  const directory = mkdtempSync(join(tmpdir(), "coilcoil-mcp-conn-"));
  return new McpConnection({
    definition,
    diagnostic,
    store: new McpCredentialStore(defaultCredentialFile(join(directory, "agent"))),
    redirectUrl: "http://127.0.0.1:7891/callback",
    openAuthorization: () => undefined,
  });
}

function httpFixture(t: TestContext, options: {
  resources?: boolean;
  session?: boolean;
  protocol?: typeof MCP_STATELESS_PROTOCOL;
  timeout?: number;
  diagnostic?: McpConnectionOptions["diagnostic"];
  respond?: (method: string, id: number) => Response | undefined | Promise<Response | undefined>;
} = {}) {
  const requests: string[] = [];
  let initializations = 0;
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    if (!init.body) return new Response(null, { status: 405 });
    const { id, method, params } = JSON.parse(String(init.body));
    requests.push(method);
    if (method.startsWith("notifications/")) return new Response(null, { status: 202 });
    const custom = await options.respond?.(method, id);
    if (custom) return custom;
    const capabilities = options.resources ? { tools: {}, resources: {} } : { tools: {} };
    const serverInfo = { name: "fixture", version: "1.0" };
    const reply = (result: object, headers?: HeadersInit) => Response.json({ jsonrpc: "2.0", id, result }, { headers });
    switch (method) {
      case "initialize":
        initializations++;
        return reply({ protocolVersion: params.protocolVersion, capabilities, serverInfo },
          options.session ? { "mcp-session-id": String(initializations) } : undefined);
      case "server/discover":
        return reply({ supportedVersions: [MCP_STATELESS_PROTOCOL], capabilities,
          _meta: { "io.modelcontextprotocol/serverInfo": serverInfo } });
      case "tools/list":
        return reply({ tools: [{ name: "echo", inputSchema: { type: "object" } }] });
      case "resources/list":
        return reply({ resources: [{ uri: "file:///demo", name: "demo" }] });
      case "ping":
        return reply({});
      default:
        throw new Error("Unexpected method " + method);
    }
  });
  const link = connection(server({
    transport: "http", url: "http://example.invalid/mcp", auth: false, exposeResources: true,
    protocol: options.protocol, requestTimeoutMs: options.timeout ?? 2_000,
  }), options.diagnostic);
  t.after(() => link.close());
  return { requests, link };
}

test("cold checks share discovery, warm checks share one ping and ordinary connects reuse the connection", async (t) => {
  let timing: Record<string, unknown> | undefined;
  const { requests, link } = httpFixture(t, {
    diagnostic: (_level, event, data) => { if (event === "mcp_connected") timing = data; },
  });
  assert.deepEqual(await Promise.all([link.check(), link.connect(), link.check()]), ["connected", "connected", "connected"]);
  assert.deepEqual(requests, ["initialize", "notifications/initialized", "tools/list"]);
  assert.ok(timing && typeof timing.handshakeMs === "number" && typeof timing.discoveryMs === "number");
  assert.equal(timing.elapsedMs, timing.handshakeMs + timing.discoveryMs);
  requests.length = 0;
  assert.deepEqual(await Promise.all([link.check(), link.check()]), ["connected", "connected"]);
  assert.equal(await link.connect(), "connected");
  assert.deepEqual(requests, ["ping"]);
});

test("a server without ping can answer a single read-only tools page without changing the active catalog", async (t) => {
  let status = 200;
  const { requests, link } = httpFixture(t, {
    respond: (method, id) => method === "ping"
      ? Response.json({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } }, { status }) : undefined,
  });
  assert.equal(await link.connect(), "connected");
  const catalog = link.tools;
  for (status of [200, 400, 405, 501]) {
    requests.length = 0;
    assert.equal(await link.check(), "connected", link.failure);
    assert.deepEqual(requests, ["ping", "tools/list"]);
    assert.equal(link.tools, catalog);
  }
});

test("advertised tool and resource catalogs start independently", async (t) => {
  const gate = Promise.withResolvers<void>();
  const { requests, link } = httpFixture(t, {
    resources: true,
    respond: async (method) => {
      if (method === "tools/list") await gate.promise;
      return undefined;
    },
  });
  const connected = link.connect();
  await setImmediate();
  gate.resolve();
  assert.deepEqual(requests.slice(-2).sort(), ["resources/list", "tools/list"]);
  assert.equal(await connected, "connected");
  assert.equal(link.resources[0]?.name, "demo");
  assert.equal(link.tools[0]?.name, "echo");
});

test("an expired HTTP session is replaced by one handshake with fresh discovery", async (t) => {
  const { requests, link } = httpFixture(t, {
    session: true,
    respond: (method) => method === "ping" ? new Response("expired", { status: 404 }) : undefined,
  });
  assert.equal(await link.connect(), "connected");
  requests.length = 0;
  assert.deepEqual(await Promise.all([link.check(), link.check()]), ["connected", "connected"]);
  assert.deepEqual(requests, ["ping", "initialize", "notifications/initialized", "tools/list"]);
  assert.equal(link.failureHttpStatus, undefined);
});

test("failed manual checks preserve running tool requests until the last one returns", async (t) => {
  const { link } = httpFixture(t, {
    respond: (method) => method === "ping" ? new Response("offline", { status: 503 }) : undefined,
  });
  assert.equal(await link.connect(), "connected");
  const gate = Promise.withResolvers<void>();
  const invoke = t.mock.method(ToolCatalogClient.prototype, "invokeTool", async () => {
    await gate.promise;
    return { content: [] };
  });
  const close = t.mock.method(ToolCatalogClient.prototype, "close");
  const calls = [link.callTool("echo", {}), link.callTool("echo", {})];
  assert.equal(await link.check(), "failed");
  assert.equal(link.failureHttpStatus, 503);
  assert.deepEqual(link.tools, []);
  assert.equal(await link.connect(), "failed");
  assert.equal(close.mock.callCount(), 0);
  gate.resolve();
  assert.deepEqual(await Promise.all(calls), [{ content: [] }, { content: [] }]);
  assert.equal(invoke.mock.callCount(), 2);
  assert.equal(close.mock.callCount(), 1);
  assert.equal(await link.check(), "connected");
});

test("a late check cannot invalidate a replacement connection", async (t) => {
  const { link } = httpFixture(t);
  assert.equal(await link.connect(), "connected");
  const gate = Promise.withResolvers<void>();
  t.mock.method(ToolCatalogClient.prototype, "checkHealth", () => gate.promise);
  const pending = link.check();
  await link.close();
  assert.equal(await link.connect(), "connected");
  gate.reject(new Error("late failure"));
  await pending;
  assert.equal(link.status, "connected");
  assert.equal(link.failure, undefined);
  assert.equal(link.tools.length, 1);
});

test("an OAuth challenge during a check leaves the connection ready for authorization", async (t) => {
  const { link } = httpFixture(t);
  assert.equal(await link.connect(), "connected");
  t.mock.method(ToolCatalogClient.prototype, "checkHealth", async () => { throw new UnauthorizedError(); });
  assert.equal(await link.check(), "needs-auth");
  assert.equal(link.failure, undefined);
});

for (const protocol of [undefined, MCP_STATELESS_PROTOCOL]) {
  const method = protocol ? "server/discover" : "ping";
  test(method + " checks report HTTP errors and respect requestTimeoutMs", async (t) => {
    let failure: "deny" | "timeout" | undefined;
    const { requests, link } = httpFixture(t, {
      protocol, timeout: 100,
      respond: async (name) => {
        if (name !== method) return;
        if (failure === "deny") return new Response("denied", { status: 403 });
        if (failure === "timeout") await new Promise(() => {});
      },
    });
    assert.equal(await link.connect(), "connected", link.failure);
    requests.length = 0;
    assert.equal(await link.check(), "connected");
    assert.deepEqual(requests, [method]);
    failure = "deny";
    assert.equal(await link.check(), "failed");
    assert.equal(link.failureHttpStatus, 403, link.failure);
    assert.deepEqual(link.tools, []);
    failure = undefined;
    assert.equal(await link.connect(), "connected");
    failure = "timeout";
    assert.equal(await link.check(), "failed");
    assert.match(link.failure ?? "", /timed out|超时/i);
    assert.equal(link.failureHttpStatus, undefined);
  });
}

test("连上 stdio 服务器、认得出它的工具、也调得动", async (t) => {
  const link = connection(server());
  t.after(() => link.close());
  assert.equal(link.status, "not connected");

  assert.equal(await link.connect(), "connected");
  assert.deepEqual(link.tools.map((tool) => tool.name), ["echo"]);

  const result = await link.callTool("echo", { text: "hi" }) as { content: Array<{ text?: string }> };
  assert.equal(result.content[0]?.text, "MCP_ECHO:hi");
});

test("排除掉的工具不出现在清单里", async (t) => {
  const link = connection(server({ excludeTools: ["echo"] }));
  t.after(() => link.close());
  assert.equal(await link.connect(), "connected");
  assert.deepEqual(link.tools, []);
});

test("repeated catalog poll failures back off to ten minutes and a successful poll restores the normal interval", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const link = connection(server({ args: [CHANGING_TOOLS_SERVER, "--silent"] }));
  t.after(() => link.close());
  assert.equal(await link.connect(), "connected");
  const original = link.tools;
  let failing = true;
  const poll = t.mock.method(ToolCatalogClient.prototype, "readToolCatalog", async () => {
    if (failing) throw new Error("offline");
    return original;
  });
  const tick = async (ms: number) => {
    t.mock.timers.tick(ms);
    await setImmediate();
  };
  for (const minutes of [1, 1, 2, 4, 8, 10, 10]) {
    const before = poll.mock.callCount();
    await tick(minutes * 60_000 - 1);
    assert.equal(poll.mock.callCount(), before);
    await tick(1);
    assert.equal(poll.mock.callCount(), before + 1);
    assert.equal(link.tools, original);
  }
  failing = false;
  await tick(10 * 60_000);
  assert.equal(poll.mock.callCount(), 8);
  await tick(60_000);
  assert.equal(poll.mock.callCount(), 9, "even an unchanged catalog resets the delay");
});

test("tool calls and notifications still work during fallback poll backoff", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const link = connection(server({ args: [CHANGING_TOOLS_SERVER] }));
  t.after(() => link.close());
  assert.equal(await link.connect(), "connected");
  let failing = true;
  const poll = t.mock.method(ToolCatalogClient.prototype, "readToolCatalog", async () => {
    if (failing) throw new Error("offline");
    return [{ name: "new", inputSchema: { type: "object" } }];
  });
  const fallback = async () => {
    t.mock.timers.tick(5 * 60_000);
    await setImmediate();
  };
  await fallback();
  await fallback();
  assert.equal(poll.mock.callCount(), 2);
  failing = false;
  await link.callTool("advance", {}); // The fixture sends list_changed before replying.
  assert.equal(poll.mock.callCount(), 3);
  assert.deepEqual(link.tools.map(({ name }) => name), ["new"]);
  await fallback();
  assert.equal(poll.mock.callCount(), 4, "successful push refresh restores five-minute fallback polls");
});

test("只有开了资源开关才去问资源", async (t) => {
  const off = connection(server());
  t.after(() => off.close());
  await off.connect();
  assert.deepEqual(off.resources, []);

  const on = connection(server({ exposeResources: true }));
  t.after(() => on.close());
  await on.connect();
  assert.deepEqual(on.resources.map((item) => item.uri), ["coilcoil://smoke/resource"]);
});

test("命令不存在是一个答案，不是一个异常", async () => {
  // 面板要的是服务器自己那句话，不是一句「连接失败」。
  const link = connection(server({ command: "coilcoil-definitely-not-a-command" }));
  assert.equal(await link.connect(), "failed");
  assert.match(link.failure ?? "", /ENOENT|not found|spawn/i);
  assert.deepEqual(link.tools, []);
});

test("没填命令就当场说清楚是哪个服务器，也不算连上", async () => {
  const link = connection(server({ command: undefined }));
  assert.equal(await link.connect(), "failed");
  assert.match(link.failure ?? "", /smoke/);
});

test("连着的时候重复按不会再连一次", async (t) => {
  const link = connection(server());
  t.after(() => link.close());
  assert.equal(await link.connect(), "connected");
  const before = link.tools;
  assert.equal(await link.connect(), "connected");
  assert.equal(link.tools, before, "已经连上就直接用现成的，不重开一条连接");
});

test("同时按两下只会真的连一次", async (t) => {
  const link = connection(server());
  t.after(() => link.close());
  const [first, second] = await Promise.all([link.connect(), link.connect()]);
  assert.equal(first, "connected");
  assert.equal(second, "connected");
});

test("关掉之后状态和清单都回到最初", async () => {
  const link = connection(server());
  await link.connect();
  await link.close();
  assert.equal(link.status, "not connected");
  assert.deepEqual(link.tools, []);
});

test("没连上的时候调工具会把原因带出来", async () => {
  const link = connection(server({ command: "coilcoil-definitely-not-a-command" }));
  await assert.rejects(() => link.callTool("echo", { text: "hi" }), /ENOENT|not found|spawn/i);
});

test("服务器起不来时，把它自己在 stderr 上说的那句话带出来", async () => {
  // 「连接失败」四个字打发不了人。服务器多半已经说了原因，只是没人转达。
  const link = connection(server({
    command: process.execPath,
    args: ["-e", "process.stderr.write('Cannot find module \\'nope\\''); process.exit(1)"],
  }));
  assert.equal(await link.connect(), "failed");
  assert.match(link.failure ?? "", /Cannot find module 'nope'/);
});

test("服务器啰嗦也不会把面板撑爆", async () => {
  const link = connection(server({
    command: process.execPath,
    args: ["-e", "process.stderr.write('x'.repeat(50000)); process.exit(1)"],
  }));
  assert.equal(await link.connect(), "failed");
  assert.ok((link.failure ?? "").length < 1200, `失败信息过长：${(link.failure ?? "").length}`);
});

test("服务器接了连接却不说话，不会永远挂着", async (t) => {
  // SDK 只给自己的请求设了超时，connect 没有。而 Agent 是并行列服务器的，
  // 一个这样的服务器以前会把其他所有服务器的答案一起拖死。
  const { createServer } = await import("node:http");
  const hanging = createServer(() => { /* 永远不回应 */ });
  await new Promise((ready) => hanging.listen(0, "127.0.0.1", ready));
  const { port } = hanging.address() as { port: number };
  t.after(() => new Promise((done) => { hanging.closeAllConnections?.(); hanging.close(() => done(undefined)); }));

  const link = connection(server({
    transport: "http",
    command: undefined,
    url: `http://127.0.0.1:${port}/mcp`,
    auth: false,
    requestTimeoutMs: 700,
  }));
  const started = Date.now();
  assert.equal(await link.connect(), "failed");
  assert.ok(Date.now() - started < 8_000, "超时没有生效");
  assert.match(link.failure ?? "", /超时/);
});

/** 这条连接手上那个子进程；stdio 传输把它自己的 pid 露出来给的就是这种用途。 */
function childPid(link: McpConnection): number {
  const pid = (link as unknown as { transport?: { pid?: number | null } }).transport?.pid;
  assert.ok(typeof pid === "number", "stdio 连接应该有一个子进程");
  return pid;
}

async function until(condition: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("等条件成立等超时了");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function processAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

test("握手超时会结束已启动的 MCP 子进程", async (t) => {
  const pidFile = join(mkdtempSync(join(tmpdir(), "coilcoil-mcp-timeout-")), "pid");
  const link = connection(server({ args: [LIFECYCLE_SERVER, "hang", pidFile], requestTimeoutMs: 700 }));
  t.after(async () => {
    if (existsSync(pidFile)) {
      const pid = Number(readFileSync(pidFile, "utf8"));
      if (processAlive(pid)) process.kill(pid, "SIGKILL");
    }
    await link.close();
  });
  assert.equal(await link.connect(), "failed");
  assert.match(link.failure ?? "", /超时/);
  assert.ok(existsSync(pidFile), "服务确实已启动并收到握手");
  const pid = Number(readFileSync(pidFile, "utf8"));
  await until(() => !processAlive(pid), 1000);
});

test("握手期间关闭连接，迟到的握手不能把它重新标成已连接", async (t) => {
  const pidFile = join(mkdtempSync(join(tmpdir(), "coilcoil-mcp-close-")), "pid");
  const link = connection(server({ args: [LIFECYCLE_SERVER, "delayed", pidFile] }));
  t.after(() => link.close());
  const pending = link.connect();
  await until(() => existsSync(pidFile));
  await link.close();
  await pending;
  assert.equal(link.status, "not connected");
  assert.deepEqual(link.tools, []);
});

test("握手期间关闭后立即重连，旧连接的收尾不能清掉新连接", async (t) => {
  const pidFile = join(mkdtempSync(join(tmpdir(), "coilcoil-mcp-reconnect-")), "pid");
  const link = connection(server({ args: [LIFECYCLE_SERVER, "delayed", pidFile] }));
  t.after(() => link.close());
  const first = link.connect();
  await until(() => existsSync(pidFile));
  const oldPid = Number(readFileSync(pidFile, "utf8"));
  const closing = link.close();
  const second = link.connect();
  await Promise.all([first, closing]);
  assert.equal(await second, "connected");
  assert.equal(link.status, "connected");
  assert.notEqual(childPid(link), oldPid);
  assert.deepEqual(link.tools.map((tool) => tool.name), ["first", "second"]);
});

test("工具发现读取后续分页，并对所有页应用排除规则", async (t) => {
  const link = connection(server({ args: [LIFECYCLE_SERVER, "paged"], excludeTools: ["first"] }));
  t.after(() => link.close());
  assert.equal(await link.connect(), "connected");
  assert.deepEqual(link.tools.map((tool) => tool.name), ["second"]);
});

test("资源发现读取后续分页", async (t) => {
  const link = connection(server({ args: [LIFECYCLE_SERVER, "paged"], exposeResources: true }));
  t.after(() => link.close());
  assert.equal(await link.connect(), "connected");
  assert.deepEqual(link.resources.map((resource) => resource.uri), ["test:///first", "test:///second"]);
});

test("服务器返回重复分页游标时明确失败，不无限读取", async (t) => {
  const link = connection(server({ args: [LIFECYCLE_SERVER, "cursor-loop"] }));
  t.after(() => link.close());
  assert.equal(await link.connect(), "failed");
  assert.match(link.failure ?? "", /重复.*游标/);
});

test("发现资源时服务器断开，不能报告已连接或留下工具缓存", async (t) => {
  const link = connection(server({ args: [LIFECYCLE_SERVER, "drop-resources"], exposeResources: true }));
  t.after(() => link.close());
  assert.equal(await link.connect(), "failed");
  assert.deepEqual(link.tools, []);
  assert.deepEqual(link.resources, []);
});

test("服务器在背后死掉，状态就说断了，不接着报已连接", async (t) => {
  // 真实的事故：内置浏览器的 MCP 半路断了，而这一层照旧说「已连接」，工具清单还
  // 从缓存里照答，于是每一次调用都是 Not connected，自动重连又被这句谎话挡住。
  const link = connection(server());
  t.after(() => link.close());
  assert.equal(await link.connect(), "connected");

  process.kill(childPid(link), "SIGKILL");
  await until(() => link.status === "not connected");
  assert.deepEqual(link.tools, [], "连接没了，工具清单也不该再从缓存里端出来");
});

test("断过之后再调一次工具，它自己会重连", async (t) => {
  const link = connection(server());
  t.after(() => link.close());
  assert.equal(await link.connect(), "connected");
  const first = childPid(link);

  process.kill(first, "SIGKILL");
  await until(() => link.status === "not connected");

  const result = await link.callTool("echo", { text: "again" }) as { content: Array<{ text?: string }> };
  assert.equal(result.content[0]?.text, "MCP_ECHO:again");
  assert.notEqual(childPid(link), first, "应该是重新连的一条，不是原来那条");
});

test("调用超时要说清楚那边可能还在跑，而不是只丢一句 Request timed out", async (t) => {
  // SDK 超时的同时会发 notifications/cancelled，但那只是一句通知：服务器可以当没
  // 看见。浏览器 MCP 就是这样——页面里的动作照跑，只是结果没人接了。Agent 拿到
  // 「Request timed out」只能猜，有几次它当成没做成直接重试，把同一个动作做了两遍。
  const link = connection(server({
    command: process.execPath,
    args: [SLOW_SERVER],
    requestTimeoutMs: 4_000,
  }));
  t.after(() => link.close());

  await assert.rejects(
    () => link.callTool("sleep", {}),
    (error: Error) => {
      assert.match(error.message, /等了 4 秒/);
      assert.match(error.message, /可能仍在继续/);
      assert.match(error.message, /不要直接重试/);
      // 原来那句英文的协议错误不该是交给 Agent 的全部内容。
      assert.doesNotMatch(error.message, /^MCP error/);
      return true;
    },
  );
});
