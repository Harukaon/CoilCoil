import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";

export const description = "MCP 设置按需检查，慢连接不阻塞其他服务器，复查只发 ping";

export async function run({ ui, check, page, paths, root, gatewayLog, shot }) {
  const calls = { slow: [], fast: [], idle: [] };
  // Hold the first handshake until the other server has answered. No timing
  // threshold is needed to prove that independent checks can make progress.
  const gate = Promise.withResolvers();
  const server = createServer(async (request, response) => {
    const name = request.url.slice(1);
    if (!Object.hasOwn(calls, name)) return response.writeHead(404).end();
    if (request.method !== "POST") {
      if (name === "idle") calls.idle.push(request.method);
      return response.writeHead(405).end();
    }
    let body = "";
    for await (const chunk of request) body += chunk;
    const { method, id, params } = JSON.parse(body);
    calls[name].push(method);
    if (method === "notifications/initialized") return response.writeHead(202).end();
    response.setHeader("content-type", "application/json");
    const reply = (result) => response.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
    if (method === "initialize") {
      if (name === "slow") await gate.promise;
      return reply({ protocolVersion: params.protocolVersion, capabilities: { tools: {} },
        serverInfo: { name, version: "1.0.0" } });
    }
    if (method === "tools/list") {
      return reply({ tools: Array.from({ length: name === "fast" ? 2 : 1 }, (_, index) => ({
        name: `test_${index}`, inputSchema: { type: "object", properties: {} },
      })) });
    }
    if (method === "tools/call") return reply({ content: [{ type: "text", text: `called-${params.name}` }] });
    if (method === "ping") return reply({});
    response.end(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } }));
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  try {
    writeFileSync(join(root, "data", "agent", "mcp.json"),
      JSON.stringify({ mcpServers: {}, settings: { hostConfigDiscovery: "off" } }));
    await ui.newConversation("projA");
    for (const name of Object.keys(calls)) {
      await page.evaluate(({ name, port, cwd }) => window.coilcoil.request({
        type: "save_mcp_server", cwd, server: {
          name: `e2e-${name}`, scope: "project", transport: "http", url: `http://127.0.0.1:${port}/${name}`,
          auth: false, lifecycle: "lazy", exposeResources: true, directTools: false,
          headers: {}, env: {}, args: [], excludeTools: [], disabled: false, debug: false,
        },
      }), { name, port: server.address().port, cwd: paths.projA });
    }

    await page.getByRole("button", { name: "设置", exact: true }).click();
    await page.getByRole("navigation", { name: "设置栏目" }).getByRole("button", { name: "MCP", exact: true }).click();
    const row = (name) => page.locator(".mcp-server-row", { hasText: `e2e-${name}` });
    const select = (name) => row(name).locator(".mcp-server-select").click({ timeout: 5_000 });
    const verify = () => page.getByRole("button", { name: "检查状态", exact: true }).click({ timeout: 5_000 });
    const ok = page.locator(".mcp-runtime-card .mcp-check-result.ok");
    await row("idle").waitFor({ timeout: 10_000 });
    await page.locator(".mcp-refresh-button").click();
    await page.locator(".mcp-refresh-button:enabled").waitFor();
    check("打开和刷新 MCP 列表都不发起连接", !(await page.locator(".mcp-status-error").count())
      && Object.values(calls).every((list) => !list.length), JSON.stringify(calls));

    await select("slow");
    await verify();
    check("只向选中的服务器发起握手", await ui.waitFor(() => calls.slow.length > 0, 5_000)
      && calls.slow.join() === "initialize" && !calls.fast.length && !calls.idle.length, JSON.stringify(calls));
    await select("fast");
    await verify();
    await ok.waitFor({ timeout: 5_000 });
    const connected = await ok.innerText();
    const cold = "initialize,notifications/initialized,tools/list";
    check("另一台仍在握手时工具发现已经完成，未请求不支持的资源目录",
      calls.fast.join() === cold && calls.slow.join() === "initialize" && connected.includes("已连接 · 2 个工具")
      && await row("slow").getAttribute("aria-busy") === "true",
      JSON.stringify({ calls, connected }));

    gate.resolve();
    check("慢连接完成后列表更新，当前结果仍属于所选服务器",
      await ui.waitFor(async () => calls.slow.join() === cold && (await row("slow").innerText()).includes("1 工具"), 5_000)
      && (await row("fast").innerText()).includes("2 工具") && await ok.innerText({ timeout: 5_000 }) === connected,
      JSON.stringify(calls));
    await verify();
    check("再次检查已连接服务器只发一次 ping", await ui.waitFor(() => calls.fast.includes("ping"), 5_000)
      && calls.fast.join() === `${cold},ping`, JSON.stringify(calls));
    await ok.waitFor({ timeout: 5_000 });
    check("未选中的服务器没有收到请求，未调用模型", !calls.idle.length && !gatewayLog().length);
    const summary = await page.locator(".mcp-status-summary").innerText();
    check("设置页合计只包括列表内的服务器和工具", summary === "3 个已启用 · 3 个工具 · 0 个资源", summary);
    await shot("checked");

    await page.getByRole("button", { name: "返回工作区" }).click();
    await ui.newConversation("projA");
    await ui.send([{ text: "工具返回 首轮说明" }], "首轮说明");
    const first = gatewayLog().find((entry) => entry.toolDescriptions?.mcp);
    const hint = first?.toolDescriptions.mcp ?? "";
    check("模型首轮能看到服务器名，尚未使用的服务没有握手",
      Object.keys(calls).every((name) => hint.includes(`e2e-${name}`)) && !hint.includes("127.0.0.1") && !calls.idle.length,
      JSON.stringify({ hint, idle: calls.idle }));
    check("浏览器常用操作和参数也在首轮可见", first?.toolDescriptions.browser?.includes("open{url}"));
    await ui.send([{ tool: "mcp", args: { action: "call", server: "e2e-idle", tool: "test_0" } }, { echo: true }], "直接调用");
    // The HTTP transport can also open a GET stream for server notifications.
    const rpc = calls.idle.filter((method) => method !== "GET");
    check("知道名称即可直接调用，只握手一次", (await ui.lastEcho()).includes("called-test_0")
      && rpc.join() === `${cold},tools/call` && calls.idle.length <= rpc.length + 1, JSON.stringify(calls.idle));
    await ui.send([{ tool: "mcp", args: { action: "tools", server: "e2e-fast", tool: "test_1" } }, { echo: true }], "查一个工具");
    const schema = await ui.lastEcho();
    check("指定工具只返回对应参数，不会把同服务器其他工具一并展开",
      schema.includes("test_1") && schema.includes("inputSchema") && !schema.includes("test_0"), schema.slice(0, 300));
  } finally {
    gate.resolve();
    await new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections();
    });
  }
}
