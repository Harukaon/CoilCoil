import { fork } from "node:child_process";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const temporaryRoot = mkdtempSync(join(tmpdir(), "coilcoil-runtime-smoke-"));
const projectDir = join(temporaryRoot, "project");
const homeDir = join(temporaryRoot, "home");
const mcpSmokeServerPath = join(root, "scripts", "fixtures", "mcp-smoke-server.mjs");
const mcpOAuthSmokeServerPath = join(root, "scripts", "fixtures", "mcp-oauth-smoke-server.mjs");
const live = process.argv.includes("--live");
mkdirSync(projectDir, { recursive: true });
mkdirSync(homeDir, { recursive: true });
writeFileSync(join(projectDir, "README.md"), "# Runtime smoke project\n", "utf8");
const largeDirectory = join(projectDir, "aaa-large");
mkdirSync(largeDirectory);
for (let index = 0; index < 1_205; index += 1) {
  writeFileSync(join(largeDirectory, `entry-${String(index).padStart(4, "0")}.txt`), "x", "utf8");
}
writeFileSync(join(projectDir, "zz-root.txt"), "root sibling\n", "utf8");

const responsesWsFixture = createHttpServer((request, response) => {
  if (request.url?.startsWith("/v1/models")) {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ models: [{ slug: "gpt-5.6-ws-smoke", display_name: "Responses WS Smoke", context_window: 196000, input_modalities: ["text", "image"], supported_reasoning_levels: ["low", "medium", "high"] }] }));
    return;
  }
  response.writeHead(404);
  response.end();
});
await new Promise((resolveListen, rejectListen) => {
  responsesWsFixture.once("error", rejectListen);
  responsesWsFixture.listen(0, "127.0.0.1", resolveListen);
});
const responsesWsAddress = responsesWsFixture.address();
if (!responsesWsAddress || typeof responsesWsAddress === "string") throw new Error("OpenAI Response (WS) fixture did not bind a TCP port.");
const responsesWsBaseUrl = `http://127.0.0.1:${responsesWsAddress.port}`;

const oauthFixture = fork(mcpOAuthSmokeServerPath, [], { stdio: ["ignore", "pipe", "pipe", "ipc"] });
let oauthFixtureError = "";
oauthFixture.stderr.on("data", (chunk) => { oauthFixtureError += chunk; });
const oauthFixtureReady = await new Promise((resolveReady, rejectReady) => {
  const timeout = setTimeout(() => rejectReady(new Error(`OAuth MCP fixture did not start. ${oauthFixtureError}`)), 15_000);
  oauthFixture.once("message", (message) => {
    clearTimeout(timeout);
    if (message?.type === "ready" && message.mcpServerUrl) resolveReady(message);
    else rejectReady(new Error(`OAuth MCP fixture returned an invalid startup message: ${JSON.stringify(message)}`));
  });
  oauthFixture.once("exit", (code) => {
    clearTimeout(timeout);
    rejectReady(new Error(`OAuth MCP fixture exited during startup (${code}). ${oauthFixtureError}`));
  });
});

const child = fork(join(root, "apps/desktop/out/main/runtime.js"), [], {
  env: {
    ...process.env,
    HOME: homeDir,
    XDG_CONFIG_HOME: join(homeDir, ".config"),
    COILCOIL_AGENT_DIR: join(temporaryRoot, "agent"),
    COILCOIL_SESSION_DIR: join(temporaryRoot, "sessions"),
    COILCOIL_LEGACY_AGENT_DIR: live ? join(homedir(), ".pi", "agent") : join(temporaryRoot, "no-legacy"),
    PI_MCP_ADAPTER_TEST_AUTH_STORE: "memory",
    // An empty workspace still launches a manual memory worker. Exercise its failure offline.
    PI_MEMORY_WORKER_BIN: join(temporaryRoot, "missing-memory-worker"),
  },
  stdio: ["ignore", "pipe", "pipe", "ipc"],
});

function waitForChildExit(process, timeoutMs = 10_000) {
  if (process.exitCode !== null || process.signalCode !== null) return Promise.resolve();
  return new Promise((resolveExit) => {
    const forceTimer = setTimeout(() => process.kill("SIGKILL"), timeoutMs);
    process.once("exit", () => {
      clearTimeout(forceTimer);
      resolveExit();
    });
  });
}

const pending = new Map();
const events = [];
let nextId = 0;
let runtimeError;

child.stderr.on("data", (chunk) => {
  runtimeError = `${runtimeError || ""}${chunk}`;
});
child.on("message", (message) => {
  if (message && typeof message === "object" && "event" in message) {
    events.push(message.event);
    return;
  }
  const callback = pending.get(message?.id);
  if (!callback) return;
  pending.delete(message.id);
  if (message.ok) callback.resolve(message.result);
  else callback.reject(new Error(message.error || "Runtime command failed"));
});

function request(command, runtimeId) {
  const id = `smoke-${++nextId}`;
  return new Promise((resolveRequest, rejectRequest) => {
    pending.set(id, { resolve: resolveRequest, reject: rejectRequest });
    child.send({ id, runtimeId, command });
  });
}

function chooseLiveSmokeModel(configuration, currentModel) {
  const configured = configuration.models.filter((model) => model.configured);
  const isCurrent = (model) => model.provider === currentModel?.provider && model.id === currentModel?.id;
  const alternatives = configured.filter((model) => !isCurrent(model));
  const minimaxM3 = alternatives.find((model) => {
    const identity = `${model.provider} ${model.id} ${model.name}`.toLowerCase();
    return identity.includes("minimax") && /(^|[^a-z0-9])m3([^a-z0-9]|$)/i.test(identity);
  });
  return minimaxM3
    ?? alternatives.find((model) => model.provider === configuration.provider && model.id === "gpt-5.6-sol")
    ?? alternatives.find((model) => model.provider === configuration.provider && model.id === configuration.modelId)
    ?? alternatives[0]
    ?? configured[0];
}

function waitForEvent(predicate, timeoutMs = 180_000) {
  return new Promise((resolveEvent, rejectEvent) => {
    let cursor = events.length;
    const timer = setInterval(() => {
      while (cursor < events.length) {
        const event = events[cursor++];
        if (predicate(event)) {
          clearInterval(timer);
          clearTimeout(timeout);
          resolveEvent(event);
          return;
        }
      }
    }, 25);
    const timeout = setTimeout(() => {
      clearInterval(timer);
      rejectEvent(new Error(`Timed out waiting for runtime event. ${runtimeError || ""}`));
    }, timeoutMs);
  });
}

async function waitForMcpStatus(predicate, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  let status;
  while (Date.now() < deadline) {
    status = await request({ type: "get_mcp_status" });
    if (predicate(status)) return status;
    await new Promise((resolveWait) => setTimeout(resolveWait, 200));
  }
  throw new Error(`Timed out waiting for MCP status: ${JSON.stringify(status)}`);
}

async function waitForRuntimeInspection(predicate, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  let inspection;
  while (Date.now() < deadline) {
    inspection = await request({ type: "get_runtime_inspection" });
    if (predicate(inspection)) return inspection;
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  }
  throw new Error(`Timed out waiting for runtime inspection: ${JSON.stringify(inspection)}`);
}

try {
  const mcpSecret = "coilcoil-mcp-secret-do-not-leak";
  const bootstrap = await request({ type: "bootstrap" });
  if (!bootstrap?.configuration?.models) throw new Error("Bootstrap did not return model configuration.");

  // Before any session exists. This is the regression that started the whole
  // rewrite: under pi-mcp-adapter the MCP world lived inside a Pi session, so
  // the settings panel answered 请先打开项目并创建会话 to anyone who opened it
  // from the home screen and pressed 检查状态. It must answer for real now.
  const sessionlessMcpStatus = await request({ type: "get_mcp_status" });
  if (!Array.isArray(sessionlessMcpStatus.servers) || sessionlessMcpStatus.state !== "ready") {
    throw new Error(`MCP status required a session: ${JSON.stringify(sessionlessMcpStatus)}`);
  }
  const sessionlessConnect = await request({ type: "connect_mcp_server", name: "definitely-not-configured" });
  if (!sessionlessConnect.details?.error || /会话/.test(String(sessionlessConnect.details.message ?? sessionlessConnect.text))) {
    throw new Error(`Connecting without a session asked for one: ${JSON.stringify(sessionlessConnect)}`);
  }
  await request({
    type: "save_openai_responses_ws_configuration",
    input: { baseUrl: responsesWsBaseUrl, apiKey: "responses-ws-smoke-key", preserveApiKey: false, fast: false },
  });
  const responsesWsStored = await request({ type: "get_openai_responses_ws_configuration" });
  if (responsesWsStored.baseUrl !== responsesWsBaseUrl || responsesWsStored.apiKeyConfigured !== true || "apiKey" in responsesWsStored) {
    throw new Error(`OpenAI Response (WS) private configuration was not safely projected: ${JSON.stringify(responsesWsStored)}`);
  }
  const initialMcp = await request({ type: "get_mcp_configuration", cwd: projectDir });
  if (!initialMcp?.configPath?.startsWith(temporaryRoot) || initialMcp.servers.length !== 0) {
    throw new Error("MCP configuration was not isolated inside the CoilCoil runtime.");
  }
  const customProviderSecret = "coilcoil-custom-provider-secret";
  const customProvider = await request({
    type: "save_model_provider_configuration",
    input: {
      provider: {
        id: "dog-provider",
        name: "DogProvider",
        baseUrl: "http://127.0.0.1:40123/v1",
        api: "openai-completions",
        headers: { "X-Provider": "dog" },
        compat: { supportsDeveloperRole: false, supportsReasoningEffort: false },
        authHeader: true,
        replaceModels: true,
        models: [{
          id: "dog-coder-v1",
          name: "Dog Coder V1",
          reasoning: true,
          input: ["text", "image"],
          contextWindow: 65536,
          maxTokens: 8192,
          cost: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            tiers: [{ inputTokensAbove: 32000, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }],
          },
          samplingParams: { temperature: 0.2 },
        }],
        modelOverrides: {},
      },
      credential: {
        method: "api-key",
        values: { key: customProviderSecret },
        preserveFields: [],
      },
      preserveApiKeyReference: false,
    },
  });
  if (customProvider.provider?.id !== "dog-provider" || !customProvider.configuration.models.some((model) => model.provider === "dog-provider" && model.id === "dog-coder-v1")) {
    throw new Error("The Pi custom provider configuration did not create its model catalog.");
  }
  const customProviderDirectory = await request({ type: "get_model_provider_configuration" });
  const dogProvider = customProviderDirectory.providers.find((provider) => provider.id === "dog-provider");
  if (!dogProvider || dogProvider.name !== "DogProvider" || !dogProvider.apiKeyConfigured || dogProvider.models[0]?.input?.includes("image") !== true || dogProvider.models[0]?.cost?.tiers?.[0]?.inputTokensAbove !== 32000) {
    throw new Error(`The custom provider configuration was not projected back to the desktop runtime: ${JSON.stringify(dogProvider)}`);
  }
  const modelsJson = readFileSync(join(temporaryRoot, "agent", "models.json"), "utf8");
  if (modelsJson.includes(customProviderSecret)) {
    throw new Error("A private API key leaked into models.json instead of Pi auth.json.");
  }
  const removedCustomProvider = await request({ type: "remove_model_provider_configuration", provider: "dog-provider" });
  if (removedCustomProvider.models.some((model) => model.provider === "dog-provider")) {
    throw new Error("Removing a custom provider did not remove its Pi model catalog.");
  }
  const builtinDirectory = await request({ type: "get_model_provider_configuration" });
  const anthropic = builtinDirectory.providers.find((provider) => provider.id === "anthropic");
  if (!anthropic || anthropic.source !== "built-in") throw new Error("The expected Pi Anthropic provider was not available as a native provider.");
  await request({
    type: "save_model_provider_configuration",
    input: {
      provider: {
        id: anthropic.id,
        name: anthropic.name,
        baseUrl: anthropic.baseUrl,
        api: anthropic.api,
        oauth: anthropic.oauth,
        headers: anthropic.headers,
        compat: anthropic.compat,
        authHeader: anthropic.authHeader,
        replaceModels: anthropic.replaceModels,
        models: anthropic.models,
        modelOverrides: anthropic.modelOverrides,
      },
      credential: {
        method: "api-key",
        values: { key: "coilcoil-builtin-auth-secret" },
        preserveFields: [],
      },
      preserveApiKeyReference: false,
    },
  });
  const builtinAfterCredential = await request({ type: "get_model_provider_configuration" });
  const configuredAnthropic = builtinAfterCredential.providers.find((provider) => provider.id === "anthropic");
  if (!configuredAnthropic?.apiKeyConfigured || configuredAnthropic.source !== "built-in") {
    throw new Error("Saving a built-in Pi API key unexpectedly created a models.json provider override.");
  }
  const modelsAfterBuiltinCredential = JSON.parse(readFileSync(join(temporaryRoot, "agent", "models.json"), "utf8"));
  if (modelsAfterBuiltinCredential.providers?.anthropic) {
    throw new Error("A built-in Pi API key must stay in auth.json instead of creating an anthropic models.json override.");
  }
  if (!live) {
    for (const [provider, contextWindow] of [["openai-codex", 272000], ["openai", 272000], ["azure", 1050000]]) {
      const astra = builtinAfterCredential.providers.find((item) => item.id === provider)?.models.find((model) => model.id === "gpt-6.3-astra");
      assert.equal(astra?.contextWindow, contextWindow, `Unexpected GPT-6.3 Astra context for ${provider}`);
      assert.equal(astra.maxTokens, 128000);
      assert.equal(astra.thinkingLevelMap?.max, "max");
    }
  }
  const azure = builtinAfterCredential.providers.find((provider) => provider.id === "azure");
  const azureFields = azure?.credential.methods.find((method) => method.id === "api-key")?.fields ?? [];
  if (!azure || !azureFields.some((field) => field.id === "AZURE_OPENAI_BASE_URL") || !azureFields.some((field) => field.id === "AZURE_OPENAI_RESOURCE_NAME")) {
    throw new Error("Azure OpenAI did not expose the endpoint/resource configuration required by Pi.");
  }
  const vertex = builtinAfterCredential.providers.find((provider) => provider.id === "google-vertex");
  if (!vertex?.credential.methods.some((method) => method.id === "adc") || !vertex.credential.methods.some((method) => method.id === "service-account")) {
    throw new Error("Google Vertex did not expose Pi's ADC and service-account authentication paths.");
  }
  const bedrock = builtinAfterCredential.providers.find((provider) => provider.id === "amazon-bedrock");
  if (!bedrock?.credential.methods.some((method) => method.id === "aws-profile") || !bedrock.credential.methods.some((method) => method.id === "iam-keys") || !bedrock.credential.methods.some((method) => method.id === "credential-chain")) {
    throw new Error("Amazon Bedrock did not expose Pi's supported AWS credential paths.");
  }
  const azureSecret = "coilcoil-azure-secret";
  const configuredAzureResult = await request({
    type: "save_model_provider_configuration",
    input: {
      provider: {
        id: azure.id,
        name: azure.name,
        baseUrl: azure.baseUrl,
        api: azure.api,
        oauth: azure.oauth,
        headers: azure.headers,
        compat: azure.compat,
        authHeader: azure.authHeader,
        replaceModels: azure.replaceModels,
        models: azure.models,
        modelOverrides: azure.modelOverrides,
      },
      credential: {
        method: "api-key",
        values: {
          key: azureSecret,
          AZURE_OPENAI_BASE_URL: "https://smoke-resource.openai.azure.com",
          AZURE_OPENAI_API_VERSION: "2024-02-01",
          AZURE_OPENAI_DEPLOYMENT_NAME_MAP: "gpt-4o=smoke-gpt4o",
        },
        preserveFields: [],
      },
      preserveApiKeyReference: false,
    },
  });
  const configuredAzure = configuredAzureResult.provider;
  const configuredAzureFields = configuredAzure.credential.methods.find((method) => method.id === "api-key")?.fields ?? [];
  const azureKeyField = configuredAzureFields.find((field) => field.id === "key");
  const azureEndpointField = configuredAzureFields.find((field) => field.id === "AZURE_OPENAI_BASE_URL");
  if (!configuredAzure.apiKeyConfigured || !azureKeyField?.configured || azureKeyField.value !== undefined || azureEndpointField?.value !== "https://smoke-resource.openai.azure.com") {
    throw new Error("Azure OpenAI credentials were not projected safely after saving.");
  }
  const authJson = JSON.parse(readFileSync(join(temporaryRoot, "agent", "auth.json"), "utf8"));
  if (authJson[azure.id]?.key !== azureSecret || authJson[azure.id]?.env?.AZURE_OPENAI_BASE_URL !== "https://smoke-resource.openai.azure.com") {
    throw new Error("Azure OpenAI key and endpoint were not stored together in Pi auth.json.");
  }
  const modelsAfterAzureCredential = JSON.parse(readFileSync(join(temporaryRoot, "agent", "models.json"), "utf8"));
  if (modelsAfterAzureCredential.providers?.[azure.id]) {
    throw new Error("Azure OpenAI connection settings must not create a custom models.json provider override.");
  }
  const savedMcp = await request({
    type: "save_mcp_server",
    cwd: projectDir,
    server: {
      name: "smoke-server",
      scope: "global",
      transport: "stdio",
      command: process.execPath,
      args: [mcpSmokeServerPath],
      env: { COILCOIL_MCP_SMOKE: "1", PRIVATE_TOKEN: mcpSecret },
      headers: {},
      lifecycle: "lazy",
      idleTimeout: 3,
      requestTimeoutMs: 4_500,
      exposeResources: true,
      directTools: ["echo"],
      excludeTools: ["dangerous"],
      debug: true,
    },
  });
  const smokeMcp = savedMcp.servers.find((server) => server.name === "smoke-server");
  if (
    !smokeMcp
    || smokeMcp.scope !== "global"
    || smokeMcp.command !== process.execPath
    || smokeMcp.env.COILCOIL_MCP_SMOKE !== "1"
    || smokeMcp.env.PRIVATE_TOKEN !== mcpSecret
    || smokeMcp.idleTimeout !== 3
    || smokeMcp.requestTimeoutMs !== 4_500
    || smokeMcp.exposeResources !== true
    || smokeMcp.directTools?.[0] !== "echo"
    || smokeMcp.excludeTools?.[0] !== "dangerous"
    || smokeMcp.debug !== true
  ) {
    throw new Error("The Pi MCP adapter configuration bridge did not preserve the extension server schema.");
  }
  const savedProjectMcp = await request({
    type: "save_mcp_server",
    cwd: projectDir,
    server: {
      ...smokeMcp,
      name: "project-smoke-server",
      scope: "project",
      debug: false,
    },
  });
  const projectMcp = savedProjectMcp.servers.find((server) => server.name === "project-smoke-server");
  if (projectMcp?.scope !== "project" || projectMcp.source !== savedProjectMcp.projectConfigPath || !existsSync(savedProjectMcp.projectConfigPath)) {
    throw new Error("The Pi MCP adapter bridge did not isolate project-level configuration in the current workspace.");
  }
  await request({ type: "remove_mcp_server", cwd: projectDir, name: "project-smoke-server", scope: "project" });
  const snapshot = await request({ type: "create_session", cwd: projectDir });
  const responsesWsConfiguration = await request({ type: "get_configuration" });
  const responsesWsModel = responsesWsConfiguration.models.find((model) => model.provider === "openai-responses-ws" && model.id === "gpt-5.6-ws-smoke");
  if (!responsesWsModel?.configured || responsesWsModel.contextWindow !== 196000 || !responsesWsModel.supportsImages) {
    throw new Error(`The CoilCoil OpenAI Response (WS) extension did not register its upstream model catalog: ${JSON.stringify(responsesWsModel)}`);
  }
  if (!snapshot?.project?.files?.some((entry) => entry.name === "README.md")) throw new Error("Project files were not projected.");
  if (!Array.isArray(snapshot.subagents)) throw new Error("Subagent activity was not included in the session snapshot.");
  const runtimeInspection = await request({ type: "get_runtime_inspection" });
  if (
    !runtimeInspection?.effectiveSystemPrompt
    || !runtimeInspection.tools.some((tool) => tool.name === "read" && tool.active)
    || runtimeInspection.capabilities?.removeOriginalSessionItems !== false
  ) {
    throw new Error(`The session runtime inspection bridge was incomplete: ${JSON.stringify(runtimeInspection)}`);
  }
  assert.deepEqual(await request({ type: "run_memory_now" }), { accepted: true });
  const emptyMemoryInspection = await waitForRuntimeInspection((inspection) => inspection.memory?.state === "failed");
  assert.match(emptyMemoryInspection.memory.error, /missing-memory-worker.*ENOENT/);
  if (
    emptyMemoryInspection.memory?.source !== "manual"
    || !emptyMemoryInspection.memory.attemptId
    || !emptyMemoryInspection.memory.updatedAt
    || realpathSync(emptyMemoryInspection.memory.cwd) !== realpathSync(projectDir)
  ) {
    throw new Error(`An empty /memory request did not leave structured runtime feedback: ${JSON.stringify(emptyMemoryInspection.memory)}`);
  }
  await assert.rejects(
    request({ type: "run_compaction_now" }),
    /还没有可压缩的上下文/,
    "手动压缩在空会话上要说人话，而不是把 Pi 的英文错误透出去",
  );
  // 输入框里敲的 /compact 走的是同一条路：它永远不应该变成发给模型的一句话。
  await assert.rejects(
    request({ type: "prompt", text: "/compact 保留接口改动细节" }),
    /还没有可压缩的上下文/,
  );
  // 总结模型：配得上的就用，配不上的要说出口，且两种情况都不能拖垮对话。
  const summarizationDefault = await request({ type: "get_summarization_model_configuration" });
  if (summarizationDefault.model !== "") {
    throw new Error(`总结模型默认应该跟随会话模型：${JSON.stringify(summarizationDefault)}`);
  }
  const summarizationSaved = await request({
    type: "save_summarization_model_configuration",
    input: { model: "openai-responses-ws/gpt-5.6-ws-smoke" },
  });
  if (summarizationSaved.model !== "openai-responses-ws/gpt-5.6-ws-smoke" || summarizationSaved.unavailable) {
    throw new Error(`配置的总结模型没有生效：${JSON.stringify(summarizationSaved)}`);
  }
  const summarizationInspection = await request({ type: "get_runtime_inspection" });
  if (summarizationInspection.summarizationModel?.model !== "openai-responses-ws/gpt-5.6-ws-smoke") {
    throw new Error(`面板看不到已配置的总结模型：${JSON.stringify(summarizationInspection.summarizationModel)}`);
  }
  const summarizationMissing = await request({
    type: "save_summarization_model_configuration",
    input: { model: "deleted-provider/deleted-model" },
  });
  if (summarizationMissing.unavailable !== true) {
    throw new Error(`模型不可用时必须说出来，而不是默默接受：${JSON.stringify(summarizationMissing)}`);
  }
  const summarizationCleared = await request({ type: "save_summarization_model_configuration", input: { model: "" } });
  if (summarizationCleared.model !== "" || summarizationCleared.unavailable) {
    throw new Error(`清空后应该回到跟随会话模型：${JSON.stringify(summarizationCleared)}`);
  }
  const smokePromptOverride = "CoilCoil runtime inspection smoke prompt";
  const overriddenInspection = await request({ type: "set_session_system_prompt", prompt: smokePromptOverride });
  if (!overriddenInspection.systemPromptOverride || overriddenInspection.effectiveSystemPrompt !== smokePromptOverride) {
    throw new Error("The session-scoped System Prompt override did not update immediately.");
  }
  const restoredInspection = await request({ type: "set_session_system_prompt" });
  if (restoredInspection.systemPromptOverride || restoredInspection.effectiveSystemPrompt === smokePromptOverride) {
    throw new Error("The session-scoped System Prompt override was not restored.");
  }
  await assert.rejects(
    request({ type: "remove_original_session_item", entryId: "unsupported-smoke-entry" }),
    /无法安全地从原会话中删除.*未执行任何修改/,
  );
  const mcpStatus = await request({ type: "get_mcp_status" });
  if (!mcpStatus.servers.some((server) => server.name === "smoke-server") || typeof mcpStatus.totalTools !== "number" || typeof mcpStatus.totalResources !== "number") {
    throw new Error(`The extension-native MCP status bridge did not expose CoilCoil's MCP client state: ${JSON.stringify(mcpStatus)}`);
  }
  const disabledMcp = await request({ type: "set_mcp_server_enabled", name: "smoke-server", enabled: false, cwd: projectDir });
  if (disabledMcp.servers.find((server) => server.name === "smoke-server")?.disabled !== true) {
    throw new Error("The project override did not disable the MCP server.");
  }
  const disabledStatus = await waitForMcpStatus((status) => status.servers.some((server) => server.name === "smoke-server" && server.status === "disabled"));
  const disabledServerStatus = disabledStatus.servers.find((server) => server.name === "smoke-server");
  if (disabledServerStatus?.status !== "disabled" || disabledServerStatus.disabled !== true || disabledStatus.disabledCount < 1) {
    throw new Error(`The extension-native MCP status did not project the disabled server: ${JSON.stringify(disabledStatus)}`);
  }
  const enabledMcp = await request({ type: "set_mcp_server_enabled", name: "smoke-server", enabled: true, cwd: projectDir });
  if (enabledMcp.servers.find((server) => server.name === "smoke-server")?.disabled === true) {
    throw new Error("The project override did not re-enable the MCP server.");
  }
  await waitForMcpStatus((status) => status.state === "ready" && status.servers.some((server) => server.name === "smoke-server" && server.status !== "disabled"));
  const connectedMcp = await request({ type: "connect_mcp_server", name: "smoke-server" });
  if (!connectedMcp.text || connectedMcp.details?.error || connectedMcp.status?.servers?.find((server) => server.name === "smoke-server")?.status !== "connected") {
    throw new Error(`CoilCoil's MCP client did not connect to the real stdio MCP fixture: ${JSON.stringify(connectedMcp)}`);
  }
  const connectedMcpStatus = await waitForMcpStatus((status) => status.servers.some((server) => (
    server.name === "smoke-server"
    && server.status === "connected"
    && server.toolCount >= 1
    && (server.resourceCount >= 1 || server.toolCount >= 2)
  )));
  const connectedSmokeServer = connectedMcpStatus.servers.find((server) => server.name === "smoke-server");
  if (connectedMcpStatus.totalTools < 1 || !connectedSmokeServer || ((connectedSmokeServer.resourceCount ?? 0) < 1 && connectedSmokeServer.toolCount < 2)) {
    throw new Error(`The real MCP tool/resource discovery was not projected: ${JSON.stringify(connectedMcpStatus)}`);
  }
  // CoilCoil's own MCP client exposes one `mcp` tool rather than one tool per
  // MCP tool: a workspace with a few servers can offer dozens, and carrying all
  // of them in the model's schema costs tokens on every turn. So what a session
  // toggle changes is which servers that tool can reach, not which tools exist.
  await waitForRuntimeInspection((inspection) => inspection.tools.some((tool) => tool.name === "mcp" && tool.active));
  // The `coilcoil` setup tool is registered the same way: one tool with three
  // areas (guide/mcp/skill), answering through the panel's own methods.
  await waitForRuntimeInspection((inspection) => inspection.tools.some((tool) => tool.name === "coilcoil" && tool.active));
  const mcpConfigBeforeSessionToggle = readFileSync(savedMcp.configPath, "utf8");
  const sessionDisabledInspection = await request({ type: "set_session_mcp_server_enabled", name: "smoke-server", enabled: false });
  if (sessionDisabledInspection.mcp?.servers.find((server) => server.name === "smoke-server")?.sessionDisabled !== true) {
    throw new Error(`The session MCP policy did not hide the disabled server: ${JSON.stringify(sessionDisabledInspection)}`);
  }
  if (readFileSync(savedMcp.configPath, "utf8") !== mcpConfigBeforeSessionToggle) {
    throw new Error("The session MCP policy unexpectedly rewrote the workspace MCP configuration.");
  }
  const sessionEnabledInspection = await request({ type: "set_session_mcp_server_enabled", name: "smoke-server", enabled: true });
  if (sessionEnabledInspection.mcp?.servers.find((server) => server.name === "smoke-server")?.sessionDisabled === true) {
    throw new Error(`Re-enabling the session MCP server did not restore it: ${JSON.stringify(sessionEnabledInspection)}`);
  }
  if (readFileSync(savedMcp.configPath, "utf8") !== mcpConfigBeforeSessionToggle) {
    throw new Error("Re-enabling a session MCP server unexpectedly rewrote the workspace MCP configuration.");
  }
  await request({
    type: "save_mcp_server",
    cwd: projectDir,
    server: {
      ...smokeMcp,
      name: "failing-smoke-server",
      command: process.execPath,
      args: ["-e", "process.exit(0)"],
      exposeResources: false,
      directTools: false,
    },
  });
  const failedMcpConnect = await request({ type: "connect_mcp_server", name: "failing-smoke-server" });
  if (!failedMcpConnect.text || failedMcpConnect.details?.mode !== "connect" || !failedMcpConnect.details?.error) {
    throw new Error(`The extension-native MCP connect bridge did not return connection diagnostics: ${JSON.stringify(failedMcpConnect)}`);
  }
  if (JSON.stringify(failedMcpConnect).includes(mcpSecret)) {
    throw new Error("The MCP action bridge leaked a configured credential in diagnostics.");
  }
  const loggedOutMcp = await request({ type: "logout_mcp_server", name: "failing-smoke-server" });
  if (!loggedOutMcp.text || loggedOutMcp.details?.mode !== "logout" || loggedOutMcp.details?.loggedOut !== true) {
    throw new Error(`The extension-native MCP logout bridge did not clear the stored credentials: ${JSON.stringify(loggedOutMcp)}`);
  }
  const removedFailingMcp = await request({ type: "remove_mcp_server", cwd: projectDir, name: "failing-smoke-server", scope: "global" });
  if (removedFailingMcp.servers.some((server) => server.name === "failing-smoke-server")) {
    throw new Error("The MCP configuration bridge did not remove the failing test server.");
  }

  const oauthServerName = `oauth-smoke-${oauthFixtureReady.instanceId}`;
  await request({
    type: "save_mcp_server",
    cwd: projectDir,
    server: {
      name: oauthServerName,
      scope: "global",
      transport: "http",
      args: [],
      env: {},
      url: oauthFixtureReady.mcpServerUrl,
      headers: {},
      auth: "oauth",
      lifecycle: "lazy",
      exposeResources: false,
      directTools: true,
      excludeTools: [],
      debug: true,
      disabled: false,
    },
  });
  await waitForMcpStatus((status) => status.servers.some((server) => server.name === oauthServerName));
  const unauthenticatedConnect = await request({ type: "connect_mcp_server", name: oauthServerName });
  if (unauthenticatedConnect.details?.error !== "auth_required" || !unauthenticatedConnect.status?.servers?.some((server) => server.name === oauthServerName && server.status === "needs-auth")) {
    throw new Error(`The OAuth-protected MCP fixture did not require authentication: ${JSON.stringify(unauthenticatedConnect)}`);
  }
  const authStarted = await request({ type: "start_mcp_auth", name: oauthServerName });
  const authorizationUrl = authStarted.details?.authorizationUrl;
  if (!authorizationUrl || authStarted.details?.mode !== "auth-start") {
    throw new Error(`CoilCoil's MCP client did not start the real OAuth authorization-code flow: ${JSON.stringify(authStarted)}`);
  }
  const authorizationResponse = await fetch(authorizationUrl, { redirect: "manual" });
  const callbackUrl = authorizationResponse.headers.get("location");
  if (authorizationResponse.status < 300 || authorizationResponse.status >= 400 || !callbackUrl?.includes("code=") || !callbackUrl.includes("state=")) {
    throw new Error(`The OAuth fixture did not issue a PKCE callback redirect: ${authorizationResponse.status} ${callbackUrl}`);
  }
  const authCompleted = await request({ type: "complete_mcp_auth", name: oauthServerName, input: callbackUrl });
  // Redeeming the code also reconnects, so a finished exchange shows up as a
  // connected server rather than as a bare "authenticated" flag.
  if (authCompleted.details?.error || authCompleted.details?.status !== "connected") {
    throw new Error(`The OAuth callback/token exchange did not complete: ${JSON.stringify(authCompleted)}`);
  }
  const authenticatedConnect = await request({ type: "connect_mcp_server", name: oauthServerName });
  if (authenticatedConnect.details?.error || !authenticatedConnect.status?.servers?.some((server) => server.name === oauthServerName && server.status === "connected" && server.toolCount >= 1)) {
    throw new Error(`The OAuth token did not authorize the MCP connection: ${JSON.stringify(authenticatedConnect)}`);
  }
  const oauthServerState = await (await fetch(new URL("/status", oauthFixtureReady.mcpServerUrl))).json();
  if (oauthServerState.clients < 1 || oauthServerState.tokens < 1 || oauthServerState.authorizedMcpRequests < 1) {
    throw new Error(`The real OAuth server did not observe registration, token issuance, and an authorized MCP request: ${JSON.stringify(oauthServerState)}`);
  }
  const oauthLogout = await request({ type: "logout_mcp_server", name: oauthServerName });
  if (oauthLogout.details?.loggedOut !== true || oauthLogout.details?.error) {
    throw new Error(`The extension-native OAuth logout did not clear credentials: ${JSON.stringify(oauthLogout)}`);
  }
  const connectAfterLogout = await request({ type: "connect_mcp_server", name: oauthServerName });
  if (connectAfterLogout.details?.error !== "auth_required" || connectAfterLogout.status?.servers?.some((server) => server.name === oauthServerName && server.status === "connected")) {
    throw new Error(`The OAuth credential remained usable after logout: ${JSON.stringify(connectAfterLogout)}`);
  }
  await request({ type: "remove_mcp_server", cwd: projectDir, name: oauthServerName, scope: "global" });

  let invalidSubagentStopRejected = false;
  try {
    await request({ type: "stop_subagent", id: "missing-smoke-subagent", background: true });
  } catch (error) {
    invalidSubagentStopRejected = !String(error).includes("超时");
  }
  if (!invalidSubagentStopRejected) {
    throw new Error("The subagent RPC bridge did not reject an unknown run.");
  }
  if (!snapshot.project.files.some((entry) => entry.name === "zz-root.txt")) {
    throw new Error("A large nested directory starved later root files from the project tree.");
  }
  const largeNode = snapshot.project.files.find((entry) => entry.name === "aaa-large");
  if (!largeNode || largeNode.children !== undefined) {
    throw new Error("Project folders were traversed before the user expanded them.");
  }
  const lazyChildren = await request({ type: "list_directory", path: largeNode.path });
  if (lazyChildren.length !== 1_205 || lazyChildren.some((entry) => entry.children !== undefined)) {
    throw new Error("Lazy directory loading did not return exactly one directory level.");
  }
  const file = await request({ type: "read_file", path: "README.md" });
  if (!file.content.includes("Runtime smoke project")) throw new Error("Project file reading failed.");

  if (!live) {
    const timestamp = new Date().toISOString();
    mkdirSync(dirname(snapshot.session.path), { recursive: true });
    const subagentToolId = "subagent-smoke-tool";
    const sessionEntries = [
      { type: "session", version: 3, id: snapshot.session.id, timestamp, cwd: snapshot.session.cwd },
      {
        type: "message",
        id: "subagent-call-entry",
        parentId: null,
        timestamp,
        message: {
          role: "assistant",
          content: [{ type: "toolCall", id: subagentToolId, name: "subagent", arguments: { agent: "scout", task: "验证扩展投影" } }],
          api: "openai-responses",
          provider: "smoke",
          model: "smoke",
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: "toolUse",
          timestamp: Date.now(),
        },
      },
      {
        type: "message",
        id: "subagent-result-entry",
        parentId: "subagent-call-entry",
        timestamp,
        message: {
          role: "toolResult",
          toolCallId: subagentToolId,
          toolName: "subagent",
          content: [{ type: "text", text: "子 Agent 已完成" }],
          details: {
            runId: "subagent-smoke-run",
            background: false,
            agent: "scout",
            task: "验证扩展投影",
            model: "smoke-child-model",
            status: "completed",
            sessionFile: "/tmp/subagent-smoke-session.jsonl",
            finalOutput: "扩展投影完成",
            toolCount: 3,
            durationMs: 4200,
            usage: { input: 10, output: 5, cacheRead: 2, cacheWrite: 0, total: 17, turns: 2 },
          },
          isError: false,
          timestamp: Date.now(),
        },
      },
    ];
    writeFileSync(snapshot.session.path, `${sessionEntries.map((entry) => JSON.stringify(entry)).join("\n")}\n`, "utf8");
    const persistedSessions = await request({ type: "list_sessions", cwd: projectDir });
    if (!persistedSessions.some((session) => session.path === snapshot.session.path)) throw new Error("The session archive fixture was not discoverable.");
    const afterArchive = await request({ type: "archive_session", cwd: projectDir, sessionPath: snapshot.session.path });
    if (afterArchive.some((session) => session.path === snapshot.session.path)) throw new Error("Archived sessions were not hidden from the default list.");
    const archivedSessions = await request({ type: "list_archived_sessions", cwd: projectDir });
    if (!archivedSessions.some((session) => session.path === snapshot.session.path && session.archivedAt)) throw new Error("Archived sessions were not listed with archive metadata.");
    const afterRestore = await request({ type: "restore_session", cwd: projectDir, sessionPath: snapshot.session.path });
    if (!afterRestore.some((session) => session.path === snapshot.session.path)) throw new Error("Restored sessions did not return to the default list.");
    const restoredFixture = await request({ type: "open_session", cwd: projectDir, sessionPath: snapshot.session.path });
    const restoredSubagent = restoredFixture.subagents.find((activity) => activity.runId === "subagent-smoke-run");
    if (
      !restoredSubagent
      || restoredSubagent.parentToolId !== subagentToolId
      || restoredSubagent.model !== "smoke-child-model"
      || restoredSubagent.status !== "completed"
      || restoredSubagent.finalOutput !== "扩展投影完成"
      || restoredSubagent.tokens !== 17
      || restoredSubagent.turnCount !== 2
      || restoredSubagent.toolCount !== 3
    ) {
      throw new Error("The subagent tool result was not restored through the CoilCoil projection bridge.");
    }
  }

  if (live) {
    const configuration = bootstrap.configuration;
    if (!configuration.provider || !configuration.modelId) throw new Error("Live smoke test has no default model.");
    if (!configuration.configuredProviders.includes(configuration.provider)) {
      throw new Error(`Live smoke test has no credential for ${configuration.provider}.`);
    }
    const liveModel = chooseLiveSmokeModel(configuration, snapshot.model);
    if (!liveModel) throw new Error("Live smoke test has no configured model.");
    if (snapshot.model && liveModel.provider === snapshot.model.provider && liveModel.id === snapshot.model.id) {
      throw new Error("Live model-switch smoke requires at least two configured models.");
    }
    await request({
      type: "set_session_model",
      provider: liveModel.provider,
      modelId: liveModel.id,
      thinkingLevel: "low",
    }, snapshot.runtimeId);
    const switchedSnapshot = events.findLast((event) => event.type === "session_snapshot")?.snapshot;
    if (switchedSnapshot?.model.provider !== liveModel.provider || switchedSnapshot.model.id !== liveModel.id) {
      throw new Error("The live runtime did not commit the selected model to the addressed conversation.");
    }
    const livePromptEventStart = events.length;
    const settled = waitForEvent((event) => event.type === "run_state" && event.running === false);
    await request({
      type: "prompt",
      text: "Use the write tool to create runtime-proof.txt containing exactly COILCOIL_RUNTIME_OK followed by a newline. Then reply with a brief confirmation.",
    }, snapshot.runtimeId);
    await settled;
    const liveAssistant = events.slice(livePromptEventStart).findLast(
      (event) => event.type === "message_finished" && event.message.role === "assistant",
    )?.message;
    if (liveAssistant?.model?.provider !== liveModel.provider || liveAssistant.model.id !== liveModel.id) {
      throw new Error(
        `The provider response used ${liveAssistant?.model?.provider ?? "<unknown>"}/${liveAssistant?.model?.id ?? "<unknown>"} after selecting ${liveModel.provider}/${liveModel.id}.`,
      );
    }
    const proofPath = join(projectDir, "runtime-proof.txt");
    if (!existsSync(proofPath) || readFileSync(proofPath, "utf8").trim() !== "COILCOIL_RUNTIME_OK") {
      console.error(JSON.stringify({
        runtimeError,
        events: events.filter((event) => !["runtime_ready", "configuration_updated", "session_snapshot", "project_updated"].includes(event.type)).slice(-30).map((event) => ({
          type: event.type,
          running: event.running,
          message: event.message?.text || event.message,
          tool: event.tool ? { name: event.tool.name, status: event.tool.status, label: event.tool.label, output: event.tool.output } : undefined,
        })),
      }, null, 2));
      throw new Error("The live agent did not create the expected proof file.");
    }
    const writeToolEvent = events.find((event) => event.type === "tool_finished" && event.tool.name === "write");
    if (!writeToolEvent) {
      throw new Error("The write tool lifecycle was not projected.");
    }
    if (!writeToolEvent.tool.label || writeToolEvent.tool.label === "写入 runtime-proof.txt") {
      throw new Error(`The workflow purpose was not projected into the tool label: ${writeToolEvent.tool.label || "<empty>"}`);
    }
    const metricsEvent = events.findLast((event) => event.type === "metrics_updated");
    if (!metricsEvent?.responseMetrics || metricsEvent.responseMetrics.outputTokens <= 0) {
      throw new Error("The workflow response metrics were not projected.");
    }
    if (
      typeof metricsEvent.responseMetrics.inputTokens !== "number"
      || typeof metricsEvent.responseMetrics.cacheReadTokens !== "number"
      || typeof metricsEvent.responseMetrics.cacheWriteTokens !== "number"
    ) {
      throw new Error("Per-request input and cache token fields were not projected.");
    }
    const restored = await request({ type: "open_session", cwd: projectDir, sessionPath: snapshot.session.path });
    const restoredWriteTool = restored.tools.find((tool) => tool.name === "write");
    if (!restoredWriteTool || restoredWriteTool.label !== writeToolEvent.tool.label) {
      throw new Error(
        `The workflow purpose was not restored from session audit entries: ${restoredWriteTool?.label || "<missing>"}`,
      );
    }
    if (!restored.responseMetrics || restored.responseMetrics.timestamp !== metricsEvent.responseMetrics.timestamp) {
      throw new Error("The workflow response metrics were not restored from the session.");
    }
    if (!Array.isArray(restored.responseMetricsHistory) || restored.responseMetricsHistory.length < 1) {
      throw new Error("The response performance history was not restored from the session.");
    }
    if (!restored.contextUsage?.contextWindow || restored.tokenUsage.output <= 0) {
      throw new Error("Context and token usage were not included in the restored session snapshot.");
    }
    const mcpEchoToken = `COILCOIL_MCP_ECHO_${Date.now()}`;
    const mcpEventStart = events.length;
    const mcpSettled = waitForEvent((event) => event.type === "run_state" && event.running === false);
    await request({
      type: "prompt",
      text: `Call the smoke_server_echo tool exactly once with text ${mcpEchoToken}. Do not call any other tool. Then reply exactly ${mcpEchoToken}.`,
    }, snapshot.runtimeId);
    await mcpSettled;
    const mcpToolEvent = events.slice(mcpEventStart).find(
      (event) => event.type === "tool_finished"
        && ["smoke_server_echo", "mcp"].includes(event.tool.name)
        && event.tool.output.includes(`MCP_ECHO:${mcpEchoToken}`),
    );
    if (!mcpToolEvent) {
      throw new Error(`The live Agent did not execute the MCP echo through either the direct tool or gateway: ${JSON.stringify(events.slice(mcpEventStart))}`);
    }
    const rewindTarget = restored.messages.find((message) => message.role === "user");
    if (!rewindTarget?.entryId) throw new Error("Historical user messages did not expose a Pi session entry ID.");
    const rewindToken = `COILCOIL_REWIND_OK_${Date.now()}`;
    const rewindEventStart = events.length;
    const rewindSettled = waitForEvent((event) => event.type === "run_state" && event.running === false);
    await request(
      { type: "rewind_prompt", entryId: rewindTarget.entryId, text: `Reply exactly ${rewindToken}.` },
      snapshot.runtimeId,
    );
    const immediateRewindSnapshot = events.slice(rewindEventStart).find((event) => event.type === "session_snapshot");
    if (!immediateRewindSnapshot) {
      throw new Error("Rewinding did not publish the cleaned Pi branch before starting the replacement request.");
    }
    if (immediateRewindSnapshot.snapshot.messages.some((message) => message.role === "assistant")) {
      throw new Error("The immediate rewind snapshot still contained assistant messages from the abandoned branch.");
    }
    await rewindSettled;
    const rewound = await request({ type: "open_session", cwd: projectDir, sessionPath: snapshot.session.path });
    if (!rewound.messages.some((message) => message.role === "user" && message.text.includes(rewindToken))) {
      throw new Error("Rewinding and resubmitting did not move the active Pi branch to the edited message.");
    }
    if ((rewound.responseMetricsHistory?.length ?? 0) < 2) {
      throw new Error("Performance history did not retain both model requests.");
    }
  }

  const removedMcp = await request({ type: "remove_mcp_server", cwd: projectDir, name: "smoke-server", scope: "global" });
  if (removedMcp.servers.some((server) => server.name === "smoke-server")) {
    throw new Error("The Pi MCP adapter configuration bridge did not remove the real test server.");
  }

  process.stdout.write(`CoilCoil runtime smoke passed${live ? " (live model + tool execution)" : ""}.\n`);
} finally {
  const runtimeExit = waitForChildExit(child);
  const oauthExit = waitForChildExit(oauthFixture);
  if (child.connected) child.disconnect();
  else if (child.exitCode === null) child.kill("SIGTERM");
  if (oauthFixture.connected) oauthFixture.send({ type: "shutdown" });
  else if (oauthFixture.exitCode === null) oauthFixture.kill("SIGTERM");
  await Promise.all([runtimeExit, oauthExit, new Promise((resolveClose) => responsesWsFixture.close(resolveClose))]);
  rmSync(temporaryRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
