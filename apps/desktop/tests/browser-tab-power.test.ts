import assert from "node:assert/strict";
import test from "node:test";
import type { BrowserTab } from "../src/main/browser-runtime-types.ts";
import {
  BrowserTabPower,
  isBackgroundWakeCommand,
  isPassiveTitleProbe,
  unresponsiveTabHint,
  type PowerGuest,
} from "../src/main/browser-tab-power.ts";

function fakePowerGuest() {
  const throttles: boolean[] = [];
  const focusCalls: boolean[] = [];
  const listeners = new Map<string, Set<() => void>>();
  let destroyed = false;
  const guest: PowerGuest & {
    emit(event: "unresponsive" | "responsive"): void;
    destroy(): void;
  } = {
    isDestroyed: () => destroyed,
    setBackgroundThrottling: (allowed) => { throttles.push(allowed); },
    debugger: {
      isAttached: () => !destroyed,
      sendCommand: async (method, params) => {
        if (method === "Emulation.setFocusEmulationEnabled") focusCalls.push(params?.enabled === true);
        return {};
      },
    },
    on(event, listener) {
      let set = listeners.get(event);
      if (!set) { set = new Set(); listeners.set(event, set); }
      set.add(listener);
    },
    off(event, listener) {
      listeners.get(event)?.delete(listener);
    },
    emit(event) {
      for (const listener of listeners.get(event) ?? []) listener();
    },
    destroy() { destroyed = true; },
  };
  return { guest, throttles, focusCalls, listeners };
}

function makeTab(id: string, guest: PowerGuest, extra: Partial<BrowserTab> = {}): BrowserTab {
  return {
    id,
    scopeId: "scope",
    partition: "persist:coilcoil-browser",
    owner: "agent",
    lastUsedAt: 0,
    tabTargetId: `tab-${id}`,
    pageTargetId: `page-${id}`,
    phase: "ready",
    announced: true,
    guest: guest as unknown as BrowserTab["guest"],
    ...extra,
  };
}

test("只读 document.title 的探针不算唤醒命令，真正操作和执行脚本的命令才唤醒后台页", () => {
  assert.equal(isPassiveTitleProbe("Runtime.evaluate", { expression: "document.title" }), true);
  assert.equal(isPassiveTitleProbe("Runtime.callFunctionOn", { functionDeclaration: "() => {\n  return document.title;\n}" }), true);
  assert.equal(isPassiveTitleProbe("Runtime.callFunctionOn", { functionDeclaration: "() => document.body.innerText" }), false);

  assert.equal(isBackgroundWakeCommand("Runtime.evaluate", { expression: "document.title" }), false);
  assert.equal(isBackgroundWakeCommand("Runtime.callFunctionOn", { functionDeclaration: "() => document.title" }), false);
  assert.equal(isBackgroundWakeCommand("Emulation.setFocusEmulationEnabled", { enabled: true }), false);
  assert.equal(isBackgroundWakeCommand("Debugger.setBlackboxExecutionContexts", {}), false);

  assert.equal(isBackgroundWakeCommand("Page.navigate", { url: "https://example.com" }), true);
  assert.equal(isBackgroundWakeCommand("Input.dispatchMouseEvent", {}), true);
  assert.equal(isBackgroundWakeCommand("Accessibility.getFullAXTree", {}), true);
  assert.equal(isBackgroundWakeCommand("Runtime.callFunctionOn", { functionDeclaration: "() => window.location.href" }), true);
});

test("后台闲置标签页自动节流并暂挂 Agent 焦点模拟，切回前台或 Agent 再操作时立刻全速恢复", async () => {
  let now = 1000;
  let watchedId: string | undefined = "a";
  const aGuest = fakePowerGuest();
  const bGuest = fakePowerGuest();
  const tabA = makeTab("a", aGuest.guest);
  const tabB = makeTab("b", bGuest.guest);
  const tabs = new Map([[tabA.id, tabA], [tabB.id, tabB]]);
  const power = new BrowserTabPower(tabs, {
    isWatched: (tab) => tab.id === watchedId,
    onUnresponsive: () => undefined,
    onResponsive: () => undefined,
    idleMs: 50,
    now: () => now,
  });

  // Agent 给两张页都开了焦点模拟
  await power.setFocusEmulation(tabA, "agent", true);
  await power.setFocusEmulation(tabB, "agent", true);
  assert.deepEqual(aGuest.throttles, [], "正在看的页保持不节流");
  assert.deepEqual(aGuest.focusCalls, [true]);
  assert.deepEqual(bGuest.throttles, [true], "没人看且 Agent 没在用的后台页自动节流");
  assert.deepEqual(bGuest.focusCalls, [], "已节流的后台页不再下发 Agent 焦点模拟");

  // Agent 唤醒后台页 B：立刻解除节流并恢复焦点模拟；宽限期过期后自动回到节流
  power.noteAgentActivity(tabB);
  await Promise.resolve();
  assert.deepEqual(bGuest.throttles, [true, false]);
  assert.deepEqual(bGuest.focusCalls, [true]);

  now += 100;
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.deepEqual(bGuest.throttles, [true, false, true]);
  assert.deepEqual(bGuest.focusCalls, [true, false]);

  // 正在执行真正的脚本命令期间保持不节流，结束后立刻恢复节流
  assert.equal(power.beginCommand(tabB, "Runtime.evaluate", { expression: "document.title" }), false);
  assert.equal(power.beginCommand(tabB, "Runtime.callFunctionOn", { functionDeclaration: "() => 1 + 1" }), true);
  assert.deepEqual(bGuest.throttles, [true, false, true, false]);
  power.endCommand(tabB);
  assert.deepEqual(bGuest.throttles, [true, false, true, false, true]);

  // 窗口隐藏时连正看着的 A 也节流，窗口恢复时立刻醒来
  power.setDisplayed(false);
  assert.deepEqual(aGuest.throttles, [true]);
  power.setDisplayed(true);
  assert.deepEqual(aGuest.throttles, [true, false]);

  // 正在加载中的后台页不节流，加载完立刻按后台状态决定
  tabB.documentLoading = true;
  power.syncTab(tabB);
  assert.deepEqual(bGuest.throttles, [true, false, true, false, true, false]);
  tabB.documentLoading = false;
  power.syncTab(tabB);
  assert.deepEqual(bGuest.throttles, [true, false, true, false, true, false, true]);

  power.dispose();
});

test("页面卡死触发 unresponsive / responsive 状态并给超时报错附上关闭提示", () => {
  const events: string[] = [];
  const g = fakePowerGuest();
  const tab = makeTab("stuck", g.guest);
  const tabs = new Map([[tab.id, tab]]);
  const power = new BrowserTabPower(tabs, {
    isWatched: () => false,
    onUnresponsive: (t) => events.push(`unresponsive:${t.id}`),
    onResponsive: (t) => events.push(`responsive:${t.id}`),
  });

  power.watchGuest(tab, g.guest);
  g.guest.emit("unresponsive");
  assert.equal(tab.unresponsive, true);
  assert.deepEqual(events, ["unresponsive:stuck"]);

  const hinted = unresponsiveTabHint(new Error("Runtime.evaluate failed"), true);
  assert.ok(hinted);
  assert.match(hinted.message, /CLOSE_FROZEN_TAB/);
  assert.equal(unresponsiveTabHint(hinted, true), undefined, "已附提示不重复叠加");
  assert.equal(unresponsiveTabHint(new Error("ordinary error"), false), undefined);
  assert.ok(unresponsiveTabHint(new Error("Runtime.evaluate timed out. Increase the 'protocolTimeout'"), false));

  g.guest.emit("responsive");
  assert.equal(tab.unresponsive, false);
  assert.deepEqual(events, ["unresponsive:stuck", "responsive:stuck"]);

  power.forget(tab.id);
  assert.equal(g.listeners.get("unresponsive")?.size ?? 0, 0);
});

test("beginCommandAsync 等焦点恢复完成再放行，attachWindow 在 dispose 时清理监听，调试器重连重发焦点模拟", async () => {
  const order: string[] = [];
  let releaseFocus = () => {};
  let attached = true;
  const focusCalls: boolean[] = [];
  const guest: PowerGuest = {
    isDestroyed: () => false,
    setBackgroundThrottling: () => undefined,
    debugger: {
      isAttached: () => attached,
      sendCommand: async (method, params) => {
        if (method === "Emulation.setFocusEmulationEnabled") {
          focusCalls.push(params?.enabled === true);
          if (params?.enabled === true && order.length === 0) {
            await new Promise<void>((resolve) => { releaseFocus = resolve; });
            order.push("focus-restored");
          }
        }
        return {};
      },
    },
    on: () => undefined,
    off: () => undefined,
  };
  const tab = makeTab("bg", guest);
  const tabs = new Map([[tab.id, tab]]);
  const power = new BrowserTabPower(tabs, {
    isWatched: () => false,
    onUnresponsive: () => undefined,
    onResponsive: () => undefined,
  });

  // 后台页先记录 Agent 开启了焦点模拟（因处于节流态，尚未下发）
  await power.setFocusEmulation(tab, "agent", true);
  assert.deepEqual(focusCalls, []);

  // beginCommandAsync 必须等待 Emulation.setFocusEmulationEnabled(true) 完成后再 resolve
  const beginPromise = power.beginCommandAsync(tab, "Runtime.evaluate", { expression: "1+1" }).then((woke) => {
    order.push(`command-start:${woke}`);
    return woke;
  });
  await Promise.resolve();
  assert.deepEqual(order, [], "焦点恢复完成前不应先放行 CDP 命令");
  releaseFocus();
  assert.equal(await beginPromise, true);
  assert.deepEqual(order, ["focus-restored", "command-start:true"]);
  power.endCommand(tab);

  // 调试器断连重附后，noteDebuggerAttached 重置 applied 并重新同步焦点模拟
  attached = true;
  tab.agentAwakeAt = Date.now();
  power.syncTab(tab);
  const countBeforeReattach = focusCalls.length;
  power.noteDebuggerAttached(tab);
  await Promise.resolve();
  assert.equal(focusCalls.length, countBeforeReattach + 1);
  assert.equal(focusCalls.at(-1), true);

  // attachWindow 注册的 4 个监听在 dispose 时全部移除
  const winListeners = new Map<string, Set<() => void>>();
  let visible = true;
  let minimized = false;
  const displayedChanges: boolean[] = [];
  const fakeWindow = {
    isDestroyed: () => false,
    isVisible: () => visible,
    isMinimized: () => minimized,
    on(event: "hide" | "minimize" | "show" | "restore", listener: () => void) {
      let set = winListeners.get(event);
      if (!set) { set = new Set(); winListeners.set(event, set); }
      set.add(listener);
    },
    off(event: "hide" | "minimize" | "show" | "restore", listener: () => void) {
      winListeners.get(event)?.delete(listener);
    },
  };
  power.attachWindow(fakeWindow, (d) => displayedChanges.push(d));
  assert.equal(winListeners.get("hide")?.size, 1);
  assert.equal(winListeners.get("minimize")?.size, 1);
  assert.equal(winListeners.get("show")?.size, 1);
  assert.equal(winListeners.get("restore")?.size, 1);
  visible = false;
  for (const fn of winListeners.get("hide") ?? []) fn();
  assert.deepEqual(displayedChanges, [false]);
  power.dispose();
  assert.equal(winListeners.get("hide")?.size, 0);
  assert.equal(winListeners.get("minimize")?.size, 0);
  assert.equal(winListeners.get("show")?.size, 0);
  assert.equal(winListeners.get("restore")?.size, 0);
});
