import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { launch, openRemoteClient } from "../harness.mjs";

export const description = "功能使用统计：人和 AI 分开计数，自动加载不计，记录里没有内容，写失败不影响使用";

export const launchOptions = { remote: true, env: { COILCOIL_FEATURE_USAGE: "1" } };

export async function run({ app, page, root, paths, remotePort, ui, site, check, gatewayLog }) {
  const dir = join(root, "data", "feature-usage");
  const summary = join(dir, "summary.md");
  const events = () => (existsSync(dir) ? readdirSync(dir) : []).filter((name) => name.endsWith(".jsonl"))
    .flatMap((name) => readFileSync(join(dir, name), "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)));
  const count = (feature, source) => events().filter((item) => item.feature === feature && item.source === source).length;
  const settle = () => page.waitForTimeout(4_000);
  const tally = () => JSON.stringify(events().map((item) => `${item.feature}/${item.source}`));

  // 启动、恢复工作区、刷新过一次页面，都不是用户在用。
  await settle();
  check("启动和自动加载没有留下任何使用记录", events().length === 0, tally());
  const rows = readFileSync(summary, "utf8").split("\n").filter((line) => /^\| .+ \| [a-z]+\.[a-z-]+ \|/.test(line));
  check("一次没用也列出全部 133 个功能", rows.length === 133, String(rows.length));

  // AI 打开网页（面板会自己弹出来），子 Agent 里再读一个技能；人只发了一条消息。
  mkdirSync(join(paths.projA, "secret-skill"), { recursive: true });
  writeFileSync(join(paths.projA, "secret-skill", "SKILL.md"), "# x\n");
  const child = [{ tool: "read", args: { path: "secret-skill/SKILL.md" } }, { text: "子任务完成" }];
  await ui.newConversation("projA");
  await ui.send([
    { tool: "browser", args: { action: "call", tool: "open", args: { url: site.url("anim.html") } } },
    { tool: "browser", args: { action: "call", tool: "devtools.take_screenshot", args: {} } },
    { tool: "subagent", args: { agent: "explore", task: `子任务 MOCK:${JSON.stringify(child)}` } },
    { echo: true },
  ], "绝密标题");
  await settle();
  check("发消息算人用", count("chat.new", "desktop") === 1 && count("chat.send", "desktop") === 1, tally());
  check("AI 打开网页只算 AI", count("browser.open", "auto") === 1 && count("browser.open", "desktop") === 0, tally());
  check("AI 截图算 AI", count("browser.screenshot", "auto") === 1, tally());
  check("派发子 Agent 算 AI", count("subagent.run", "auto") === 1 && count("subagent.run", "desktop") === 0, tally());
  check("子 Agent 内部的调用也记到", count("skills.use", "auto") === 1, tally());
  check("自动弹出的面板不算人用", events().filter((item) => item.source === "desktop").length === 2, tally());

  // 人打开同一个功能。
  await ui.typeAddress(site.url("anim.html"));
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await page.getByRole("button", { name: "外观", exact: true }).click();
  await page.getByRole("button", { name: "返回工作区" }).click();
  const tree = page.locator(".project-tree").filter({ has: page.locator(".project-name", { hasText: "projA" }) });
  await tree.locator(".project-name").click();
  await tree.locator(".project-name").click();
  await settle();
  check("人打开网页算人用，和 AI 分开", count("browser.open", "desktop") === 1 && count("browser.open", "auto") === 1, tally());
  check("设置页按打开的那一页计数", count("settings.models", "desktop") === 1 && count("settings.appearance", "desktop") === 1, tally());
  check("展开收起项目不算打开总管", count("chief.open", "desktop") === 0, tally());

  // 总管：两个入口都算，而且它知道汇总放在哪、读得到。
  await tree.locator(".chief-conversation-row").click();
  await page.locator(".chief-session-badge").waitFor({ timeout: 20_000 });
  await tree.locator(".project-row").click({ button: "right" });
  await page.getByRole("menuitem", { name: "打开工作区总管" }).click();
  await page.waitForTimeout(1_000);
  await ui.send([{ tool: "read", args: { path: summary } }, { echo: true }], "常用功能");
  await settle();
  check("总管行和右键菜单都算打开总管", count("chief.open", "desktop") === 2, tally());
  check("给总管发消息单独计数", count("chief.send", "desktop") === 1 && count("chat.send", "desktop") === 1, tally());
  const prompt = gatewayLog().filter((entry) => entry.systemFull?.includes("<workspace_chief>")).at(-1)?.systemFull ?? "";
  check("总管的说明里有汇总文件位置", prompt.includes("feature-usage/summary.md"));
  check("总管读得到汇总", (await ui.lastEcho()).includes("功能使用统计"), (await ui.lastEcho()).slice(0, 200));
  const ordinary = gatewayLog().find((entry) => entry.tools?.includes("bash"))?.systemFull ?? "";
  check("普通会话的说明没有变", ordinary.length > 0 && !ordinary.includes("feature-usage"));

  // 网页版：算人用，来源是网页；重新连接不重复计「使用网页版」。
  const remote = await openRemoteClient({ app, page, remotePort });
  await settle();
  check("网页版只是连上不计数", events().every((item) => item.source !== "web"), tally());
  await remote.locator(".nav-skills").evaluate((element) => element.click());
  await settle();
  await remote.reload();
  await remote.locator(".nav-memory").waitFor({ timeout: 60_000 });
  await remote.locator(".nav-memory").evaluate((element) => element.click());
  await settle();
  check("网页版的操作记为网页", count("skills.open", "web") === 1 && count("memory.open", "web") === 1 && count("skills.open", "desktop") === 0, tally());
  check("使用网页版一天只记一次", count("remote.use", "web") === 1, tally());

  // 内置浏览器里打开的网页版（多半是 AI 在测试）：能用，但不计数。
  const { pairingCode } = await page.evaluate(() => window.coilcoil.getRemoteAccess());
  await page.evaluate(({ url, cwd }) => window.coilcoil.createBrowserTab(cwd, url), { url: `http://127.0.0.1:${remotePort}/`, cwd: paths.projA });
  let embedded;
  await ui.waitFor(() => { embedded = app.windows().find((item) => item !== remote && item.url().startsWith(`http://127.0.0.1:${remotePort}`)); return embedded; }, 20_000);
  await embedded.waitForLoadState();
  await embedded.evaluate(async (code) => {
    await fetch("/__remote/pair", { method: "POST", body: JSON.stringify({ code, name: "内置浏览器" }) });
    window.localStorage.setItem("coilcoil.onboarding", JSON.stringify({ completedAt: new Date().toISOString() }));
  }, pairingCode);
  await embedded.reload();
  await embedded.locator(".nav-usage").waitFor({ state: "attached", timeout: 60_000 });
  const version = await embedded.evaluate(() => window.coilcoil.appVersion());
  const before = events().length;
  await embedded.locator(".nav-usage").evaluate((element) => element.click());
  await embedded.locator(".usage-dashboard").waitFor({ state: "attached", timeout: 20_000 });
  await settle();
  check("内置浏览器里的网页版照常能用", Boolean(version));
  check("内置浏览器里的网页版不计数", events().length === before, tally());

  // 目录写不进去：界面照常，恢复后把攒着的补写。
  const parked = `${dir}-parked`;
  renameSync(dir, parked);
  writeFileSync(dir, "占位");
  await page.locator(".nav-usage").click();
  await settle();
  check("写不进去时界面照常可用", await page.locator(".usage-dashboard").isVisible());
  rmSync(dir);
  renameSync(parked, dir);
  await page.locator(".nav-memory").click();
  await settle();
  check("恢复后补上之前的记录", count("usage.open", "desktop") === 1 && count("memory.open", "desktop") === 1, tally());

  const raw = readdirSync(dir).filter((name) => name !== "summary.md").map((name) => readFileSync(join(dir, name), "utf8")).join("\n") + readFileSync(summary, "utf8");
  for (const [label, text] of [["聊天内容", "绝密标题"], ["路径", root], ["工作区名", "projA"], ["网址", "http"], ["技能名", "secret-skill"]]) {
    check(`记录里没有${label}`, !raw.includes(text));
  }
  check("每条记录只有功能、时间、来源", events().every((item) => Object.keys(item).sort().join() === "at,feature,source"));

  // 退出前几秒的操作也要留下。
  await page.locator(".nav-skills").click();
  await page.waitForTimeout(200);
  await app.close();
  check("退出时把还没写的记录写完", count("skills.open", "desktop") === 1, tally());

  // 没有专门打开时，开发版一个字都不写。
  const plain = await launch();
  await plain.page.locator(".nav-skills").click();
  await plain.page.waitForTimeout(4_000);
  await plain.close();
  check("开发版默认不记录", !existsSync(join(plain.root, "data", "feature-usage")));
}
