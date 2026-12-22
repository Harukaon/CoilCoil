export const description = "对话中的网页链接打开到当前会话，关闭当前页选中邻居，关闭最后一页移除面板";

export async function run({ page, ui, site, check, paths }) {
  await ui.newConversation("projA");
  const names = ["a", "b", "c"];
  const links = names.map((name) => `[${name}.html](${site.url(name + ".html")})`).join(" · ");
  await ui.send([{ text: "工具返回\n\n" + links }], "浏览器链接");
  const scope = await page.evaluate(async (cwd) => (await window.coilcoil.request({ type: "list_sessions", cwd }))[0].id, paths.projA);
  const state = () => page.evaluate((id) => window.coilcoil.getBrowserState(id), scope);
  const active = (name) => page.locator(".inspector-tab.active .inspector-tab-select", { hasText: `page-${name}` }).isVisible();
  for (const name of names) {
    await page.locator(".markdown a", { hasText: name + ".html" }).last().click({ modifiers: ["ControlOrMeta"], timeout: 5000 });
    check(`在当前会话里打开 page-${name}`, await ui.waitFor(() => active(name), 5000));
  }
  check("实际网页都在当前会话，没有额外空白页", (await state()).tabs.map((tab) => tab.title).join() === "page-a,page-b,page-c");
  const middle = page.locator(".inspector-tab-select", { hasText: "page-b" });
  await middle.click({ timeout: 5000 });
  check("手动切换到第二个网页", await ui.waitFor(() => active("b")));
  await middle.click({ button: "middle", timeout: 5000 });
  check("关闭中间网页后切到右侧相邻网页", await ui.waitFor(() => active("c")));
  await page.getByRole("button", { name: "关闭 page-c" }).click({ timeout: 5000 });
  check("关闭最右网页后切到左侧相邻网页", await ui.waitFor(() => active("a")));
  await page.getByRole("button", { name: "关闭 page-a" }).click({ timeout: 5000 });
  check("最后一页关闭后移除浏览器入口，不补建占位", await ui.waitFor(async () =>
    !(await ui.browserTabs()).length && !(await state()).tabs.length && !(await page.locator(".browser-panel").count())));
}
