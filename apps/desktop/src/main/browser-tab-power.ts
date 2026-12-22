import { isAgentTabUse } from "./browser-agent-tabs";
import type { BrowserTab } from "./browser-runtime-types";
import { safeUrlOrigin, type BrowserTabOwnerInfo } from "./process-health";

/** 没人看、Agent 也停手这么久以后，把后台标签页交回 Chromium 节流省电。 */
export const BACKGROUND_THROTTLE_IDLE_MS = 15_000;

/**
 * `chrome-devtools-mcp` 列页面时会顺手给每张标签页发只读 `document.title` 的脚本，
 * 这种探针不该把闲置后台页重新唤醒。
 */
const PASSIVE_TITLE_SCRIPT = /^\s*(?:\(\)\s*=>\s*\{?\s*(?:return\s+)?document\.title;?\s*\}?|function\s*\(\)\s*\{\s*return\s+document\.title;?\s*\}|document\.title)\s*$/;

export function isPassiveTitleProbe(method: string, params: Record<string, unknown>): boolean {
  if (method === "Runtime.evaluate" && typeof params.expression === "string") {
    return PASSIVE_TITLE_SCRIPT.test(params.expression);
  }
  if (method === "Runtime.callFunctionOn" && typeof params.functionDeclaration === "string") {
    return PASSIVE_TITLE_SCRIPT.test(params.functionDeclaration);
  }
  return false;
}

/** 哪些 CDP 页面命令在执行期间需要让后台标签页先退出节流、以全速响应。 */
export function isBackgroundWakeCommand(method: string, params: Record<string, unknown> = {}): boolean {
  if (isPassiveTitleProbe(method, params)) return false;
  if (isAgentTabUse(method)) return true;
  if (method === "Emulation.setFocusEmulationEnabled") return false;
  return /^(Runtime\.(evaluate|callFunctionOn)|Page\.(printToPDF|setDocumentContent|handleJavaScriptDialog)|DOM\.|Tracing\.|Emulation\.|Performance\.)/.test(method);
}

/** 网页主线程无响应或协议超时时，补上明确提示，避免 Agent 把僵尸页留在后台继续堆新页。 */
export function unresponsiveTabHint(error: unknown, tabUnresponsive: boolean): Error | undefined {
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes("CLOSE_FROZEN_TAB")) return undefined;
  if (!tabUnresponsive && !/protocolTimeout|timed out/i.test(message)) return undefined;
  return new Error(
    `${message}\n[CoilCoil:CLOSE_FROZEN_TAB] 该标签页主线程已无响应，请先关闭此标签页（close / devtools.close_page）再重开，避免卡死页面滞留后台消耗 CPU。`,
  );
}

/** 只列出省电与无响应检测用到的 WebContents 能力，方便脱离 Electron 单测。 */
export interface PowerGuest {
  isDestroyed(): boolean;
  setBackgroundThrottling?(allowed: boolean): void;
  debugger: {
    isAttached(): boolean;
    sendCommand(method: string, params?: Record<string, unknown>): Promise<unknown>;
  };
  on(event: "unresponsive" | "responsive", listener: () => void): unknown;
  off?(event: "unresponsive" | "responsive", listener: () => void): unknown;
}

/**
 * 离屏标签页的动态后台节流、焦点模拟收放与无响应跟踪。
 *
 * `setFrameRate(1)` 只限得住图形帧率和 `requestAnimationFrame`，管不住后台页面的
 * `setInterval` / `setTimeout` / 轮询脚本。这里在不影响正在看或正在操作的页面的前提下，
 * 让既没人看、Agent 也已经离开的后台页动态切回 `setBackgroundThrottling(true)`，并暂挂
 * Agent 侧的焦点模拟；一旦用户或 Agent 再次用到它，立刻同步切回全速。
 */
export class BrowserTabPower {
  private displayed = true;
  private readonly inFlight = new Map<string, number>();
  private readonly throttleIdle = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly throttled = new Map<string, boolean>();
  private readonly focusChains = new Map<string, Promise<void>>();
  private readonly guestCleanups = new Map<string, () => void>();
  private readonly windowCleanups: Array<() => void> = [];

  constructor(
    private readonly tabs: ReadonlyMap<string, BrowserTab>,
    private readonly deps: {
      isWatched(tab: BrowserTab): boolean;
      onUnresponsive(tab: BrowserTab): void;
      onResponsive(tab: BrowserTab): void;
      onThrottleChange?(tab: BrowserTab, throttled: boolean): void;
      idleMs?: number;
      now?: () => number;
    },
  ) {}

  setDisplayed(displayed: boolean): void {
    if (this.displayed === displayed) return;
    this.displayed = displayed;
    this.refreshAll();
  }

  /** 绑定主窗口显示/隐藏/最小化监听，并在 dispose 时自动解绑，防止监听器泄漏。 */
  attachWindow(
    window: {
      isDestroyed(): boolean;
      isVisible(): boolean;
      isMinimized(): boolean;
      on(event: "hide" | "minimize" | "show" | "restore", listener: () => void): unknown;
      off(event: "hide" | "minimize" | "show" | "restore", listener: () => void): unknown;
    },
    onDisplayedChange?: (displayed: boolean) => void,
  ): void {
    const bind = (event: "hide" | "minimize" | "show" | "restore", covered: boolean): void => {
      const listener = (): void => {
        const displayed = !covered && !window.isDestroyed() && window.isVisible() && !window.isMinimized();
        onDisplayedChange?.(displayed);
        this.setDisplayed(displayed);
      };
      window.on(event, listener);
      this.windowCleanups.push(() => {
        if (!window.isDestroyed()) window.off(event, listener);
      });
    };
    bind("hide", true);
    bind("minimize", true);
    bind("show", false);
    bind("restore", false);
  }

  /** 调试器重新附着后 Chromium 会复位焦点模拟状态，这里清掉 applied 并重新同步。 */
  noteDebuggerAttached(tab: BrowserTab): void {
    if (tab.focusEmulation) tab.focusEmulation.applied = false;
    this.syncTab(tab);
  }

  /** 挂上页面无响应监听；页面恢复或销毁时一并清理。 */
  watchGuest(tab: BrowserTab, guest: PowerGuest): void {
    this.unwatchGuest(tab.id);
    const onUnresponsive = (): void => {
      if (this.tabs.get(tab.id) !== tab || (tab.guest as unknown) !== guest || tab.unresponsive) return;
      tab.unresponsive = true;
      this.deps.onUnresponsive(tab);
    };
    const onResponsive = (): void => {
      if (this.tabs.get(tab.id) !== tab || (tab.guest as unknown) !== guest || !tab.unresponsive) return;
      tab.unresponsive = false;
      this.deps.onResponsive(tab);
    };
    guest.on("unresponsive", onUnresponsive);
    guest.on("responsive", onResponsive);
    this.guestCleanups.set(tab.id, () => {
      if (!guest.isDestroyed() && typeof guest.off === "function") {
        guest.off("unresponsive", onUnresponsive);
        guest.off("responsive", onResponsive);
      }
    });
  }

  /** Agent 刚对这张页做过有意图的操作：保活一段宽限期，到期若仍在后台再转入节流。 */
  noteAgentActivity(tab: BrowserTab): void {
    const idleMs = this.deps.idleMs ?? BACKGROUND_THROTTLE_IDLE_MS;
    tab.agentAwakeAt = this.now();
    this.syncTab(tab);
    clearTimeout(this.throttleIdle.get(tab.id));
    this.throttleIdle.set(tab.id, setTimeout(() => {
      this.throttleIdle.delete(tab.id);
      if (this.tabs.get(tab.id) === tab) this.syncTab(tab);
    }, idleMs + 50));
  }

  /** 正在跑需要页面全速响应的 CDP 命令时，执行期间先解除后台节流。 */
  beginCommand(tab: BrowserTab, method: string, params: Record<string, unknown> = {}): boolean {
    if (!isBackgroundWakeCommand(method, params)) return false;
    this.inFlight.set(tab.id, (this.inFlight.get(tab.id) ?? 0) + 1);
    this.syncTab(tab);
    return true;
  }

  /** 解除后台节流并等待挂起的焦点模拟恢复完成，避免后续 CDP 命令抢跑。 */
  async beginCommandAsync(tab: BrowserTab, method: string, params: Record<string, unknown> = {}): Promise<boolean> {
    if (!this.beginCommand(tab, method, params)) return false;
    const pending = this.focusChains.get(tab.id);
    if (pending) await pending;
    return true;
  }

  endCommand(tab: BrowserTab): void {
    const next = (this.inFlight.get(tab.id) ?? 0) - 1;
    if (next > 0) this.inFlight.set(tab.id, next);
    else this.inFlight.delete(tab.id);
    if (this.tabs.get(tab.id) === tab) this.syncTab(tab);
  }

  /**
   * 页面「以为自己有焦点」：用户点进面板时开着；Agent 要开着但页面已经转入后台节流时
   * 暂时收起，下次被唤醒时立刻恢复。
   */
  async setFocusEmulation(tab: BrowserTab, who: "agent" | "user", enabled: boolean): Promise<void> {
    const state = tab.focusEmulation ?? { agent: false, user: false, applied: false };
    state[who] = enabled;
    tab.focusEmulation = state;
    await this.syncTabAsync(tab);
  }

  shouldThrottle(tab: BrowserTab): boolean {
    if (tab.phase !== "ready" || tab.documentLoading === true) return false;
    if (this.displayed && this.deps.isWatched(tab)) return false;
    if (tab.focusEmulation?.user) return false;
    if ((this.inFlight.get(tab.id) ?? 0) > 0) return false;
    const idleMs = this.deps.idleMs ?? BACKGROUND_THROTTLE_IDLE_MS;
    if (tab.agentAwakeAt !== undefined && this.now() - tab.agentAwakeAt < idleMs) return false;
    return true;
  }

  isThrottled(tabId: string): boolean {
    return this.throttled.get(tabId) === true;
  }

  /** 供主进程健康采样器把高 CPU 的 Chromium 渲染进程关联到对应网页域名。 */
  healthTabInfo(): BrowserTabOwnerInfo[] {
    return [...this.tabs.values()].map((tab) => {
      const guest = tab.guest && !tab.guest.isDestroyed() ? tab.guest : undefined;
      return {
        tabId: tab.id,
        owner: tab.owner,
        throttled: this.throttled.get(tab.id) === true,
        unresponsive: tab.unresponsive === true,
        origin: safeUrlOrigin(guest?.getURL()),
        pid: guest?.getOSProcessId(),
      };
    });
  }

  refreshAll(): void {
    for (const tab of this.tabs.values()) this.syncTab(tab);
  }

  syncTab(tab: BrowserTab): void {
    void this.syncTabAsync(tab);
  }

  private syncTabAsync(tab: BrowserTab): Promise<void> {
    if (tab.phase === "closing") return Promise.resolve();
    const guest = tab.guest as PowerGuest | undefined;
    if (!guest || guest.isDestroyed()) return Promise.resolve();
    const next = this.shouldThrottle(tab);
    const prev = this.throttled.get(tab.id) ?? false;
    if (next !== prev) {
      this.throttled.set(tab.id, next);
      if (typeof guest.setBackgroundThrottling === "function") guest.setBackgroundThrottling(next);
      this.deps.onThrottleChange?.(tab, next);
    }
    if (!tab.focusEmulation) return Promise.resolve();
    const previous = this.focusChains.get(tab.id) ?? Promise.resolve();
    const run = previous.then(async () => {
      if (tab.phase === "closing" || this.tabs.get(tab.id) !== tab) return;
      const currentGuest = tab.guest as PowerGuest | undefined;
      const focus = tab.focusEmulation;
      if (!focus || !currentGuest || currentGuest.isDestroyed() || !currentGuest.debugger.isAttached()) return;
      const wanted = focus.user || (focus.agent && !this.shouldThrottle(tab));
      if (wanted === focus.applied) return;
      focus.applied = wanted;
      try {
        await currentGuest.debugger.sendCommand("Emulation.setFocusEmulationEnabled", { enabled: wanted });
      } catch (error) {
        if (focus.applied === wanted) focus.applied = !wanted;
        console.warn("[browser] 切换页面焦点失败", error instanceof Error ? error.message : error);
      }
    });
    const tracked = run.finally(() => {
      if (this.focusChains.get(tab.id) === tracked) this.focusChains.delete(tab.id);
    });
    this.focusChains.set(tab.id, tracked);
    return tracked;
  }

  forget(tabId: string): void {
    clearTimeout(this.throttleIdle.get(tabId));
    this.throttleIdle.delete(tabId);
    this.inFlight.delete(tabId);
    this.throttled.delete(tabId);
    this.focusChains.delete(tabId);
    this.unwatchGuest(tabId);
  }

  dispose(): void {
    for (const timer of this.throttleIdle.values()) clearTimeout(timer);
    this.throttleIdle.clear();
    this.inFlight.clear();
    this.throttled.clear();
    this.focusChains.clear();
    for (const cleanup of this.guestCleanups.values()) cleanup();
    this.guestCleanups.clear();
    for (const cleanup of this.windowCleanups.splice(0)) cleanup();
  }

  private unwatchGuest(tabId: string): void {
    const cleanup = this.guestCleanups.get(tabId);
    this.guestCleanups.delete(tabId);
    cleanup?.();
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }
}
