import assert from "node:assert/strict";
import test from "node:test";
import type { McpRuntimeStatus, McpServerRuntimeStatus, RuntimeCommand } from "@coilcoil/runtime-protocol";
import {
  createMcpStatusRequests, initialMcpStatus, mcpCheckOutcome, mcpStatusForRow,
} from "../src/renderer/src/features/settings/mcpStatusRequests.ts";

function row(name: string, tools = 0): McpServerRuntimeStatus {
  return {
    name, status: tools ? "connected" : "not connected", disabled: false, sessionDisabled: false,
    toolCount: tools, resourceCount: 0, failedAgo: null,
  };
}

function status(a = 0, b = 0): McpRuntimeStatus {
  return {
    servers: [row("A", a), row("B", b)], totalTools: a + b, totalResources: 0,
    connectedCount: Number(a > 0) + Number(b > 0), disabledCount: 0, sessionDisabledCount: 0,
  };
}

const configuration = { configPath: "/project/mcp.json", servers: [], imports: [] };

function setup(cwd?: string, runtimeId?: string) {
  let view = initialMcpStatus;
  const calls: Array<{ command: RuntimeCommand; runtimeId?: string; resolve: (value: unknown) => void; reject: (error: Error) => void }> = [];
  const requests = createMcpStatusRequests(
    <T>(command: RuntimeCommand, runtimeId?: string) => new Promise<T>((resolve, reject) => {
      calls.push({ command, runtimeId, resolve: (value) => resolve(value as T), reject });
    }),
    cwd, runtimeId, (next) => { view = next; },
  );
  async function open() {
    const loaded = requests.load();
    calls[0].resolve({ configuration, status: status() });
    assert.equal(await loaded, configuration);
    assert.equal(view.loading, false);
  }
  return { requests, calls, open, get view() { return view; } };
}

test("一次请求打开 MCP 设置，列表刷新只读状态且不重复发请求", async () => {
  const ui = setup("/project", "runtime-a");
  await ui.open();
  assert.equal(ui.calls.length, 1);
  assert.deepEqual(ui.calls[0].command, { type: "get_mcp_settings", cwd: "/project" });
  const first = ui.requests.refresh();
  await ui.requests.refresh();
  assert.equal(ui.calls.length, 2);
  assert.deepEqual(ui.calls[1].command, { type: "get_mcp_status", cwd: "/project" });
  assert.ok(ui.calls.every((call) => call.runtimeId === "runtime-a"));
  assert.equal(ui.view.refreshing, true);
  ui.calls[1].resolve(status(1));
  await first;
  assert.equal(ui.view.refreshing, false);
  assert.equal(ui.view.status?.totalTools, 1);
});

test("慢服务器不阻塞另一台，重复点击只查一次，乱序响应保留两台结果", async () => {
  const ui = setup("/project", "runtime-b");
  await ui.open();
  const a = ui.requests.check("A", false);
  await ui.requests.check("A", false);
  const b = ui.requests.check("B", false);
  assert.deepEqual(ui.calls.slice(1).map((call) => call.command), [
    { type: "connect_mcp_server", name: "A", cwd: "/project" },
    { type: "connect_mcp_server", name: "B", cwd: "/project" },
  ]);
  assert.ok(ui.calls.every((call) => call.runtimeId === "runtime-b"));
  assert.deepEqual([...ui.view.checking], ["A", "B"]);
  ui.calls[2].resolve({ text: "", status: status(0, 3) });
  assert.deepEqual(await b, { ok: true, text: "已连接 · 3 个工具" });
  assert.deepEqual([...ui.view.checking], ["A"]);
  ui.calls[1].resolve({ text: "", status: status(5) });
  await a;
  assert.equal(ui.view.checking.size, 0);
  assert.deepEqual(ui.view.status, status(5, 3));
  assert.equal(ui.calls.length, 3);
});

test("刷新迟于主动检查返回，不清空检查结果，也不追加读取", async () => {
  const ui = setup();
  await ui.open();
  const refresh = ui.requests.refresh();
  const check = ui.requests.check("A", false);
  ui.calls[2].resolve({ text: "", status: status(4) });
  await check;
  ui.calls[1].resolve(status());
  await refresh;
  assert.deepEqual(ui.view.status, status(4));
  assert.equal(ui.view.refreshing, false);
  assert.equal(ui.calls.length, 3);
});

test("离开项目或改写配置后忽略旧检查，避免为同名服务器启动认证", async () => {
  for (const leaving of [false, true]) {
    const ui = setup("/old");
    await ui.open();
    const check = ui.requests.check("A", true);
    if (leaving) ui.requests.invalidate();
    else {
      const refresh = ui.requests.refresh(true);
      ui.calls[2].resolve(status(1));
      await refresh;
    }
    const expired = status();
    expired.servers[0].status = "needs-auth";
    ui.calls[1].resolve({ text: "", status: expired });
    assert.equal(await check, undefined);
    assert.equal(ui.view.status?.totalTools, leaving ? 0 : 1);
  }
});

test("加载、刷新和检查失败均能结束进度，允许重试并保留可用信息", async () => {
  const ui = setup();
  const initial = ui.requests.load();
  ui.calls[0].reject(new Error("读取失败"));
  assert.equal(await initial, undefined);
  assert.equal(ui.view.error, "读取失败");
  assert.equal(ui.view.loading, false);
  const retry = ui.requests.load();
  ui.calls[1].resolve({ configuration, status: status(2) });
  await retry;
  assert.equal(ui.view.error, undefined);
  const refresh = ui.requests.refresh();
  ui.calls[2].reject(new Error("刷新失败"));
  await refresh;
  assert.equal(ui.view.error, "刷新失败");
  assert.equal(ui.view.refreshing, false);
  assert.deepEqual(ui.view.status, status(2));
  const failed = ui.requests.check("B", true);
  ui.calls[3].reject(new Error("超时"));
  assert.deepEqual(await failed, { ok: false, text: "超时" });
  assert.equal(ui.view.checking.size, 0);
  const check = ui.requests.check("B", true);
  const expired = status(2);
  expired.servers[1].status = "needs-auth";
  ui.calls[4].resolve({ text: "", status: expired });
  assert.equal((await check)?.authorize, true);
  assert.equal(ui.view.checking.size, 0, "等待人工认证时检查进度已经结束");
  assert.equal(ui.view.error, undefined);
});

test("只依据目标服务器的错误决定是否触发授权", () => {
  const snapshot = status();
  snapshot.servers[0].failureHttpStatus = 401;
  const error = { text: "", status: snapshot, details: { error: "connect_failed", message: "连接失败" } };
  assert.equal(mcpCheckOutcome("A", error, true).authorize, true);
  assert.deepEqual(mcpCheckOutcome("A", error, false), { ok: false, text: "连接失败" });
  assert.deepEqual(mcpCheckOutcome("B", error, true), { ok: false, text: "连接失败" });
});

test("列表按位置直接读取，遇到仅运行时有的服务器按名称匹配", () => {
  const snapshot = status(1, 2);
  assert.equal(mcpStatusForRow(snapshot, 1, "B")?.toolCount, 2);
  snapshot.servers.unshift(row("runtime-only", 7));
  assert.equal(mcpStatusForRow(snapshot, 1, "B")?.toolCount, 2);
  assert.equal(mcpStatusForRow(snapshot, 0, "missing"), undefined);
});

test("连续检查两台均需登录时，只有最近点击的服务器能自动请求授权", async () => {
  for (const first of ["A", "B"]) {
    const ui = setup();
    await ui.open();
    const checks = { A: ui.requests.check("A", true), B: ui.requests.check("B", true) };
    for (const name of (first === "A" ? ["A", "B"] : ["B", "A"]) as Array<"A" | "B">) {
      const reply = status();
      const index = name === "A" ? 0 : 1;
      reply.servers[index].status = "needs-auth";
      ui.calls[index + 1].resolve({ text: "", status: reply });
      assert.equal((await checks[name])?.authorize, name === "B");
    }
    assert.deepEqual(ui.view.status?.servers.map((server) => server.status), ["needs-auth", "needs-auth"]);
  }
});

test("检查时用户开始编辑或切换服务器，只显示需要认证，不抢占输入", async () => {
  const ui = setup();
  await ui.open();
  const check = ui.requests.check("A", true);
  ui.requests.deferAuth();
  const reply = status();
  reply.servers[0].status = "needs-auth";
  ui.calls[1].resolve({ text: "", status: reply });
  const outcome = await check;
  assert.equal(outcome?.needsAuth, true);
  assert.equal(outcome?.authorize, false);
  assert.equal(ui.view.checking.size, 0);
});

test("列表与检查后的合计都排除会话专用的内置浏览器", async () => {
  const ui = setup();
  const initial = status(1, 2);
  const withBrowser = { ...initial, servers: [...initial.servers, { ...row("browser", 30), builtin: true }],
    totalTools: 33, connectedCount: 3 };
  const opening = ui.requests.load();
  ui.calls[0].resolve({ configuration, status: withBrowser });
  await opening;
  assert.deepEqual(ui.view.status, initial);
  const check = ui.requests.check("A", false);
  ui.calls[1].resolve({ status: withBrowser });
  await check;
  assert.deepEqual(ui.view.status, initial);
});
