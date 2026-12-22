import { execFileSync } from "node:child_process";

export const description = "总管停止会话：长命令立刻停下，可改派；空闲、总管自己、其他工作区都如实返回；侧栏和监控通知正确";

export async function run({ page, paths, ui, check, shot }) {
  const treeA = page.locator(".project-tree").filter({ has: page.locator(".project-name", { hasText: "projA" }) });
  const row = (title) => treeA.locator(".conversation-row").filter({ hasText: title });
  const running = async (title) => (await row(title).locator(".coil-orbit").count()) === 1;
  const quiet = async (title) => (await row(title).count()) === 1 && !(await running(title));
  const main = () => page.locator("main").innerText();
  const processes = (command) => {
    try { return execFileSync("pgrep", ["-f", command], { encoding: "utf8" }).trim().split("\n").length; } catch { return 0; }
  };
  const type = async (text) => {
    await page.locator(".prompt-editor").first().click();
    await page.keyboard.insertText(text);
    await page.locator(".send-button").first().click();
  };
  const script = (label, steps) => `${label} MOCK:${JSON.stringify(steps)}`;
  // 一条命令前台最多等 10 秒就转后台；连着跑几条，这一轮才会一直在进行中。
  const long = (id) => [1, 2, 3, 4, 5, 6].map((index) => ({ tool: "bash", args: { command: `sleep ${id}${index}`, block_until_ms: 10_000 } }));
  const said = (text) => page.locator("main").getByText(text, { exact: true }).count();
  const list = (cwd) => page.evaluate((cwd) => window.coilcoil.request({ type: "list_sessions", cwd }), cwd);
  const openChief = async () => {
    await treeA.locator(".chief-conversation-row").click();
    await page.locator(".chief-session-badge").waitFor({ timeout: 20_000 });
    await page.waitForTimeout(500);
  };
  const act = (args) => ({ tool: "workspace_sessions", args });

  await ui.newConversation("projB");
  await ui.send([{ tool: "read", args: { path: "README.md" } }, { echo: true }], "别处的");
  const other = (await list(paths.projB)).find((session) => session.title === "别处的");
  await ui.newConversation("projA");
  await ui.send([{ tool: "read", args: { path: "README.md" } }, { echo: true }], "空闲的");

  // 一个会话：留一个后台监控，正在跑长命令，还排着一条消息。
  await ui.newConversation("projA");
  await type(script("跑偏的", [
    { tool: "monitor", args: { command: "sleep 86421", event: "exit", description: "等待构建" } }, ...long(9753), { text: "旧任务跑完了" }]));
  check("长命令跑起来了", await ui.waitFor(() => processes("sleep 9753") > 0, 30_000));
  await type("原来排队的消息");
  await page.waitForTimeout(500);
  const sessions = await list(paths.projA);
  const target = sessions.find((session) => session.title.startsWith("跑偏的"));
  const idle = sessions.find((session) => session.title === "空闲的");

  // 直接停止。
  await openChief();
  const chief = (await list(paths.projA)).find((session) => session.role === "chief");
  check("停止前侧栏显示运行中", await ui.waitFor(() => running("跑偏的")));
  const before = Date.now();
  await ui.send([
    { tool: "session_monitor", args: { action: "start", sessionPath: target.path, description: "盯着" } },
    act({ action: "stop", sessionId: target.id }), { echo: true }, { text: "第一次通知已处理" }], "叫停");
  const stopped = await ui.lastEcho();
  check("总管得到「已停止」", stopped.includes("已停止") && !stopped.includes("尚未确认"), stopped);
  check("很快停下", Date.now() - before < 15_000, `${Date.now() - before}ms`);
  check("长命令的进程已结束", processes("sleep 9753") === 0);
  check("说明排队消息的去向", stopped.includes("1 条排队消息已撤下"), stopped);
  check("说明后台监控还在", stopped.includes("后台监控 1 个（「等待构建」）") && processes("sleep 86421") > 0, stopped);
  check("侧栏不再显示运行中", await ui.waitFor(() => quiet("跑偏的")));
  check("监控通知「已中断」并唤醒总管", await ui.waitFor(async () => (await said("第一次通知已处理")) > 0, 20_000)
    && (await main()).includes("已中断"), (await main()).slice(-1500));
  await shot("stopped");
  await row("跑偏的").click();
  await page.waitForTimeout(1_000);
  check("旧任务没有继续", (await said("旧任务跑完了")) === 0);
  check("排队消息回到该会话输入框", (await page.locator(".prompt-editor").first().innerText()).includes("原来排队的消息"));
  await page.locator(".prompt-editor").first().click();
  await page.keyboard.press("ControlOrMeta+A");
  await page.keyboard.press("Backspace");

  // 停止并改派：新一轮还在跑时，旧监控只报中断。
  await type(script("再跑", [...long(9764), { text: "第二个旧任务跑完了" }]));
  check("第二个长命令跑起来了", await ui.waitFor(() => processes("sleep 9764") > 0, 30_000));
  await openChief();
  const redirect = script("停下撤掉改动", [{ tool: "bash", args: { command: "sleep 6" } }, { text: "改动已撤掉" }]);
  await ui.send([
    { tool: "session_monitor", args: { action: "start", sessionPath: target.path, description: "盯着", repeat: true } },
    act({ action: "stop", sessionPath: target.path, message: redirect }), { echo: true }, { text: "收到第一条" }, { text: "收到第二条" }], "改派");
  const redirected = await ui.lastEcho();
  check("停止并把新消息作为新一轮发出", redirected.includes("已停止") && redirected.includes("已作为新一轮发送"), redirected);
  check("旧命令已结束", processes("sleep 9764") === 0);
  check("侧栏显示新一轮在运行", await ui.waitFor(() => running("跑偏的"), 5_000));
  check("先收到中断通知，此时新一轮未误报完成", await ui.waitFor(async () => (await said("收到第一条")) > 0, 20_000)
    && !(await main()).includes("子会话本轮已结束"), (await main()).slice(-1500));
  check("新一轮跑完后才收到完成通知", await ui.waitFor(async () => (await said("收到第二条")) > 0, 30_000)
    && (await main()).includes("子会话本轮已结束"), (await main()).slice(-1500));
  check("跑完后侧栏不再运行", await ui.waitFor(() => quiet("跑偏的")));
  await shot("redirected");
  await row("跑偏的").click();
  await page.waitForTimeout(1_000);
  check("会话里新消息已执行，旧任务没有继续", (await said("改动已撤掉")) > 0 && (await said("第二个旧任务跑完了")) === 0);

  // 不该停的。
  await openChief();
  const attempt = async (args) => { await ui.send([act({ action: "stop", ...args }), { echo: true }], "试停"); return ui.lastEcho(); };
  const untouched = await attempt({ sessionId: idle.id });
  check("空闲会话如实说没有在运行", untouched.includes("本来就没有在运行"), untouched);
  for (const [name, args] of [["总管自己", { sessionId: chief.id }], ["其他工作区", { sessionPath: other.path }]]) {
    const refused = await attempt(args);
    check(`拒绝停止${name}`, refused.includes("不能停止总管自身或其他工作区"), refused);
  }
}
