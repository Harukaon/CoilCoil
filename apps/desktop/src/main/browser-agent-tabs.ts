import { DEFAULT_BROWSER_URL, isReusableBlankTab, type BrowserTab } from "./browser-runtime-types";

/** Every live or in-flight tab counts against the session's limit. */
export const SESSION_TAB_LIMIT = 8;
export type BrowserTabOwner = "agent" | "user";

/** about:blank can contain an Agent-created report; URL alone does not identify an empty page. */
export const EMPTY_BROWSER_DOCUMENT = "document.location.href === 'about:blank' && document.head.childNodes.length === 0 && document.body.childNodes.length === 0";

export function assertBrowserTabCapacity(count: number): void {
  if (count >= SESSION_TAB_LIMIT) {
    throw new Error(`This conversation already has ${SESSION_TAB_LIMIT} browser tabs. Reuse an existing tab or close one with devtools.close_page before opening another. 当前会话最多 ${SESSION_TAB_LIMIT} 个浏览器标签页，请复用或关闭已有页面。`);
  }
}

/**
 * agent_settled and prompt_finished both publish running=false for one turn.
 * Reuse that turn's pending probes until activity resumes. A probe from an
 * older turn cannot block a new probe for the same tab, or close a new page.
 */
export function markAgentSettled(scopes: Map<string, Set<string>>, scopeId: string): boolean {
  if (scopes.has(scopeId)) return false;
  scopes.set(scopeId, new Set());
  return true;
}

/** Only a settled, untouched Agent page may be discarded automatically. */
export function isSettledAgentBlank(
  tab: { owner: BrowserTabOwner; phase: string; userInputAt?: number },
  url: string,
  loading: boolean,
): boolean {
  return tab.owner === "agent" && tab.phase === "ready" && tab.userInputAt === undefined
    && !loading && /^about:blank$/i.test(url);
}

type BlankCheck = "unused_placeholder" | "agent_turn_settled" | "content";

/** Input belongs to the document that received it. A failed navigation or
 * fresh interaction after the request must not discard that protection. */
export function committedAgentBlank(tab: BrowserTab, url: string): boolean {
  const request = tab.blankNavigation;
  delete tab.blankNavigation;
  if (tab.owner !== "agent" || url !== DEFAULT_BROWSER_URL) return false;
  if (request && request.previousInput === tab.userInputAt) delete tab.userInputAt;
  return tab.userInputAt === undefined;
}

/** A blank CDP target can be reused during a turn. Only a settled turn may
 * discard it. A script writing a report can make it visible without navigation. */
export class BrowserBlankChecks {
  private readonly settled = new Map<string, Set<string>>();
  private readonly placeholders = new Set<string>();
  private readonly content = new Set<string>();

  constructor(
    private readonly tabs: ReadonlyMap<string, BrowserTab>,
    private readonly handlers: {
      reveal(tab: BrowserTab): void;
      close(tab: BrowserTab, reason: BlankCheck): void;
      failed(tab: BrowserTab, reason: BlankCheck, error: unknown): void;
    },
  ) {}

  resume(scopeId: string): void {
    this.settled.delete(scopeId);
  }

  settle(scopeId: string, tabs: BrowserTab[]): void {
    if (!tabs.some(tab => tab.owner === "agent") || !markAgentSettled(this.settled, scopeId)) return;
    for (const tab of tabs) this.ready(tab);
  }

  forget(tab: BrowserTab, siblings: BrowserTab[]): void {
    this.placeholders.delete(tab.id);
    this.content.delete(tab.id);
    this.settled.get(tab.scopeId)?.delete(tab.id);
    if (!siblings.some(other => other !== tab && other.owner === "agent")) this.resume(tab.scopeId);
  }

  ready(tab: BrowserTab): void {
    if (this.settled.has(tab.scopeId)) this.check(tab, "agent_turn_settled");
  }

  check(tab: BrowserTab, reason: BlankCheck): void {
    const guest = tab.guest;
    const scope = tab.scopeId;
    const document = tab.pendingReveal;
    const pending = reason === "agent_turn_settled" ? this.settled.get(scope)
      : reason === "content" ? this.content : this.placeholders;
    if (!guest || !pending || pending.has(tab.id)) return;
    const eligible = () => {
      if (this.tabs.get(tab.id) !== tab || tab.scopeId !== scope || tab.guest !== guest || guest.isDestroyed()
        || tab.pendingReveal !== document) return false;
      if (reason === "unused_placeholder") return isReusableBlankTab(tab, guest.getURL(), guest.isLoading());
      if (reason === "content" ? !document : this.settled.get(scope) !== pending) return false;
      return isSettledAgentBlank(tab, guest.getURL(), guest.isLoading());
    };
    if (!eligible()) return;
    pending.add(tab.id);
    void guest.executeJavaScript(EMPTY_BROWSER_DOCUMENT).then((empty: unknown) => {
      if (!eligible()) return;
      if (empty === false && document) this.handlers.reveal(tab);
      if (empty === true && reason !== "content") this.handlers.close(tab, reason);
    }).catch((error) => {
      if (eligible()) this.handlers.failed(tab, reason, error);
    }).finally(() => {
      pending.delete(tab.id);
      // A replacement document can finish loading before the old probe returns.
      if (tab.pendingReveal && tab.pendingReveal !== document && this.settled.get(scope) === pending) this.ready(tab);
    });
  }
}

/**
 * 哪些 CDP 命令算 Agent 真的在用这张页。
 *
 * 不能「收到命令就算」：chrome-devtools-mcp 每次回话都要列页面，会挨个给所有页面发
 * Runtime.callFunctionOn 读标题，还有各种监听的开开关关——照那样算，每调一次工具所有
 * 页面都被误标成「正在操作」。只认有意图的动作：导航、刷新、点击和
 * 键盘输入、截图、读页面快照、切到这张页。
 */
export function isAgentTabUse(method: string): boolean {
  return /^(Page\.(navigate|reload|captureScreenshot|bringToFront)|Accessibility\.getFullAXTree|Input\.)/.test(method);
}
