/**
 * Every MCP server CoilCoil knows about, and the one place that answers for
 * them.
 *
 * This is what makes the settings panel honest. Under pi-mcp-adapter the whole
 * MCP world lived inside a Pi session, so "is this server working" could not be
 * asked until a conversation existed — which is how a greyed-out 认证 button and
 * 请先打开项目并创建会话 ended up in front of someone who just wanted to check a
 * server. A manager belongs to the runtime instead: it is up whenever the app
 * is, and both the panel and the Agent ask the same object.
 *
 * Connections stay lazy, because that is genuinely the right default — a server
 * nobody has used should not be running. What changes is that "not connected"
 * is now a fact this layer keeps to itself rather than a word shown to the
 * user; the panel asks a question, this connects for real, and the answer is
 * whatever came back.
 */
import { isDeepStrictEqual } from "node:util";
import { summarizeMcpServers } from "@coilcoil/runtime-protocol";
import type {
  McpRuntimeStatus,
  McpServerConfiguration,
  McpServerRuntimeStatus,
} from "@coilcoil/runtime-protocol";
import { McpAuthCallbackServer, sharedAuthCallbackServer, type McpAuthCallback } from "./auth-callback.js";
import { McpConnection, type McpConnectionStatus, type McpToolSummary } from "./connection.js";
import { credentialKey, type McpCredentialStore } from "./credential-store.js";
import type { McpDiagnosticContext, McpDiagnosticLogger } from "./diagnostic.js";
import { diagnoseMcpCall } from "./call-diagnostics.js";
import { launchFor, type EnvironmentSource } from "./definition.js";
import { autoRetryDelay, isCredentialRejection } from "./retry-policy.js";

/** Validate against the live connection's schema immediately before dispatch. */
type ValidateArguments = (tool: McpToolSummary | undefined, args: Record<string, unknown>) => Record<string, unknown>;

export interface McpManagerOptions {
  /** Re-read on every status call: the panel edits this file while we run. */
  loadServers: () => Promise<McpServerConfiguration[]> | McpServerConfiguration[];
  store: McpCredentialStore;
  callback?: McpAuthCallbackServer;
  /** Put the authorization page in front of the user. */
  openAuthorization: (url: URL) => void | Promise<void>;
  /** Optional sink for redacted authentication diagnostics. */
  diagnostic?: McpDiagnosticLogger;
  diagnosticContext?: () => McpDiagnosticContext;
  environment?: EnvironmentSource;
  workspace?: () => string | undefined;
  clientVersion?: string;
}

export interface McpAuthStart {
  authorizationUrl?: string;
  /** Whether the loopback listener is holding the redirect for this attempt. */
  awaitingCallback: boolean;
  /** Already had a working token; nothing to do. */
  authenticated?: boolean;
  /**
   * Whether this picked up an authorization the last check had already reached,
   * rather than running the handshake again. Reaching a distant server costs
   * seconds, so resuming is the difference between an instant dialog and one
   * that sits on 正在准备授权 for as long as the check itself took.
   */
  resumed?: boolean;
  error?: string;
}

/** pi's listener gave five minutes; a person logging in deserves at least that. */
/**
 * How long a browser login is held open.
 *
 * Five minutes was the old value and it is not a login, it is a password
 * manager plus a second factor plus an SSO redirect chain, on a machine whose
 * owner may have wandered off to read the consent screen. The listener costs
 * nothing while it waits.
 */
const AUTH_TIMEOUT_MS = 15 * 60_000;
/** How often idle connections are swept. Coarse on purpose — this is housekeeping. */
const IDLE_SWEEP_MS = 30_000;
/**
 * How many servers are opened at once.
 *
 * Measured, not guessed: five servers connecting in parallel through a local
 * proxy stopped responding altogether, while the same five opened one after
 * another took six seconds each and all succeeded. Handshakes are the expensive
 * part and the proxy is the bottleneck, so a small window is faster in practice
 * than an unbounded fan-out that stalls.
 */
const CONNECT_CONCURRENCY = 2;

type DirectToolsListener = (server: string, tools: readonly McpToolSummary[]) => void;

function exposesDirectTools(definition: McpServerConfiguration): boolean {
  const tools = definition.directTools;
  return tools === true || (Array.isArray(tools) && tools.length > 0);
}

function selectDirectTools(definition: McpServerConfiguration, tools: readonly McpToolSummary[]): readonly McpToolSummary[] {
  const wanted = definition.directTools;
  if (!Array.isArray(wanted)) return tools;
  const names = new Set(wanted);
  return tools.filter((tool) => names.has(tool.name));
}

/**
 * 模型猜错的浏览器旧工具名 → 真实工具名。
 *
 * 历史会话统计：navigate/reload/screenshot/type/snapshot 等猜名错误共 9 次。
 * 命中别名直接转调并记诊断，而不是让模型撞一次 schema 墙再重试。
 */
export const BROWSER_TOOL_ALIASES: Record<string, string> = {
  navigate: "navigate_page",
  reload: "navigate_page",
  reload_page: "navigate_page",
  screenshot: "take_screenshot",
  type: "type_text",
  snapshot: "take_snapshot",
  get_page_snapshot: "take_snapshot",
  get_snapshot: "take_snapshot",
  evaluate_scriptxs: "evaluate_script",
};

/**
 * pageId 自愈：字符串数字转成数字， "1" → 1。
 *
 * chrome-devtools-mcp 的 pageId 是 zod.number，模型经通用 mcp 包装层调用时
 * 容易先生成字符串。能转就转，转不掉才原样透出让 schema 报错。
 */
export function coercePageId(args: Record<string, unknown>): Record<string, unknown> {
  const raw = args.pageId;
  if (typeof raw !== "string") return args;
  const trimmed = raw.trim();
  if (!trimmed) return args;
  const numeric = Number(trimmed);
  if (!Number.isInteger(numeric) || numeric < 0) return args;
  return { ...args, pageId: numeric };
}

interface AuthFlow {
  /** Open the browser rather than only recording where it would have gone. */
  interactive: boolean;
  authorizationUrl?: URL;
  state?: string;
  waiting?: Promise<McpAuthCallback>;
  /** 浏览器已经把授权码送回来了，就等着换令牌。 */
  code?: string;
}

/**
 * The `state` an authorization URL was minted with.
 *
 * It is the key the loopback listener files the redirect under, and the URL is
 * the only place this side can read it from — the SDK keeps it to itself
 * otherwise.
 */
export function authorizationState(authorizationUrl: string | URL | undefined): string | undefined {
  if (!authorizationUrl) return undefined;
  try {
    const value = new URL(String(authorizationUrl)).searchParams.get("state")?.trim();
    return value || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Pull an authorization code out of whatever the user pasted.
 *
 * The fallback path asks people to copy their browser's address bar, and what
 * actually arrives is anything from the full redirect to the bare code. All of
 * it is accepted: refusing a paste on a technicality is how someone gets stuck
 * one step from a finished login.
 */
export function authorizationCode(input: string): string | undefined {
  const trimmed = input.trim();
  if (!trimmed) return undefined;
  const query = trimmed.startsWith("?") ? trimmed : trimmed.includes("?") ? trimmed.slice(trimmed.indexOf("?")) : undefined;
  if (query) {
    const code = new URLSearchParams(query.slice(1)).get("code")?.trim();
    if (code) return code;
  }
  return /^[\w.~-]+$/.test(trimmed) ? trimmed : undefined;
}

/** Run `work` over `items`, at most `limit` at a time, never rejecting. */
async function mapLimited<T>(items: T[], limit: number, work: (item: T) => Promise<void>): Promise<void> {
  let index = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (index < items.length) {
      await work(items[index++]!).catch(() => undefined);
    }
  });
  await Promise.all(runners);
}

export class McpManager {
  private closed = false;
  private readSequence = 0;
  private appliedSequence = 0;
  private reading?: Promise<void>;
  private readonly opening = new WeakMap<McpConnection, Promise<McpConnectionStatus>>();
  private readonly connections = new Map<string, McpConnection>();
  private readonly directToolsListeners = new Set<DirectToolsListener>();
  private readonly definitions = new Map<string, McpServerConfiguration>();
  private readonly failedAt = new Map<string, number>();
  /** Consecutive failed attempts per server, for the automatic-retry backoff. */
  private readonly failureStreak = new Map<string, number>();
  /** When each connection was last actually used, for the idle sweep. */
  private readonly lastUsedAt = new Map<string, number>();
  private readonly activeCalls = new WeakMap<McpConnection, number>();
  private idleSweep?: ReturnType<typeof setInterval>;
  private readonly flows = new Map<string, AuthFlow>();
  /** Servers switched off for the current conversation only. */
  private readonly sessionDisabled = new Set<string>();
  private readonly callback: McpAuthCallbackServer;
  /** 共用的那个监听器不归任何一个管理器关：别的会话还在用。 */
  private readonly ownsCallback: boolean;

  constructor(private readonly options: McpManagerOptions) {
    // 全进程一个，不是一个会话一个：端口固定这件事只有在监听器唯一的时候才成立。
    this.callback = options.callback ?? sharedAuthCallbackServer();
    this.ownsCallback = !options.callback;
  }

  /**
   * Reconcile the live connections with what is on disk.
   *
   * A server whose definition changed is dropped rather than reused: the old
   * connection is still pointed at the old address with the old headers, and
   * keeping it is how an edit appears to do nothing.
   */
  private reload(load?: McpManagerOptions["loadServers"]): Promise<void> {
    if (this.closed) return Promise.resolve();
    // Only callers from this turn share a read. A subsequent edit or explicit
    // settings read must be visible immediately, even with a slow reader.
    if (!load && this.reading) return this.reading;
    const pending = this.reconcile(load ?? this.options.loadServers);
    if (!load) {
      this.reading = pending;
      queueMicrotask(() => { if (this.reading === pending) this.reading = undefined; });
    }
    return pending;
  }

  private async reconcile(load: McpManagerOptions["loadServers"]): Promise<void> {
    const sequence = ++this.readSequence;
    const servers = await load();
    if (this.closed || sequence < this.appliedSequence) return;
    this.appliedSequence = sequence;
    const seen = new Set<string>();
    const closing: McpConnection[] = [];
    const remove = (name: string): void => {
      this.cancelAuth(name);
      const connection = this.detach(name);
      if (connection) closing.push(connection);
      this.definitions.delete(name);
    };
    for (const server of servers) {
      seen.add(server.name);
      const previous = this.definitions.get(server.name);
      if (previous && isDeepStrictEqual(previous, server)) continue;
      if (previous) remove(server.name);
      this.definitions.set(server.name, server);
    }
    for (const name of this.definitions.keys()) if (!seen.has(name)) remove(name);
    // Publish a complete definition set before yielding to slow stdio shutdown.
    if (closing.length) await mapLimited(closing, CONNECT_CONCURRENCY, (connection) => connection.close());
  }

  private detach(name: string): McpConnection | undefined {
    const connection = this.connections.get(name);
    this.connections.delete(name);
    this.failedAt.delete(name);
    this.failureStreak.delete(name);
    this.lastUsedAt.delete(name);
    return connection;
  }

  private async drop(name: string): Promise<void> {
    await this.detach(name)?.close();
  }

  private recordOutcome(name: string, outcome: McpConnectionStatus): void {
    if (outcome === "failed") {
      this.failedAt.set(name, Date.now());
      this.failureStreak.set(name, (this.failureStreak.get(name) ?? 0) + 1);
    } else {
      this.failedAt.delete(name);
      this.failureStreak.delete(name);
    }
  }

  /**
   * Why an automatic connect must not reach the server right now, if it must not.
   *
   * Automatic means nobody asked for this server specifically: the startup
   * warm-up, a session loading direct tools, the Agent listing or calling a
   * tool. The explicit paths (`connect`, `startAuth`, `finishAuth`) never come
   * through here. See retry-policy.ts for the two rules and the logs behind them.
   */
  private automaticHold(name: string): { status: McpConnectionStatus; reason: string } | undefined {
    const connection = this.connections.get(name);
    if (!connection) return undefined;
    const reauthorize = "需要在设置里重新「认证」；在那之前不会自动重连。";
    if (connection.status === "needs-auth") {
      return { status: "needs-auth", reason: `MCP Server「${name}」的授权已失效，${reauthorize}` };
    }
    if (connection.status !== "failed") return undefined;
    const failure = connection.failure ?? `MCP Server「${name}」连不上。`;
    if (isCredentialRejection(connection.failureHttpStatus)) {
      return { status: "failed", reason: `${failure}\n服务器拒绝了当前凭据（HTTP ${connection.failureHttpStatus}），${reauthorize}` };
    }
    const failedAt = this.failedAt.get(name);
    if (failedAt === undefined) return undefined;
    const remainingMs = failedAt + autoRetryDelay(this.failureStreak.get(name) ?? 1) - Date.now();
    if (remainingMs <= 0) return undefined;
    return {
      status: "failed",
      reason: `${failure}\n（${Math.ceil(remainingMs / 1000)} 秒后会自动再试；在设置里点「检查状态」可以立即重试。）`,
    };
  }

  /** The automatic counterpart of `connect`: honours the hold, records what happened. */
  private async connectAutomatically(name: string): Promise<{ status: McpConnectionStatus; reason?: string }> {
    const hold = this.automaticHold(name);
    if (hold) {
      this.options.diagnostic?.("info", "mcp_connect_held", { server: name, status: hold.status });
      return hold;
    }
    return { status: await this.openConnection(name) };
  }

  /**
   * Let go of servers nobody has used for a while.
   *
   * An MCP server is usually a child process holding a network session, and a
   * workspace someone left open for a day should not still be running six of
   * them. `keep-alive` is the opt-out for the servers that are expensive to
   * start; `eager` means the user wants it up, so it is left alone too.
   */
  private sweepIdleConnections(): void {
    const now = Date.now();
    for (const [name, connection] of this.connections) {
      const definition = this.definitions.get(name);
      if (!definition || definition.lifecycle !== "lazy") continue;
      const minutes = definition.idleTimeout;
      if (!minutes || minutes <= 0) continue;
      if (connection.status !== "connected") continue;
      if (this.opening.has(connection) || (this.activeCalls.get(connection) ?? 0) > 0) continue;
      const since = this.lastUsedAt.get(name) ?? now;
      if (now - since < minutes * 60_000) continue;
      void this.drop(name);
    }
  }

  private startIdleSweep(): void {
    if (this.idleSweep || this.closed) return;
    this.idleSweep = setInterval(() => this.sweepIdleConnections(), IDLE_SWEEP_MS);
    // Housekeeping must never be the reason the process stays alive.
    this.idleSweep.unref?.();
  }

  /** Tools whose servers the user asked to register directly with the Agent. */
  async directTools(): Promise<Array<{ server: string; tool: McpToolSummary }>> {
    await this.reload();
    return this.discoverDirectTools();
  }

  private async discoverDirectTools(includeEager = false): Promise<Array<{ server: string; tool: McpToolSummary }>> {
    const listed: Array<{ server: string; tool: McpToolSummary }> = [];
    const wantsDirect = this.availableDefinitions().filter((server) => exposesDirectTools(server) || (includeEager && server.lifecycle === "eager"));
    await mapLimited(wantsDirect, CONNECT_CONCURRENCY, async (definition) => {
      if (this.definitions.get(definition.name) !== definition || this.sessionDisabled.has(definition.name)) return;
      const connection = this.connectionFor(definition.name);
      if (connection.status !== "connected" && (await this.connectAutomatically(definition.name)).status !== "connected") return;
      if (!exposesDirectTools(definition) || this.connections.get(definition.name) !== connection) return;
      for (const tool of selectDirectTools(definition, connection.tools)) {
        listed.push({ server: definition.name, tool });
      }
    });
    return listed;
  }

  /** Subscribe to complete per-server catalogs, including what is already connected. */
  onDirectToolsChanged(listener: DirectToolsListener): () => void {
    let stopped = false;
    // The runtime can outlive the workspace that opened its current connections.
    void this.reload().then(async () => {
      if (stopped || this.closed) return;
      this.directToolsListeners.add(listener);
      for (const definition of this.availableDefinitions().filter(exposesDirectTools)) {
        const connection = this.connections.get(definition.name);
        if (connection?.status === "connected") this.notifyDirectTools(listener, definition, connection.tools);
      }
      await this.discoverDirectTools(true);
    }).catch((error) => {
      if (!stopped) this.options.diagnostic?.("warn", "mcp_direct_tools_discovery_failed", {}, error);
    });
    return () => {
      stopped = true;
      this.directToolsListeners.delete(listener);
    };
  }

  private notifyDirectTools(listener: DirectToolsListener, definition: McpServerConfiguration, tools: readonly McpToolSummary[]): void {
    try {
      listener(definition.name, selectDirectTools(definition, tools));
    } catch (error) {
      this.options.diagnostic?.("warn", "mcp_direct_tools_listener_failed", { server: definition.name }, error);
    }
  }

  private connectionFor(name: string): McpConnection {
    if (this.closed) throw new Error("MCP 管理器已关闭。");
    const existing = this.connections.get(name);
    if (existing) return existing;
    const definition = this.definitions.get(name);
    if (!definition) throw new Error(`没有找到 MCP Server「${name}」。`);
    const connection: McpConnection = new McpConnection({
      definition,
      store: this.options.store,
      // Resolved lazily: the listener is only started when a login needs it, so
      // an app that never touches OAuth never opens a port.
      redirectUrl: () => this.callback.redirectUrl,
      openAuthorization: async (url) => {
        if (this.connections.get(name) === connection) await this.recordAuthorization(name, url);
      },
      diagnostic: this.options.diagnostic,
      onToolsChanged: (tools) => {
        const current = this.definitions.get(name);
        if (this.connections.get(name) !== connection || !current || current.disabled
          || this.sessionDisabled.has(name) || !exposesDirectTools(current)) return;
        for (const listener of this.directToolsListeners) this.notifyDirectTools(listener, current, tools);
      },
      environment: this.options.environment,
      workspace: this.options.workspace,
      clientVersion: this.options.clientVersion,
    });
    this.connections.set(name, connection);
    return connection;
  }

  /**
   * The SDK reached the point of needing a browser.
   *
   * Checking a server's status must not fling a browser window at the user, so
   * the page is only opened when they asked for authorization; otherwise the
   * address is filed away and the attempt simply reports `needs-auth`.
   */
  private async recordAuthorization(name: string, url: URL): Promise<void> {
    const flow = this.flows.get(name) ?? { interactive: false };
    flow.authorizationUrl = url;
    flow.state = authorizationState(url);
    this.flows.set(name, flow);
    if (!flow.interactive) return;
    if (flow.state) {
      const waiting = this.callback.expect(flow.state, AUTH_TIMEOUT_MS);
      // Nobody is obliged to await this. The dialog can be closed, the app can
      // quit, the five minutes can simply run out — and an abandoned login must
      // not surface as an unhandled rejection in the runtime process.
      waiting.catch(() => undefined);
      flow.waiting = waiting;
    }
    await this.options.openAuthorization(url);
  }

  private async ensureCallbackServer(): Promise<void> {
    await this.callback.listen();
  }

  /** 回调监听在哪个端口，以及有没有从首选端口退下来。调用方拿它写日志。 */
  authCallbackDiagnostics(): { port?: number; fellBackFrom?: number } {
    return { port: this.callback.listeningPort, fellBackFrom: this.callback.fellBackFrom };
  }

  /**
   * Open one server, having first made sure it can be opened.
   *
   * Every path that connects goes through here. An OAuth server's transport is
   * built with a redirect address, and that address does not exist until the
   * loopback listener is up — so a caller that skipped this step did not get a
   * connection failure, it got 授权回调服务还没有启动, which is a sentence about
   * our own plumbing that no user can act on. That is precisely what happened
   * to `listTools`: the Agent asked what was available and every server needing
   * authorization reported itself broken.
   */
  private async openConnection(name: string, check = false): Promise<McpConnectionStatus> {
    const definition = this.definitions.get(name);
    if (!definition || definition.disabled) throw new Error(`MCP Server「${name}」不可用。`);
    const connection = this.connectionFor(name);
    const pending = this.opening.get(connection);
    if (pending) return pending;
    if (!check && connection.status === "connected") return connection.status;

    // One physical connection attempt has one outcome, regardless of how many
    // panels, tool calls or background discovery workers joined it.
    const attempt = (async () => {
      if (this.supportsOAuth(definition)) await this.ensureCallbackServer();
      if (this.connections.get(name) !== connection) return "not connected" as const;
      const result = await (check ? connection.check() : connection.connect());
      if (this.connections.get(name) !== connection) return "not connected" as const;
      this.recordOutcome(name, result);
      this.lastUsedAt.set(name, Date.now());
      this.startIdleSweep();
      return result;
    })().finally(() => this.opening.delete(connection));
    this.opening.set(connection, attempt);
    return attempt;
  }

  /** Whether a definition could ever need the browser flow. */
  private supportsOAuth(definition: McpServerConfiguration): boolean {
    if (definition.transport !== "http") return false;
    try {
      const launch = launchFor(definition, this.options.environment ?? process.env);
      return launch.kind === "http" && launch.oauth;
    } catch {
      return false;
    }
  }

  private statusFor(definition: McpServerConfiguration): McpServerRuntimeStatus {
    const connection = this.connections.get(definition.name);
    const live = connection?.status ?? "not connected";
    const status: McpServerRuntimeStatus["status"] = definition.disabled
      ? "disabled"
      : live === "connecting"
        ? "not connected"
        : live;
    const failedAt = this.failedAt.get(definition.name);
    return {
      name: definition.name,
      ...(definition.source === "builtin" ? { builtin: true } : {}),
      status,
      protocol: connection?.protocol,
      toolCount: connection?.tools.length ?? 0,
      resourceCount: connection?.resources.length ?? 0,
      failedAgo: failedAt ? Math.round((Date.now() - failedAt) / 1000) : null,
      failureHttpStatus: connection?.failureHttpStatus ?? null,
      disabled: definition.disabled,
      sessionDisabled: this.sessionDisabled.has(definition.name),
    };
  }

  async status(load?: McpManagerOptions["loadServers"]): Promise<McpRuntimeStatus> {
    await this.reload(load);
    return this.currentStatus();
  }

  /** Project an action result from the definitions it just reconciled. */
  currentStatus(): McpRuntimeStatus {
    const servers = Array.from(this.definitions.values(), (definition) => this.statusFor(definition));
    return { ...summarizeMcpServers(servers), state: "ready" };
  }

  /**
   * Go and find out whether one server works.
   *
   * This is what 检查状态 runs. It connects for real rather than reporting a
   * cached guess, and a disabled server is refused outright — connecting to
   * something the user switched off would be a surprising side effect of asking
   * a question.
   */
  async connect(name: string, load?: McpManagerOptions["loadServers"]): Promise<McpServerRuntimeStatus> {
    const startedAt = Date.now();
    await this.reload(load);
    const definition = this.definitions.get(name);
    if (!definition) throw new Error(`没有找到 MCP Server「${name}」。`);
    if (definition.disabled) return this.statusFor(definition);
    const connection = this.connections.get(name);
    const path = connection && this.opening.has(connection) ? "shared" : connection?.status === "connected" ? "live" : "cold";
    const configurationMs = Date.now() - startedAt;
    await this.openConnection(name, true);
    if (this.definitions.get(name) !== definition) throw new Error(`MCP Server「${name}」的配置已更改，请重新检查。`);
    const result = this.statusFor(definition);
    // Measure explicit checks separately from background preconnection.
    this.options.diagnostic?.("info", "mcp_status_checked", {
      server: name, status: result.status, path, configurationMs, elapsedMs: Date.now() - startedAt,
    });
    return result;
  }

  /** What a failed connection said, verbatim. */
  failure(name: string): string | undefined {
    return this.connections.get(name)?.failure;
  }

  /**
   * Begin a browser authorization.
   *
   * The loopback listener is armed before the browser is opened — an approval
   * can come back faster than this function returns, and arming afterwards is
   * exactly how a redirect gets dropped.
   */
  async startAuth(name: string, load?: McpManagerOptions["loadServers"]): Promise<McpAuthStart> {
    await this.reload(load);
    const definition = this.definitions.get(name);
    if (!definition) return { awaitingCallback: false, error: `没有找到 MCP Server「${name}」。` };
    if (definition.disabled) return { awaitingCallback: false, error: `MCP Server「${name}」已停用。` };
    if (!this.supportsOAuth(definition)) {
      return { awaitingCallback: false, error: `MCP Server「${name}」不走浏览器认证。` };
    }
    await this.ensureCallbackServer();
    if (this.definitions.get(name) !== definition) throw new Error(`MCP Server「${name}」的配置已更改，请重新认证。`);

    // Reuse whatever the last check already established. Reaching a server can
    // cost seconds — two round trips over a slow link is ten of them — and
    // pressing 认证 right after 检查状态 used to pay that entire bill a second
    // time to arrive at the identical answer. The authorization page the failed
    // attempt produced is still good: the SDK persisted its PKCE verifier and
    // its `state` alongside it, which is exactly what makes it resumable.
    const existing = this.connections.get(name);
    const recorded = this.flows.get(name);
    if (existing?.status === "connected") {
      this.flows.delete(name);
      return { awaitingCallback: false, authenticated: true };
    }
    if (existing?.status === "needs-auth" && recorded?.authorizationUrl) {
      return this.armAuthFlow(name, recorded.authorizationUrl, true);
    }

    this.cancelAuth(name);
    this.flows.set(name, { interactive: true });
    // 服务器答过话却连不上，那嫌疑就在手里这份令牌上：留着它，SDK 只会拿它再试
    // 一次、再失败一次，永远不会去走一遍新的授权，于是重新登录在应用里根本做不
    // 到——真发生过，用户当时唯一的出路是手动删掉本地凭据文件。丢掉的只有令牌，
    // 客户端注册留着，所以重新授权不用再注册一次。
    if (existing?.status === "failed" && existing.failureHttpStatus !== undefined && definition.url) {
      this.options.store.update(credentialKey(definition.url), {
        tokens: undefined,
        codeVerifier: undefined,
        state: undefined,
      });
    }
    // Nothing to resume, so this has to go and find an authorization page. A
    // stale connection still holds the transport that failed; the SDK will not
    // re-run authorization through it.
    await this.drop(name);
    if (this.definitions.get(name) !== definition) throw new Error(`MCP Server「${name}」的配置已更改，请重新认证。`);
    const outcome = await this.openConnection(name);
    const flow = this.flows.get(name);
    if (outcome === "connected") {
      this.flows.delete(name);
      return { awaitingCallback: false, authenticated: true };
    }
    if (!flow?.authorizationUrl) {
      return {
        awaitingCallback: false,
        error: this.failure(name) ?? `MCP Server「${name}」没有给出授权地址。`,
      };
    }
    return {
      authorizationUrl: flow.authorizationUrl.href,
      awaitingCallback: Boolean(flow.state && flow.waiting),
    };
  }

  /**
   * Hold the loopback listener open for one authorization page.
   *
   * Always before the caller opens a browser: an approval can come back faster
   * than the reply reaches the renderer, and arming afterwards is precisely how
   * a redirect gets dropped.
   */
  private async armAuthFlow(name: string, authorizationUrl: URL, resumed: boolean): Promise<McpAuthStart> {
    const state = authorizationState(authorizationUrl);
    // A second press must not leave the first press's waiter holding the state.
    if (state) this.callback.cancel(state);
    const flow: AuthFlow = { interactive: true, authorizationUrl, state };
    if (state) {
      const waiting = this.callback.expect(state, AUTH_TIMEOUT_MS);
      waiting.catch(() => undefined);
      flow.waiting = waiting;
    }
    this.flows.set(name, flow);
    // Opened here so both paths behave alike: whether the page was just minted
    // or resumed from the last check, the caller gets it the same way.
    await this.options.openAuthorization(authorizationUrl);
    return { authorizationUrl: authorizationUrl.href, awaitingCallback: Boolean(flow.waiting), resumed };
  }

  /**
   * Park until the browser comes back.
   *
   * Stops there on purpose. Redeeming the code and reconnecting the server take
   * their own seconds, and folding them into this wait is what left the dialog
   * saying 「等待浏览器完成授权…」 long after the browser was done — the user
   * watched a message about a step that had already finished. The caller gets
   * the browser half back the moment it lands, switches the label, and asks for
   * the rest separately.
   */
  async awaitAuthCallback(name: string): Promise<void> {
    const flow = this.flows.get(name);
    if (!flow?.waiting) throw new Error(`MCP Server「${name}」当前没有等待中的授权。`);
    const callback = await flow.waiting;
    flow.code = callback.code;
  }

  /** Redeem the code the browser handed back, then reconnect. */
  async finishPendingAuth(name: string): Promise<McpServerRuntimeStatus> {
    const code = this.flows.get(name)?.code;
    if (!code) throw new Error(`MCP Server「${name}」还没有拿到授权码。`);
    return this.finishAuth(name, code);
  }

  /** Park until the browser comes back, then finish and reconnect. */
  async awaitAuth(name: string): Promise<McpServerRuntimeStatus> {
    await this.awaitAuthCallback(name);
    return this.finishPendingAuth(name);
  }

  /** The paste-the-address fallback, for redirects that never reach the listener. */
  async completeAuth(name: string, input: string): Promise<McpServerRuntimeStatus> {
    const code = authorizationCode(input);
    if (!code) throw new Error("没能从粘贴的内容里认出授权码。");
    return this.finishAuth(name, code);
  }

  private async finishAuth(name: string, code: string): Promise<McpServerRuntimeStatus> {
    const definition = this.definitions.get(name);
    if (!definition) throw new Error(`没有找到 MCP Server「${name}」。`);
    const connection = this.connectionFor(name);
    try {
      const outcome = await connection.finishAuth(code);
      if (this.connections.get(name) !== connection) throw new Error(`MCP Server「${name}」的配置已更改，请重新认证。`);
      this.recordOutcome(name, outcome);
    } finally {
      if (this.connections.get(name) === connection) this.flows.delete(name);
    }
    return this.statusFor(definition);
  }

  /** The user closed the dialog; stop holding the redirect open for them. */
  cancelAuth(name: string): void {
    const flow = this.flows.get(name);
    if (!flow) return;
    if (flow.state) this.callback.cancel(flow.state);
    this.flows.delete(name);
  }

  /** Forget one server's credentials and drop its connection. */
  async logout(name: string, load?: McpManagerOptions["loadServers"]): Promise<McpServerRuntimeStatus> {
    await this.reload(load);
    const definition = this.definitions.get(name);
    if (!definition) throw new Error(`没有找到 MCP Server「${name}」。`);
    this.cancelAuth(name);
    if (definition.url) this.options.store.clear(credentialKey(definition.url));
    await this.drop(name);
    return this.statusFor(definition);
  }

  /**
   * Hide a server from the Agent for this conversation only.
   *
   * Distinct from `disabled`, which is written to the configuration and outlives
   * the session. The connection is left alone: turning a server back on midway
   * through a conversation should not cost a reconnect.
   */
  setSessionEnabled(name: string, enabled: boolean): void {
    if (enabled) this.sessionDisabled.delete(name);
    else this.sessionDisabled.add(name);
  }

  sessionDisabledServers(): string[] {
    return [...this.sessionDisabled];
  }

  /** Which servers the Agent is allowed to see right now. */
  private availableDefinitions(): McpServerConfiguration[] {
    return [...this.definitions.values()]
      .filter((definition) => !definition.disabled && !this.sessionDisabled.has(definition.name));
  }

  /**
   * Which servers exist — without touching the network.
   *
   * Listing used to connect every server so it could name their tools, which on
   * a handful of remote servers is most of a minute before the model sees a
   * word. That was never what progressive disclosure asked for: disclosure is
   * about what occupies the model's context, and reaching a server to find out
   * its tool names is a separate cost that listing does not have to pay.
   *
   * So the two are split. This answers from configuration and from whatever is
   * already connected; `serverTools` reaches exactly one server, when the model
   * has decided which one it wants.
   */
  async listServers(): Promise<Array<{
    server: string;
    status: McpConnectionStatus | "disabled";
    tools: McpToolSummary[];
  }>> {
    await this.reload();
    return this.availableDefinitions().map((definition) => {
      const connection = this.connections.get(definition.name);
      return {
        server: definition.name,
        status: connection?.status ?? "not connected",
        // Only what is already known. Nothing here goes and asks.
        tools: connection?.status === "connected" ? connection.tools : [],
      };
    });
  }

  /**
   * What one server offers, connecting it if that is what it takes.
   *
   * The cost lands here, on one server the model asked about, instead of on
   * every server the moment it wonders what exists.
   */
  async serverTools(name: string): Promise<{
    tools: McpToolSummary[];
    status: McpConnectionStatus | "disabled";
    failure?: string;
  }> {
    await this.reload();
    const definition = this.definitions.get(name);
    if (!definition) throw new Error(`没有找到 MCP Server「${name}」。`);
    if (definition.disabled) return { tools: [], status: "disabled" };
    if (this.sessionDisabled.has(name)) throw new Error(`MCP Server「${name}」已在当前会话停用。`);
    const connection = this.connectionFor(name);
    if (connection.status !== "connected") {
      const { status, reason } = await this.connectAutomatically(name);
      if (status !== "connected") return { tools: [], status, failure: reason ?? connection.failure };
    }
    const status = "connected" as const;
    this.lastUsedAt.set(name, Date.now());
    this.startIdleSweep();
    return { tools: connection.tools, status };
  }

  async callTool(server: string, tool: string, args: Record<string, unknown>, signal?: AbortSignal, context?: McpDiagnosticContext, validate?: ValidateArguments): Promise<unknown> {
    return diagnoseMcpCall(this.options.diagnostic, { ...this.options.diagnosticContext?.(), ...context }, server, tool, args,
      () => this.executeTool(server, tool, args, signal, validate));
  }

  private async executeTool(server: string, tool: string, args: Record<string, unknown>, signal?: AbortSignal, validate?: ValidateArguments): Promise<unknown> {
    await this.reload();
    const definition = this.definitions.get(server);
    if (!definition) throw new Error(`没有找到 MCP Server「${server}」。`);
    if (definition.disabled) throw new Error(`MCP Server「${server}」已停用。`);
    if (this.sessionDisabled.has(server)) throw new Error(`MCP Server「${server}」已在当前会话停用。`);
    this.lastUsedAt.set(server, Date.now());
    this.startIdleSweep();
    signal?.throwIfAborted();
    // 旧工具名别名：命中直接转调，诊断里记一笔，模型不用撞墙重试。
    const resolvedTool = server === "coilcoil-browser" && Object.hasOwn(BROWSER_TOOL_ALIASES, tool)
      ? BROWSER_TOOL_ALIASES[tool]! : tool;
    if (resolvedTool !== tool) {
      this.options.diagnostic?.("info", "mcp_tool_alias", { server, tool, resolvedTool });
    }
    // pageId 自愈："1" → 1，只动浏览器类 server，不碰别的 server 的同名参数。
    const resolvedArgs = server === "coilcoil-browser" ? coercePageId(args) : args;
    const connection = this.connectionFor(server);
    if (connection.status !== "connected") {
      const { status, reason } = await this.connectAutomatically(server);
      if (status !== "connected") {
        throw new Error(reason ?? connection.failure ?? `MCP Server「${server}」当前${status === "needs-auth" ? "需要认证" : "连不上"}。`);
      }
    }
    signal?.throwIfAborted();
    // Use this connection's catalog, so validation and dispatch share one configuration
    // read and a server change cannot slip between a separate lookup and the call.
    const checked = validate ? validate(connection.tools.find((item) => item.name === resolvedTool), resolvedArgs) : resolvedArgs;
    this.activeCalls.set(connection, (this.activeCalls.get(connection) ?? 0) + 1);
    try {
      return await connection.callTool(resolvedTool, checked, signal);
    } finally {
      const remaining = (this.activeCalls.get(connection) ?? 1) - 1;
      if (remaining > 0) this.activeCalls.set(connection, remaining);
      else this.activeCalls.delete(connection);
      // A replaced connection must not refresh the new one's idle clock.
      if (this.connections.get(server) === connection) this.lastUsedAt.set(server, Date.now());
    }
  }

  /**
   * 开机就把能连的都连上，一台失败不影响其余。
   *
   * 连接和披露是两件事：这里只是把握手的钱先付掉，工具仍然要等 Agent 真的伸手去
   * 拿才会披露给它。用户的原话：「连接本身是 Coding 软件做的事情，是否披露给模型，
   * 是另外一件事情」——这样模型想连的时候是立刻连上、立刻拿到工具，而不是当场等
   * 一次握手（在他的网络上曾经要十几秒）。
   *
   * 从前这里只连显式标了 `eager` 的那几台，而默认都是 `lazy`，所以实际上几乎不预
   * 连。`lifecycle` 仍然管闲置回收：只有 `lazy` 会被闲置扫描丢掉，`eager` /
   * `keep-alive` 一直留着。
   */
  async warmUpConnections(): Promise<void> {
    await this.reload();
    await mapLimited(
      // A built-in browser belongs to a session. Launching an unscoped
      // process now cannot serve the session that will be created later.
      this.availableDefinitions().filter((server) => server.source !== "builtin" || server.lifecycle === "eager"),
      CONNECT_CONCURRENCY,
      async (definition) => {
        if (this.definitions.get(definition.name) !== definition || this.sessionDisabled.has(definition.name)) return;
        await this.connectAutomatically(definition.name);
      },
    );
  }

  async close(): Promise<void> {
    this.closed = true;
    this.definitions.clear();
    this.directToolsListeners.clear();
    if (this.idleSweep) clearInterval(this.idleSweep);
    this.idleSweep = undefined;
    for (const name of [...this.flows.keys()]) this.cancelAuth(name);
    const closing = [...this.connections.values()];
    this.connections.clear();
    await Promise.allSettled(closing.map((connection) => connection.close()));
    // 共用的那个不关：别的会话还在用它，关掉就把它们的回调地址一起弄没了。自己
    // 传进来的（测试）该关还是关。
    if (this.ownsCallback) return;
    await this.callback.close();
  }
}
