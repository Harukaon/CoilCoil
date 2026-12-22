import {
  DefaultPackageManager,
  type EventBusController,
  SettingsManager,
  loadSkills,
} from "@earendil-works/pi-coding-agent";
import {
  type MemoryConfigurationSnapshot,
  type MemorySettings,
  type SaveMemoryConfigurationInput,
  type SkillConfigurationSnapshot,
  type SkillDiagnostic,
  type SkillEntry,
  type SkillSource,
} from "@coilcoil/runtime-protocol";
import {
  cpSync,
  existsSync,
  mkdirSync,
  rmSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import {
  homedir,
} from "node:os";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import {
  listProjectMemoryDocuments,
  listMemoryJottings,
  readMemoryDocument,
  readMemoryTurnCount,
} from "./memory-documents.js";
import { enforceSessionRoleTools } from "./session-tools.js";
import {
  loadMcpAdapterConfigModule,
  mcpAgentConfigRegistry,
  mcpConfigurationForAgent,
  serveMcpToExtension,
  withBundledBrowserMcp,
} from "./browser-mcp.js";
import { normalizeMemorySettings } from "@coilcoil/workflow/extensions/memory-settings.js";
import { resolveProjectMemoryPaths, resolveProjectMemoryStorageRoot } from "@coilcoil/workflow/extensions/memory-storage.js";
import { WORKSPACE_MEMORY_OWNER_FILE } from "@coilcoil/workflow/extensions/memory-workspace.js";
import { RuntimeProviderAuth } from "./runtime-provider-auth.js";
import { expectCacheChange } from "./session-request-policy.js";
import { MCP_TOOLS_REFRESH_ENTRY } from "@coilcoil/workflow/extensions/mcp-session-state.js";
import {
  ActiveSession,
} from "./runtime-state.js";
import {
  errorDetail,
  errorMessage,
  recordOfStrings,
  safeRealPath,
} from "./runtime-utils.js";
import {
  deleteInvalidManagedSkill,
  validateSkillImport,
} from "./skill-import-validation.js";
import {
  removeSkillOverride,
  rewriteSkillOverridePaths,
  skillIsRemoved,
  skillOverridePattern,
  skillPatternBaseDir,
} from "./skill-overrides.js";

export abstract class RuntimeResourcesController extends RuntimeProviderAuth {
  private userToolReloadPending?: ActiveSession;
  private memorySettingsPath(): string {
    return join(this.agentDir, "memory-settings.json");
  }

  protected readMemorySettings(): MemorySettings {
    const path = this.memorySettingsPath();
    if (!existsSync(path)) return normalizeMemorySettings(undefined);
    try {
      return normalizeMemorySettings(JSON.parse(readFileSync(path, "utf8")));
    } catch {
      return normalizeMemorySettings(undefined);
    }
  }

  private writeMemorySettings(settings: MemorySettings): void {
    const path = this.memorySettingsPath();
    mkdirSync(dirname(path), { recursive: true });
    const temporaryPath = `${path}.${process.pid}.tmp`;
    writeFileSync(temporaryPath, `${JSON.stringify(settings, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    renameSync(temporaryPath, path);
  }

  async getMemoryConfiguration(cwd?: string): Promise<MemoryConfigurationSnapshot> {
    const settings = this.readMemorySettings();
    const storageRoot = resolveProjectMemoryStorageRoot({ ...process.env, PI_CODING_AGENT_DIR: this.agentDir });
    const globalFile = join(storageRoot, "GLOBAL.md");
    const global = readMemoryDocument("global", "全局记忆", globalFile, storageRoot, settings.globalMaxChars);
    const resolvedCwd = this.mcpCwd(cwd);
    const paths = await resolveProjectMemoryPaths(resolvedCwd, storageRoot);
    const { projectRoot, projectName, projectMemoryDir: projectDirectory } = paths;
    const project = readMemoryDocument(
      "project",
      projectName,
      paths.memoryFile,
      projectDirectory,
      settings.projectMaxChars,
      projectRoot,
      projectName,
    );
    return {
      settings,
      settingsFile: this.memorySettingsPath(),
      storageRoot,
      legacyMemoryDir: paths.legacyMemoryDir,
      migrationNotice: paths.migrationNotice,
      global,
      project,
      projects: listProjectMemoryDocuments(storageRoot, settings.projectMaxChars, project),
      turnsSinceSummary: readMemoryTurnCount(projectDirectory),
      jottings: await listMemoryJottings(paths),
    };
  }

  async saveMemoryConfiguration(input: SaveMemoryConfigurationInput, cwd?: string): Promise<MemoryConfigurationSnapshot> {
    if (!input || typeof input !== "object") throw new Error("记忆配置无效。");
    const hasProvider = typeof input.settings?.workerProvider === "string" && Boolean(input.settings.workerProvider.trim());
    const hasModel = typeof input.settings?.workerModelId === "string" && Boolean(input.settings.workerModelId.trim());
    if (hasProvider !== hasModel) throw new Error("请同时选择后台整理 Agent 的供应商和模型。");
    const settings = normalizeMemorySettings(input.settings);
    if (typeof input.globalContent !== "string") throw new Error("全局记忆内容无效。");
    if (input.projectContent !== undefined && typeof input.projectContent !== "string") {
      throw new Error("项目记忆内容无效。");
    }
    const projectEdits = input.projectContents ?? [];
    if (!Array.isArray(projectEdits) || projectEdits.some((edit) => (
      !edit || typeof edit.filePath !== "string" || typeof edit.content !== "string"
    ))) {
      throw new Error("项目记忆内容无效。");
    }
    if (settings.workerProvider && settings.workerModelId) {
      const models = await this.ready();
      if (!models.getModel(settings.workerProvider, settings.workerModelId)) throw new Error("所选后台整理模型已不可用，请重新选择。");
      if (!(await models.checkAuth(settings.workerProvider))) throw new Error("后台整理模型的供应商尚未配置凭据。");
    }
    const configuration = await this.getMemoryConfiguration(cwd);
    const documents = [...configuration.projects, ...(configuration.jottings ?? [])];
    const validatedEdits = projectEdits.map((edit) => {
      const target = documents.find((document) => document.filePath === edit.filePath);
      if (!target) throw new Error(`未知的项目记忆：${edit.filePath}`);
      return { target, content: edit.content };
    });
    const writeMemory = (path: string, content: string): void => {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      const temporaryPath = `${path}.${process.pid}.tmp`;
      writeFileSync(temporaryPath, content, { encoding: "utf8", mode: 0o600 });
      renameSync(temporaryPath, path);
    };
    writeMemory(configuration.global.filePath, input.globalContent);
    if (configuration.project && input.projectContent !== undefined) {
      writeMemory(configuration.project.filePath, input.projectContent);
    }
    // Only paths this store itself listed may be written, so an edit can never
    // reach outside the memory directory however it was addressed.
    for (const { target, content } of validatedEdits) writeMemory(target.filePath, content);
    const project = configuration.project;
    if (project && (input.projectContent !== undefined || validatedEdits.some(({ target }) => target.filePath.startsWith(`${project.directory}${sep}`)))) {
      writeMemory(join(project.directory, WORKSPACE_MEMORY_OWNER_FILE), `${JSON.stringify({
        version: 1, projectRoot: project.projectRoot, projectName: project.projectName,
      }, null, 2)}\n`);
    }
    this.writeMemorySettings(settings);
    this.reloadActiveSessionResources("记忆设置重新加载失败");
    return this.getMemoryConfiguration(cwd);
  }

  protected mcpCwd(cwd?: string): string {
    return cwd ? safeRealPath(cwd) : this.active?.cwd ?? process.cwd();
  }

  protected archivedSessionsPath(): string {
    return join(this.agentDir, "archived-sessions.json");
  }

  protected pinnedSessionsPath(): string {
    return join(this.agentDir, "pinned-sessions.json");
  }

  protected readArchivedSessions(): Record<string, string> {
    return this.readPathTimestampMap(this.archivedSessionsPath());
  }

  protected writeArchivedSessions(value: Record<string, string>): void {
    this.writePathTimestampMap(this.archivedSessionsPath(), value);
  }

  protected readPinnedSessions(): Record<string, string> {
    return this.readPathTimestampMap(this.pinnedSessionsPath());
  }

  protected writePinnedSessions(value: Record<string, string>): void {
    this.writePathTimestampMap(this.pinnedSessionsPath(), value);
  }

  protected readPathTimestampMap(path: string): Record<string, string> {
    if (!existsSync(path)) return {};
    try {
      const parsed = JSON.parse(readFileSync(path, "utf8"));
      return recordOfStrings(parsed);
    } catch {
      return {};
    }
  }

  protected writePathTimestampMap(path: string, value: Record<string, string>): void {
    mkdirSync(this.agentDir, { recursive: true });
    const temporaryPath = `${path}.${process.pid}.tmp`;
    writeFileSync(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    renameSync(temporaryPath, path);
  }

  protected reloadMcpExtension(): void {
    this.reloadActiveSessionResources("MCP 扩展重新加载失败");
  }

  /**
   * Buses already answering config requests; subscribing twice would duplicate
   * work. Created on first use because this method can run before a subclass's
   * field initializers have.
   */
  private mcpConfigServed?: WeakSet<object>;

  protected async refreshAgentMcpConfiguration(eventBus: EventBusController, cwd: string, browserScopeId: string): Promise<void> {
    const adapter = await loadMcpAdapterConfigModule();
    const resolvedCwd = this.mcpCwd(cwd);
    const { removed, disabled } = this.cleanRemovedMcpServerState(adapter, resolvedCwd);
    // The workspace's own servers live in CoilCoil's agent directory, so they are
    // merged here rather than read back out of the workspace by the adapter.
    const configuration = this.loadEffectiveMcpConfiguration(adapter, resolvedCwd);
    const hiddenNames = new Set([...removed, ...disabled]);
    const registry = mcpAgentConfigRegistry();
    registry.set(eventBus, withBundledBrowserMcp(
      mcpConfigurationForAgent(configuration, hiddenNames),
      process.env,
      // 浏览器按**会话**分：一个会话一批标签页，不同会话的页面不会互相窜。cookie 仍按
      // 工作区隔离，那是桌面端按会话所在工作区选分区做的（noteScopeWorkspace）。
      // 用会话 id 而不是运行时 id：同一个会话重新打开会换运行时，标签页不能因此丢。
      browserScopeId,
    ));
    // Pi no longer hands extensions the bus object itself, so identity lookups
    // miss. Answering over the bus is what actually reaches the adapter.
    this.mcpConfigServed ??= new WeakSet<object>();
    if (!this.mcpConfigServed.has(eventBus)) {
      this.mcpConfigServed.add(eventBus);
      serveMcpToExtension(eventBus, { configuration: () => registry.get(eventBus), manager: () => this.mcpManager(resolvedCwd, browserScopeId) });
    }
  }

  protected async reloadActiveSessionNow(active: ActiveSession, userToolChange = false): Promise<void> {
    if (this.active !== active || (active.bridgeState?.promptLocked && !userToolChange)) return;
    await this.refreshAgentMcpConfiguration(active.eventBus, active.cwd, active.session.sessionId);
    if (this.active !== active) return;
    if (!this.canReloadActiveSession(active, userToolChange)) {
      this.reloadActiveSessionResources("资源重新加载失败", userToolChange);
      return;
    }
    if (userToolChange) {
      expectCacheChange(active.session, "user_tools_changed");
      this.log?.info("cache", "user_tools_changed", {}, { sessionPath: active.session.sessionFile ?? undefined });
    }
    if (userToolChange) active.session.sessionManager.appendCustomEntry(MCP_TOOLS_REFRESH_ENTRY, { version: 1 });
    await active.session.reload();
    if (this.active !== active) return;
    enforceSessionRoleTools(active.session, active.role);
    if (this.active !== active) return;
    this.emitEvent({ type: "session_snapshot", snapshot: await this.snapshot() });
    await this.refreshRuntimeInspectionSources(active);
  }

  protected async reloadMcpExtensionNow(): Promise<void> {
    const active = this.active;
    if (!active) return;
    if (!this.canReloadActiveSession(active, true)) {
      this.reloadActiveSessionResources("MCP 扩展重新加载失败", true);
      return;
    }
    if (this.resourceReloadTimer) clearTimeout(this.resourceReloadTimer);
    this.resourceReloadTimer = undefined;
    this.userToolReloadPending = undefined;
    await this.reloadActiveSessionNow(active, true);
  }

  protected canReloadActiveSession(active: ActiveSession, userToolChange = false): boolean {
    if (active.bridgeState?.promptLocked && !userToolChange) return false;
    if (active.session.isStreaming || active.session.isCompacting || active.backgroundWait?.waiting === true) return false;
    // 重载会关掉本会话的后台进程；后台自动触发的重载不能悄悄中断还在跑的监控。
    if (!userToolChange && active.backgroundMonitors?.length) return false;
    return ![...active.subagents.values()].some((subagent) =>
      (subagent.status === "pending" || subagent.status === "running") && subagent.controlReady === true,
    );
  }

  protected reloadActiveSessionResources(errorLabel = "资源重新加载失败", userToolChange = false): void {
    const active = this.active;
    if (this.userToolReloadPending !== active) this.userToolReloadPending = undefined;
    if (!active) return;
    if (this.userToolReloadPending === active) {
      if (!userToolChange && this.resourceReloadTimer) return;
      userToolChange = true;
    }
    if (active.bridgeState?.promptLocked && !userToolChange) return;
    if (userToolChange) this.userToolReloadPending = active;
    if (this.resourceReloadTimer) clearTimeout(this.resourceReloadTimer);
    this.resourceReloadTimer = undefined;
    if (this.mcpReloadTimer) clearTimeout(this.mcpReloadTimer);
    this.mcpReloadTimer = undefined;
    const attemptReload = (): void => {
      this.resourceReloadTimer = undefined;
      if (this.active !== active) {
        if (this.userToolReloadPending === active) this.userToolReloadPending = undefined;
        return;
      }
      if (active.bridgeState?.promptLocked && !userToolChange) return;
      if (!this.canReloadActiveSession(active, userToolChange)) {
        this.resourceReloadTimer = setTimeout(attemptReload, 750);
        return;
      }
      if (this.userToolReloadPending === active) this.userToolReloadPending = undefined;
      void this.reloadActiveSessionNow(active, userToolChange)
        .catch((error) => {
          this.emitEvent({ type: "runtime_error", message: `${errorLabel}：${errorMessage(error)}`, detail: errorDetail(error) });
        });
    };
    this.resourceReloadTimer = setTimeout(attemptReload, 750);
  }

  protected skillSettingsManager(cwd?: string): SettingsManager {
    return SettingsManager.create(this.mcpCwd(cwd), this.agentDir, { projectTrusted: true });
  }

  protected classifySkillSource(
    filePath: string,
    scope: "user" | "project" | "temporary",
    origin: "package" | "top-level",
    source: string,
  ): SkillSource {
    if (origin === "package" || this.skillPaths.some((path) => filePath === path || filePath.startsWith(`${path}${sep}`))) {
      return "bundled";
    }
    if (source === "auto" && filePath.split(sep).includes(".agents")) return "agents";
    if (scope === "project") return "project";
    return "user";
  }

  protected plainSkillPathEntries(paths: string[]): string[] {
    return paths.filter((entry) => !entry.startsWith("+") && !entry.startsWith("-") && !entry.startsWith("!"));
  }

  protected expandSkillPath(path: string): string {
    const trimmed = path.trim();
    if (!trimmed) throw new Error("技能路径不能为空。");
    if (trimmed === "~") return homedir();
    if (trimmed.startsWith("~/")) return join(homedir(), trimmed.slice(2));
    return isAbsolute(trimmed) ? resolve(trimmed) : resolve(trimmed);
  }

  async getSkillConfiguration(cwd?: string): Promise<SkillConfigurationSnapshot> {
    const resolvedCwd = this.mcpCwd(cwd);
    const settingsManager = this.skillSettingsManager(resolvedCwd);
    const packageManager = new DefaultPackageManager({
      cwd: resolvedCwd,
      agentDir: this.agentDir,
      settingsManager,
    });
    const resolved = await packageManager.resolve(async () => "skip");
    const diagnostics: SkillDiagnostic[] = [];
    const skills: SkillEntry[] = [];
    // Hidden, not forgotten: see `removedSkills` in the protocol.
    const removedSkills: SkillEntry[] = [];
    const seen = new Set<string>();
    const skillPaths = settingsManager.getSkillPaths();
    const projectSkillPaths = [...(settingsManager.getProjectSettings().skills ?? [])];

    for (const entry of resolved.skills) {
      const loaded = loadSkills({
        cwd: resolvedCwd,
        agentDir: this.agentDir,
        skillPaths: [entry.path],
        includeDefaults: false,
      });
      for (const diagnostic of loaded.diagnostics) {
        diagnostics.push({ type: diagnostic.type, message: diagnostic.message, path: diagnostic.path });
      }
      for (const skill of loaded.skills) {
        if (seen.has(skill.filePath)) continue;
        seen.add(skill.filePath);
        const scope = entry.metadata.scope === "project" ? "project" : "user";
        const configuredSkill: SkillEntry = {
          name: skill.name,
          description: skill.description,
          filePath: skill.filePath,
          baseDir: skill.baseDir,
          source: this.classifySkillSource(skill.filePath, entry.metadata.scope, entry.metadata.origin, entry.metadata.source),
          enabled: entry.enabled,
          disableModelInvocation: skill.disableModelInvocation,
          scope,
        };
        if (skillIsRemoved(configuredSkill, resolvedCwd, this.agentDir, skillPaths, projectSkillPaths)) {
          removedSkills.push(configuredSkill);
        } else {
          skills.push(configuredSkill);
        }
      }
    }

    if (this.skillPaths.length > 0) {
      const bundled = loadSkills({
        cwd: resolvedCwd,
        agentDir: this.agentDir,
        skillPaths: this.skillPaths,
        includeDefaults: false,
      });
      for (const diagnostic of bundled.diagnostics) {
        diagnostics.push({ type: diagnostic.type, message: diagnostic.message, path: diagnostic.path });
      }
      for (const skill of bundled.skills) {
        if (seen.has(skill.filePath)) continue;
        seen.add(skill.filePath);
        skills.push({
          name: skill.name,
          description: skill.description,
          filePath: skill.filePath,
          baseDir: skill.baseDir,
          source: "bundled",
          enabled: true,
          disableModelInvocation: skill.disableModelInvocation,
          scope: "user",
        });
      }
    }

    const byName = (left: SkillEntry, right: SkillEntry): number => (
      left.name.localeCompare(right.name) || left.filePath.localeCompare(right.filePath)
    );
    skills.sort(byName);
    removedSkills.sort(byName);
    return {
      agentDir: this.agentDir,
      userSkillsDir: join(this.agentDir, "skills"),
      projectSkillsDir: join(resolvedCwd, ".pi", "skills"),
      agentsSkillsDir: join(homedir(), ".agents", "skills"),
      skillPaths,
      projectSkillPaths,
      customSkillPaths: this.plainSkillPathEntries(skillPaths).map((path) => this.expandSkillPath(path)),
      enableSkillCommands: settingsManager.getEnableSkillCommands(),
      skills,
      removedSkills,
      diagnostics,
    };
  }

  /**
   * Find one skill by path, hidden ones included.
   *
   * A removed skill keeps its files and its settings entry; only the list it
   * appears in changes. Looking only at `skills` is what turned 「移除」 into a
   * one-way door: the entry was still on disk but no longer addressable, so
   * delete, enable and reinstall all answered 「未找到技能」.
   */
  protected findSkillEntry(
    snapshot: SkillConfigurationSnapshot,
    filePath: string,
  ): { skill: SkillEntry; removed: boolean } | undefined {
    const visible = snapshot.skills.find((entry) => entry.filePath === filePath);
    if (visible) return { skill: visible, removed: false };
    const hidden = (snapshot.removedSkills ?? []).find((entry) => entry.filePath === filePath);
    return hidden ? { skill: hidden, removed: true } : undefined;
  }

  /**
   * Settings writes are queued, so the file is still the old one when the call
   * returns. Re-reading without waiting is how every write answered with the
   * state from before it — 「停用」 came back saying 「启用中」.
   */
  private async skillSnapshotAfterWrite(
    settingsManager: SettingsManager,
    resolvedCwd: string,
  ): Promise<SkillConfigurationSnapshot> {
    await settingsManager.flush();
    this.reloadActiveSessionResources("Skills 重新加载失败");
    const next = await this.getSkillConfiguration(resolvedCwd);
    this.updateActiveSkillConfiguration(resolvedCwd, next);
    return next;
  }

  async setSkillEnabled(filePath: string, enabled: boolean, cwd?: string): Promise<SkillConfigurationSnapshot> {
    const resolvedCwd = this.mcpCwd(cwd);
    const snapshot = await this.getSkillConfiguration(resolvedCwd);
    const found = this.findSkillEntry(snapshot, filePath);
    if (!found) throw new Error(`未找到技能：${filePath}`);
    const { skill, removed } = found;
    if (skill.source === "bundled") throw new Error("内置技能不能在此开关。");
    // Enabling a hidden skill is the way back from 移除; disabling one would
    // quietly un-hide it, which is not what anybody asked for.
    if (removed && !enabled) {
      throw new Error(`技能已处于移除状态：${filePath}。先用 enable 恢复，再停用。`);
    }

    const settingsManager = this.skillSettingsManager(resolvedCwd);
    const pattern = skillOverridePattern(skill.filePath, skillPatternBaseDir(skill, resolvedCwd, this.agentDir));

    if (skill.scope === "project") {
      const current = [...(settingsManager.getProjectSettings().skills ?? [])];
      settingsManager.setProjectSkillPaths(rewriteSkillOverridePaths(current, pattern, enabled));
    } else {
      settingsManager.setSkillPaths(rewriteSkillOverridePaths(settingsManager.getSkillPaths(), pattern, enabled));
    }
    return this.skillSnapshotAfterWrite(settingsManager, resolvedCwd);
  }

  async removeSkill(filePath: string, cwd?: string): Promise<SkillConfigurationSnapshot> {
    const resolvedCwd = this.mcpCwd(cwd);
    const snapshot = await this.getSkillConfiguration(resolvedCwd);
    const found = this.findSkillEntry(snapshot, filePath);
    if (!found) throw new Error(`未找到技能：${filePath}`);
    const { skill, removed } = found;
    if (skill.source === "bundled") throw new Error("内置技能不能从 Spark Agent 移除。");
    // Already hidden: asking again is not an error, it is the same state.
    if (removed) return snapshot;

    const settingsManager = this.skillSettingsManager(resolvedCwd);
    const pattern = skillOverridePattern(skill.filePath, skillPatternBaseDir(skill, resolvedCwd, this.agentDir));
    if (skill.scope === "project") {
      const current = [...(settingsManager.getProjectSettings().skills ?? [])];
      settingsManager.setProjectSkillPaths(removeSkillOverride(current, pattern));
    } else {
      settingsManager.setSkillPaths(removeSkillOverride(settingsManager.getSkillPaths(), pattern));
    }
    return this.skillSnapshotAfterWrite(settingsManager, resolvedCwd);
  }

  async deleteSkill(filePath: string, cwd?: string): Promise<SkillConfigurationSnapshot> {
    const resolvedCwd = this.mcpCwd(cwd);
    const snapshot = await this.getSkillConfiguration(resolvedCwd);
    const skill = this.findSkillEntry(snapshot, filePath)?.skill;
    if (!skill) {
      if (!deleteInvalidManagedSkill(snapshot, filePath)) throw new Error(`未找到技能：${filePath}`);
      return this.skillSnapshotAfterWrite(this.skillSettingsManager(resolvedCwd), resolvedCwd);
    }
    if (skill.source === "bundled") throw new Error("内置技能不能删除。");
    if (skill.source !== "user" || skill.scope !== "user") {
      throw new Error("只能删除 Spark Agent 自维护目录中的技能。");
    }

    const managedRoot = safeRealPath(join(this.agentDir, "skills"));
    const skillRoot = safeRealPath(skill.baseDir);
    const relativeSkillRoot = relative(managedRoot, skillRoot);
    if (!relativeSkillRoot || relativeSkillRoot === ".." || relativeSkillRoot.startsWith(`..${sep}`) || isAbsolute(relativeSkillRoot)) {
      throw new Error("只能删除 Spark Agent 自维护目录中的技能。");
    }

    const settingsManager = this.skillSettingsManager(resolvedCwd);
    const pattern = skillOverridePattern(skill.filePath, this.agentDir);
    const currentPaths = settingsManager.getSkillPaths();
    const nextPaths = currentPaths.filter((entry) => {
      const stripped = entry.startsWith("!") || entry.startsWith("+") || entry.startsWith("-") ? entry.slice(1) : entry;
      return stripped !== pattern;
    });
    if (nextPaths.length !== currentPaths.length) settingsManager.setSkillPaths(nextPaths);

    rmSync(skillRoot, { recursive: true, force: false });
    return this.skillSnapshotAfterWrite(settingsManager, resolvedCwd);
  }

  async addSkillPath(path: string, cwd?: string): Promise<SkillConfigurationSnapshot> {
    const resolvedCwd = this.mcpCwd(cwd);
    const resolvedPath = this.expandSkillPath(path);
    if (!existsSync(resolvedPath) || !statSync(resolvedPath).isDirectory()) {
      throw new Error(`技能目录不存在：${resolvedPath}`);
    }
    validateSkillImport(resolvedPath, resolvedCwd, this.agentDir);
    const managedRoot = join(this.agentDir, "skills");
    const sourceRealPath = safeRealPath(resolvedPath);
    if (sourceRealPath === safeRealPath(managedRoot) || sourceRealPath.startsWith(`${safeRealPath(managedRoot)}${sep}`)) {
      throw new Error("所选目录已经位于 Spark Agent 自维护技能目录中。");
    }
    // A second copy of a skill that is already installed is worse than
    // useless: skills are keyed by the name inside SKILL.md, so the loader
    // drops the duplicate as a collision and the folder just sits there taking
    // space — which is exactly what the silent `-2` copy produced. Say so
    // instead, and name the way out.
    const importedNames = new Set(loadSkills({
      cwd: resolvedCwd,
      agentDir: this.agentDir,
      skillPaths: [resolvedPath],
      includeDefaults: false,
    }).skills.map((skill) => skill.name));
    const installed = await this.getSkillConfiguration(resolvedCwd);
    const clash = [
      ...installed.skills.map((entry) => ({ entry, removed: false })),
      ...(installed.removedSkills ?? []).map((entry) => ({ entry, removed: true })),
    ].find(({ entry }) => importedNames.has(entry.name));
    if (clash) {
      throw new Error(clash.removed
        ? `同名技能「${clash.entry.name}」已被移除，但文件还在：${clash.entry.baseDir}。用 enable 恢复它，或先 delete 再重装。`
        : `已经装过同名技能「${clash.entry.name}」：${clash.entry.baseDir}。要换新版本先 delete 它再装。`);
    }
    mkdirSync(managedRoot, { recursive: true });
    const baseName = basename(resolvedPath).trim() || "imported-skill";
    let destination = join(managedRoot, baseName);
    let suffix = 2;
    while (safeRealPath(destination) === sourceRealPath || existsSync(destination)) {
      destination = join(managedRoot, `${baseName}-${suffix}`);
      suffix += 1;
    }
    cpSync(resolvedPath, destination, { recursive: true, force: false, errorOnExist: true });
    return this.skillSnapshotAfterWrite(this.skillSettingsManager(resolvedCwd), resolvedCwd);
  }

  async removeSkillPath(path: string, cwd?: string): Promise<SkillConfigurationSnapshot> {
    const resolvedCwd = this.mcpCwd(cwd);
    const resolvedPath = this.expandSkillPath(path);
    const settingsManager = this.skillSettingsManager(resolvedCwd);
    const next = settingsManager.getSkillPaths().filter((entry) => {
      if (entry.startsWith("+") || entry.startsWith("-") || entry.startsWith("!")) return true;
      try {
        return this.expandSkillPath(entry) !== resolvedPath;
      } catch {
        return entry !== path;
      }
    });
    settingsManager.setSkillPaths(next);
    return this.skillSnapshotAfterWrite(settingsManager, resolvedCwd);
  }

  async setEnableSkillCommands(enabled: boolean, cwd?: string): Promise<SkillConfigurationSnapshot> {
    const resolvedCwd = this.mcpCwd(cwd);
    const settingsManager = this.skillSettingsManager(resolvedCwd);
    settingsManager.setEnableSkillCommands(enabled);
    return this.skillSnapshotAfterWrite(settingsManager, resolvedCwd);
  }

  protected updateActiveSkillConfiguration(cwd: string, snapshot: SkillConfigurationSnapshot): void {
    const active = this.active;
    if (!active || safeRealPath(active.cwd) !== safeRealPath(cwd)) return;
    active.skillConfiguration = snapshot;
    this.publishRuntimeInspection(active);
  }
}
