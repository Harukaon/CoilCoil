import {
  type AgentMode,
  type McpActionResult,
  type McpConfigurationSnapshot,
  type McpToolRequest,
  type McpServerConfiguration,
  type McpRuntimeStatus,
  type McpServerRuntimeStatus,
  type ProjectMemoryRuntimeStatus,
  type RuntimeInspectionSnapshot,
  type SessionCacheSettingsPatch,
  type SessionNamingConfiguration,
  type SessionNamingConfigurationInput,
} from "@coilcoil/runtime-protocol";
import {
  existsSync,
  statSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import {
  dirname,
  isAbsolute,
  join,
} from "node:path";
import {
  McpCredentialStore,
  McpManager,
  type McpManagerOptions,
  defaultCredentialFile,
} from "@coilcoil/mcp";
import {
  bundledBrowserServerConfiguration,
  bundledBrowserSensitiveValues,
  requireBundledBrowserAvailable,
  withoutRivalBrowserConfigurations,
} from "./browser-mcp.js";
import {
  ORIGINAL_SESSION_MUTATION_UNSUPPORTED,
  RUNTIME_BRIDGE_COMMAND_EVENT,
  RUNTIME_BRIDGE_REPLY_PREFIX,
  projectMemoryStatusByCwd,
} from "./runtime-constants.js";
import { connectionDefinition, mcpSensitiveValues } from "./mcp-connection-config.js";
import { RuntimeSubagents } from "./runtime-subagents.js";
import { expectCacheChange } from "./session-request-policy.js";
import { getSessionCacheSettings, setSessionCacheSettings } from "./session-cache-settings.js";
import {
  ActiveSession,
  RuntimeBridgeState,
  mergeWorkspaceMemoryStatus,
  runtimeBridgeState,
} from "./runtime-state.js";
import {
  errorMessage,
  isRecord,
  safeRealPath,
  stringValue,
} from "./runtime-utils.js";
import {
  redactSensitiveText,
  redactSensitiveValue,
} from "./session-values.js";

export abstract class RuntimeInspectionMcp extends RuntimeSubagents {
  private sessionNamingSettingsPath(): string {
    return join(this.agentDir, "session-naming.json");
  }

  private normalizeSessionNamingConfiguration(value: unknown): SessionNamingConfiguration {
    const record = value && typeof value === "object" && !Array.isArray(value)
      ? value as Record<string, unknown>
      : {};
    return { model: typeof record.model === "string" ? record.model.trim().slice(0, 200) : "" };
  }

  /** 会话自动命名用哪个模型；空表示跟随会话当前模型。 */
  protected readSessionNamingConfiguration(): SessionNamingConfiguration {
    const path = this.sessionNamingSettingsPath();
    if (!existsSync(path)) return this.normalizeSessionNamingConfiguration(undefined);
    try {
      return this.normalizeSessionNamingConfiguration(JSON.parse(readFileSync(path, "utf8")));
    } catch {
      return this.normalizeSessionNamingConfiguration(undefined);
    }
  }

  async getSessionNamingConfiguration(): Promise<SessionNamingConfiguration> {
    return this.readSessionNamingConfiguration();
  }

  async saveSessionNamingConfiguration(input: SessionNamingConfigurationInput): Promise<SessionNamingConfiguration> {
    if (!input || typeof input !== "object" || typeof input.model !== "string") {
      throw new Error("会话命名配置无效。");
    }
    const configuration = this.normalizeSessionNamingConfiguration(input);
    const path = this.sessionNamingSettingsPath();
    mkdirSync(dirname(path), { recursive: true });
    const temporaryPath = `${path}.${process.pid}.tmp`;
    writeFileSync(temporaryPath, `${JSON.stringify(configuration, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    renameSync(temporaryPath, path);
    return configuration;
  }

  protected runtimeBridgeRpc(
    method: "get" | "set-agent-mode" | "set-system-prompt" | "set-skill-enabled",
    params: Record<string, unknown> = {},
  ): Promise<RuntimeBridgeState> {
    const active = this.requireActive();
    const requestId = `coilcoil-runtime-${method}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const replyChannel = `${RUNTIME_BRIDGE_REPLY_PREFIX}${requestId}`;
    return new Promise((resolvePromise, rejectPromise) => {
      let settled = false;
      const finish = (callback: () => void): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        unsubscribe();
        callback();
      };
      const unsubscribe = active.eventBus.on(replyChannel, (raw) => {
        if (!isRecord(raw)) return;
        if (raw.ok === true) {
          const state = runtimeBridgeState(raw.state);
          if (!state) {
            finish(() => rejectPromise(new Error("运行时桥接返回了无效状态。")));
            return;
          }
          finish(() => resolvePromise(state));
          return;
        }
        finish(() => rejectPromise(new Error(stringValue(raw.error) || "运行时桥接请求失败。")));
      });
      const timer = setTimeout(() => finish(() => rejectPromise(new Error("运行时桥接请求超时。"))), 8_000);
      active.eventBus.emit(RUNTIME_BRIDGE_COMMAND_EVENT, {
        version: 1,
        requestId,
        method,
        ...params,
      });
    });
  }

  protected refreshRuntimeInspectionSources(active: ActiveSession): Promise<void> {
    if (this.runtimeInspectionRefresh) return this.runtimeInspectionRefresh;
    const previousBridge = active.bridgeState;
    const refresh = Promise.allSettled([
      this.getSkillConfiguration(active.cwd),
      this.getMcpStatus(),
      this.runtimeBridgeRpc("get"),
    ]).then(([skills, mcp, bridge]) => {
      if (this.active !== active) return;
      if (skills.status === "fulfilled") active.skillConfiguration = skills.value;
      if (mcp.status === "fulfilled") active.mcpStatus = mcp.value;
      // A synchronous bridge event may already have committed a newer policy
      // while the skills / MCP lookups were in flight.
      if (bridge.status === "fulfilled" && active.bridgeState === previousBridge) active.bridgeState = bridge.value;
      this.publishRuntimeInspection(active);
    }).finally(() => {
      if (this.runtimeInspectionRefresh === refresh) this.runtimeInspectionRefresh = undefined;
    });
    this.runtimeInspectionRefresh = refresh;
    return refresh;
  }

  async getRuntimeInspection(): Promise<RuntimeInspectionSnapshot> {
    const active = this.requireActive();
    void this.refreshRuntimeInspectionSources(active);
    return this.runtimeInspection(active);
  }

  async getSessionCacheSettings() {
    return getSessionCacheSettings(this.requireActive().session);
  }

  async setSessionCacheSettings(patch: SessionCacheSettingsPatch): Promise<RuntimeInspectionSnapshot> {
    const active = this.requireActive();
    setSessionCacheSettings(active.session, patch);
    await active.session.settingsManager.flush();
    const inspection = this.runtimeInspection(active);
    if (this.active === active) this.emitEvent({ type: "runtime_inspection_updated", inspection });
    return inspection;
  }

  async setSessionSystemPrompt(prompt?: string): Promise<RuntimeInspectionSnapshot> {
    const active = this.requireActive();
    if (active.role === "chief") throw new Error("工作区总管使用固定的总管角色提示词，不能覆盖。");
    active.bridgeState = await this.runtimeBridgeRpc("set-system-prompt", { prompt });
    const inspection = this.runtimeInspection(active);
    this.emitEvent({ type: "runtime_inspection_updated", inspection });
    return inspection;
  }

  async setDraftAgentMode(agentMode: AgentMode): Promise<void> {
    const active = this.requireActive();
    active.bridgeState = await this.runtimeBridgeRpc("set-agent-mode", { agentMode });
  }

  async setSessionSkillEnabled(filePath: string, enabled: boolean): Promise<RuntimeInspectionSnapshot> {
    if (!filePath.trim()) throw new Error("缺少 Skill 路径。");
    const active = this.requireActive();
    active.bridgeState = await this.runtimeBridgeRpc("set-skill-enabled", { filePath: filePath.trim(), enabled });
    const inspection = this.runtimeInspection(active);
    this.emitEvent({ type: "runtime_inspection_updated", inspection });
    return inspection;
  }

  protected publishManualMemoryStatus(
    active: ActiveSession,
    state: ProjectMemoryRuntimeStatus["state"],
    message: string,
    error?: string,
  ): ProjectMemoryRuntimeStatus {
    const shared = projectMemoryStatusByCwd.get(safeRealPath(active.cwd));
    const previous = active.memoryStatus ?? shared;
    const now = Date.now();
    const next: ProjectMemoryRuntimeStatus = {
      ...previous,
      cwd: active.cwd,
      updatedAt: now,
      attemptId: `manual-${now}-${Math.random().toString(36).slice(2, 8)}`,
      state,
      source: "manual",
      exists: previous?.exists ?? false,
      injected: previous?.injected ?? false,
      processedSessions: previous?.processedSessions ?? [],
      startedAt: state === "running" ? now : previous?.startedAt,
      completedAt: state === "failed" ? now : undefined,
      durationMs: undefined,
      message,
      error,
    };
    active.memoryStatus = next;
    const memoryKey = safeRealPath(active.cwd);
    projectMemoryStatusByCwd.set(
      memoryKey,
      mergeWorkspaceMemoryStatus(projectMemoryStatusByCwd.get(memoryKey), next),
    );
    this.publishRuntimeInspection(active);
    this.emitEvent({
      type: "runtime_notice",
      level: state === "failed" ? "error" : "info",
      message: error || message,
    });
    return next;
  }

  async runMemoryNow(): Promise<{ accepted: true; }> {
    const active = this.requireActive();
    if (this.modelTransition) await this.modelTransition;
    if (active.session.isStreaming) {
      const message = "当前回复仍在运行，请结束后再整理项目记忆。";
      this.publishManualMemoryStatus(active, "busy", message);
      throw new Error(message);
    }
    if (this.promptStarting) throw new Error("上一条消息正在启动，请稍候。");
    const sharedMemory = projectMemoryStatusByCwd.get(safeRealPath(active.cwd));
    if (sharedMemory?.state === "running") {
      const message = "当前工作区已有记忆整理正在运行。";
      this.publishManualMemoryStatus(active, "busy", message);
      throw new Error(message);
    }
    const memorySettings = this.readMemorySettings();
    if (!active.session.model && !(memorySettings.workerProvider && memorySettings.workerModelId)) {
      const message = "当前没有可用于记忆整理的模型。";
      this.publishManualMemoryStatus(active, "failed", message, message);
      throw new Error(message);
    }
    this.publishManualMemoryStatus(active, "running", "正在启动当前 Workspace 的做梦 Agent…");
    this.promptStarting = true;
    try {
      await active.session.prompt("/memory", {
        preflightResult: () => { this.promptStarting = false; },
      });
    } catch (error) {
      this.promptStarting = false;
      const message = errorMessage(error);
      this.publishManualMemoryStatus(active, "failed", "项目记忆整理启动失败", message);
      throw error;
    }
    return { accepted: true };
  }

  async removeOriginalSessionItem(_entryId: string): Promise<never> {
    throw new Error(ORIGINAL_SESSION_MUTATION_UNSUPPORTED);
  }

  protected abstract readMcpConfiguration(cwd: string | undefined, settings: boolean): Promise<McpConfigurationSnapshot>;

  /**
   * What was last reported as wrong, so a steady failure is logged once.
   *
   * Status is refreshed on every inspection, and a server that cannot connect
   * stays that way — logging each refresh would bury everything else.
   */
  private lastMcpTrouble?: string;

  /**
   * Record MCP trouble where the user can retrieve it.
   *
   * A server that will not connect shows in the panel as a status word and
   * nothing more, and the reason — a refused connection, a missing native
   * credential store, a rejected token — never left the process. That is
   * answerable only on the machine it happens on, which may not be this one.
   *
   * Server names and statuses only. The diagnostic has already been through
   * `redactSensitiveText`, and the URL never comes near this: these servers
   * routinely carry their credential inside the address.
   */
  protected recordMcpTrouble(servers: McpServerRuntimeStatus[], diagnostic?: string): void {
    const failing = servers
      .filter((server) => !server.disabled && server.status !== "connected")
      .map((server) => `${server.name}:${server.status}`);
    const signature = `${failing.join(",")}|${diagnostic ?? ""}`;
    if (signature === this.lastMcpTrouble) return;
    this.lastMcpTrouble = signature;
    if (!failing.length && !diagnostic) return;
    this.log.warn("mcp", "mcp_not_connected", {
      failing,
      diagnostic,
      connected: servers.filter((server) => server.status === "connected").map((server) => server.name),
    });
  }

  // The extension is installed before active exists. Give its first discovery
  // the workspace and browser scope of the session being installed.
  private mcpWorkspace?: string;
  private mcpBrowserScope?: string;

  protected mcpManager(cwd?: string, browserScopeId?: string): McpManager {
    const workspace = cwd ? this.mcpCwd(cwd) : undefined;
    if (workspace && this.mcpWorkspace && workspace !== this.mcpWorkspace) {
      // A sessionless settings panel owns one workspace at a time. Never keep
      // dormant clients for every project the user has browsed.
      void this.mcpManagerInstance?.close().catch(() => undefined);
      this.mcpManagerInstance = undefined;
    }
    if (workspace) this.mcpWorkspace = workspace;
    if (browserScopeId) this.mcpBrowserScope = browserScopeId;
    const currentWorkspace = () => this.active?.cwd ?? this.mcpWorkspace;
    return this.mcpManagerInstance ??= this.createMcpManager(async () => {
      const configured = (await this.readMcpConfiguration(currentWorkspace(), false)).servers;
      return this.withBrowser(configured);
    }, currentWorkspace);
  }

  private withBrowser(configured: McpServerConfiguration[]): McpServerConfiguration[] {
    const browser = bundledBrowserServerConfiguration(process.env, this.active?.session.sessionId ?? this.mcpBrowserScope);
    return browser ? [...withoutRivalBrowserConfigurations(configured), browser] : configured;
  }

  private createMcpManager(loadServers: () => Promise<McpServerConfiguration[]>, workspace = () => this.active?.cwd): McpManager {
    return new McpManager({
      loadServers,
      workspace,
      store: new McpCredentialStore(defaultCredentialFile(this.agentDir)),
      diagnosticContext: () => ({ sessionId: this.active?.session.sessionId, sessionPath: this.active?.session.sessionFile, cwd: this.active?.cwd }),
      diagnostic: (level, event, data, error) => {
        this.log.log(level, event.startsWith("mcp_") ? "mcp" : "mcp-auth", event, data,
          { sessionPath: typeof data?.sessionPath === "string" ? data.sessionPath : undefined,
            ...(error === undefined ? {} : { error }) });
      },
      // The renderer opens the authorization page itself, so that it can show
      // the dialog and the browser in the right order; the manager only has to
      // arm the loopback listener before handing the address back.
      openAuthorization: () => undefined,
    });
  }

  private mcpManagerInstance?: McpManager;
  private readonly externalMcpManagers = new Map<string, McpManager>();

  /** Reuse a live session's client; a workspace with no session needs no model to use MCP. */
  async accessMcp(request: McpToolRequest, signal?: AbortSignal): Promise<unknown> {
    signal?.throwIfAborted();
    if (!isAbsolute(request.cwd) || !existsSync(request.cwd) || !statSync(request.cwd).isDirectory()) throw new Error("cwd 必须是存在的工作目录的绝对路径。");
    const cwd = safeRealPath(request.cwd);
    let manager: McpManager;
    if (this.active && safeRealPath(this.active.cwd) === cwd) {
      manager = this.mcpManager();
    } else {
      manager = this.externalMcpManagers.get(cwd)!;
      if (!manager) {
        manager = this.createMcpManager(async () => {
          const configured = (await this.readMcpConfiguration(cwd, false)).servers;
          const browser = bundledBrowserServerConfiguration(process.env, cwd);
          return browser ? [...withoutRivalBrowserConfigurations(configured), browser] : configured;
        }, () => cwd);
        this.externalMcpManagers.set(cwd, manager);
      }
    }
    if (request.action === "list") {
      const servers = await manager.listServers();
      return { cwd, servers: servers.map((entry) => ({
        server: entry.server, status: entry.status, toolCount: entry.tools.length,
      })) };
    }
    try {
      if (request.action === "tools") {
        const result = await manager.serverTools(request.server);
        return result.failure ? { ...result, failure: redactSensitiveText(result.failure, mcpSensitiveValues((await this.readMcpConfiguration(cwd, false)).servers)) } : result;
      }
      if (request.server === "coilcoil-browser") await requireBundledBrowserAvailable(signal);
      const result = await manager.callTool(request.server, request.tool, request.args, signal, { cwd,
        ...(this.active?.cwd === cwd ? { sessionId: this.active.session.sessionId, sessionPath: this.active.session.sessionFile } : { sessionId: undefined, sessionPath: undefined }) });
      return request.server === "coilcoil-browser" ? redactSensitiveValue(result, bundledBrowserSensitiveValues()) : result;
    } catch (error) {
      throw new Error(redactSensitiveText(errorMessage(error), mcpSensitiveValues((await this.readMcpConfiguration(cwd, false)).servers)));
    }
  }

  async getMcpSettings(cwd?: string): Promise<{ configuration: McpConfigurationSnapshot; status: McpRuntimeStatus }> {
    const manager = this.mcpManager(cwd);
    let configuration: McpConfigurationSnapshot | undefined;
    const status = await manager.status(async () => {
      configuration = await this.getMcpConfiguration(cwd ?? this.active?.cwd);
      return this.withBrowser(configuration.servers.map(connectionDefinition));
    });
    if (!configuration) throw new Error("MCP 管理器已关闭。");
    this.recordMcpTrouble(status.servers);
    return { configuration, status };
  }

  async getMcpStatus(cwd?: string): Promise<McpRuntimeStatus> {
    const status = await this.mcpManager(cwd).status();
    this.recordMcpTrouble(status.servers);
    return status;
  }

  /**
   * Wrap one manager call as the panel's `McpActionResult`.
   *
   * Failures are values here, not exceptions: a refused credential and an
   * unreachable address are answers the panel shows verbatim, and the secrets
   * that routinely live in an MCP address never reach the renderer.
   */
  private async mcpAction(
    mode: string,
    server: string,
    run: (manager: McpManager, load: McpManagerOptions["loadServers"]) => Promise<McpServerRuntimeStatus>,
    describe: (status: McpServerRuntimeStatus) => string,
    cwd?: string,
  ): Promise<McpActionResult> {
    const manager = this.mcpManager(cwd);
    let servers: McpServerConfiguration[] | undefined;
    const load = async () => {
      servers = (await this.readMcpConfiguration(cwd ?? this.active?.cwd, false)).servers;
      return this.withBrowser(servers);
    };
    try {
      // Auth completion resumes a live flow; unlike connect/logout it doesn't
      // initiate a config read. Reconcile before exchanging the code.
      if (mode.startsWith("auth-")) await manager.status(load);
      const outcome = await run(manager, load);
      const status = manager.currentStatus();
      this.recordMcpTrouble(status.servers);
      if (outcome.status === "failed") {
        const failure = manager.failure(server);
        const secrets = mcpSensitiveValues(servers ?? []);
        const message = redactSensitiveText(failure ?? `MCP Server「${server}」连不上。`, secrets);
        return { text: message, details: { mode, error: "connect_failed", message, server }, status };
      }
      if (outcome.status === "needs-auth") {
        // An answer, not a fault: the panel turns this straight into the
        // authorization dialog rather than showing an error.
        const message = `${server} 需要认证。`;
        return { text: message, details: { mode, error: "auth_required", message, server }, status };
      }
      return { text: describe(outcome), details: { mode, server, status: outcome.status }, status };
    } catch (error) {
      const message = redactSensitiveText(errorMessage(error), mcpSensitiveValues(servers ?? []));
      this.log.error("mcp", "mcp_action_failed", message, { mode, server });
      return { text: message, details: { mode, error: "action_failed", message, server } };
    }
  }

  async connectMcpServer(name: string, cwd?: string): Promise<McpActionResult> {
    if (!name.trim()) throw new Error("缺少 MCP Server 名称。");
    const server = name.trim();
    return this.mcpAction(
      "connect",
      server,
      (manager, load) => manager.connect(server, load),
      (status) => status.status === "connected"
        ? `${server} 已连接${status.toolCount ? ` · ${status.toolCount} 个工具` : ""}`
        : status.status === "needs-auth"
          ? `${server} 需要认证。`
          : status.status === "disabled"
            ? `${server} 已停用。`
            : `${server} 未连接。`,
      cwd,
    );
  }

  /**
   * Open a browser authorization and report where it got to.
   *
   * The loopback listener is armed inside `startAuth`, before this returns, so
   * an approval that comes back faster than the renderer can call
   * `awaitMcpAuth` is still captured rather than dropped.
   */
  async startMcpAuth(name: string, cwd?: string): Promise<McpActionResult> {
    if (!name.trim()) throw new Error("缺少 MCP Server 名称。");
    const server = name.trim();
    const manager = this.mcpManager(cwd);
    let servers: McpServerConfiguration[] = [];
    try {
      const started = await manager.startAuth(server, async () => {
        servers = (await this.readMcpConfiguration(cwd ?? this.active?.cwd, false)).servers;
        return this.withBrowser(servers);
      });
      /* 回调端口退了一格就记一笔。退一格本身不致命，但后果是隐形的：这次注册给
         授权服务器的回调地址会被永久记住，等首选端口空出来就再也对不上——brain
         那台就是这么钉死在 7843 上的，从头到尾没有一处说过。 */
      const callback = manager.authCallbackDiagnostics();
      if (callback.fellBackFrom !== undefined) {
        this.log.warn("mcp", "auth_callback_port_fallback", {
          server,
          preferred: callback.fellBackFrom,
          actual: callback.port,
          note: "首选端口被占（多半是另一个 CoilCoil 实例），这次授权会按实际端口注册",
        });
      } else {
        this.log.info("mcp", "auth_callback_port", { server, port: callback.port });
      }
      const status = manager.currentStatus();
      this.recordMcpTrouble(status.servers);
      if (started.error) {
        const message = redactSensitiveText(started.error, mcpSensitiveValues(servers));
        return { text: message, details: { mode: "auth-start", error: "auth_start_failed", message, server }, status };
      }
      if (started.authenticated) {
        return { text: `${server} 已经完成认证。`, details: { mode: "auth-start", authenticated: true, server }, status };
      }
      return {
        text: `${server} 需要在浏览器里完成授权。`,
        details: {
          mode: "auth-start",
          server,
          authorizationUrl: started.authorizationUrl,
          awaitingCallback: started.awaitingCallback,
        },
        status,
      };
    } catch (error) {
      const message = redactSensitiveText(errorMessage(error), mcpSensitiveValues(servers));
      this.log.error("mcp", "mcp_auth_start_failed", message, { server });
      return { text: message, details: { mode: "auth-start", error: "auth_start_failed", message, server } };
    }
  }

  /** Report the redirect immediately, before token exchange and discovery. */
  async awaitMcpAuthCallback(name: string, cwd?: string): Promise<McpActionResult> {
    if (!name.trim()) throw new Error("缺少 MCP Server 名称。");
    const server = name.trim();
    const startedAt = Date.now();
    await this.mcpManager(cwd).awaitAuthCallback(server);
    this.log.info("mcp", "auth_callback_received", { server, waitedMs: Date.now() - startedAt });
    return { text: `${server} 的授权码已收到。` };
  }

  /** 换令牌、重连、列工具——浏览器那一半已经结束了。 */
  async finishMcpAuth(name: string, cwd?: string): Promise<McpActionResult> {
    if (!name.trim()) throw new Error("缺少 MCP Server 名称。");
    const server = name.trim();
    const startedAt = Date.now();
    try {
      const result = await this.mcpAction(
        "auth-finish",
        server,
        (manager) => manager.finishPendingAuth(server),
        () => `${server} 已完成认证。`,
        cwd,
      );
      if (result.details?.error) return result;
      this.log.info("mcp", "auth_finished", { server, elapsedMs: Date.now() - startedAt });
      this.emitEvent({ type: "runtime_notice", level: "success", message: `${server} 已完成认证。` });
      return result;
    } catch (error) {
      this.log.warn("mcp", "auth_finish_failed", { server, elapsedMs: Date.now() - startedAt, error: errorMessage(error) });
      this.emitEvent({
        type: "runtime_notice",
        level: "error",
        message: `${server} 认证未完成：${errorMessage(error)}`,
      });
      throw error;
    }
  }

  async awaitMcpAuth(name: string): Promise<McpActionResult> {
    if (!name.trim()) throw new Error("缺少 MCP Server 名称。");
    const server = name.trim();
    try {
      const result = await this.mcpAction(
        "auth-await",
        server,
        (manager) => manager.awaitAuth(server),
        () => `${server} 已完成认证。`,
      );
      if (result.details?.error) return result;
      this.emitEvent({ type: "runtime_notice", level: "success", message: `${server} 已完成认证。` });
      return result;
    } catch (error) {
      this.emitEvent({
        type: "runtime_notice",
        level: "error",
        message: `${server} 认证未完成：${errorMessage(error)}`,
      });
      throw error;
    }
  }

  /** Give up on a browser authorization the user walked away from. */
  async cancelMcpAuth(name: string, cwd?: string): Promise<McpActionResult> {
    if (!name.trim()) throw new Error("缺少 MCP Server 名称。");
    const server = name.trim();
    this.mcpManager(cwd).cancelAuth(server);
    return { text: `${server} 的授权已取消。`, details: { mode: "auth-cancel", server }, status: await this.getMcpStatus(cwd) };
  }

  async completeMcpAuth(name: string, input: string, cwd?: string): Promise<McpActionResult> {
    if (!name.trim()) throw new Error("缺少 MCP Server 名称。");
    if (!input.trim()) throw new Error("缺少 OAuth 回调内容。");
    const server = name.trim();
    return this.mcpAction(
      "auth-complete",
      server,
      (manager) => manager.completeAuth(server, input),
      () => `${server} 已完成认证。`,
      cwd,
    );
  }

  async logoutMcpServer(name: string, cwd?: string): Promise<McpActionResult> {
    if (!name.trim()) throw new Error("缺少 MCP Server 名称。");
    const server = name.trim();
    const result = await this.mcpAction("logout", server, (manager, load) => manager.logout(server, load), () => `${server} 的登录信息已清除。`, cwd);
    // The panel reports "signed out" off this flag rather than off the text.
    if (!result.details?.error) result.details = { ...result.details, loggedOut: true };
    return result;
  }

  /**
   * Hide a server from the Agent for this conversation only.
   *
   * Unlike the rest of the MCP surface this genuinely is session-scoped, so it
   * still needs an open session — that is the thing being changed, not an
   * implementation detail leaking into the panel.
   */
  async setSessionMcpServerEnabled(name: string, enabled: boolean): Promise<RuntimeInspectionSnapshot> {
    const normalizedName = name.trim();
    if (!normalizedName) throw new Error("缺少 MCP Server 名称。");
    const active = this.requireActive();
    // A name nobody configured used to be accepted in silence: the set grew an
    // entry that matched no server, the caller was told nothing, and the list
    // afterwards looked exactly as before. Refusing is the only honest answer.
    const known = await this.getMcpStatus();
    if (!known.servers.some((server) => server.name === normalizedName)) {
      throw new Error(`MCP Server 不存在：${normalizedName}`);
    }
    expectCacheChange(active.session, "user_tools_changed");
    this.mcpManager().setSessionEnabled(normalizedName, enabled);
    await this.reloadMcpExtensionNow();
    active.mcpStatus = await this.getMcpStatus();
    const inspection = this.runtimeInspection(active);
    this.emitEvent({ type: "runtime_inspection_updated", inspection });
    return inspection;
  }

  /** Let go of every MCP connection when the runtime goes down. */
  async closeMcp(): Promise<void> {
    const manager = this.mcpManagerInstance;
    this.mcpManagerInstance = undefined;
    const external = [...this.externalMcpManagers.values()];
    this.externalMcpManagers.clear();
    await Promise.allSettled([manager?.close(), ...external.map((entry) => entry.close())]);
  }
}
