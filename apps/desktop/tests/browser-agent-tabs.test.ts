import assert from "node:assert/strict";
import test from "node:test";
import { assertBrowserTabCapacity, BrowserBlankChecks, committedAgentBlank, isAgentTabUse, isSettledAgentBlank, markAgentSettled, SESSION_TAB_LIMIT } from "../src/main/browser-agent-tabs.ts";
import { orderTabsForUi, type BrowserTab } from "../src/main/browser-runtime-types.ts";

test("eight tabs is a hard session cap; rejection tells callers to reuse or close, never evicts", () => {
  assert.equal(SESSION_TAB_LIMIT, 8);
  for (let count = 0; count < 8; count += 1) assert.doesNotThrow(() => assertBrowserTabCapacity(count));
  assert.throws(() => assertBrowserTabCapacity(8), /8 browser tabs.*Reuse.*close/);
  assert.throws(() => assertBrowserTabCapacity(9), /8 browser tabs/);
});

test("settled blank cleanup keeps user pages, interacted pages, loading pages and real content", () => {
  const agent = { owner: "agent" as const, phase: "ready" };
  assert.equal(isSettledAgentBlank(agent, "about:blank", false), true);
  assert.equal(isSettledAgentBlank({ ...agent, owner: "user" }, "about:blank", false), false);
  assert.equal(isSettledAgentBlank({ ...agent, userInputAt: 0 }, "about:blank", false), false);
  for (const phase of ["creating", "loading", "closing"]) assert.equal(isSettledAgentBlank({ ...agent, phase }, "about:blank", false), false);
  assert.equal(isSettledAgentBlank(agent, "about:blank", true), false);
  assert.equal(isSettledAgentBlank(agent, "https://example.com", false), false);
  assert.equal(isSettledAgentBlank(agent, "", false), false);
});

test("只有有意图的动作才算用过这张页", () => {
  for (const method of ["Page.navigate", "Page.reload", "Input.dispatchMouseEvent", "Input.insertText", "Accessibility.getFullAXTree", "Page.captureScreenshot"]) {
    assert.equal(isAgentTabUse(method), true, method);
  }
  // chrome-devtools-mcp 每次列页面都会给所有页面发这些，它们不算。
  for (const method of ["Runtime.callFunctionOn", "Runtime.enable", "Network.enable", "Storage.getStorageKey", "Debugger.setBlackboxExecutionContexts"]) {
    assert.equal(isAgentTabUse(method), false, method);
  }
});

test("duplicate end signals share one blank check and an old probe cannot suppress the next turn", () => {
  const scopes = new Map<string, Set<string>>();
  assert.equal(markAgentSettled(scopes, "one"), true);
  const first = scopes.get("one")!;
  first.add("blank");
  // prompt_finished precedes the completion of agent_settled's DOM probe.
  assert.equal(markAgentSettled(scopes, "one"), false);
  assert.equal(scopes.get("one"), first);
  assert.equal(markAgentSettled(scopes, "other"), true);
  assert.notEqual(scopes.get("other"), first);
  scopes.delete("one");
  assert.equal(markAgentSettled(scopes, "one"), true);
  const second = scopes.get("one")!;
  assert.notEqual(second, first);
  assert.equal(second.has("blank"), false);
  second.add("blank");
  first.delete("blank");
  assert.equal(second.has("blank"), true);
});

function blankFixture() {
  const probes: Array<(value: boolean) => void> = [];
  const effects: string[] = [];
  const tab = {
    id: "one", scopeId: "scope", phase: "ready", owner: "agent", pendingReveal: { activate: true },
    guest: {
      isDestroyed: () => false, getURL: () => "about:blank", isLoading: () => false,
      executeJavaScript: () => new Promise<boolean>(resolve => probes.push(resolve)),
    },
  } as unknown as BrowserTab;
  const tabs = new Map([[tab.id, tab]]);
  const checks = new BrowserBlankChecks(tabs, {
    reveal: tab => { delete tab.pendingReveal; effects.push("show"); },
    close: () => effects.push("close"),
    failed: () => effects.push("failed"),
  });
  return { tab, tabs, checks, probes, effects };
}

test("a staged target can receive scripts while absent from UI, including a report with no title", async () => {
  const { tab, tabs, checks, probes, effects } = blankFixture();
  assert.deepEqual(orderTabsForUi(tabs.values(), tab.scopeId), []);
  checks.check(tab, "content");
  probes[0](true);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(effects, []);
  checks.check(tab, "content");
  probes[1](false);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(effects, ["show"]);
  assert.equal(orderTabsForUi(tabs.values(), tab.scopeId)[0]?.tab, tab);
});

test("settling during creation cleans up after ready, but user activity and newer turns supersede probes", async () => {
  const { tab, checks, probes, effects } = blankFixture();
  tab.phase = "loading";
  checks.settle(tab.scopeId, [tab]);
  assert.equal(probes.length, 0);
  tab.phase = "ready";
  checks.ready(tab);
  checks.settle(tab.scopeId, [tab]);
  assert.equal(probes.length, 1);
  checks.resume(tab.scopeId);
  checks.settle(tab.scopeId, [tab]);
  probes[0](true);
  await Promise.resolve();
  assert.deepEqual(effects, []);
  tab.userInputAt = 5;
  probes[1](true);
  await Promise.resolve();
  assert.deepEqual(effects, []);
});

test("an empty DOM result never closes a different blank document in the same tab", async () => {
  const { tab, checks, probes, effects } = blankFixture();
  checks.settle(tab.scopeId, [tab]);
  tab.pendingReveal = { activate: true };
  checks.ready(tab);
  probes[0](true);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(effects, []);
  assert.equal(probes.length, 2, "the new document gets its own check after the stale one returns");
  probes[1](true);
  await Promise.resolve();
  assert.deepEqual(effects, ["close"]);
});

test("only an Agent's committed blank navigation clears interaction on the previous document", () => {
  const { tab } = blankFixture();
  tab.userInputAt = 8;
  tab.blankNavigation = { previousInput: 8 };
  assert.equal(committedAgentBlank(tab, "https://example.com/"), false);
  assert.equal(tab.userInputAt, 8);
  assert.equal(committedAgentBlank(tab, "about:blank"), false, "manual browser navigation");
  tab.blankNavigation = { previousInput: 7 };
  assert.equal(committedAgentBlank(tab, "about:blank"), false, "new user input");
  tab.blankNavigation = { previousInput: 8 };
  assert.equal(committedAgentBlank(tab, "about:blank"), true);
  assert.equal(tab.userInputAt, undefined);
  tab.owner = "user";
  assert.equal(committedAgentBlank(tab, "about:blank"), false);
});
