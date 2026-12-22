export const description = "侧栏重命名：点菜单后直接打字就能改名，项目列表、置顶区、「最近」三处一样";

export async function run({ page, ui, check, shot }) {
  const tree = page.locator(".project-tree").filter({ has: page.locator(".project-name", { hasText: "projA" }) });
  const recent = page.locator(".recent-conversation-list");
  const pinned = page.locator(".pinned-conversation-list");
  const row = (scope, title) => scope.locator(".conversation-row").filter({ has: page.getByText(title, { exact: true }) });
  const input = page.locator(".conversation-rename-input");
  const menuItems = page.getByRole("menuitem");
  const editor = page.locator(".prompt-editor").first();
  const has = (scope, title) => ui.waitFor(async () => (await row(scope, title).count()) === 1, 5_000);
  const startRename = async (scope, title) => {
    await row(scope, title).click({ button: "right" });
    await menuItems.filter({ hasText: "重命名" }).click();
    // 菜单关闭、焦点归还都有动画和延迟：等它们全部结束，再看改名框还在不在。
    await page.waitForTimeout(600);
  };
  const ready = () => input.evaluate((element) => document.activeElement === element
    && element.selectionStart === 0 && element.selectionEnd === element.value.length && element.value.length > 0, undefined, { timeout: 1_000 }).catch(() => false);

  await ui.newConversation("projA");
  await ui.send([{ tool: "read", args: { path: "README.md" } }, { echo: true }], "会话甲");
  await ui.newConversation("projA");
  await ui.send([{ tool: "read", args: { path: "README.md" } }, { echo: true }], "会话乙");

  let title = "会话甲";
  const renameByTyping = async (label, scope, next) => {
    await startRename(scope, title);
    check(`${label}：点「重命名」后菜单关闭`, (await menuItems.count()) === 0);
    check(`${label}：改名框有焦点且文字全选`, await ready());
    if (label === "项目列表") await shot("renaming");
    // 不再点击，直接打字、回车。
    await page.keyboard.insertText(next);
    await page.keyboard.press("Enter");
    const renamed = await has(scope, next);
    check(`${label}：直接打字回车后标题改了`, renamed);
    check(`${label}：字没有跑进聊天输入框`, !(await editor.innerText()).includes(next));
    if (renamed) title = next;
    else {
      // 收拾干净，后面几处照样能测。
      await page.keyboard.press("Escape");
      await page.keyboard.press("Escape");
      await editor.click();
      await page.keyboard.press("ControlOrMeta+A");
      await page.keyboard.press("Backspace");
    }
  };

  await renameByTyping("项目列表", tree, "项目里改的名");
  await renameByTyping("最近", recent, "Recent renamed");
  await row(tree, title).click({ button: "right" });
  await menuItems.filter({ hasText: "置顶" }).click();
  check("置顶菜单照常", await has(pinned, title));
  await renameByTyping("置顶区", pinned, "置顶区改的名");

  // 逐键输入也要进得去（不只是整段插入）。
  await startRename(pinned, title);
  await page.keyboard.type("typed 1");
  await page.keyboard.press("Enter");
  check("逐键输入也能改名", await has(pinned, "typed 1"));
  if (await has(pinned, "typed 1")) title = "typed 1";

  // 手机长按打开菜单时，光标还留在聊天输入框：菜单关闭不能把焦点还回去。
  for (const [label, scope] of [["项目列表", tree], ["最近", recent]]) {
    await editor.click();
    await row(scope, "会话乙").evaluate((element) => {
      const { x, y } = element.getBoundingClientRect();
      window.renameBlurs = 0;
      document.addEventListener("focusout", (event) => { if (event.target.matches?.(".conversation-rename-input")) window.renameBlurs += 1; });
      element.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: x + 20, clientY: y + 10 }));
    });
    await menuItems.filter({ hasText: "重命名" }).click();
    await page.waitForTimeout(600);
    check(`${label}：光标原本在聊天框，改名框照样拿到焦点且没丢过`, (await ready()) && (await page.evaluate(() => window.renameBlurs)) === 0);
    await page.keyboard.press("Escape");
    await page.waitForTimeout(300);
  }

  for (const [label, scope, name] of [["项目列表", tree, "会话乙"], ["最近", recent, "会话乙"], ["置顶区", pinned, title]]) {
    await startRename(scope, name);
    await page.keyboard.insertText("不该保存");
    await page.keyboard.press("Escape");
    await page.waitForTimeout(500);
    check(`${label}：Esc 取消，标题不变`, (await input.count()) === 0 && (await row(scope, name).count()) === 1 && (await page.getByText("不该保存").count()) === 0);
    if (await menuItems.count()) await page.keyboard.press("Escape");
  }

  await startRename(tree, "会话乙");
  await page.keyboard.insertText("点别处保存");
  await page.locator(".conversation-body").click({ position: { x: 20, y: 20 } });
  check("点别处保存", await has(tree, "点别处保存"));

  // 其他菜单项关闭后不受影响，也不会打开改名框。
  const other = (await row(tree, "点别处保存").count()) ? "点别处保存" : "会话乙";
  await row(tree, other).click({ button: "right" });
  await page.keyboard.press("Escape");
  await page.waitForTimeout(400);
  check("只打开菜单再按 Esc：菜单关闭，不进入改名", (await menuItems.count()) === 0 && (await input.count()) === 0);
  await row(tree, other).click({ button: "right" });
  await menuItems.filter({ hasText: "复制对话" }).click();
  check("复制对话照常", await has(tree, `${other} (副本)`));
}
