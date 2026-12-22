import { openRemoteClient } from "../harness.mjs";

export const description = "总管派发的会话带固定标识，用户自己开的没有；状态、重启、改名、归档、移动、复制都对";

export const launchOptions = { remote: true };

export async function run({ app, page, paths, remotePort, ui, check, shot }) {
  const treeOf = (view, name) => view.locator(".project-tree").filter({ has: view.locator(".project-name", { hasText: name }) });
  const mark = "[aria-label='总管派发']";
  const rowIn = (scope, title) => scope.locator(".conversation-row").filter({ has: scope.page().getByText(title, { exact: true }) });
  const marked = async (scope, title) => (await rowIn(scope, title).count()) === 1 && (await rowIn(scope, title).locator(mark).count()) === 1;
  const plain = async (scope, title) => (await rowIn(scope, title).count()) === 1 && (await rowIn(scope, title).locator(mark).count()) === 0;
  const treeA = treeOf(page, "projA");
  const treeB = treeOf(page, "projB");
  const chief = treeA.locator(".chief-conversation-row");
  const recent = page.locator(".recent-conversation-list");
  const pinned = page.locator(".pinned-conversation-list");
  const idle = () => ui.waitFor(async () => (await page.locator(".stop-button").count()) === 0, 30_000);
  const send = async (text) => {
    await page.waitForTimeout(500);
    await page.locator(".prompt-editor").first().click();
    await page.keyboard.insertText(text);
    await page.locator(".send-button").first().click();
  };
  const menu = async (row, item) => {
    await row.click({ button: "right" });
    await page.getByRole("menuitem", { name: item }).click();
  };
  const sessions = (cwd = paths.projA) => page.evaluate((cwd) => window.coilcoil.request({ type: "list_sessions", cwd }), cwd);

  // 用户自己开一个，再让总管派两个。
  await ui.newConversation("projA");
  await ui.send([{ tool: "read", args: { path: "README.md" } }, { echo: true }], "自己开的");
  await chief.click();
  await page.locator(".chief-session-badge").waitFor({ timeout: 20_000 });
  const own = (await sessions()).find((session) => session.title === "自己开的");
  const create = (title, steps) => ({ tool: "workspace_sessions", args: { action: "create", title, prompt: `干活 MOCK:${JSON.stringify(steps)}`, start: true } });
  await send(`派活 MOCK:${JSON.stringify([
    create("派发甲", [{ tool: "bash", args: { command: "sleep 8" } }, { text: "甲完成" }]),
    create("派发乙", [{ text: "乙完成" }]),
    { tool: "workspace_sessions", args: { action: "send", sessionPath: own.path, message: `补充 MOCK:${JSON.stringify([{ text: "收到" }])}` } },
    { text: "派完了" }])}`);

  check("派发的会话出现在项目列表且带标识", await ui.waitFor(() => marked(treeA, "派发甲"), 30_000));
  check("运行中时标识和转圈同时在", await ui.waitFor(async () => (await rowIn(treeA, "派发甲").locator(".coil-orbit").count()) === 1 && marked(treeA, "派发甲")));
  await shot("running");
  await page.getByText("派完了", { exact: true }).waitFor({ timeout: 30_000 });
  check("未读时标识和绿点同时在", await ui.waitFor(async () => (await rowIn(treeA, "派发甲").locator(".conversation-unread").count()) === 1 && marked(treeA, "派发甲"), 30_000));
  check("总管发过消息的用户会话没有标识", (await plain(treeA, "自己开的")) && (await rowIn(treeA, "自己开的").locator(".conversation-unread").count()) === 1);
  check("「最近」列表一致", (await marked(recent, "派发甲")) && (await marked(recent, "派发乙")) && (await plain(recent, "自己开的")));
  const icon = rowIn(treeA, "派发甲").locator(mark);
  check("悬停文字是「总管派发」", (await icon.getAttribute("title")) === "总管派发");
  const [red, green, blue] = (await icon.evaluate((element) => getComputedStyle(element).color)).match(/\d+/g).map(Number);
  check("标识是中性灰", Math.max(red, green, blue) - Math.min(red, green, blue) < 8, `${red},${green},${blue}`);
  await page.mouse.move(700, 400);
  await shot("list");

  // 置顶。
  await menu(rowIn(treeA, "派发乙"), "置顶");
  check("置顶后标识和图钉都在", await ui.waitFor(() => marked(pinned, "派发乙")));
  await rowIn(pinned, "派发乙").click();
  check("看过之后图钉出现，标识不变", await ui.waitFor(async () => (await rowIn(pinned, "派发乙").locator(".conversation-status .lucide-pin").count()) === 1 && marked(pinned, "派发乙")));

  // 重命名：过程中也在。
  await menu(rowIn(treeA, "派发甲"), "重命名");
  const input = treeA.locator(".conversation-rename-input");
  check("重命名输入框旁标识也在", (await treeA.locator(".conversation-row.renaming").locator(mark).count()) === 1);
  // 选「重命名」后右键菜单不会自己关，先关掉再点进输入框。
  await page.keyboard.press("Escape");
  await page.getByRole("menuitem").first().waitFor({ state: "detached" });
  await input.click();
  await page.keyboard.press("ControlOrMeta+A");
  await page.keyboard.insertText("派发甲改名");
  await page.keyboard.press("Enter");
  check("重命名后标识还在", await ui.waitFor(() => marked(treeA, "派发甲改名")));

  // 复制出来的算用户自己的。
  await menu(rowIn(treeA, "派发甲改名"), "复制对话");
  check("复制出来的新对话没有标识", await ui.waitFor(() => plain(treeA, "派发甲改名 (副本)")));
  check("原会话标识不变", await marked(treeA, "派发甲改名"));
  await shot("copied");

  // 归档、恢复。
  await rowIn(treeA, "派发甲改名").hover();
  await rowIn(treeA, "派发甲改名").locator("xpath=..").locator(".conversation-archive-btn").click();
  await ui.waitFor(async () => (await rowIn(treeA, "派发甲改名").count()) === 0);
  await page.getByRole("button", { name: "归档会话", exact: true }).click();
  const archived = page.locator(".archive-session").filter({ hasText: "派发甲改名" });
  await archived.waitFor({ timeout: 10_000 });
  check("归档列表里标识也在", (await archived.locator(mark).count()) === 1);
  await shot("archive");
  await archived.getByRole("button", { name: "恢复" }).click();
  await page.getByRole("button", { name: "关闭归档会话" }).click();
  check("恢复后标识还在", await ui.waitFor(() => marked(treeA, "派发甲改名")));

  // 移动到另一个工作区。
  await rowIn(treeA, "派发甲改名").click({ button: "right" });
  await page.getByRole("menuitem", { name: "移动到工作区" }).hover();
  await page.getByRole("menuitem", { name: "projB" }).click();
  check("移动工作区后标识还在", await ui.waitFor(() => marked(treeB, "派发甲改名")));

  // 重启运行时：新进程从磁盘读。
  await idle();
  await page.waitForTimeout(1000);
  await app.evaluate(async () => {
    const child = process._getActiveHandles().find((handle) => handle.spawnargs?.some((arg) => String(arg).endsWith("runtime.js")));
    if (!child) throw new Error("E2E runtime process not found");
    const exited = new Promise((done) => child.once("exit", done));
    child.kill();
    await exited;
  });
  await page.reload();
  await page.waitForFunction(() => Boolean(window.coilcoil));
  check("重启后标识都还在", await ui.waitFor(async () => (await marked(treeB, "派发甲改名")) && marked(pinned, "派发乙"), 30_000));
  check("重启后用户自己的和复制的仍没有标识", await ui.waitFor(async () => (await plain(treeA, "自己开的")) && plain(treeA, "派发甲改名 (副本)")));
  await shot("restarted");

  const phone = await openRemoteClient({ app, page, remotePort, width: 390, height: 844 });
  await phone.reload();
  const phoneRecent = phone.locator(".recent-conversation-list");
  check("手机网页版一致", await ui.waitFor(async () => (await marked(phoneRecent, "派发甲改名")) && plain(phoneRecent, "自己开的"), 20_000));
  await phone.evaluate(() => { document.querySelector(".app-shell").scrollLeft = 0; });
  await phone.waitForTimeout(800);
  if (process.env.E2E_PHONE_SHOT) await phone.screenshot({ path: process.env.E2E_PHONE_SHOT });
}
