import {
  MCP_STATELESS_PROTOCOL,
  type ImportMcpServersInput,
  type McpConfigurationSnapshot,
  type McpDiscoveryResult,
  type McpImportConfiguration,
  type McpJsonDocument,
  type McpServerConfiguration,
  validateMcpJsonText,
} from "@coilcoil/runtime-protocol";
import {
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import {
  basename,
  dirname,
  join,
  resolve,
} from "node:path";
import { createHash } from "node:crypto";
import stripJsonComments from "strip-json-comments";
import {
  type McpAdapterEffectiveConfig,
  McpAdapterConfigModule,
  loadMcpAdapterConfigModule,
  mcpImportKind,
  mcpServerDefinitions,
} from "./browser-mcp.js";
import { discoverImportableMcpServers } from "./mcp-discovery.js";
import { RuntimeInspectionMcp } from "./runtime-inspection-mcp.js";
import {
  errorMessage,
  isRecord,
  recordOfStrings,
  safeRealPath,
  stringArray,
} from "./runtime-utils.js";

/** Missing files mean first use; unreadable or invalid existing files are failures. */
function readMcpJsonFile(path: string, comments = false): unknown {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error(`无法读取 MCP 配置 ${path}：${errorMessage(error)}`, { cause: error });
  }
  try {
    return JSON.parse(comments ? stripJsonComments(text, { trailingCommas: true }) : text);
  } catch (error) {
    throw new Error(`MCP 配置 ${path} 不是有效 JSON，请修复后重试。`, { cause: error });
  }
}

function readMcpDocument(path: string): Record<string, unknown> | undefined {
  const value = readMcpJsonFile(path, true);
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw new Error(`MCP 配置 ${path} 必须是 JSON 对象。`);
  const serverKey = Object.hasOwn(value, "mcpServers") ? "mcpServers" : Object.hasOwn(value, "mcp-servers") ? "mcp-servers" : undefined;
  const servers = serverKey ? value[serverKey] : undefined;
  if (serverKey && (!isRecord(servers)
    || Object.values(servers).some((entry) => !isRecord(entry)))) {
    throw new Error(`MCP 配置 ${path} 的 mcpServers 和各服务器定义必须是对象。`);
  }
  const { "mcp-servers": _legacy, ...rest } = value;
  return servers === undefined ? rest : { ...rest, mcpServers: servers };
}

export abstract class RuntimeMcpConfig extends RuntimeInspectionMcp {
  /** The adapter tolerates broken imported files; CoilCoil-owned configuration must fail explicitly. */
  protected loadEffectiveMcpConfiguration(adapter: McpAdapterConfigModule, cwd?: string): McpAdapterEffectiveConfig {
    const path = adapter.getPiGlobalConfigPath(join(this.agentDir, "mcp.json"));
    readMcpDocument(path);
    return this.withWorkspaceMcpServers(adapter.loadMcpConfig(path, this.mcpCwd(cwd)), cwd);
  }

  protected removedMcpServersPath(): string {
    return join(this.agentDir, "mcp-removed-servers.json");
  }

  protected disabledMcpServersPath(): string {
    return join(this.agentDir, "mcp-disabled-servers.json");
  }

  /**
   * Where a workspace's own MCP configuration lives.
   *
   * Inside CoilCoil's private agent directory, never in the workspace itself: a
   * config file written into someone's repository gets committed by accident,
   * travels to other machines, and is not CoilCoil's to place there.
   */
  protected workspaceMcpConfigPath(cwd: string): string {
    // Normalised here so a workspace keeps one file however its path is spelled
    // — a symlinked temp dir and its real path must not become two workspaces.
    const resolved = safeRealPath(resolve(cwd));
    const label = basename(resolved).replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 40) || "workspace";
    const digest = createHash("sha256").update(resolved).digest("hex").slice(0, 12);
    return join(this.agentDir, "workspaces", `${label}-${digest}`, "mcp.json");
  }

  /** The servers this workspace defines or overrides, keyed by name. */
  protected workspaceMcpServers(cwd?: string): Record<string, Record<string, unknown>> {
    if (!cwd) return {};
    const path = this.workspaceMcpConfigPath(this.mcpCwd(cwd));
    const parsed = readMcpDocument(path);
    return (parsed?.mcpServers ?? {}) as Record<string, Record<string, unknown>>;
  }

  /**
   * Lay the workspace's servers over the ones every workspace shares.
   *
   * An entry that only carries `disabled` is an override of a global server;
   * anything richer is a definition this workspace owns.
   */
  protected withWorkspaceMcpServers<T extends { mcpServers: Record<string, Record<string, unknown>> }>(
    configuration: T,
    cwd?: string,
  ): T {
    const overlay = this.workspaceMcpServers(cwd);
    if (!Object.keys(overlay).length) return configuration;
    const merged = { ...configuration.mcpServers };
    for (const [name, entry] of Object.entries(overlay)) {
      const existing = merged[name];
      if (!existing && Object.keys(entry).every((key) => key === "disabled")) continue;
      merged[name] = { ...existing, ...entry };
    }
    return { ...configuration, mcpServers: merged };
  }

  /** Names this workspace defines outright, as opposed to merely overriding. */
  protected workspaceMcpDefinitions(cwd?: string): Set<string> {
    return new Set(
      Object.entries(this.workspaceMcpServers(cwd))
        .filter(([, entry]) => Object.keys(entry).some((key) => key !== "disabled"))
        .map(([name]) => name),
    );
  }

  protected writeWorkspaceMcpServer(cwd: string, name: string, definition: Record<string, unknown> | undefined): void {
    const path = this.workspaceMcpConfigPath(this.mcpCwd(cwd));
    const parsed = readMcpDocument(path) ?? {};
    const servers = isRecord(parsed.mcpServers) ? { ...parsed.mcpServers } : {};
    if (definition) servers[name] = definition;
    else delete servers[name];
    parsed.mcpServers = servers;
    mkdirSync(dirname(path), { recursive: true });
    const temporaryPath = `${path}.${process.pid}.tmp`;
    writeFileSync(temporaryPath, `${JSON.stringify(parsed, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    renameSync(temporaryPath, path);
  }

  protected readNamedMcpServerSet(path: string): Set<string> {
    const parsed = readMcpJsonFile(path);
    if (parsed === undefined) return new Set();
    const list = isRecord(parsed) ? parsed.servers : parsed;
    if (!Array.isArray(list) || list.some((name) => typeof name !== "string" || !name.trim())) {
      throw new Error(`MCP 配置 ${path} 必须包含由非空服务器名称组成的 servers 数组。`);
    }
    return new Set((list as string[]).map((name) => name.trim()));
  }

  protected writeNamedMcpServerSet(path: string, names: Set<string>): void {
    mkdirSync(this.agentDir, { recursive: true });
    const servers = [...names].sort((left, right) => left.localeCompare(right));
    const temporaryPath = `${path}.${process.pid}.tmp`;
    writeFileSync(temporaryPath, `${JSON.stringify({ servers }, null, 2)}\n`, "utf8");
    renameSync(temporaryPath, path);
  }

  protected readRemovedMcpServers(): Set<string> {
    return this.readNamedMcpServerSet(this.removedMcpServersPath());
  }

  protected writeRemovedMcpServers(names: Set<string>): void {
    this.writeNamedMcpServerSet(this.removedMcpServersPath(), names);
  }

  protected readDisabledMcpServers(): Set<string> {
    return this.readNamedMcpServerSet(this.disabledMcpServersPath());
  }

  protected writeDisabledMcpServers(names: Set<string>): void {
    this.writeNamedMcpServerSet(this.disabledMcpServersPath(), names);
  }

  protected markMcpServerRemovedLocally(name: string): void {
    const removed = this.readRemovedMcpServers();
    removed.add(name);
    this.writeRemovedMcpServers(removed);
    // Deletion and disablement are different product states. A deleted import
    // stays in this private exclusion set, but must not linger in the user-
    // visible disabled set or in Pi's effective configuration.
    this.setMcpServerOptOut(name, false);
  }

  protected clearMcpServerRemovedLocally(name: string): void {
    const removed = this.readRemovedMcpServers();
    if (!removed.delete(name)) return;
    this.writeRemovedMcpServers(removed);
  }

  protected setMcpServerOptOut(name: string, disabled: boolean): void {
    const optOut = this.readDisabledMcpServers();
    if (disabled) optOut.add(name);
    else optOut.delete(name);
    this.writeDisabledMcpServers(optOut);
  }

  private removeBareMcpServerTombstones(configPath: string, names: Iterable<string>): boolean {
    const parsed = readMcpDocument(configPath);
    if (!isRecord(parsed?.mcpServers)) return false;
    let changed = false;
    for (const name of names) {
      const entry = parsed.mcpServers[name];
      if (!isRecord(entry) || entry.disabled !== true || Object.keys(entry).some((key) => key !== "disabled")) continue;
      delete parsed.mcpServers[name];
      changed = true;
    }
    if (!changed) return false;
    const temporaryPath = `${configPath}.${process.pid}.tmp`;
    writeFileSync(temporaryPath, `${JSON.stringify(parsed, null, 2)}\n`, "utf8");
    renameSync(temporaryPath, configPath);
    return true;
  }

  protected cleanRemovedMcpServerState(adapter: McpAdapterConfigModule, cwd?: string) {
    const removed = this.readRemovedMcpServers();
    const disabled = this.readDisabledMcpServers();
    let changed = false;
    if (!removed.size) return { removed, disabled, changed };
    for (const name of removed) if (disabled.delete(name)) changed = true;
    if (changed) this.writeDisabledMcpServers(disabled);

    const globalConfigPath = adapter.getPiGlobalConfigPath(join(this.agentDir, "mcp.json"));
    // Only CoilCoil's own files are swept here. A marker left in a workspace is
    // harmless for a removed server — it stays hidden either way — and sweeping
    // it would mean writing into someone's repository on every refresh.
    const workspaceConfigPath = cwd ? this.workspaceMcpConfigPath(cwd) : undefined;
    if (this.removeBareMcpServerTombstones(globalConfigPath, removed)) changed = true;
    if (workspaceConfigPath && this.removeBareMcpServerTombstones(workspaceConfigPath, removed)) changed = true;
    return { removed, disabled, changed };
  }

  /**
   * Clear a stale `{ "disabled": true }` marker an older build wrote into the
   * workspace itself.
   *
   * CoilCoil no longer writes there, but a marker left behind still outranks
   * every other layer, so re-enabling a server would silently do nothing.
   * Only a bare marker is touched — never a definition the repository owns.
   */
  protected clearProjectDisabledTombstone(adapter: McpAdapterConfigModule, cwd: string | undefined, name: string): boolean {
    if (!cwd) return false;
    return this.removeBareMcpServerTombstones(adapter.getProjectPiConfigPath(this.mcpCwd(cwd)), [name]);
  }

  getMcpConfiguration(cwd?: string): Promise<McpConfigurationSnapshot> {
    return this.readMcpConfiguration(cwd, true);
  }

  /** Runtime connections need effective definitions, not a scan of other apps' import sources. */
  protected async readMcpConfiguration(cwd: string | undefined, settings: boolean): Promise<McpConfigurationSnapshot> {
    const adapter = await loadMcpAdapterConfigModule();
    const configPath = adapter.getPiGlobalConfigPath(join(this.agentDir, "mcp.json"));
    const resolvedCwd = this.mcpCwd(cwd);
    const { removed, disabled: optedOut, changed } = this.cleanRemovedMcpServerState(adapter, resolvedCwd);
    if (changed) this.reloadMcpExtension();
    const projectConfigPath = cwd ? this.workspaceMcpConfigPath(resolvedCwd) : undefined;
    const config = this.loadEffectiveMcpConfiguration(adapter, cwd);
    const discovery = settings ? adapter.getMcpDiscoverySummary(configPath, resolvedCwd) : undefined;
    const provenance = settings ? adapter.getServerProvenance(configPath, resolvedCwd) : undefined;
    // Pi's provenance only covers the files Pi itself knows about, so a server
    // that lives in CoilCoil's own per-workspace mcp.json came back with no
    // source at all — the UI could not say which file it belonged to.
    const workspaceDefinitions = settings ? this.workspaceMcpDefinitions(cwd) : undefined;
    const projectDefinitions = settings ? mcpServerDefinitions(adapter.getProjectPiConfigPath(resolvedCwd)) : undefined;
    const enabledImports = new Set(config.imports ?? []);
    return {
      configPath,
      projectConfigPath,
      imports: discovery?.imports.map((entry) => ({ ...entry, enabled: enabledImports.has(entry.kind) })) ?? [],
      servers: Object.entries(config.mcpServers).filter(([name]) => !removed.has(name)).map(([name, raw]) => {
        const workspaceOwned = workspaceDefinitions?.has(name) && projectConfigPath !== undefined;
        const source = workspaceOwned
          ? { path: projectConfigPath, kind: "project" as const, importKind: undefined }
          : provenance?.get(name);
        return {
          name,
          // A project file may contain only { disabled: true } for a global or
          // imported server. That override changes enablement, not ownership.
          scope: workspaceOwned || projectDefinitions?.has(name) ? "project" : "global",
          transport: typeof raw.url === "string" ? "http" : "stdio",
          protocol: raw.protocol === MCP_STATELESS_PROTOCOL ? raw.protocol : undefined,
          command: typeof raw.command === "string" ? raw.command : undefined,
          args: stringArray(raw.args),
          env: recordOfStrings(raw.env),
          cwd: typeof raw.cwd === "string" ? raw.cwd : undefined,
          url: typeof raw.url === "string" ? raw.url : undefined,
          headers: recordOfStrings(raw.headers),
          auth: raw.auth === "oauth" || raw.auth === "bearer" || raw.auth === false ? raw.auth : undefined,
          bearerTokenEnv: typeof raw.bearerTokenEnv === "string" ? raw.bearerTokenEnv : undefined,
          lifecycle: raw.lifecycle === "keep-alive" || raw.lifecycle === "eager" ? raw.lifecycle : "lazy",
          idleTimeout: typeof raw.idleTimeout === "number" ? raw.idleTimeout : undefined,
          requestTimeoutMs: typeof raw.requestTimeoutMs === "number" ? raw.requestTimeoutMs : undefined,
          exposeResources: raw.exposeResources !== false,
          directTools: raw.directTools === true ? true : stringArray(raw.directTools),
          excludeTools: stringArray(raw.excludeTools),
          debug: raw.debug === true,
          disabled: raw.disabled === true || optedOut.has(name),
          source: source?.path,
          sourceKind: source?.kind,
          importKind: mcpImportKind(source?.importKind),
        } satisfies McpServerConfiguration;
      }).sort((left, right) => left.name.localeCompare(right.name)),
    };
  }

  protected async mcpJsonPath(): Promise<string> {
    const adapter = await loadMcpAdapterConfigModule();
    return adapter.getPiGlobalConfigPath(join(this.agentDir, "mcp.json"));
  }

  async getMcpJson(): Promise<McpJsonDocument> {
    const path = await this.mcpJsonPath();
    try {
      // The editor must still be able to open malformed JSON for manual repair.
      return { path, content: readFileSync(path, "utf8") };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { path, content: `${JSON.stringify({ mcpServers: {} }, null, 2)}\n` };
      throw new Error(`无法读取 MCP 配置 ${path}：${errorMessage(error)}`, { cause: error });
    }
  }

  async saveMcpJson(content: string, cwd?: string): Promise<McpConfigurationSnapshot> {
    const validated = validateMcpJsonText(content);
    if (!validated.ok) throw new Error(validated.error);
    const path = await this.mcpJsonPath();
    mkdirSync(dirname(path), { recursive: true });
    const normalized = `${JSON.stringify(validated.value, null, 2)}\n`;
    const temporaryPath = `${path}.${process.pid}.tmp`;
    writeFileSync(temporaryPath, normalized, { encoding: "utf8", mode: 0o600 });
    renameSync(temporaryPath, path);
    const removed = this.readRemovedMcpServers();
    let removedChanged = false;
    for (const name of mcpServerDefinitions(path)) if (removed.delete(name)) removedChanged = true;
    if (removedChanged) this.writeRemovedMcpServers(removed);
    await this.reloadMcpExtensionNow();
    return this.getMcpConfiguration(cwd);
  }

  async saveMcpServer(server: McpServerConfiguration, previousName?: string, cwd?: string): Promise<McpConfigurationSnapshot> {
    const name = server.name.trim();
    if (!name || !/^[A-Za-z0-9._-]+$/.test(name)) throw new Error("MCP 名称只能包含字母、数字、点、下划线和连字符。");
    if (server.transport === "stdio" && !server.command?.trim()) throw new Error("stdio MCP 需要填写启动命令。");
    if (server.transport === "http" && !server.url?.trim()) throw new Error("HTTP MCP 需要填写服务器地址。");
    if (server.scope === "project" && !cwd) throw new Error("项目级 MCP 需要当前工作区。");
    if (server.idleTimeout !== undefined && (!Number.isFinite(server.idleTimeout) || server.idleTimeout < 0)) throw new Error("空闲超时必须是大于等于 0 的分钟数。");
    if (server.requestTimeoutMs !== undefined && (!Number.isFinite(server.requestTimeoutMs) || server.requestTimeoutMs < 0)) throw new Error("请求超时必须是大于等于 0 的毫秒数。");
    const adapter = await loadMcpAdapterConfigModule();
    const globalConfigPath = adapter.getPiGlobalConfigPath(join(this.agentDir, "mcp.json"));
    const resolvedCwd = this.mcpCwd(cwd);
    const projectScoped = server.scope === "project";
    const configPath = projectScoped ? this.workspaceMcpConfigPath(resolvedCwd) : globalConfigPath;
    readMcpDocument(configPath);
    if (previousName) {
      const previous = (await this.getMcpConfiguration(cwd)).servers.find((item) => item.name === previousName);
      const previouslyProjectScoped = previous?.scope === "project";
      const previousPath = previouslyProjectScoped ? this.workspaceMcpConfigPath(resolvedCwd) : globalConfigPath;
      if (previousName !== name || previousPath !== configPath) {
        if (previouslyProjectScoped) this.writeWorkspaceMcpServer(resolvedCwd, previousName, undefined);
        else this.removeMcpServerFromFile(previousPath, previousName);
      }
    }
    const definition: Record<string, unknown> = server.transport === "http"
      ? { url: server.url?.trim(), ...(Object.keys(server.headers).length ? { headers: server.headers } : {}), ...(server.auth !== undefined ? { auth: server.auth } : {}) }
      : { command: server.command?.trim(), ...(server.args.length ? { args: server.args } : {}), ...(Object.keys(server.env).length ? { env: server.env } : {}), ...(server.cwd?.trim() ? { cwd: server.cwd.trim() } : {}) };
    definition.lifecycle = server.lifecycle;
    if (server.protocol === MCP_STATELESS_PROTOCOL) definition.protocol = server.protocol;
    if (server.bearerTokenEnv?.trim()) definition.bearerTokenEnv = server.bearerTokenEnv.trim();
    if (server.idleTimeout !== undefined) definition.idleTimeout = server.idleTimeout;
    if (server.requestTimeoutMs !== undefined) definition.requestTimeoutMs = server.requestTimeoutMs;
    if (!server.exposeResources) definition.exposeResources = false;
    if (server.directTools === true || (Array.isArray(server.directTools) && server.directTools.length)) definition.directTools = server.directTools;
    if (server.excludeTools.length) definition.excludeTools = server.excludeTools;
    if (server.debug) definition.debug = true;
    if (server.disabled) definition.disabled = true;
    if (projectScoped) this.writeWorkspaceMcpServer(resolvedCwd, name, definition);
    else adapter.writeSharedServerEntry(configPath, name, definition);
    this.clearMcpServerRemovedLocally(name);
    if (previousName && previousName !== name) {
      this.clearMcpServerRemovedLocally(previousName);
      this.setMcpServerOptOut(previousName, true);
    }
    // Saving keeps the current state: a server is available unless explicitly 停用.
    this.setMcpServerOptOut(name, server.disabled === true);
    if (server.disabled !== true) this.clearProjectDisabledTombstone(adapter, cwd, name);
    await this.reloadMcpExtensionNow();
    return this.getMcpConfiguration(cwd);
  }

  protected removeMcpServerFromFile(configPath: string, name: string): boolean {
    const parsed = readMcpDocument(configPath);
    if (!parsed) return false;
    const servers = parsed.mcpServers;
    if (!servers || typeof servers !== "object" || Array.isArray(servers) || !(name in servers)) return false;
    delete (servers as Record<string, unknown>)[name];
    const temporaryPath = `${configPath}.${process.pid}.tmp`;
    writeFileSync(temporaryPath, `${JSON.stringify(parsed, null, 2)}\n`, "utf8");
    renameSync(temporaryPath, configPath);
    return true;
  }

  async removeMcpServer(name: string, scope: "global" | "project" = "global", cwd?: string): Promise<McpConfigurationSnapshot> {
    const normalizedName = name.trim();
    if (!normalizedName) throw new Error("缺少 MCP Server 名称。");
    const adapter = await loadMcpAdapterConfigModule();
    const globalConfigPath = adapter.getPiGlobalConfigPath(join(this.agentDir, "mcp.json"));
    const resolvedCwd = cwd ? this.mcpCwd(cwd) : undefined;
    if (scope === "project" && !resolvedCwd) throw new Error("项目级 MCP 需要当前工作区。");
    const projectConfigPath = resolvedCwd ? this.workspaceMcpConfigPath(resolvedCwd) : undefined;
    const before = await this.getMcpConfiguration(cwd);
    if (!before.servers.some((server) => server.name === normalizedName)) {
      throw new Error(`MCP Server 不存在：${normalizedName}`);
    }

    const tryRemove = (configPath?: string): void => {
      if (!configPath) return;
      this.removeMcpServerFromFile(configPath, normalizedName);
    };

    // Only mutate CoilCoil-owned files. Never delete Cursor/Claude/Codex imports or shared `.mcp.json`.
    tryRemove(globalConfigPath);
    tryRemove(projectConfigPath);
    const provenance = adapter.getServerProvenance(globalConfigPath, resolvedCwd ?? process.cwd());
    const source = provenance.get(normalizedName);
    if (source?.path && (source.kind === "user" || source.kind === "project") && (source.path === globalConfigPath || source.path === projectConfigPath)) {
      tryRemove(source.path);
    }

    // External/shared definitions belong to another application, so CoilCoil
    // does not mutate their source file. The private exclusion is permanent
    // from CoilCoil's perspective and is never exposed to Pi or the Settings UI.
    const stillPresent = Boolean(this.loadEffectiveMcpConfiguration(adapter, resolvedCwd ?? process.cwd()).mcpServers[normalizedName]);
    if (stillPresent) {
      this.markMcpServerRemovedLocally(normalizedName);
    } else {
      this.clearMcpServerRemovedLocally(normalizedName);
      this.setMcpServerOptOut(normalizedName, false);
    }

    await this.reloadMcpExtensionNow();
    return this.getMcpConfiguration(cwd);
  }

  async setMcpServerEnabled(name: string, enabled: boolean, cwd: string): Promise<McpConfigurationSnapshot> {
    const normalizedName = name.trim();
    if (!normalizedName) throw new Error("缺少 MCP Server 名称。");
    const adapter = await loadMcpAdapterConfigModule();
    const resolvedCwd = this.mcpCwd(cwd);
    const effective = this.loadEffectiveMcpConfiguration(adapter, cwd);
    if (!effective.mcpServers[normalizedName]) throw new Error(`MCP Server 不存在：${normalizedName}`);
    // Enablement lives in CoilCoil's own opt-out list, and the effective
    // configuration handed to the Agent is filtered by it. Nothing has to be
    // written into a workspace to make it take effect.
    this.setMcpServerOptOut(normalizedName, !enabled);
    if (enabled) this.clearProjectDisabledTombstone(adapter, cwd, normalizedName);
    await this.reloadMcpExtensionNow();
    return this.getMcpConfiguration(resolvedCwd);
  }

  /**
   * 扫一遍机器上别的工具的 MCP 配置，列出可以导入的服务器。
   *
   * 只是「看看有什么」，不改任何配置——用户在弹窗里勾完再调 importMcpServers。
   * 具体怎么问出每个来源都带哪些服务器，见 mcp-discovery.ts。
   */
  async discoverMcpServers(cwd?: string): Promise<McpDiscoveryResult> {
    const adapter = await loadMcpAdapterConfigModule();
    const existing = await this.getMcpConfiguration(cwd);
    return discoverImportableMcpServers(adapter, {
      cwd: this.mcpCwd(cwd),
      existingNames: new Set(existing.servers.map((server) => server.name)),
    });
  }

  /**
   * 把选中的那几个服务器抄进 CoilCoil 自己的全局 mcp.json。
   *
   * 抄的是定义本身，不是把来源挂上：来源那边以后新增或改动都不会再影响这里，
   * 抄过来的这一份和用户自己手写的服务器没有区别，可以改可以删。同名的跳过而不
   * 是覆盖——覆盖会把用户导入后改过的参数抹掉，而重复导入是很容易发生的操作。
   */
  async importMcpServers(input: ImportMcpServersInput): Promise<McpConfigurationSnapshot> {
    const wanted = new Set(input.servers.map((server) => `${server.origin}\u0000${server.name}`));
    if (!wanted.size) return this.getMcpConfiguration(input.cwd);
    const adapter = await loadMcpAdapterConfigModule();
    const discovery = await this.discoverMcpServers(input.cwd);
    const globalConfigPath = adapter.getPiGlobalConfigPath(join(this.agentDir, "mcp.json"));
    readMcpDocument(globalConfigPath);
    let wrote = 0;
    for (const server of discovery.servers) {
      if (!wanted.has(`${server.origin}\u0000${server.name}`) || server.alreadyPresent) continue;
      adapter.writeSharedServerEntry(globalConfigPath, server.name, server.definition);
      // 之前被删过的同名服务器留着墓碑，不清掉的话刚导入就是隐身的。
      this.clearMcpServerRemovedLocally(server.name);
      this.setMcpServerOptOut(server.name, false);
      wrote += 1;
    }
    if (wrote) await this.reloadMcpExtensionNow();
    return this.getMcpConfiguration(input.cwd);
  }

  async enableMcpImports(imports: McpImportConfiguration["kind"][], cwd?: string): Promise<McpConfigurationSnapshot> {
    const adapter = await loadMcpAdapterConfigModule();
    const path = adapter.getPiGlobalConfigPath(join(this.agentDir, "mcp.json"));
    readMcpDocument(path);
    adapter.ensureCompatibilityImports(imports, path);
    await this.reloadMcpExtensionNow();
    return this.getMcpConfiguration(cwd);
  }
}
