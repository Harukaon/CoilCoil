import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { MCP_STATELESS_PROTOCOL } from "@coilcoil/runtime-protocol";
import { CoilCoilRuntime } from "../src/index.js";
import { collectSessionCacheNotices, getSessionCacheSettings, setSessionCacheSettings } from "../src/session-cache-settings.js";

test("the desktop runtime imports unloaded llama.cpp router models without loading them", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "coil-llama-discovery-"));
  const runtime = new CoilCoilRuntime({ agentDir: join(root, "agent"), sessionDir: join(root, "sessions") });
  t.after(async () => { await runtime.dispose(); await rm(root, { recursive: true, force: true }); });
  let autoload = true;
  const requests: string[] = [];
  const server = createServer((request, response) => {
    requests.push(`${request.method} ${request.url}`);
    response.setHeader("Content-Type", "application/json");
    if (request.url === "/models") response.end(JSON.stringify({ data: [
      { id: "unloaded-chat", status: { value: "unloaded" }, context_length: 8192 },
      { id: "sleeping-chat", status: { value: "sleeping" }, context_length: 32768 },
      { id: "decision-only", status: { value: "unloaded" }, architecture: { output_modalities: ["decisions"] } },
      { id: "failed-chat", status: { value: "unloaded", failed: true } },
    ] }));
    else if (request.url === "/props") response.end(JSON.stringify({ models_autoload: autoload }));
    else { response.statusCode = 404; response.end(); }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  assert(address && typeof address !== "string");
  const baseUrl = `http://127.0.0.1:${address.port}/v1`;
  const result = await runtime.fetchProviderModels({ baseUrl, catalog: "llama.cpp" });
  assert.deepEqual(result.models.map(({ id }) => id), ["unloaded-chat", "sleeping-chat"]);
  assert.equal(result.models[0].llamaCpp?.model.contextWindow, 8192);
  assert.equal(result.models[0].llamaCpp?.model.baseUrl, baseUrl);
  assert.equal(result.models[0].llamaCpp?.status, "unloaded");
  const saved = await runtime.saveModelProviderConfiguration({
    provider: { id: "test-llama", baseUrl, api: "openai-completions", disabled: false, replaceModels: true, models: [result.models[0].llamaCpp!.model] },
    credential: { method: "api-key", values: { key: "local" }, preserveFields: [] },
  });
  assert(saved.configuration.models.some((model) => model.provider === "test-llama" && model.id === "unloaded-chat" && model.configured));
  autoload = false;
  assert.deepEqual((await runtime.fetchProviderModels({ baseUrl, catalog: "llama.cpp" })).models.map(({ id }) => id), ["sleeping-chat"]);
  assert.deepEqual(requests, ["GET /models", "GET /props", "GET /models", "GET /props"]);
});

test("MCP protocol survives saving a server through the desktop runtime configuration", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "coil-mcp-protocol-"));
  const runtime = new CoilCoilRuntime({ agentDir: join(root, "agent"), sessionDir: join(root, "sessions") });
  t.after(async () => { await runtime.dispose(); await rm(root, { recursive: true, force: true }); });
  const server = {
    name: "stateless", scope: "global", transport: "http", protocol: MCP_STATELESS_PROTOCOL,
    url: "http://127.0.0.1:1/mcp", args: [], env: {}, headers: {}, lifecycle: "lazy",
    exposeResources: false, directTools: false, excludeTools: [], debug: false, disabled: false,
  } as const;
  await runtime.saveMcpServer({ ...server, args: [], excludeTools: [] });
  const document = await runtime.getMcpJson();
  assert.equal(JSON.parse(document.content).mcpServers.stateless.protocol, MCP_STATELESS_PROTOCOL);
  const configuration = await runtime.getMcpConfiguration();
  assert.equal(configuration.servers.find(({ name }) => name === server.name)?.protocol, MCP_STATELESS_PROTOCOL);
});

test("session cache mode and notice switches are independent and historical usage appears when enabled", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "coil-cache-settings-"));
  const models = await ModelRuntime.create({ authPath: join(root, "auth.json"), modelsPath: null, allowModelNetwork: false });
  const settingsManager = SettingsManager.create(root, root);
  const resourceLoader = new DefaultResourceLoader({
    cwd: root, agentDir: root, settingsManager, noExtensions: true, noSkills: true, noPromptTemplates: true,
  });
  await resourceLoader.reload();
  const { session } = await createAgentSession({
    cwd: root, agentDir: root, modelRuntime: models, settingsManager, resourceLoader, sessionManager: SessionManager.inMemory(root),
  });
  t.after(async () => { session.dispose(); await rm(root, { recursive: true, force: true }); });
  const usage = { input: 5, output: 0, cacheRead: 100, cacheWrite: 0, totalTokens: 105,
    cost: { input: 0.01, output: 0, cacheRead: 0.02, cacheWrite: 0, total: 0.03 } };
  session.sessionManager.appendUsage("cache_warm", "test", "test", usage);
  setSessionCacheSettings(session, { mode: "off", notice: { kind: "cacheWarming", enabled: true } });
  const settings = getSessionCacheSettings(session);
  assert.equal(settings.mode, "off");
  assert.equal(settings.notices.cacheWarming, true);
  assert.equal(settings.notices.cacheMisses, false);
  await settingsManager.flush();
  assert.equal(SettingsManager.create(root, root).getCacheWarmingMode(), "off");
  assert.deepEqual(collectSessionCacheNotices(session, settings).map(({ kind, tokens, cost }) => ({ kind, tokens, cost })), [
    { kind: "cacheWarming", tokens: 105, cost: 0.03 },
  ]);
  setSessionCacheSettings(session, { notice: { kind: "cacheWarming", enabled: false } });
  assert.deepEqual(collectSessionCacheNotices(session, getSessionCacheSettings(session)), []);
});
