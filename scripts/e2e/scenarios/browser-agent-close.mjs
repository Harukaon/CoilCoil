export const description = "Agent 按句柄关闭最后一页，不能用临时页清理操作关闭用户页";
const call = (tool, args) => ({ tool: "browser", args: { action: "call", tool, args } });

export async function run({ page, app, ui, site, check, paths }) {
  await ui.newConversation("projA");
  const send = (tool, args) => ui.send([call(tool, args), { echo: true }], "按句柄关页");
  await send("open", { url: site.url("a.html") });
  const scope = await page.evaluate(async (cwd) => (await window.coilcoil.request({ type: "list_sessions", cwd }))[0].id, paths.projA);
  const state = () => page.evaluate(id => window.coilcoil.getBrowserState(id), scope);
  const closed = async () => !(await state()).tabs.length && !(await ui.browserTabs()).length &&
    !(await page.locator(".browser-panel").count()) && !await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows().some(win => win.webContents.isOffscreen()));
  check("有一张真实网页", (await state()).tabs[0]?.title === "page-a");
  await send("close", { handle: "btab-1" });
  check("关闭最后一页后没有替补空白页，实际窗口也已释放", await closed() && (await ui.lastEcho()).includes("已关闭页面"), (await ui.lastEcho()).slice(0, 250));
  await send("open", { url: site.url("b.html") });
  check("关至零页后仍能新建网页", (await state()).tabs[0]?.title === "page-b", (await ui.lastEcho()).slice(0, 250));
  await send("close", { handle: "btab-1" });
  check("失效句柄不能误关重开的页面", (await state()).tabs.some(tab => tab.title === "page-b"));
  await page.evaluate(({ scope, url }) => window.coilcoil.createBrowserTab(scope, url), { scope, url: site.url("b.html") });
  await send("tabs", {});
  const handle = /(btab-\d+)（用户正看着）（用户开的）/.exec(await ui.lastEcho())?.[1];
  check("相同网址的用户页有自己的句柄", Boolean(handle), (await ui.lastEcho()).slice(0, 300));
  await send("close", { handle });
  check("临时页清理不能关用户页", (await state()).tabs.length === 2 && (await ui.lastEcho()).includes("Agent-created"), (await ui.lastEcho()).slice(0, 250));
  await send("close", { handle: "btab-2" });
  const kept = (await state()).tabs;
  check("只关闭同网址的 Agent 页", kept.length === 1 && !kept[0].agent && kept[0].title === "page-b", JSON.stringify(kept));
}
