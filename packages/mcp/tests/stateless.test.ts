import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { MCP_STATELESS_PROTOCOL, type McpServerConfiguration } from "@coilcoil/runtime-protocol";
import { McpConnection } from "../src/connection.ts";
import { McpCredentialStore } from "../src/credential-store.ts";
import { probeMcpHttp } from "../src/probe-http.ts";

test("MCP HTTP negotiates stateless fallback and supports an explicit protocol", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "coil-stateless-mcp-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const requests: Array<{ method: string; header?: string; protocol?: string; param?: string }> = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const message = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    requests.push({
      method: message.method,
      header: request.headers["mcp-method"] as string | undefined,
      protocol: request.headers["mcp-protocol-version"] as string | undefined,
      param: request.headers["mcp-param-query"] as string | undefined,
    });
    response.setHeader("Content-Type", "application/json");
    const reply = (result: object) => response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
    switch (message.method) {
      case "initialize":
        response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } }));
        break;
      case "server/discover":
        reply({ supportedVersions: [MCP_STATELESS_PROTOCOL], capabilities: { tools: {} },
          _meta: { "io.modelcontextprotocol/serverInfo": { name: "probe", version: "1.0.0" } } });
        break;
      case "tools/list":
        reply({ tools: [{ name: "echo", inputSchema: { type: "object", properties: { query: { type: "string", "x-mcp-header": "query" } } } }] });
        break;
      case "tools/call":
        reply({ resultType: "complete", content: [{ type: "text", text: message.params.arguments.query }] });
        break;
      default:
        response.statusCode = 404;
        response.end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  assert(address && typeof address !== "string");
  const url = `http://127.0.0.1:${address.port}/mcp`;
  const definition: McpServerConfiguration = {
    name: "probe", scope: "global", transport: "http", url, headers: {}, args: [], env: {},
    auth: false, lifecycle: "lazy", excludeTools: [], directTools: false, exposeResources: false, debug: false, disabled: false,
  };
  const options = { store: new McpCredentialStore(join(directory, "credentials.json")), redirectUrl: "", openAuthorization: () => undefined };
  const negotiated = new McpConnection({ ...options, definition });
  const pinned = new McpConnection({ ...options, definition: { ...definition, protocol: MCP_STATELESS_PROTOCOL } });
  t.after(() => Promise.all([negotiated.close(), pinned.close()]));
  assert.equal(await negotiated.connect(), "connected", negotiated.failure);
  assert.equal(negotiated.protocol, MCP_STATELESS_PROTOCOL);
  assert.deepEqual(negotiated.tools.map(({ name }) => name), ["echo"]);
  const result = await negotiated.callTool("echo", { query: "hello" });
  assert.deepEqual((result as { content: unknown }).content, [{ type: "text", text: "hello" }]);
  assert.deepEqual(requests.map(({ method }) => method), ["initialize", "server/discover", "tools/list", "tools/call"]);
  assert.deepEqual(requests.at(-1), { method: "tools/call", header: "tools/call", protocol: MCP_STATELESS_PROTOCOL, param: "hello" });

  requests.length = 0;
  assert.equal(await pinned.connect(), "connected", pinned.failure);
  assert.deepEqual(requests.map(({ method }) => method), ["server/discover", "tools/list"]);
  requests.length = 0;
  const probe = await probeMcpHttp({ url: new URL(url), version: "test", timeoutMs: 5_000 });
  assert.equal(probe.ok && probe.protocol, MCP_STATELESS_PROTOCOL);
  assert.deepEqual(requests.map(({ method }) => method), ["initialize", "server/discover"]);
});
