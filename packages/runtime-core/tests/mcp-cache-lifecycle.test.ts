import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { McpCredentialStore, McpManager } from "@coilcoil/mcp";
import { createAgentSession, createEventBus, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import mcpExtension, { MCP_MANAGER_CHANNEL, MCP_TOOLS_REFRESH_ENTRY } from "@coilcoil/workflow/extensions/mcp-tools.js";
import bridgeExtension from "@coilcoil/workflow/extensions/runtime-bridge.js";
import { CoilCoilRuntime, serveMcpToExtension } from "../src/index.js";
import { shutdownAgentSession } from "../src/runtime-state.js";
import { installSessionRequestPolicy } from "../src/session-request-policy.js";

const CHANGING_TOOLS_SERVER = fileURLToPath(new URL("../../../scripts/fixtures/mcp-changing-tools-server.mjs", import.meta.url));

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

test("actual requests replay MCP schemas after reload and apply explicit session toggles", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "coil-mcp-cache-lifecycle-"));
  const cwd = join(root, "project"), agentDir = join(root, "agent");
  mkdirSync(cwd); mkdirSync(agentDir);
  const authPath = join(agentDir, "auth.json");
  writeFileSync(authPath, JSON.stringify({ anthropic: { type: "api_key", key: "offline-test" } }));
  const models = await ModelRuntime.create({ authPath, modelsPath: null, refreshOnCreate: false });
  const model = models.getModel("anthropic", "claude-sonnet-5-5")!;
  const requests: Array<{ tools: Array<{ name: string; description?: string }>; system: unknown }> = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    requests.push(JSON.parse(String(init.body)));
    const event = (type: string, value: unknown) => `event: ${type}\ndata: ${JSON.stringify(value)}\n\n`;
    return new Response(
      event("message_start", { type: "message_start", message: { id: `msg_${requests.length}`, type: "message", role: "assistant", model: model.id,
        content: [], usage: { input_tokens: 100, output_tokens: 0 } } })
      + event("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })
      + event("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "done" } })
      + event("content_block_stop", { type: "content_block_stop", index: 0 })
      + event("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } })
      + event("message_stop", { type: "message_stop" }), { headers: { "content-type": "text/event-stream" } });
  });
  let enabled = true, description = "Original MCP description";
  const manager = {
    directTools: async () => enabled ? [{ server: "probe", tool: { name: "query", description, inputSchema: { type: "object", properties: {} } } }] : [],
    sessionDisabledServers: () => enabled ? [] : ["probe"],
    setSessionEnabled: (_name: string, next: boolean) => { enabled = next; },
  };
  const eventBus = createEventBus();
  let inventoryReads = 0;
  serveMcpToExtension(eventBus, {
    manager: () => manager,
    configuration: () => {
      inventoryReads++;
      return { mcpServers: {
        probe: { command: "/private/fixture", env: { TOKEN: "secret-value" } },
        lazy: { url: "https://private.invalid" },
        forbidden: { disabled: true },
        "coilcoil-browser": {},
      } };
    },
  });
  const settings = SettingsManager.inMemory({ cacheWarming: "off", compaction: { enabled: false } });
  const loader = new DefaultResourceLoader({ cwd, agentDir, eventBus, settingsManager: settings,
    noExtensions: true, noSkills: true, noThemes: true, noPromptTemplates: true, extensionFactories: [mcpExtension, bridgeExtension] });
  await loader.reload();
  const { session } = await createAgentSession({ cwd, agentDir, modelRuntime: models, model, settingsManager: settings,
    resourceLoader: loader, sessionManager: SessionManager.create(cwd, join(root, "sessions")) });
  t.after(async () => { await shutdownAgentSession(session); rmSync(root, { recursive: true, force: true }); });
  installSessionRequestPolicy(session, models);
  await session.bindExtensions({});
  await session.prompt("First request");
  const hint = (index: number) => requests[index].tools.find((tool) => tool.name === "mcp")?.description ?? "";
  assert.match(hint(0), /MCP servers \[lazy, probe\]/);
  assert.doesNotMatch(hint(0), /private|secret-value|TOKEN|forbidden|coilcoil-browser/);
  assert.equal(inventoryReads, 1);
  assert.equal(requests[0].tools.find((tool) => tool.name === "mcp__probe__query")?.description, description);
  description = "Changed server description";
  await session.reload();
  await session.prompt("Ordinary reload");
  assert.deepEqual(requests[1].tools, requests[0].tools);
  const runtime = Object.create(CoilCoilRuntime.prototype);
  runtime.active = { session, cwd, eventBus, subagents: new Map(), bridgeState: { promptLocked: true } };
  runtime.mcpManager = () => manager;
  runtime.getMcpStatus = async () => ({ servers: [{ name: "probe" }] });
  runtime.refreshAgentMcpConfiguration = async () => {};
  runtime.refreshRuntimeInspectionSources = async () => {};
  runtime.snapshot = async () => ({});
  runtime.runtimeInspection = () => ({});
  runtime.emitEvent = () => {};
  await runtime.setSessionMcpServerEnabled("probe", false);
  await session.prompt("After explicit disable");
  assert.match(hint(2), /MCP servers \[lazy\]/);
  assert.doesNotMatch(hint(2), /probe/);
  assert.ok(!requests[2].tools.some((tool) => tool.name === "mcp__probe__query"));
  await runtime.setSessionMcpServerEnabled("probe", true);
  await session.prompt("After explicit enable");
  assert.equal(hint(3), hint(0));
  assert.equal(requests[3].tools.find((tool) => tool.name === "mcp__probe__query")?.description, description);
  assert.deepEqual(requests[3].system, requests[0].system);
  assert.equal(session.sessionManager.getBranch().filter((entry) => entry.type === "custom" && entry.customType === MCP_TOOLS_REFRESH_ENTRY).length, 2);
});

test("live MCP notifications update provider tool declarations only after the run settles", { timeout: 10000 }, async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "coil-mcp-tool-updates-"));
  const authPath = join(cwd, "auth.json");
  writeFileSync(authPath, JSON.stringify({ anthropic: { type: "api_key", key: "offline-test" } }));
  const models = await ModelRuntime.create({ authPath, modelsPath: null, refreshOnCreate: false });
  const model = models.getModel("anthropic", "claude-sonnet-5-5")!;
  const manager = new McpManager({
    loadServers: () => [{
      name: "probe", scope: "global", transport: "stdio", command: process.execPath, args: [CHANGING_TOOLS_SERVER],
      env: {}, headers: {}, lifecycle: "lazy", exposeResources: false, directTools: true, excludeTools: [], debug: false, disabled: false,
    }],
    store: new McpCredentialStore(join(cwd, "mcp-credentials.json")),
    openAuthorization: () => undefined,
  });
  t.after(() => manager.close());
  assert.equal((await manager.connect("probe")).status, "connected");
  const changed = deferred();
  const unsubscribe = manager.onDirectToolsChanged((_server, tools) => {
    if (tools.some(({ name }) => name === "added")) changed.resolve();
  });
  t.after(unsubscribe);

  type WireTool = { name: string; input_schema: { required?: string[] } };
  type ToolChange = { type: "tool_addition"; tool: { definition: WireTool } } | { type: "tool_removal"; tool: { name: string } };
  const catalogs: Array<Map<string, WireTool>> = [];
  const firstRequest = deferred();
  const release = deferred();
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(new URL(url).pathname, "/v1/messages");
    const request = JSON.parse(String(init.body)) as {
      tools?: WireTool[]; messages: Array<{ role: string; content: string | ToolChange[] }>;
    };
    const catalog = new Map(request.tools?.map((tool) => [tool.name, tool]));
    for (const message of request.messages) {
      if (message.role !== "system" || !Array.isArray(message.content)) continue;
      for (const block of message.content) {
        if (block.type === "tool_addition") catalog.set(block.tool.definition.name, block.tool.definition);
        else if (block.type === "tool_removal") catalog.delete(block.tool.name);
      }
    }
    catalogs.push(catalog);
    if (catalogs.length === 1) {
      firstRequest.resolve();
      await release.promise;
    }
    const events = [
      { type: "message_start", message: { id: `msg_${catalogs.length}`, model: model.id, usage: { input_tokens: 1, output_tokens: 0 } } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "done" } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
      { type: "message_stop" },
    ];
    return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
      { headers: { "content-type": "text/event-stream" } });
  });

  const eventBus = createEventBus();
  eventBus.on(MCP_MANAGER_CHANNEL, (value) => { (value as { manager?: unknown }).manager = manager; });
  const settings = SettingsManager.inMemory({ cacheWarming: "off", compaction: { enabled: false } });
  const loader = new DefaultResourceLoader({ cwd, agentDir: cwd, eventBus, settingsManager: settings,
    noExtensions: true, noSkills: true, noThemes: true, noPromptTemplates: true, extensionFactories: [mcpExtension] });
  await loader.reload();
  const { session } = await createAgentSession({ cwd, agentDir: cwd, modelRuntime: models, model, settingsManager: settings,
    resourceLoader: loader, sessionManager: SessionManager.inMemory(cwd) });
  t.after(async () => {
    release.resolve();
    await shutdownAgentSession(session);
    rmSync(cwd, { recursive: true, force: true });
  });
  installSessionRequestPolicy(session, models);
  await session.bindExtensions({});
  const run = session.prompt("First request");
  await Promise.race([firstRequest.promise, run.then(() => assert.fail("First request did not reach the provider"))]);
  await manager.callTool("probe", "advance", {});
  await changed.promise;

  const activeMcp = () => session.getActiveToolNames().filter((name) => name.startsWith("mcp__probe__"));
  assert.deepEqual(activeMcp(), ["mcp__probe__query", "mcp__probe__removed"]);
  assert.deepEqual((await manager.serverTools("probe")).tools.map(({ name }) => name), ["query", "added"]);
  await session.prompt("Queued follow-up", { streamingBehavior: "followUp" });
  release.resolve();
  await run;
  assert.equal(catalogs.length, 2);
  for (const catalog of catalogs) {
    assert.ok(catalog.has("mcp__probe__removed"));
    assert.ok(!catalog.has("mcp__probe__added"));
    assert.deepEqual(catalog.get("mcp__probe__query")?.input_schema.required, ["label"]);
  }

  assert.deepEqual(activeMcp(), ["mcp__probe__query", "mcp__probe__added"]);
  await session.prompt("After settlement");
  const refreshed = catalogs[2]!;
  assert.ok(refreshed.has("mcp__probe__added"));
  assert.ok(!refreshed.has("mcp__probe__removed"));
  assert.deepEqual(refreshed.get("mcp__probe__query")?.input_schema.required, ["id"]);
});
