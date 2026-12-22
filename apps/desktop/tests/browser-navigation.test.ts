import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { WebContents } from "electron";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { loadGuestDocument, loadGuestUrl, normalizeBrowserUrl, watchBrowserNavigation } from "../src/main/browser-navigation.ts";
import { isReusableBlankTab, orderTabsForUi } from "../src/main/browser-runtime-types.ts";

test("browser navigation keeps ordinary web URLs", () => {
  assert.equal(normalizeBrowserUrl("https://example.com/report"), "https://example.com/report");
  assert.equal(normalizeBrowserUrl("http://localhost:3000"), "http://localhost:3000/");
});

test("browser navigation accepts arbitrary local absolute paths", () => {
  const file = join(homedir(), "Documents", "local report.html");
  assert.equal(normalizeBrowserUrl(file), pathToFileURL(file).toString());
});

test("browser navigation expands home-relative paths", () => {
  const file = join(homedir(), "Downloads", "report.html");
  assert.equal(normalizeBrowserUrl("~/Downloads/report.html"), pathToFileURL(file).toString());
});

test("browser navigation keeps file and data URLs without an allowlist", () => {
  const fileUrl = pathToFileURL("/private/tmp/coilcoil browser test.html").toString();
  assert.equal(normalizeBrowserUrl(fileUrl), fileUrl);
  assert.equal(normalizeBrowserUrl("data:text/html,<h1>CoilCoil</h1>"), "data:text/html,<h1>CoilCoil</h1>");
});

test("browser navigation still treats plain text as a search", () => {
  assert.equal(
    normalizeBrowserUrl("测试本地浏览器"),
    `https://www.google.com/search?q=${encodeURIComponent("测试本地浏览器")}`,
  );
});

test("桥垫出来的那张空白页会被 agent 的新标签页接管，不再两张起步", () => {
  // 客户端一连上来就问浏览器版本、列目标，桥得先垫一张空白页才答得出来。agent
  // 紧接着 new_page，于是每个会话都是「一张没人要的空白页 + 一张真正在用的页」。
  assert.equal(isReusableBlankTab({ implicit: true, phase: "ready" }, "about:blank"), true);
  assert.equal(isReusableBlankTab({ implicit: true, phase: "ready" }, ""), true);
  assert.equal(isReusableBlankTab({ implicit: true, phase: "ready" }, undefined), true);
  // 已经在用的页不能被拿走：那会把用户正看着的东西换掉。
  assert.equal(isReusableBlankTab({ implicit: true, phase: "ready" }, "https://example.com"), false);
  // 用户自己按「+」开的空白页也不算——他刚开的，不该被替他导航走。
  assert.equal(isReusableBlankTab({ implicit: false, phase: "ready" }, "about:blank"), false);
  // 还没就绪的没有 WebContents 可导航。
  assert.equal(isReusableBlankTab({ implicit: true, phase: "loading" }, "about:blank"), false);
  assert.equal(isReusableBlankTab({ implicit: true, phase: "ready", userInputAt: 1 }, "about:blank"), false);
  assert.equal(isReusableBlankTab({ implicit: true, phase: "ready" }, "about:blank", true), false);
});

test("a load that ends in an error page is a finished navigation, not a failure", async () => {
  // ERR_ABORTED is what a redirect or a superseded navigation looks like from
  // here, and a failed page is already showing Chromium's error page: both used
  // to reject, and the address bar's promise had nobody to catch it.
  const guest = {
    loadURL: async () => { throw new Error("ERR_ABORTED (-3) loading 'https://www.google.com/search?q=x'"); },
    isDestroyed: () => false,
  };
  await loadGuestUrl(guest, "https://www.google.com/search?q=x");
});

test("a load into a destroyed guest still fails", async () => {
  const guest = {
    loadURL: async () => { throw new Error("Object has been destroyed"); },
    isDestroyed: () => true,
  };
  await assert.rejects(() => loadGuestUrl(guest, "https://example.com"));
});

test("界面只显示当前挂载文件夹的标签页，不泄漏其他scope", () => {
  const tabs = [
    { id: "mine-1", scopeId: "文件夹 A" },
    { id: "theirs-1", scopeId: "文件夹 B" },
    { id: "mine-2", scopeId: "文件夹 A" },
    { id: "theirs-2", scopeId: "default" },
  ];

  assert.deepEqual(orderTabsForUi(tabs, "文件夹 A"), [
    { tab: tabs[0], foreign: false },
    { tab: tabs[2], foreign: false },
  ]);
  assert.deepEqual(orderTabsForUi(tabs, "文件夹 B"), [
    { tab: tabs[1], foreign: false },
  ]);
  assert.deepEqual(orderTabsForUi(tabs, "文件夹 C"), []);
});

test("主文档加载指示忽略 iframe、页内导航和被下一次导航取代的中止事件", () => {
  const guest = Object.assign(new EventEmitter(), { isLoadingMainFrame: () => true });
  const events: Array<boolean | string> = [];
  watchBrowserNavigation(guest as unknown as WebContents, {
    loading: (value) => events.push(value),
    changed: () => events.push("changed"),
    committed: () => events.push("committed"),
  });
  guest.emit("did-start-navigation", {}, "https://site.test/frame", false, false);
  guest.emit("did-start-navigation", {}, "https://site.test/#anchor", true, true);
  guest.emit("did-start-navigation", {}, "https://site.test/", false, true);
  guest.emit("did-fail-load", {}, -3, "aborted", "https://old.test/", true);
  guest.emit("did-fail-load", {}, -1, "frame", "https://site.test/frame", false);
  guest.emit("did-navigate");
  guest.emit("dom-ready");
  assert.deepEqual(events, [true, "committed", "changed", false]);
  guest.emit("did-start-navigation", {}, "https://site.test/", false, true);
  guest.emit("did-fail-load", {}, -2, "failed", "https://site.test/", true);
  guest.emit("did-start-navigation", {}, "https://site.test/", false, true);
  guest.emit("render-process-gone");
  assert.deepEqual(events.slice(-4), [true, false, true, false]);
});

test("链接在 DOM 就绪时可用，导航先结束时也释放监听", async () => {
  const { promise, resolve } = Promise.withResolvers<void>();
  const guest = Object.assign(new EventEmitter(), { isDestroyed: () => false, loadURL: () => promise });
  const pending = loadGuestDocument(guest as unknown as WebContents, "https://site.test/");
  guest.emit("dom-ready");
  await pending;
  assert.equal(guest.listenerCount("dom-ready"), 0);
  resolve();
  await loadGuestDocument(guest as unknown as WebContents, "https://site.test/");
  assert.equal(guest.listenerCount("dom-ready"), 0);
});
