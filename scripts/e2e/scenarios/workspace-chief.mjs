import { openRemoteClient } from "../harness.mjs";

export const description = "工作区总管：固定在项目列表第一行，点击、高亮、折叠、状态都对，网页版一致";

export const launchOptions = { remote: true };

export async function run({ app, page, paths, remotePort, ui, check, shot }) {
  const treeOf = (view, name) => view.locator(".project-tree").filter({ has: view.locator(".project-name", { hasText: name }) });
  const titles = (tree) => tree.locator(".conversation-row .conversation-title-text").allInnerTexts();
  const expanded = async (tree) => (await tree.locator(".project-toggle").getAttribute("aria-expanded")) === "true";
  const treeA = treeOf(page, "projA");
  const treeB = treeOf(page, "projB");
  const chiefA = treeA.locator(".chief-conversation-row");
  const chiefB = treeB.locator(".chief-conversation-row");
  const isActive = (row) => row.evaluate((element) => element.classList.contains("active"));
  const badge = page.locator(".chief-session-badge");
  const chiefSessions = (path) => page.evaluate(async (cwd) => (
    await window.coilcoil.request({ type: "list_sessions", cwd })).filter((session) => session.role === "chief").length, path);

  // 项目行：点名字只展开/收起，不打开总管。
  const before = await expanded(treeA);
  await treeA.locator(".project-name").click();
  check("点项目名切换展开状态", (await expanded(treeA)) !== before);
  check("点项目名不会打开总管", (await badge.count()) === 0);
  if (!(await expanded(treeA))) await treeA.locator(".project-name").click();
  await treeA.locator(".project-folder-icon").click();
  check("点文件夹图标同样收起", !(await expanded(treeA)));
  await treeA.locator(".project-folder-icon").click();
  await page.waitForTimeout(300);

  // 还没有总管会话。
  check("开始时没有总管会话", (await chiefSessions(paths.projA)) === 0);
  check("没有任何会话时，总管行照样在", JSON.stringify(await titles(treeA)) === JSON.stringify(["总管"]), JSON.stringify(await titles(treeA)));
  check("没有普通会话时仍提示暂无对话", await treeA.getByText("暂无对话").isVisible());
  check("没打开时总管行不高亮", !(await isActive(chiefA)));

  await chiefA.click();
  await badge.waitFor({ timeout: 20_000 });
  check("点总管行打开总管并高亮这一行", await ui.waitFor(() => isActive(chiefA)));
  check("只有这一行高亮", (await page.locator(".sidebar .conversation-row.active").count()) === 1);
  check("项目行没有总管标签", !(await treeA.locator(".project-row").innerText()).includes("总管"));
  const rowBackground = await treeA.locator(".project-row").evaluate((row) => getComputedStyle(row).backgroundColor);
  check("项目行不因总管高亮", rowBackground === "rgba(0, 0, 0, 0)", rowBackground);
  await chiefA.hover();
  check("总管行没有归档按钮", (await chiefA.locator("xpath=..").locator(".conversation-archive-btn").count()) === 0);
  await chiefA.click({ button: "right" });
  await page.waitForTimeout(300);
  check("总管行右键没有归档、删除等操作", (await page.getByRole("menuitem").count()) === 0);

  // 选中时收起、再展开。
  await treeA.locator(".project-name").click();
  check("总管选中时也能收起项目", !(await expanded(treeA)) && (await badge.count()) === 1);
  await treeA.locator(".project-name").click();
  check("再展开仍是总管行高亮", await isActive(chiefA));

  // 五个普通会话：总管仍在第一行，不占默认四条的名额。
  for (let index = 1; index <= 5; index += 1) {
    await ui.newConversation("projA");
    await ui.send([{ tool: "read", args: { path: "README.md" } }, { echo: true }], `任务${index}`);
  }
  const folded = await titles(treeA);
  check("默认显示总管加四条普通会话", folded.length === 5 && folded[0] === "总管", JSON.stringify(folded));
  check("选中普通会话时总管行不高亮", !(await isActive(chiefA)));
  await treeA.getByRole("button", { name: "再显示 1 个对话" }).click();
  const all = await titles(treeA);
  check("显示更多后总管仍在第一行", all.length === 6 && all[0] === "总管", JSON.stringify(all));
  await treeA.getByRole("button", { name: "收起对话" }).click();
  check("收起后总管仍在第一行", (await titles(treeA))[0] === "总管");

  // 总管自己的状态：让它盯着一个正在跑的普通会话，在别处看着它从监控中变成未读。
  const typeAndSend = async (text) => {
    await page.waitForTimeout(500);
    await page.locator(".prompt-editor").first().click();
    await page.keyboard.insertText(text);
    await page.locator(".send-button").first().click();
  };
  const worker = await page.evaluate(async (cwd) => (
    await window.coilcoil.request({ type: "list_sessions", cwd })).find((session) => session.title === "任务5")?.path, paths.projA);
  await typeAndSend(`任务5 MOCK:${JSON.stringify([
    { tool: "bash", args: { command: "sleep 20", block_until_ms: 10_000 } }, { text: "普通会话完成" }])}`);
  await page.waitForTimeout(500);
  await chiefA.click();
  await badge.waitFor({ timeout: 20_000 });
  // 模拟模型答得很快，运行中只闪一下，轮询会错过：把这一行出现过的状态都记下来。
  await chiefA.evaluate((row) => {
    window.chiefStates = [];
    const record = () => {
      const state = row.querySelector(".coil-orbit") ? "running" : row.querySelector(".conversation-unread") ? "unread"
        : row.querySelector(".conversation-monitoring") ? "monitoring" : "quiet";
      if (window.chiefStates.at(-1) !== state) window.chiefStates.push(state);
    };
    record();
    new MutationObserver(record).observe(row, { childList: true, subtree: true });
  });
  const states = () => page.evaluate(() => window.chiefStates);
  await typeAndSend(`调度 MOCK:${JSON.stringify([
    { tool: "session_monitor", args: { action: "start", sessionPath: worker, description: "等任务5", suspend: true } }, { text: "调度完成" }])}`);
  check("总管运行时这一行显示运行中", await ui.waitFor(async () => (await states()).includes("running"), 3_000), JSON.stringify(await states()));
  await treeA.getByText("任务4", { exact: true }).click();
  check("等待子会话时这一行显示监控中", await ui.waitFor(async () => (await states()).at(-1) === "monitoring", 5_000), JSON.stringify(await states()));
  await shot("monitoring");
  check("总管跑完后这一行显示未读", await ui.waitFor(async () => (await states()).at(-1) === "unread", 40_000), JSON.stringify(await states()));
  check("项目行的活动汇总还在", (await treeA.locator(".project-activity-slot").count()) === 1);
  await chiefA.click();
  check("打开后未读消失", await ui.waitFor(async () => (await chiefA.locator(".conversation-unread").count()) === 0));
  await page.mouse.move(700, 400);
  await page.waitForTimeout(500);
  await shot("desktop");

  // 右键菜单从收起的项目打开总管：列表展开，能看到选中的那一行。
  if (await expanded(treeB)) await treeB.locator(".project-name").click();
  await treeB.locator(".project-row").click({ button: "right" });
  await page.getByRole("menuitem", { name: "打开工作区总管" }).click();
  check("右键打开另一个项目的总管", await ui.waitFor(async () => (await expanded(treeB)) && isActive(chiefB)));
  check("原项目的总管行不再高亮", !(await isActive(chiefA)));

  // 网页版：手机宽度。
  const phone = await openRemoteClient({ app, page, remotePort, width: 390, height: 844 });
  const phoneTree = treeOf(phone, "projA");
  const phoneChief = phoneTree.locator(".chief-conversation-row");
  if (!(await expanded(phoneTree))) await phoneTree.locator(".project-toggle").evaluate((element) => element.click());
  check("手机网页版总管也在第一行", await ui.waitFor(async () => (await titles(phoneTree))[0] === "总管"), JSON.stringify(await titles(phoneTree)));
  await phoneChief.evaluate((element) => element.click());
  check("手机网页版点总管行能打开并高亮", await ui.waitFor(async () => (
    (await phone.locator(".chief-session-badge").count()) === 1 && isActive(phoneChief)), 20_000));
  await phone.evaluate(() => { document.querySelector(".app-shell").scrollLeft = 0; });
  await phone.waitForTimeout(800);
  const box = await phoneChief.boundingBox();
  check("手机上总管行完整可见", box && box.x >= 0 && box.x + box.width <= 390 && box.height >= 30, JSON.stringify(box));
  if (process.env.E2E_PHONE_SHOT) await phone.screenshot({ path: process.env.E2E_PHONE_SHOT });
}
