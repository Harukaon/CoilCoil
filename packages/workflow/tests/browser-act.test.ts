import assert from "node:assert/strict";
import test from "node:test";
import browserActExtension, { listedPageUrl, pageIdsForTabs, selectedPageId } from "../extensions/browser-act.ts";
import { MCP_MANAGER_CHANNEL } from "../extensions/mcp-tools.ts";

function fakePi(calls: Array<{ server: string; tool: string; args: Record<string, unknown> }>, behavior?: (server: string, tool: string) => unknown): {
  events: { emit(channel: string, data: { manager?: unknown }): void };
  registered: Array<{ name: string; description: string }>;
} {
  const registered: Array<{ name: string; description: string }> = [];
  return {
    registered,
    events: {
      emit(channel: string, data: { manager?: unknown }) {
        if (channel !== MCP_MANAGER_CHANNEL) return;
        data.manager = {
          callTool: async (server: string, tool: string, args: Record<string, unknown>) => {
            calls.push({ server, tool, args });
            if (behavior) return behavior(server, tool);
            if (tool === "list_pages") return { content: [{ type: "text", text: "1: https://example.com/ [selected]" }] };
            if (tool === "take_snapshot") return { content: [{ type: "text", text: "snapshot-ok" }] };
            return { content: [{ type: "text", text: `${tool}-ok` }] };
          },
        };
      },
    },
  };
}

function collectTools(): { tools: Map<string, { description: string; execute: (id: string, params: never, signal?: AbortSignal) => Promise<unknown> }>; pi: { registerTool(t: never): void; events: { emit(): void } } } {
  const tools = new Map<string, { description: string; execute: (id: string, params: never, signal?: AbortSignal) => Promise<unknown> }>();
  const fake = fakePi([]);
  const pi = {
    events: fake.events,
    registerTool: (tool: { name: string; description: string; execute: (id: string, params: never, signal?: AbortSignal) => Promise<unknown> }) => {
      tools.set(tool.name, tool);
    },
  };
  browserActExtension(pi as never);
  return { tools, pi };
}

test("browser exposes one compact entry point and keeps operation schemas out of the default tool list", () => {
  const { tools } = collectTools();
  assert.deepEqual([...tools.keys()], ["browser"]);
  assert.match(tools.get("browser")!.description, /action=tools/);
  assert.doesNotMatch(tools.get("browser")!.description, /browser_open|browser_navigate|browser_click|browser_type|browser_tabs/);
});

test("browser_open 返回句柄，后续操作可拿句柄", async () => {
  const calls: Array<{ server: string; tool: string; args: Record<string, unknown> }> = [];
  const fake = fakePi(calls);
  const tools = new Map<string, { execute: (id: string, params: never, signal?: AbortSignal) => Promise<{ content: Array<{ type: string; text?: string }>; details: Record<string, unknown> }> }>();
  const pi = {
    events: fake.events,
    registerTool: (tool: never) => {
      const entry = tool as unknown as { name: string; execute: (id: string, params: never, signal?: AbortSignal) => Promise<{ content: Array<{ type: string; text?: string }>; details: Record<string, unknown> }> };
      tools.set(entry.name, entry);
    },
  };
  browserActExtension(pi as never);
  const opened = await tools.get("browser")!.execute("t1", { action: "call", tool: "open", args: { url: "https://example.com" } } as never);
  const handle = (opened.details as { handle: string }).handle;
  assert.match(handle, /^btab-\d+$/, "句柄格式");
  assert.match(opened.content[0]?.text ?? "", /已打开/, "打开回执");
});

test("browser_click 失败时带回新快照而不是吞错", async () => {
  const calls: Array<{ server: string; tool: string; args: Record<string, unknown> }> = [];
  const fake = fakePi(calls, (server, tool) => {
    if (tool === "click") throw new Error("Element not found");
    return { content: [{ type: "text", text: "fresh-snapshot" }] };
  });
  const tools = new Map<string, { execute: (id: string, params: never, signal?: AbortSignal) => Promise<{ content: Array<{ type: string; text?: string }>; details: Record<string, unknown>; isError: boolean }> }>();
  const pi = {
    events: fake.events,
    registerTool: (tool: never) => {
      const entry = tool as unknown as { name: string; execute: (id: string, params: never, signal?: AbortSignal) => Promise<{ content: Array<{ type: string; text?: string }>; details: Record<string, unknown>; isError: boolean }> };
      tools.set(entry.name, entry);
    },
  };
  browserActExtension(pi as never);
  const result = await tools.get("browser")!.execute("t1", { action: "call", tool: "click", args: { uid: "stale-uid" } } as never);
  assert.equal(result.isError, true);
  assert.match(result.content[0]?.text ?? "", /已重取快照/, "失败要带回新快照");
  assert.match(result.content[0]?.text ?? "", /fresh-snapshot/, "新快照内容要交出去");
});

test("browser-act 工具名与描述锁死：描述里提到的工具必须真实存在", async () => {
  // 防模型猜名：描述里写的每一个工具名，必须是本文件或 coilcoil-browser 真实提供的。
  const { tools } = collectTools();
  const known = new Set([
    ...tools.keys(),
    // coilcoil-browser 调试层（chrome-devtools-mcp 1.7.0 实际提供）：
    "list_pages", "new_page", "select_page", "close_page", "navigate_page",
    "take_snapshot", "take_screenshot", "click", "fill", "type_text",
    "press_key", "wait_for", "evaluate_script",
    "list_console_messages", "get_console_message",
    "list_network_requests", "get_network_request",
    "performance_start_trace", "performance_stop_trace",
    "lighthouse_audit",
  ]);
  const mentioned = new Set<string>();
  for (const tool of tools.values()) {
    for (const match of tool.description.matchAll(/`?([a-z][a-z0-9]*(?:_[a-z0-9]+)+)`?/g)) {
      mentioned.add(match[1]);
    }
  }
  const unknown = [...mentioned].filter((name) => !known.has(name));
  assert.deepEqual(unknown, [], `描述里提到了不存在的工具：${unknown.join(", ")}`);
});

// 下面几条按 chrome-devtools-mcp 的真实行为造假：出错是返回 isError，不是抛异常；
// new_page 的回执里带着页面列表，新页标着 [selected]。
type Call = { server: string; tool: string; args: Record<string, unknown> };
type Result = { content: Array<{ type: string; text?: string }>; details: Record<string, unknown>; isError: boolean };

function realisticTools(behavior: (tool: string, args: Record<string, unknown>) => unknown, agentOnlySupported = true) {
  const calls: Call[] = [];
  const tools = new Map<string, { execute: (...args: unknown[]) => Promise<Result> }>();
  browserActExtension({
    events: {
      emit(channel: string, data: { manager?: unknown }) {
        if (channel !== MCP_MANAGER_CHANNEL) return;
        data.manager = {
          callTool: async (server: string, tool: string, args: Record<string, unknown>, _signal: unknown, _context: unknown,
            validate?: (definition: unknown, input: Record<string, unknown>) => Record<string, unknown>) => {
            const properties = agentOnlySupported ? { agentOnly: { type: "boolean" } } : {};
            if (validate) args = validate({ name: tool, inputSchema: { properties } }, args);
            calls.push({ server, tool, args });
            return behavior(tool, args);
          },
        };
      },
    },
    registerTool(tool: { name: string; execute: (...args: unknown[]) => Promise<Result> }) {
      tools.set(tool.name, tool);
    },
  } as never);
  const ctx = { sessionManager: { getSessionId: () => "session-1" } };
  return { calls, run: (name: string, params: Record<string, unknown>, signal?: AbortSignal) =>
    tools.get("browser")!.execute("t", { action: "call", tool: name, args: params }, signal, undefined, ctx) };
}

const text = (value: string) => ({ content: [{ type: "text", text: value }] });

test("selectedPageId 认的是标着 [selected] 的那一页，不是第一行", () => {
  assert.equal(selectedPageId("## Pages\n1: page-a (http://a) \n2: page-b (http://b) [selected]"), 2);
  assert.equal(selectedPageId("## Pages\n1: page-a (http://a) [selected]\n2: page-b (http://b)"), 1);
  assert.equal(selectedPageId("没有页面"), undefined);
});

test("无标题页、网址中的括号和标题中的 [selected] 不影响页面匹配", () => {
  const listing = [
    "## Pages",
    "1: [selected] (draft) (http://site/a(b))",
    "2: about:blank",
    "3: http://site/c(d) [selected] isolatedContext=work",
  ].join("\r\n");
  assert.equal(selectedPageId(listing), 3);
  assert.equal(listedPageUrl(listing), "http://site/c(d)");
  assert.equal(listedPageUrl(listing, 1), "http://site/a(b)");
  assert.deepEqual(pageIdsForTabs(listing, [
    { title: "", url: "about:blank" },
    { title: "", url: "http://site/c(d)" },
    { title: "[selected] (draft)", url: "http://site/a(b)" },
  ]), [2, 3, 1]);
});

test("结构化页面信息优先于文本，打开和导航都使用真实页面编号", async () => {
  const pages = [{ id: 7, url: "http://site/", title: "", selected: true }];
  const reply = { ...text("1: wrong (http://other/) [selected]"), structuredContent: { pages } };
  assert.deepEqual(pageIdsForTabs({ text: "", json: reply }, pages), [7]);
  const { calls, run } = realisticTools((tool) => {
    if (tool === "new_page" || tool === "list_pages") return reply;
    if (tool === "navigate_page") {
      pages[0].url = "http://site/next";
      return { ...text("Navigation timeout of 10000 ms exceeded"), isError: true };
    }
    return text("snapshot");
  });
  const opened = await run("open", { url: "http://site/" });
  assert.equal(opened.details.pageId, 7);
  assert.deepEqual(calls.map((call) => call.tool), ["new_page"]);
  const navigated = await run("navigate", { handle: opened.details.handle, url: "http://site/next" });
  assert.equal(navigated.details.slowLoad, true);
  assert.equal(calls.find((call) => call.tool === "navigate_page")?.args.pageId, 7);
});

test("打开后拿不到页面编号时不返回无效句柄，也不读取别的页面", async () => {
  for (const slow of [false, true]) {
    const { calls, run } = realisticTools((tool) => {
      if (tool === "new_page" && slow) return { ...text("Navigation timeout of 10000 ms exceeded"), isError: true };
      return text("1: other (http://other/)");
    });
    const opened = await run("open", { url: "http://site/" });
    assert.equal(opened.isError, slow);
    assert.equal(opened.details.handle, undefined);
    assert.match(opened.content[0].text ?? "", /不要再开新页.*tabs/);
    assert.doesNotMatch(opened.content[0].text ?? "", /btab-/);
    assert.deepEqual(calls.map((call) => call.tool), ["new_page", "list_pages"]);
  }
});

test("第二次 browser_open 的句柄绑在新开的那一页上，导航动的也是它", async () => {
  const { calls, run } = realisticTools((tool) => {
    if (tool === "new_page") return text("## Pages\n1: page-a (http://a)\n2: page-b (http://b) [selected]");
    return text(`${tool}-ok`);
  });
  const opened = await run("open", { url: "http://b" });
  assert.equal(opened.details.pageId, 2, "句柄要绑新页，不能绑第一个标签页");
  await run("navigate", { handle: opened.details.handle, url: "http://c" });
  const navigate = calls.find((call) => call.tool === "navigate_page");
  assert.equal(navigate?.args.pageId, 2);
});

test("MCP 返回 isError 时报失败，不报成功", async () => {
  const { run } = realisticTools((tool) => {
    if (tool === "click") return { ...text("Error: No snapshot found for page 1."), isError: true };
    if (tool === "navigate_page") return { ...text("Error: NAVIGATION_FAILED"), isError: true };
    return text("uid=2_0 RootWebArea");
  });
  const clicked = await run("click", { uid: "9_9" });
  assert.equal(clicked.isError, true);
  assert.match(clicked.content[0]?.text ?? "", /点击失败/);
  assert.match(clicked.content[0]?.text ?? "", /uid=2_0/, "失败时要带回新快照");
  const navigated = await run("navigate", { url: "http://nope" });
  assert.equal(navigated.isError, true);
  assert.match(navigated.content[0]?.text ?? "", /导航失败/);
});

test("句柄每个会话一份，两个会话的 btab-1 不会串", async () => {
  const first = realisticTools((tool) => (tool === "new_page" ? text("1: a [selected]") : text("ok")));
  const second = realisticTools((tool) => (tool === "new_page" ? text("1: x\n2: y [selected]") : text("ok")));
  const a = await first.run("open", { url: "http://a" });
  const b = await second.run("open", { url: "http://y" });
  assert.equal(a.details.handle, "btab-1");
  assert.equal(b.details.handle, "btab-1");
  await first.run("navigate", { handle: "btab-1", url: "http://c" });
  assert.equal(first.calls.find((call) => call.tool === "navigate_page")?.args.pageId, 1);
});

test("浏览器报的标签页按标题和网址对到页面编号；同样的几张按先后一一对上", () => {
  const listing = "## Pages\n1: a (beta) (http://x/a.html) isolatedContext=isolated-context-1\n2: form (http://x/form.html)\n3:  (about:blank)\n4: form again (http://x/form.html) [selected] isolatedContext=isolated-context-1\n5:  (about:blank)";
  const ids = pageIdsForTabs(listing, [
    { title: "form again", url: "http://x/form.html" },
    { title: "a (beta)", url: "http://x/a.html" },
    { title: "about:blank", url: "about:blank" },
    { title: "about:blank", url: "about:blank" },
    { title: "form", url: "http://x/form.html" },
    { title: "gone", url: "http://x/none.html" },
  ]);
  assert.deepEqual(ids, [4, 1, 3, 5, 2, undefined]);
});

test("browser_tabs 列出这个对话的全部网页，给句柄、标出用户正看着的，同一页再列还是同一个句柄", async () => {
  const calls: Array<{ server: string; tool: string; args: Record<string, unknown> }> = [];
  let listPages = "1: mine (http://x/a.html) isolatedContext=isolated-context-1\n2: theirs (http://x/b.html) [selected] isolatedContext=isolated-context-1";
  let extraTab: Record<string, unknown> | undefined;
  const fake = fakePi(calls, (_server, tool) => tool === "list_pages"
    ? { content: [{ type: "text", text: listPages }] }
    : { content: [{ type: "text", text: "ok" }] });
  const tools = new Map<string, { execute: (id: string, params: never, signal?: AbortSignal) => Promise<{ content: Array<{ type: string; text?: string }>; details: Record<string, unknown> }> }>();
  browserActExtension({
    events: fake.events,
    registerTool: (tool: never) => {
      const entry = tool as unknown as { name: string; execute: (id: string, params: never, signal?: AbortSignal) => Promise<{ content: Array<{ type: string; text?: string }>; details: Record<string, unknown> }> };
      tools.set(entry.name, entry);
    },
  } as never);
  // 桌面端 CDP 桥上的会话标签页列表。
  const requested: string[] = [];
  const server = (await import("node:http")).createServer((request, response) => {
    requested.push(request.url ?? "");
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ tabs: [
      { id: "t1", title: "mine", url: "http://x/a.html", active: false, owner: "agent" },
      { id: "t2", title: "theirs", url: "http://x/b.html", active: true, owner: "user" },
      ...extraTab ? [extraTab] : [],
    ] }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  const previous = process.env.COILCOIL_BROWSER_MCP_ARGS;
  process.env.COILCOIL_BROWSER_MCP_ARGS = JSON.stringify(["--wsEndpoint", `ws://127.0.0.1:${port}/devtools/browser/secret`, "--wsHeaders", JSON.stringify({ Authorization: "Bearer token" })]);
  const ctx = { sessionManager: { getSessionId: () => "session-1" } };
  try {
    const tabs = tools.get("browser")! as unknown as { execute: (...args: unknown[]) => Promise<{ content: Array<{ text?: string }> }> };
    const first = await tabs.execute("1", { action: "call", tool: "tabs", args: {} }, undefined, undefined, ctx);
    const text = first.content[0].text ?? "";
    assert.match(text, /btab-1（你开的）：mine/, text);
    assert.match(text, /btab-2（用户正看着）（用户开的）：theirs/, text);
    assert.ok(requested.some((url) => url.startsWith("/coilcoil/tabs/secret?scope=session-1")), requested.join(","));
    const again = await tabs.execute("2", { action: "call", tool: "tabs", args: {} }, undefined, undefined, ctx);
    assert.equal(again.content[0].text, text, "同一张页面再列一次还是原来的句柄");
    // 浏览器里有、页面列表里还没出现的那张：不给句柄，免得句柄落到别的页上。
    listPages = "1: mine (http://x/a.html)\n2: theirs (http://x/b.html) [selected]";
    extraTab = { id: "t3", title: "fresh", url: "http://x/fresh.html", active: false, owner: "agent" };
    const initialCalls = calls.length;
    const initialRequests = requested.length;
    const pending = await tabs.execute("3", { action: "call", tool: "tabs", args: {} }, undefined, undefined, ctx);
    assert.match(pending.content[0].text ?? "", /还拿不到句柄[^\n]*fresh/, pending.content[0].text);
    assert.doesNotMatch(pending.content[0].text ?? "", /btab-3/);
    assert.equal(calls.length - initialCalls, 2, "页面编号缺失时最多复核一次");
    assert.equal(requested.length - initialRequests, 2, "复核时同时刷新桌面端的标签列表");
    extraTab = undefined;
    const click = tools.get("browser")! as unknown as { execute: (...args: unknown[]) => Promise<unknown> };
    await click.execute("3", { action: "call", tool: "click", args: { handle: "btab-2", uid: "1_1" } }, undefined, undefined, ctx);
    assert.equal(calls.find((call) => call.tool === "click")?.args.pageId, 2, "用户那张页面拿句柄就能直接点");
  } finally {
    server.close();
    if (previous === undefined) delete process.env.COILCOIL_BROWSER_MCP_ARGS; else process.env.COILCOIL_BROWSER_MCP_ARGS = previous;
  }
});

test("tabs 复核时读取跳转后的页面，取消时中断桥请求或等待，不再查询 MCP", async (t) => {
  const previous = process.env.COILCOIL_BROWSER_MCP_ARGS;
  process.env.COILCOIL_BROWSER_MCP_ARGS = JSON.stringify(["--wsEndpoint", "ws://127.0.0.1/devtools/browser/test"]);
  t.after(() => {
    if (previous === undefined) delete process.env.COILCOIL_BROWSER_MCP_ARGS;
    else process.env.COILCOIL_BROWSER_MCP_ARGS = previous;
  });
  const waiting = new AbortController();
  const reading = new AbortController();
  let bridgeSignal: AbortSignal | null | undefined;
  let requests = 0;
  t.mock.method(globalThis, "fetch", async (_url: string, options: RequestInit) => {
    requests++;
    if (requests === 4) {
      bridgeSignal = options.signal;
      reading.abort();
      options.signal?.throwIfAborted();
    }
    const url = requests === 2 ? "http://site/new" : "http://site/old";
    return Response.json({ tabs: [{ id: "t1", title: "", url, active: true, owner: "user" }] });
  });
  const { calls, run } = realisticTools(() => {
    if (requests === 3) setImmediate(() => waiting.abort());
    return text("7: http://site/new [selected]");
  });
  const refreshed = await run("tabs", {});
  assert.match(refreshed.content[0].text ?? "", /btab-1.*site\/new/);
  assert.equal(requests, 2);
  await assert.rejects(run("tabs", {}, waiting.signal), { name: "AbortError" });
  assert.equal(requests, 3);
  await assert.rejects(run("tabs", {}, reading.signal), { name: "AbortError" });
  assert.equal(bridgeSignal?.aborted, true);
  assert.equal(calls.length, 3);
});

test("点击让网页弹出对话框时，如实说「已生效、先处理对话框」，不当成点击失败", async () => {
  const { pendingDialogNotice } = await import("../extensions/browser-act.ts");
  const raw = "# Open dialog\nalert: hello from page. Call handle_dialog to handle it before continuing.\nError: Failed to interact with the element with uid 1_2.";
  const notice = pendingDialogNotice(raw);
  assert.ok(notice?.includes("alert"), notice);
  assert.ok(notice?.includes("「hello from page」"), notice);
  assert.ok(notice?.includes("handle_dialog"), notice);
  assert.equal(pendingDialogNotice("Error: element not found"), undefined);
});

test("只是整页 load 没等完：页面已换到新地址就算打开/导航成功，并给出句柄", async () => {
  const timeout = (tool: string) => ({ ...text(`Error: ${tool === "navigate_page" ? "NAVIGATION_FAILED: Unable to navigate in the selected page: " : ""}Navigation timeout of 10000 ms exceeded.`), isError: true });
  let current = "1: old (http://site/a)\n2: slow (http://slow.example/) [selected]";
  const { run } = realisticTools((tool) => {
    if (tool === "new_page" || tool === "navigate_page") return timeout(tool);
    if (tool === "list_pages") return text(current);
    return text("uid=1_0 RootWebArea \"slow\"\n  uid=1_1 heading \"Hello\"");
  });
  const opened = await run("open", { url: "http://slow.example/" });
  assert.equal(opened.isError, false, opened.content[0]?.text);
  assert.equal(opened.details.pageId, 2);
  assert.match(opened.content[0]?.text ?? "", /页面主体已可用/);
  assert.match(String(opened.details.handle), /^btab-\d+$/);

  current = "1: old (http://site/a)\n2: slow (http://slow.example/next) [selected]";
  const navigated = await run("navigate", { handle: opened.details.handle, url: "http://slow.example/next" });
  assert.equal(navigated.isError, false, navigated.content[0]?.text);
  assert.match(navigated.content[0]?.text ?? "", /导航完成/);
});

test("load 超时但页面还停在旧地址或空白页：照实报未完成，打开时仍交出句柄避免重复开页", async () => {
  const { run } = realisticTools((tool) => {
    if (tool === "new_page") return { ...text("Navigation timeout of 10000 ms exceeded"), isError: true };
    if (tool === "navigate_page") return { ...text("NAVIGATION_FAILED: Navigation timeout of 10000 ms exceeded"), isError: true };
    if (tool === "list_pages") return text("1: same site (http://site/a) [selected]");
    return text("snapshot");
  });
  const navigated = await run("navigate", { url: "http://site/b" });
  assert.equal(navigated.isError, true, "同站但还停在旧地址，不能当成功");
  assert.match(navigated.content[0]?.text ?? "", /导航失败/);
  const blank = realisticTools((tool) => {
    if (tool === "new_page") return { ...text("Navigation timeout of 10000 ms exceeded"), isError: true };
    if (tool === "list_pages") return text("3:  (about:blank) [selected]");
    return text("snapshot");
  });
  const opened = await blank.run("open", { url: "http://never.example/" });
  assert.equal(opened.isError, true);
  assert.equal(opened.details.pageId, 3);
  assert.match(opened.content[0]?.text ?? "", /不要再开新页/);
});

test("closed targets skip snapshot and retire the handle without falling back to another page", async () => {
  const { calls, run } = realisticTools((tool) => {
    if (tool === "new_page") return text("4: A (https://a.test/) [selected]");
    if (tool === "list_pages") return text("7: B (https://b.test/) [selected]");
    return { ...text("Error: No page found"), isError: true };
  });
  const { details: { handle } } = await run("open", { url: "https://a.test/" });
  const conflict = await run("click", { handle, pageId: 7, uid: "1_2" });
  assert.equal(conflict.isError, true);
  assert.deepEqual(calls.map((item) => item.tool), ["new_page"]);
  const failure = await run("navigate", { handle, url: "https://next.test/" });
  assert.equal(failure.details.error, "page_unavailable");
  assert.match(failure.content[0].text!, /tool=tabs/);
  assert.equal((await run("click", { handle, uid: "1_2" })).isError, true);
  assert.deepEqual(calls.map((item) => item.tool), ["new_page", "list_pages", "navigate_page"]);
});

test("close sends one agent-only request for the exact handle and retires it after success", async () => {
  const { calls, run } = realisticTools(tool => text(tool === "new_page" ? "7: http://mine/ [selected]" : "## Pages"));
  const { details: { handle } } = await run("open", { url: "http://mine/" });
  assert.equal((await run("close", { handle })).details.closed, true);
  assert.equal((await run("close", { handle })).isError, true);
  assert.deepEqual(calls.map(call => call.tool), ["new_page", "close_page"]);
  assert.deepEqual(calls[1].args, { pageId: 7, agentOnly: true });
});

test("close fails before dispatch when an old server could silently ignore the ownership check", async () => {
  const { calls, run } = realisticTools(() => text("7: http://mine/ [selected]"), false);
  const { details: { handle } } = await run("open", { url: "http://mine/" });
  const result = await run("close", { handle });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text!, /未关闭标签/);
  assert.deepEqual(calls.map(call => call.tool), ["new_page"]);
});

test("close reports ownership and legacy last-page refusals, and forgets a missing target", async () => {
  const replies = [
    text("7: http://mine/ [selected]"),
    { ...text("Cannot close a user page"), isError: true },
    text("The last open page cannot be closed. It is fine to keep it open."),
    { ...text("No page found with id 7"), isError: true },
  ];
  const { calls, run } = realisticTools(() => replies.shift());
  const { details: { handle } } = await run("open", { url: "http://mine/" });
  for (let i = 0; i < 4; i++) assert.equal((await run("close", { handle })).isError, true);
  assert.deepEqual(calls.map(call => call.tool), ["new_page", "close_page", "close_page", "close_page"]);
});
