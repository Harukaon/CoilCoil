import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type Server as HttpServer } from "node:http";
import type { Event, WebContents } from "electron";
import { WebSocketServer, type RawData, type WebSocket } from "ws";
import { EMPTY_BROWSER_DOCUMENT, isAgentTabUse } from "./browser-agent-tabs";
import { isDirectPageTargetInfoRequest, isSharedStateReset, isTabActivationCommand, routePageCommand } from "./browser-cdp-commands";
import { detachDebuggerListener } from "./browser-cdp-teardown";
import { unresponsiveTabHint } from "./browser-tab-power";
import type { PageDrags } from "./browser-page-drags";
import { normalizeBrowserUrl } from "./browser-navigation";
import {
  BROWSER_TARGET_ID,
  DEFAULT_BROWSER_SCOPE_ID,
  DEFAULT_BROWSER_URL,
  browserContextId,
  browserTargetInfo,
  type BrowserTab,
} from "./browser-runtime-types";

interface CdpRequest {
  id: number;
  method: string;
  params?: Record<string, unknown>;
  sessionId?: string;
}

interface ClientTabSessions {
  tabSessionId: string;
  pageSessionId: string;
  pageAttached: boolean;
}

interface CdpClient {
  id: string;
  scopeId: string;
  socket: WebSocket;
  discover: boolean;
  autoAttach: boolean;
  sessions: Map<string, ClientTabSessions>;
  directSessions: Map<string, string>;
  childSessions: Map<string, string>;
  debuggerListeners: Map<string, (...args: unknown[]) => void>;
}

export interface BrowserCdpHost {
  onClientConnected(scopeId: string): void;
  onAgentBlankAdopted(tab: BrowserTab, activate: boolean): void;
  onAgentScript(tab: BrowserTab): void;
  ensureActiveTab(scopeId: string): Promise<BrowserTab>;
  browserVersion(scopeId: string): Record<string, unknown>;
  onAgentCommand(scopeId: string): void;
  createTab(rawUrl: string | undefined, activate: boolean, scopeId: string): Promise<BrowserTab>;
  /** Agent 正在操作这张标签页，取消结束清理并更新活动标记。 */
  noteAgentUse(tab: BrowserTab, created?: boolean): void;
  /** Agent 的虚拟鼠标刚移动，别让它改掉用户面板里的真实光标。 */
  noteAgentPointer(tab: BrowserTab): void;
  /** 这个作用域（会话）里的全部标签页，用户开的、Agent 开的都在；用户正看着哪张也标出来。 */
  tabList(scopeId: string): Array<{ id: string; title: string; url: string; active: boolean; owner: "agent" | "user" }>;
  selectTab(id: string, scopeId: string): void;
  closeTab(id: string, scopeId: string): void;
  cdpTabs(scopeId: string): BrowserTab[];
  /** 这个作用域里没人要过、还停在空白页上的那张占位标签页，不管现在归谁。 */
  blankPlaceholder(scopeId: string): BrowserTab | undefined;
  tabById(id: string): BrowserTab | undefined;
  guestOf(tab: BrowserTab): WebContents;
  attachDebugger(tab: BrowserTab): void;
  applyViewportOverride(tab: BrowserTab): Promise<void>;
  windowBounds(tab: BrowserTab): Record<string, unknown>;
  windowForTab(tab: BrowserTab): Record<string, unknown>;
  setContentsSize(tab: BrowserTab, params: Record<string, unknown>): Promise<Record<string, never>>;
  /**
   * Agent 要这张页面「以为自己有焦点」（chrome-devtools-mcp 会给每张页面打开）。
   * 用户点进页面时也要打开：两边共用一个开关，由宿主合起来决定，谁也不关掉另一边的。
   */
  setAgentFocusEmulation(tab: BrowserTab, enabled: boolean): Promise<void>;
  /** 页面里的拖拽：拖拽拦截开关用户和 Agent 共用，Agent 拖着东西时它的鼠标要换成拖拽送。 */
  pageDrags: PageDrags;
  /** 执行需要页面全速响应的命令期间暂时退出后台节流并等焦点恢复完成。 */
  beginTabCommand?(tab: BrowserTab, method: string, params: Record<string, unknown>): boolean | Promise<boolean>;
  endTabCommand?(tab: BrowserTab): void;
  syncTabPower?(tab: BrowserTab): void;
  onCdpCommandTimeout?(tab: BrowserTab, method: string, durationMs: number, error: unknown): void;
}

function responseError(error: unknown): { code: number; message: string } {
  return { code: -32000, message: error instanceof Error ? error.message : String(error) };
}

/**
 * Browser-level CDP facade used by Chrome DevTools MCP.
 *
 * Electron exposes a debugger per WebContents, while Puppeteer expects the
 * browser -> tab -> page target hierarchy. This class owns only that protocol
 * adaptation; BrowserRuntimeManager remains responsible for tab/UI lifecycle.
 */
/** Enough to cover a single agent action and the commands framing it. */
const RECENT_COMMAND_LIMIT = 24;

export class BrowserCdpBridge {
  readonly token = randomBytes(32).toString("base64url");
  private readonly pathToken = randomBytes(24).toString("hex");
  private readonly clients = new Map<string, CdpClient>();
  /**
   * The last handful of commands an agent sent, kept for one question only.
   *
   * Something raises the app window while an agent drives the browser in the
   * background, and nothing in main calls focus, show, or restore — so Chromium
   * is promoting a guest in response to a command. A stack trace cannot say
   * which: the window's `focus` event is native and carries no JS caller, which
   * is why the previous instrumentation never settled it. What identifies the
   * culprit is the command that immediately preceded the activation, so keep
   * enough of them to name it and attach the list when the window comes up.
   */
  private readonly recent: Array<{ ts: number; method: string }> = [];
  private readonly server: HttpServer;
  private readonly socketServer: WebSocketServer;
  private port?: number;

  constructor(private readonly host: BrowserCdpHost) {
    this.server = createServer((request, response) => {
      const requestUrl = new URL(request.url ?? "/", "http://127.0.0.1");
      const scopeId = requestUrl.searchParams.get("scope")?.trim() || DEFAULT_BROWSER_SCOPE_ID;
      const json = (status: number, body: unknown): void => {
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify(body));
      };
      // Agent 的 browser_tabs：这个会话里的全部标签页，同一套鉴权。
      if (request.method === "GET" && requestUrl.pathname === `/coilcoil/tabs/${this.pathToken}` && this.authorized(request)) {
        json(200, { tabs: this.host.tabList(scopeId) });
        return;
      }
      response.writeHead(404);
      response.end();
    });
    this.socketServer = new WebSocketServer({ noServer: true });
    this.server.on("upgrade", (request, socket, head) => {
      const requestUrl = new URL(request.url ?? "/", "http://127.0.0.1");
      const authorized = requestUrl.pathname === `/devtools/browser/${this.pathToken}` && this.authorized(request);
      if (!authorized) {
        socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }
      const scopeId = requestUrl.searchParams.get("scope")?.trim() || DEFAULT_BROWSER_SCOPE_ID;
      this.socketServer.handleUpgrade(request, socket, head, (webSocket) => this.acceptClient(webSocket, scopeId));
    });
  }

  private authorized(request: { headers: { authorization?: string } }): boolean {
    const expected = Buffer.from(`Bearer ${this.token}`);
    const actual = Buffer.from(request.headers.authorization ?? "");
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  }

  async start(): Promise<void> {
    if (this.port) return;
    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(0, "127.0.0.1", () => {
        this.server.off("error", reject);
        const address = this.server.address();
        if (!address || typeof address === "string") return reject(new Error("无法启动内置浏览器 CDP 桥。"));
        this.port = address.port;
        resolve();
      });
    });
  }

  endpoint(): string {
    if (!this.port) throw new Error("内置浏览器 CDP 桥尚未启动。");
    return `ws://127.0.0.1:${this.port}/devtools/browser/${this.pathToken}`;
  }

  async dispose(): Promise<void> {
    for (const client of this.clients.values()) client.socket.close(1001, "Spark Agent 正在关闭");
    this.clients.clear();
    await new Promise<void>((resolve) => this.socketServer.close(() => resolve()));
    if (this.server.listening) await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  announceCreated(tab: BrowserTab): void {
    if (!tab.announced) return;
    for (const client of this.clients.values()) {
      if (client.scopeId !== tab.scopeId) continue;
      this.installDebuggerRelay(client, tab);
      if (client.discover) {
        this.send(client, { method: "Target.targetCreated", params: { targetInfo: browserTargetInfo(tab, "tab") } });
        this.send(client, { method: "Target.targetCreated", params: { targetInfo: browserTargetInfo(tab, "page") } });
      }
      if (client.autoAttach) this.attachTab(client, tab);
    }
  }

  announceChanged(tab: BrowserTab): void {
    for (const client of this.clients.values()) {
      if (client.scopeId !== tab.scopeId || !client.discover) continue;
      this.send(client, { method: "Target.targetInfoChanged", params: { targetInfo: browserTargetInfo(tab, "tab") } });
      this.send(client, { method: "Target.targetInfoChanged", params: { targetInfo: browserTargetInfo(tab, "page") } });
    }
  }

  announceDestroyed(tab: BrowserTab): void {
    for (const client of this.clients.values()) {
      if (client.scopeId !== tab.scopeId) continue;
      const sessions = client.sessions.get(tab.id);
      if (sessions?.pageAttached) {
        this.send(client, { method: "Target.detachedFromTarget", sessionId: sessions.tabSessionId, params: { sessionId: sessions.pageSessionId, targetId: tab.pageTargetId } });
      }
      if (sessions) this.send(client, { method: "Target.detachedFromTarget", params: { sessionId: sessions.tabSessionId, targetId: tab.tabTargetId } });
      if (client.discover) {
        this.send(client, { method: "Target.targetDestroyed", params: { targetId: tab.pageTargetId } });
        this.send(client, { method: "Target.targetDestroyed", params: { targetId: tab.tabTargetId } });
      }
      client.sessions.delete(tab.id);
      this.deleteTabSessions(client.directSessions, tab.id);
      this.deleteTabSessions(client.childSessions, tab.id);
      this.removeDebuggerRelay(client, tab.id, tab);
    }
  }

  private deleteTabSessions(sessions: Map<string, string>, tabId: string): void {
    for (const [sessionId, ownerTabId] of sessions) {
      if (ownerTabId === tabId) sessions.delete(sessionId);
    }
  }

  /**
   * Relay teardown is best-effort: Electron may emit `destroyed` before this
   * lifecycle record is cleaned up, and accessing `.debugger` on that stale
   * WebContents throws "Object has been destroyed". A guest can also disappear
   * between `isDestroyed()` and `off()`, so the final access stays guarded.
   */
  private removeDebuggerRelay(client: CdpClient, tabId: string, tab = this.host.tabById(tabId)): void {
    const listener = client.debuggerListeners.get(tabId);
    client.debuggerListeners.delete(tabId);
    const guest = tab?.guest;
    if (!listener || !guest) return;
    detachDebuggerListener(guest, listener);
  }

  private acceptClient(socket: WebSocket, scopeId: string): void {
    const client: CdpClient = {
      id: randomUUID(), scopeId, socket, discover: false, autoAttach: false,
      sessions: new Map(), directSessions: new Map(), childSessions: new Map(), debuggerListeners: new Map(),
    };
    this.clients.set(client.id, client);
    this.host.onClientConnected(scopeId);
    for (const tab of this.host.cdpTabs(scopeId)) this.installDebuggerRelay(client, tab);
    socket.on("message", (data) => { void this.handleClientMessage(client, data); });
    socket.once("close", () => this.removeClient(client));
    socket.once("error", () => this.removeClient(client));
  }

  private remember(method: string): void {
    this.recent.push({ ts: Date.now(), method });
    if (this.recent.length > RECENT_COMMAND_LIMIT) this.recent.splice(0, this.recent.length - RECENT_COMMAND_LIMIT);
  }

  /** Recent agent commands, newest last, each with how long ago it was sent. */
  recentCommands(): Array<{ method: string; msAgo: number }> {
    const now = Date.now();
    return this.recent.map((entry) => ({ method: entry.method, msAgo: now - entry.ts }));
  }

  private removeClient(client: CdpClient): void {
    if (!this.clients.delete(client.id)) return;
    for (const tabId of [...client.debuggerListeners.keys()]) this.removeDebuggerRelay(client, tabId);
    client.directSessions.clear();
    client.childSessions.clear();
  }

  private installDebuggerRelay(client: CdpClient, tab: BrowserTab): void {
    if (client.scopeId !== tab.scopeId || client.debuggerListeners.has(tab.id)) return;
    const listener = (_event: Event, method: string, params: unknown, sessionId?: string): void => {
      const sessions = client.sessions.get(tab.id);
      const directSessionIds = [...client.directSessions]
        .filter(([, tabId]) => tabId === tab.id)
        .map(([directSessionId]) => directSessionId);
      const hasChildSession = sessionId ? client.childSessions.get(sessionId) === tab.id : false;
      if (!sessions?.pageAttached && directSessionIds.length === 0 && !hasChildSession) return;
      // 页面开始拖了：用户拖的、或者 Agent 没说要自己接的，由宿主接着办，不转给 Agent。
      if (method === "Input.dragIntercepted" && !this.host.pageDrags.relayToAgent(this.host.guestOf(tab))) return;
      const payload = params && typeof params === "object" ? params as Record<string, unknown> : {};
      const childSessionId = typeof payload.sessionId === "string" ? payload.sessionId : undefined;
      if (method === "Target.attachedToTarget" && childSessionId) client.childSessions.set(childSessionId, tab.id);
      if (sessionId && client.childSessions.get(sessionId) === tab.id) {
        this.send(client, { method, params: payload, sessionId });
      } else {
        if (sessions?.pageAttached) this.send(client, { method, params: payload, sessionId: sessions.pageSessionId });
        for (const directSessionId of directSessionIds) this.send(client, { method, params: payload, sessionId: directSessionId });
      }
      if (method === "Target.detachedFromTarget" && childSessionId) client.childSessions.delete(childSessionId);
    };
    this.host.guestOf(tab).debugger.on("message", listener);
    client.debuggerListeners.set(tab.id, listener as (...args: unknown[]) => void);
  }

  private async handleClientMessage(client: CdpClient, data: RawData): Promise<void> {
    let request: CdpRequest | undefined;
    try {
      request = JSON.parse(data.toString()) as CdpRequest;
      this.log("←", request.method, request.sessionId ?? "root");
      if (typeof request.method === "string") this.remember(request.method);
      if (!Number.isInteger(request.id) || typeof request.method !== "string") throw new Error("无效的 CDP 请求。");
      const result = await this.executeCdp(client, request);
      this.send(client, { id: request.id, result: result ?? {}, ...(request.sessionId ? { sessionId: request.sessionId } : {}) });
    } catch (error) {
      if (request?.id !== undefined) {
        this.send(client, { id: request.id, error: responseError(error), ...(request.sessionId ? { sessionId: request.sessionId } : {}) });
      }
    }
  }

  private async executeCdp(client: CdpClient, request: CdpRequest): Promise<unknown> {
    const params = request.params ?? {};
    if (!request.sessionId) return this.executeRootCommand(client, request.method, params);
    const located = this.tabForSession(client, request.sessionId);
    if (!located) throw new Error(`未知的内置浏览器 CDP session：${request.sessionId}`);
    const { tab, sessions, kind } = located;
    if (kind === "tab") {
      if (request.method === "Target.setAutoAttach") {
        this.attachPage(client, tab, sessions);
        return {};
      }
      if (request.method === "Runtime.runIfWaitingForDebugger" || request.method === "Target.detachFromTarget") return {};
    }
    if (kind === "direct") {
      if (request.method === "Target.detachFromTarget") {
        client.directSessions.delete(request.sessionId);
        return {};
      }
      // Electron reports its own target type here. Lighthouse only registers page/iframe/
      // worker targets, so expose the same synthetic page identity used when the
      // direct session was attached.
      if (isDirectPageTargetInfoRequest(request.method, params, tab.pageTargetId)) {
        return { targetInfo: browserTargetInfo(tab, "page") };
      }
    }
    if (isTabActivationCommand(request.method)) {
      // Agent 把这张切到前台：算它在操作（面板亮「正在操作」）。这条命令
      // 在这里就答完了，走不到 executePageCommand 里的 isAgentTabUse，所以在这儿记。
      this.host.noteAgentUse(tab);
      this.host.selectTab(tab.id, tab.scopeId);
      return {};
    }
    if (request.method === "Browser.close") return {};
    if (request.method === "Browser.getWindowForTarget") return this.host.windowForTab(tab);
    if (request.method === "Browser.setContentsSize") return this.host.setContentsSize(tab, params);
    if (request.method === "Emulation.clearDeviceMetricsOverride") {
      delete tab.emulatedSize;
      await this.host.applyViewportOverride(tab);
      return {};
    }
    if (request.method === "WebMCP.enable" || request.method === "WebMCP.disable") return {};
    if (request.method === "WebMCP.invokeTool" || request.method === "WebMCP.cancelInvocation") {
      throw new Error("内置浏览器暂不支持网页注册的 WebMCP 工具。");
    }
    return this.executePageCommand(tab, kind, request.method, params, request.sessionId);
  }

  private async executePageCommand(
    tab: BrowserTab,
    kind: "tab" | "page" | "direct" | "child",
    method: string,
    params: Record<string, unknown>,
    sessionId: string,
  ): Promise<unknown> {
    if (isAgentTabUse(method)) this.host.noteAgentUse(tab);
    if (/^Input\.(dispatch(Mouse|Touch|Drag)Event|emulateTouchFromMouseEvent|synthesize)/.test(method)) {
      this.host.noteAgentPointer(tab);
    }
    const guest = this.host.guestOf(tab);
    const childSession = kind === "child" ? sessionId : undefined;
    // 页面「以为自己有焦点」这个开关 Agent 和用户共用：Agent 要关的时候用户可能正在页面
    // 里打字，所以不直接转给页面，交给宿主和用户那边合起来算。
    if (method === "Emulation.setFocusEmulationEnabled" && !childSession) {
      await this.host.setAgentFocusEmulation(tab, params.enabled === true);
      return {};
    }
    if (!childSession && isSharedStateReset(method, params)) return {};
    // 拖拽拦截同样共用：Agent 开关只记下来（见 browser-page-drags.ts）；它拖着页面里的东西时，
    // 鼠标移动、松手换成拖拽送进去。
    if (method === "Input.setInterceptDrags" && !childSession) {
      this.host.pageDrags.setAgentIntercepts(guest, params.enabled === true);
      return {};
    }
    if (method === "Input.dispatchMouseEvent" && !childSession && await this.host.pageDrags.agentMouse(guest, params)) return {};
    if (method === "Input.dispatchKeyEvent" && !childSession && await this.host.pageDrags.agentKey(guest, params)) return {};
    const normalizedParams = method === "Page.navigate" && typeof params.url === "string"
      ? { ...params, url: normalizeBrowserUrl(params.url) }
      : params;
    // Electron can replace the page's main frame during Page.reload. A same-
    // URL Page.navigate has reload semantics without destroying the target.
    const routed = routePageCommand(
      method,
      normalizedParams,
      normalizeBrowserUrl(guest.getURL() || DEFAULT_BROWSER_URL),
    );
    const { method: command, params: commandParams, resetCache } = routed;
    this.host.attachDebugger(tab);
    const woke = await this.host.beginTabCommand?.(tab, command, commandParams) === true;
    const blankNavigation = method === "Page.navigate" && !childSession && (!params.frameId || params.frameId === tab.pageTargetId)
      && commandParams.url === DEFAULT_BROWSER_URL && tab.owner === "agent" && guest.getURL() !== DEFAULT_BROWSER_URL
      && tab.userInputAt !== undefined ? { previousInput: tab.userInputAt } : undefined;
    if (blankNavigation) tab.blankNavigation = blankNavigation;
    const startedAt = Date.now();
    try {
      if (resetCache) await guest.debugger.sendCommand("Network.setCacheDisabled", { cacheDisabled: true }, childSession);
      const result = await guest.debugger.sendCommand(command, commandParams, childSession);
      if (blankNavigation && tab.blankNavigation === blankNavigation && result?.errorText) delete tab.blankNavigation;
      if (tab.pendingReveal && !childSession && (method === "Runtime.callFunctionOn" || method === "Runtime.evaluate"
        || method === "Page.setDocumentContent")) this.host.onAgentScript(tab);
      this.log("✓", `${method}${command === method ? "" : ` → ${command}`}`, sessionId);
      return result;
    } catch (error) {
      if (blankNavigation && tab.blankNavigation === blankNavigation) delete tab.blankNavigation;
      this.log("✗", method, error);
      const hinted = unresponsiveTabHint(error, tab.unresponsive === true);
      if (hinted) this.host.onCdpCommandTimeout?.(tab, command, Date.now() - startedAt, error);
      throw hinted ?? error;
    } finally {
      if (woke) this.host.endTabCommand?.(tab);
      if (resetCache) {
        void guest.debugger.sendCommand("Network.setCacheDisabled", { cacheDisabled: false }, childSession)
          .catch((error) => this.log("✗", "Network.setCacheDisabled(reset)", error));
      }
    }
  }

  /** Adopt only an untouched automatic placeholder; explicit blank pages remain independent. */
  private async adoptBlankTab(url: string | undefined, activate: boolean, scopeId: string): Promise<BrowserTab | undefined> {
    const blank = this.host.blankPlaceholder(scopeId);
    if (!blank) return undefined;
    // Reserve before awaiting so concurrent creates cannot both adopt this page.
    blank.implicit = false;
    const guest = this.host.guestOf(blank);
    try {
      if (await guest.executeJavaScript(EMPTY_BROWSER_DOCUMENT) !== true) return undefined;
    } catch {
      // A close or navigation can invalidate the document while the check runs.
      return undefined;
    }
    // The probe yielded: a user may have started interacting or navigating meanwhile.
    if (blank.phase !== "ready" || blank.scopeId !== scopeId || blank.userInputAt !== undefined
      || guest.isDestroyed() || guest.isLoading() || guest.getURL() !== DEFAULT_BROWSER_URL) return undefined;
    // 垫出来的空白页被 Agent 拿去用了，就是 Agent 的页。
    blank.owner = "agent";
    blank.lastUsedAt = Date.now();
    this.host.onAgentBlankAdopted(blank, activate);
    blank.phase = "loading";
    this.host.syncTabPower?.(blank);
    try {
      const destination = normalizeBrowserUrl(url);
      if (destination !== DEFAULT_BROWSER_URL) await guest.loadURL(destination);
    } finally {
      if (blank.phase === "loading") {
        blank.phase = "ready";
        this.host.syncTabPower?.(blank);
      }
    }
    this.announceChanged(blank);
    return blank;
  }

  private async executeRootCommand(client: CdpClient, method: string, params: Record<string, unknown>): Promise<unknown> {
    if (method === "Target.getBrowserContexts") return { browserContextIds: [browserContextId(client.scopeId)] };
    if (method === "Browser.getVersion") {
      // A read-only version query must not leave a new blank tab behind.
      return this.host.browserVersion(client.scopeId);
    }
    if (method === "Target.setDiscoverTargets") {
      // 不再为了「有个页面」先垫一张：Agent 还没有自己的标签页时，目标列表就是空的，
      // 它要用浏览器会 new_page。垫一张只会在用户的标签条上多出一张没人要的空白页。
      client.discover = params.discover === true;
      if (client.discover) this.announceAllTargets(client);
      return {};
    }
    if (method === "Target.setAutoAttach") {
      client.autoAttach = params.autoAttach === true;
      if (client.autoAttach) for (const tab of this.host.cdpTabs(client.scopeId)) this.attachTab(client, tab);
      return {};
    }
    if (method === "Target.getTargets") return { targetInfos: this.allTargetInfos(client.scopeId) };
    if (method === "Target.getTargetInfo") {
      const requestedId = typeof params.targetId === "string" ? params.targetId : BROWSER_TARGET_ID;
      return { targetInfo: this.findTargetInfo(requestedId, client.scopeId) };
    }
    if (method === "Target.createTarget") {
      this.host.onAgentCommand(client.scopeId);
      const url = typeof params.url === "string" ? params.url : undefined;
      const activate = params.background !== true;
      const tab = await this.adoptBlankTab(url, activate, client.scopeId)
        ?? await this.host.createTab(url, activate, client.scopeId);
      // Creation started above. A cancellation while awaiting the target
      // must not be undone by treating its completion as new activity.
      this.host.noteAgentUse(tab, true);
      return { targetId: tab.pageTargetId };
    }
    if (method === "Target.activateTarget") {
      const tab = this.findTabByTarget(String(params.targetId ?? ""), client.scopeId);
      if (tab) {
        this.host.noteAgentUse(tab);
        this.host.selectTab(tab.id, client.scopeId);
      }
      return {};
    }
    if (method === "Target.closeTarget") {
      const tab = this.findTabByTarget(String(params.targetId ?? ""), client.scopeId);
      if (tab) this.host.closeTab(tab.id, client.scopeId);
      return { success: Boolean(tab) };
    }
    if (method === "Target.attachToTarget") {
      const tab = this.findTabByTarget(String(params.targetId ?? ""), client.scopeId);
      if (!tab) throw new Error("目标标签页不存在。");
      if (params.targetId === tab.pageTargetId) {
        this.ensureClientSessions(client, tab);
        const sessionId = `direct-session-${client.id.slice(0, 8)}-${randomUUID()}`;
        client.directSessions.set(sessionId, tab.id);
        this.send(client, {
          method: "Target.attachedToTarget",
          params: { sessionId, targetInfo: browserTargetInfo(tab, "page"), waitingForDebugger: false },
        });
        return { sessionId };
      }
      const sessions = this.ensureClientSessions(client, tab);
      this.attachTab(client, tab);
      return { sessionId: sessions.tabSessionId };
    }
    if (method === "Target.detachFromTarget" && typeof params.sessionId === "string") {
      client.directSessions.delete(params.sessionId);
      return {};
    }
    if (method === "Browser.close") return {};
    if (method === "Browser.getWindowBounds") {
      const tab = this.findTabByWindowId(params.windowId, client.scopeId) ?? await this.host.ensureActiveTab(client.scopeId);
      return { bounds: this.host.windowBounds(tab) };
    }
    if (method === "Browser.setWindowBounds") {
      const tab = this.findTabByWindowId(params.windowId, client.scopeId) ?? await this.host.ensureActiveTab(client.scopeId);
      const bounds = params.bounds && typeof params.bounds === "object" ? params.bounds as Record<string, unknown> : {};
      if (typeof bounds.width === "number" && typeof bounds.height === "number") await this.host.setContentsSize(tab, bounds);
      return {};
    }
    if (method === "Browser.getWindowForTarget") {
      const requested = typeof params.targetId === "string" ? this.findTabByTarget(params.targetId, client.scopeId) : undefined;
      return this.host.windowForTab(requested ?? await this.host.ensureActiveTab(client.scopeId));
    }
    if (method === "Browser.setContentsSize") {
      const tab = this.findTabByWindowId(params.windowId, client.scopeId) ?? await this.host.ensureActiveTab(client.scopeId);
      return this.host.setContentsSize(tab, params);
    }
    // 其余的根命令转给一张页面答。点名了哪张就给哪张；没点名先用 Agent 自己开的，免得
    // 动到用户正看着的页。不为了答一条根命令凭空开一张：Puppeteer 会不停地问
    // Target.getDevToolsTarget 这类命令，每问一次就多一张空白页的话，标签条上会冒出一排
    // 谁也没要的空白页。
    const named = typeof params.targetId === "string" ? this.findTabByTarget(params.targetId, client.scopeId) : undefined;
    const ready = this.host.cdpTabs(client.scopeId).filter((item) => item.phase === "ready");
    const tab = named ?? ready.find((item) => item.owner === "agent") ?? ready[0];
    if (!tab) throw new Error("内置浏览器里还没有页面，先用 new_page 打开一个。");
    this.installDebuggerRelay(client, tab);
    this.host.attachDebugger(tab);
    const woke = await this.host.beginTabCommand?.(tab, method, params) === true;
    const startedAt = Date.now();
    try {
      return await this.host.guestOf(tab).debugger.sendCommand(method, params);
    } catch (error) {
      const hinted = unresponsiveTabHint(error, tab.unresponsive === true);
      if (hinted) this.host.onCdpCommandTimeout?.(tab, method, Date.now() - startedAt, error);
      throw hinted ?? error;
    } finally {
      if (woke) this.host.endTabCommand?.(tab);
    }
  }

  private ensureClientSessions(client: CdpClient, tab: BrowserTab): ClientTabSessions {
    let sessions = client.sessions.get(tab.id);
    if (!sessions) {
      const suffix = `${client.id.slice(0, 8)}-${tab.id.slice(0, 8)}`;
      sessions = { tabSessionId: `tab-session-${suffix}`, pageSessionId: `page-session-${suffix}`, pageAttached: false };
      client.sessions.set(tab.id, sessions);
    }
    return sessions;
  }

  private attachTab(client: CdpClient, tab: BrowserTab): void {
    const sessions = this.ensureClientSessions(client, tab);
    this.send(client, {
      method: "Target.attachedToTarget",
      params: { sessionId: sessions.tabSessionId, targetInfo: browserTargetInfo(tab, "tab"), waitingForDebugger: false },
    });
  }

  private attachPage(client: CdpClient, tab: BrowserTab, sessions = this.ensureClientSessions(client, tab)): void {
    if (sessions.pageAttached) return;
    sessions.pageAttached = true;
    this.send(client, {
      method: "Target.attachedToTarget",
      sessionId: sessions.tabSessionId,
      params: { sessionId: sessions.pageSessionId, targetInfo: browserTargetInfo(tab, "page"), waitingForDebugger: false },
    });
  }

  private announceAllTargets(client: CdpClient): void {
    this.send(client, { method: "Target.targetCreated", params: { targetInfo: this.browserTargetInfo() } });
    for (const tab of this.host.cdpTabs(client.scopeId)) {
      this.send(client, { method: "Target.targetCreated", params: { targetInfo: browserTargetInfo(tab, "tab") } });
      this.send(client, { method: "Target.targetCreated", params: { targetInfo: browserTargetInfo(tab, "page") } });
    }
  }

  private browserTargetInfo(): Record<string, unknown> {
    return { targetId: BROWSER_TARGET_ID, type: "browser", title: "Spark Agent", url: "", attached: true, canAccessOpener: false };
  }

  private allTargetInfos(scopeId: string): Array<Record<string, unknown>> {
    return [
      this.browserTargetInfo(),
      ...this.host.cdpTabs(scopeId).flatMap((tab) => [browserTargetInfo(tab, "tab"), browserTargetInfo(tab, "page")]),
    ];
  }

  private findTargetInfo(id: string, scopeId: string): Record<string, unknown> {
    if (id === BROWSER_TARGET_ID) return this.browserTargetInfo();
    const tab = this.findTabByTarget(id, scopeId);
    if (!tab) throw new Error("目标不存在。");
    return browserTargetInfo(tab, id === tab.tabTargetId ? "tab" : "page");
  }

  private findTabByTarget(id: string, scopeId: string): BrowserTab | undefined {
    return this.host.cdpTabs(scopeId).find((tab) => tab.tabTargetId === id || tab.pageTargetId === id);
  }

  private findTabByWindowId(value: unknown, scopeId: string): BrowserTab | undefined {
    if (typeof value !== "number" || !Number.isInteger(value)) return undefined;
    return this.host.cdpTabs(scopeId).find((tab) => tab.guest?.id === value);
  }

  private tabForSession(client: CdpClient, sessionId: string): {
    tab: BrowserTab;
    sessions: ClientTabSessions;
    kind: "tab" | "page" | "direct" | "child";
  } | undefined {
    for (const [tabId, sessions] of client.sessions) {
      const tab = this.host.tabById(tabId);
      if (!tab || tab.scopeId !== client.scopeId) continue;
      if (sessions.tabSessionId === sessionId) return { tab, sessions, kind: "tab" };
      if (sessions.pageSessionId === sessionId) return { tab, sessions, kind: "page" };
    }
    const directTabId = client.directSessions.get(sessionId);
    const directTab = directTabId ? this.host.tabById(directTabId) : undefined;
    const directSessions = directTabId ? client.sessions.get(directTabId) : undefined;
    if (directTab?.scopeId === client.scopeId && directSessions) return { tab: directTab, sessions: directSessions, kind: "direct" };
    const childTabId = client.childSessions.get(sessionId);
    const childTab = childTabId ? this.host.tabById(childTabId) : undefined;
    const childSessions = childTabId ? client.sessions.get(childTabId) : undefined;
    return childTab?.scopeId === client.scopeId && childSessions ? { tab: childTab, sessions: childSessions, kind: "child" } : undefined;
  }

  private send(client: CdpClient, value: Record<string, unknown>): void {
    this.log("→", value.method ?? `#${value.id}`, value.sessionId ?? "root");
    if (client.socket.readyState === 1) client.socket.send(JSON.stringify(value));
  }

  private log(direction: string, subject: unknown, detail: unknown): void {
    // The timestamp is what lets a reader line these up against the window
    // activation log and see which command raised the app.
    if (process.env.COILCOIL_BROWSER_CDP_LOG === "1") console.error(`[browser-cdp ${Date.now()}] ${direction}`, subject, detail);
  }
}
