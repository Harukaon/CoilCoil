export const description = "Agent 将网页导航回 about:blank，继续同轮任务时也不留空白标签";
const call = (tool, args) => ({ tool: "browser", args: { action: "call", tool, args } });

export async function run({ page, app, ui, site, check, paths, shot }) {
  const pages = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()
    .filter((win) => win.webContents.isOffscreen()).map((win) => win.webContents.getURL()));
  await ui.newConversation("projA");
  await page.evaluate(() => {
    window.blankSeen = false;
    window.coilcoil.onBrowserStateUpdated(({ tabs }) => {
      if (tabs.some((tab) => tab.agent && tab.url === "about:blank")) window.blankSeen = true;
    });
  });
  await ui.send([call("open", { url: site.url("a.html") }), { echo: true }], "测试回空白页");
  const scope = await page.evaluate(async (cwd) => (await window.coilcoil.request({ type: "list_sessions", cwd }))[0].id, paths.projA);
  const state = () => page.evaluate((id) => window.coilcoil.getBrowserState(id), scope);
  const empty = async () => !(await state()).tabs.length && !(await ui.browserTabs()).length && !(await page.locator(".browser-panel").count());
  check("打开正常页面期间不发布任何空白标签", !await page.evaluate(() => window.blankSeen));
  check("实际网页可见", (await ui.browserTabs()).some((tab) => tab.label === "page-a"));
  // A click on the previous website must not pin the next empty document.
  await page.locator(".browser-live-page").click({ position: { x: 30, y: 30 } });
  const handle = "btab-1";
  const job = ui.send([
    call("navigate", { handle, url: "about:blank" }),
    call("devtools.evaluate_script", { function: "async () => { await new Promise(r => setTimeout(r, 2500)); return location.href; }" }),
    call("navigate", { handle, url: site.url("b.html") }), { echo: true },
  ], "回到空白再复用");
  const hidden = await ui.waitFor(async () => (await pages()).includes("about:blank") && await empty(), 3000);
  check("同轮继续工作时，空白目标仍能接收命令且右栏已经收起", hidden, JSON.stringify(await ui.browserTabs()));
  await shot("between");
  await job;
  check("同一句柄继续导航，真实页面重新出现", (await ui.browserTabs()).some((tab) => tab.label === "page-b"));
  await page.locator(".browser-live-page").click({ position: { x: 30, y: 30 } });
  await ui.send([call("navigate", { handle, url: "about:blank" }), { echo: true }], "清理最后一页");
  check("任务结束后，底层离屏页面和右侧标签均已移除", await ui.waitFor(async () => !(await pages()).length && await empty(), 3000));
  await shot("done");
}
