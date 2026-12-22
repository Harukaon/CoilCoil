import assert from "node:assert/strict";
import test from "node:test";
import { BrowserCdpBridge, type BrowserCdpHost } from "../src/main/browser-cdp-bridge.ts";
import { detachDebuggerListener } from "../src/main/browser-cdp-teardown.ts";
import type { BrowserTab } from "../src/main/browser-runtime-types.ts";

function guest(options: {
  destroyed?: boolean;
  off?: () => void;
} = {}) {
  let destroyed = options.destroyed ?? false;
  return {
    isDestroyed: () => destroyed,
    debugger: {
      off: () => {
        options.off?.();
      },
    },
    destroy: () => { destroyed = true; },
  };
}

test("debugger listener teardown ignores an already destroyed guest", () => {
  let called = false;
  assert.doesNotThrow(() => detachDebuggerListener(guest({ destroyed: true, off: () => { called = true; } }), () => {}));
  assert.equal(called, false);
});

test("debugger listener teardown tolerates destruction during off", () => {
  let called = false;
  let destroyedDuringOff: ReturnType<typeof guest>;
  destroyedDuringOff = guest({
    off: () => {
      called = true;
      destroyedDuringOff.destroy();
      throw new Error("Object has been destroyed");
    },
  });
  assert.doesNotThrow(() => detachDebuggerListener(destroyedDuringOff, () => {}));
  assert.equal(called, true);
});

test("debugger listener teardown preserves unrelated errors", () => {
  const failure = new Error("unexpected debugger failure");
  assert.throws(() => detachDebuggerListener(guest({ off: () => { throw failure; } }), () => {}), failure);
});

test("debugger listener teardown detaches a live guest", () => {
  let called = false;
  detachDebuggerListener(guest({ off: () => { called = true; } }), () => {});
  assert.equal(called, true);
});

// ---- Agent 的哪些动作算「正在操作」（面板亮提示、上限收页时不算久没用）----


/** 桥里这几个方法是私有的，测试直接调。 */
type BridgeInternals = {
  executeRootCommand(client: unknown, method: string, params: Record<string, unknown>): Promise<unknown>;
  executeCdp(client: unknown, request: { id: number; method: string; params?: Record<string, unknown>; sessionId?: string }): Promise<unknown>;
};

function fakeTab(id: string, extra: Record<string, unknown> = {}): BrowserTab {
  return { id, scopeId: "scope", partition: "p", owner: "user", lastUsedAt: 0, tabTargetId: `tab-${id}`, pageTargetId: `page-${id}`, phase: "ready", announced: true, ...extra } as unknown as BrowserTab;
}

function fakeHost(tabs: BrowserTab[], blank?: BrowserTab) {
  const foreground: boolean[] = [];
  const completed: string[] = [];
  const noted: string[] = [];
  const selected: string[] = [];
  const created: BrowserTab[] = [];
  const host = {
    browserVersion: () => ({ product: "Chrome/test", protocolVersion: "1.3" }),
    onAgentCommand: () => undefined,
    onAgentBlankAdopted: (_tab: BrowserTab, activate: boolean) => foreground.push(activate),
    noteAgentUse: (tab: BrowserTab, created?: boolean) => {
      noted.push(tab.id);
      if (created) completed.push(tab.id);
    },
    selectTab: (id: string) => { selected.push(id); },
    createTab: async (_url: string | undefined, activate: boolean, scopeId: string) => {
      foreground.push(activate);
      const tab = fakeTab(`new${created.length + 1}`, { owner: "agent", scopeId });
      created.push(tab);
      tabs.push(tab);
      return tab;
    },
    blankPlaceholder: () => blank?.implicit && blank.phase === "ready" && blank.userInputAt === undefined ? blank : undefined,
    cdpTabs: () => tabs,
    tabById: (id: string) => tabs.find((tab) => tab.id === id),
    guestOf: () => ({ isDestroyed: () => false, executeJavaScript: async () => true, isLoading: () => false, getURL: () => "about:blank", loadURL: async () => undefined, debugger: { sendCommand: async () => ({ product: "Chrome/test" }) } }),
    anyReadyTab: () => undefined,
    ensureActiveTab: async () => {
      const tab = fakeTab("implicit", { owner: "agent", implicit: true });
      tabs.push(tab);
      return tab;
    },
  } as unknown as BrowserCdpHost;
  return { bridge: new BrowserCdpBridge(host) as unknown as BridgeInternals, foreground, completed, noted, selected, created };
}

function fakeClient(sessions: Array<[string, { tabSessionId: string; pageSessionId: string; pageAttached: boolean }]> = []) {
  return {
    id: "client-1", scopeId: "scope", socket: { send: () => undefined }, discover: false, autoAttach: false,
    sessions: new Map(sessions), directSessions: new Map(), childSessions: new Map(), debuggerListeners: new Map(),
  };
}

test("Agent 开新页（Target.createTarget）：算它在操作，只开空页也算", async () => {
  const f = fakeHost([]);
  const result = await f.bridge.executeRootCommand(fakeClient(), "Target.createTarget", { url: "about:blank" });
  assert.deepEqual(result, { targetId: f.created[0].pageTargetId });
  assert.deepEqual(f.foreground, [true]);
  assert.deepEqual(f.completed, [f.created[0].id]);
  assert.deepEqual(f.noted, [f.created[0].id]);
});

test("Agent 开新页时复用了垫着的空白页：一样算它在操作", async () => {
  const blank = fakeTab("blank", { owner: "agent", implicit: true });
  const f = fakeHost([blank], blank);
  await f.bridge.executeRootCommand(fakeClient(), "Target.createTarget", { url: "https://example.com/" });
  assert.deepEqual(f.noted, ["blank"]);
  assert.deepEqual(f.foreground, [true]);
  assert.deepEqual(f.completed, ["blank"]);
  assert.equal(f.created.length, 0, "没有另开一张");
});

test("Agent 切到某张（Target.activateTarget、Page.bringToFront）：算它在操作，面板切过去；找不到的不算", async () => {
  const user = fakeTab("user");
  const f = fakeHost([user]);
  await f.bridge.executeRootCommand(fakeClient(), "Target.activateTarget", { targetId: user.pageTargetId });
  assert.deepEqual(f.noted, ["user"]);
  assert.deepEqual(f.selected, ["user"]);
  await f.bridge.executeRootCommand(fakeClient(), "Target.activateTarget", { targetId: "page-missing" });
  assert.deepEqual(f.noted, ["user"], "找不到的目标不记");
  const client = fakeClient([["user", { tabSessionId: "tab-session", pageSessionId: "page-session", pageAttached: true }]]);
  assert.deepEqual(await f.bridge.executeCdp(client, { id: 1, method: "Page.bringToFront", sessionId: "page-session" }), {});
  assert.deepEqual(f.noted, ["user", "user"]);
  assert.deepEqual(f.selected, ["user", "user"]);
});

test("querying browser version never creates a blank tab", async () => {
  const tabs: BrowserTab[] = [];
  const f = fakeHost(tabs);
  assert.deepEqual(await f.bridge.executeRootCommand(fakeClient(), "Browser.getVersion", {}), { product: "Chrome/test", protocolVersion: "1.3" });
  assert.equal(tabs.length, 0);
  assert.deepEqual(f.noted, []);
});

test("concurrent createTarget calls adopt the automatic blank at most once", async () => {
  const blank = fakeTab("blank", { owner: "agent", implicit: true });
  const f = fakeHost([blank], blank);
  const results = await Promise.all([1, 2].map(() => f.bridge.executeRootCommand(fakeClient(), "Target.createTarget", { url: "https://example.com/" })));
  assert.equal(f.created.length, 1);
  assert.notDeepEqual(results[0], results[1]);
});

test("a user-touched automatic blank is not adopted or stripped of its user ownership", async () => {
  const blank = fakeTab("blank", { owner: "user", implicit: true, userInputAt: 123 });
  const f = fakeHost([blank], blank);
  await f.bridge.executeRootCommand(fakeClient(), "Target.createTarget", { url: "https://example.com/" });
  assert.equal(f.created.length, 1);
  assert.equal(blank.owner, "user");
  assert.equal(blank.userInputAt, 123);
});

test("background target creation never raises the browser inspector", async () => {
  const f = fakeHost([]);
  await f.bridge.executeRootCommand(fakeClient(), "Target.createTarget", { url: "about:blank", background: true });
  assert.deepEqual(f.foreground, [false]);
  assert.equal(f.created.length, 1);
});

test("page commands bracket tab wake state and append frozen-tab guidance when unresponsive", async () => {
  const lifecycle: string[] = [];
  const tab = fakeTab("stuck", { unresponsive: true });
  const host = {
    noteAgentUse: () => undefined,
    noteAgentPointer: () => undefined,
    attachDebugger: () => undefined,
    cdpTabs: () => [tab],
    tabById: (id: string) => (id === tab.id ? tab : undefined),
    beginTabCommand: (_t: BrowserTab, method: string) => { lifecycle.push(`begin:${method}`); return true; },
    endTabCommand: () => { lifecycle.push("end"); },
    pageDrags: {
      setAgentIntercepts: () => undefined,
      agentMouse: async () => false,
      agentKey: async () => false,
      relayToAgent: () => false,
    },
    guestOf: () => ({
      isDestroyed: () => false,
      getURL: () => "https://example.com/",
      debugger: {
        sendCommand: async () => { throw new Error("CDP command failed"); },
      },
    }),
  } as unknown as BrowserCdpHost;
  const bridge = new BrowserCdpBridge(host) as unknown as BridgeInternals;
  const client = fakeClient([["stuck", { tabSessionId: "tab-s", pageSessionId: "page-s", pageAttached: true }]]);
  await assert.rejects(
    () => bridge.executeCdp(client, { id: 1, method: "Runtime.evaluate", params: { expression: "1+1" }, sessionId: "page-s" }),
    /CLOSE_FROZEN_TAB/,
  );
  assert.deepEqual(lifecycle, ["begin:Runtime.evaluate", "end"]);
});

test("OOPIF child sessions and root-command fallback both bracket wake state and hint on frozen tabs", async () => {
  const lifecycle: string[] = [];
  const tab = fakeTab("oopif", { unresponsive: true });
  const host = {
    noteAgentUse: () => undefined,
    noteAgentPointer: () => undefined,
    attachDebugger: () => undefined,
    cdpTabs: () => [tab],
    tabById: (id: string) => (id === tab.id ? tab : undefined),
    ensureActiveTab: async () => tab,
    beginTabCommand: async (_t: BrowserTab, method: string) => { lifecycle.push(`begin:${method}`); return true; },
    endTabCommand: () => { lifecycle.push("end"); },
    pageDrags: {
      setAgentIntercepts: () => undefined,
      agentMouse: async () => false,
      agentKey: async () => false,
      relayToAgent: () => false,
    },
    guestOf: () => ({
      isDestroyed: () => false,
      getURL: () => "https://example.com/",
      debugger: {
        on: () => undefined,
        sendCommand: async () => { throw new Error("iframe eval failed"); },
      },
    }),
  } as unknown as BrowserCdpHost;
  const bridge = new BrowserCdpBridge(host) as unknown as BridgeInternals;
  const client = fakeClient([["oopif", { tabSessionId: "tab-o", pageSessionId: "page-o", pageAttached: true }]]);
  client.childSessions.set("child-session-1", tab.id);

  // OOPIF child session command must still wake the owning tab and release in finally.
  await assert.rejects(
    () => bridge.executeCdp(client, { id: 1, method: "Runtime.evaluate", params: { expression: "1+1" }, sessionId: "child-session-1" }),
    /CLOSE_FROZEN_TAB/,
  );
  // Root-command fallback to ensureActiveTab must also wake the tab and attach frozen hint.
  await assert.rejects(
    () => bridge.executeRootCommand(client, "Runtime.evaluate", { expression: "1+1" }),
    /CLOSE_FROZEN_TAB/,
  );
  assert.deepEqual(lifecycle, ["begin:Runtime.evaluate", "end", "begin:Runtime.evaluate", "end"]);
});
