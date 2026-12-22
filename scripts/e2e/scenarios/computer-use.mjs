export const description = "电脑操作：默认关闭，设置里开启后主对话可用，子 Agent 拿不到，关闭后立即停用（仅 macOS）";

export async function run({ page, ui, check, shot, gatewayLog }) {
  if (process.platform !== "darwin") return;
  const toggle = async (expected) => {
    await page.getByRole("button", { name: "设置", exact: false }).first().click();
    await page.getByRole("button", { name: "电脑操作" }).click();
    const control = page.getByRole("switch", { name: "允许 AI 操作电脑" });
    await page.waitForFunction(() => !document.querySelector('[aria-label="允许 AI 操作电脑"]')?.disabled);
    await control.click();
    await page.waitForFunction((value) => document.querySelector('[aria-label="允许 AI 操作电脑"]')?.getAttribute("aria-checked") === value, String(expected));
    await shot(expected ? "on" : "off");
    await page.getByRole("button", { name: "返回工作区" }).click();
  };

  await ui.newConversation("projA");
  await ui.send([{ tool: "ls", args: {} }, { echo: true }], "默认关闭检查");
  const initial = gatewayLog().flatMap((entry) => entry.tools ?? []);
  check("默认没有 computer 工具", initial.includes("browser") && !initial.includes("computer"));

  await toggle(true);
  await ui.newConversation("projA");
  // 只读窗口列表，不操作任何软件。
  await ui.send([{ tool: "computer", args: { action: "call", tool: "list_windows", args: {} } }, { echo: true }], "开启后检查");
  const listed = await ui.lastEcho();
  check("开启后能读到窗口列表", /window_id|pid/.test(listed), listed.slice(0, 200));

  const child = [{ text: "子代理完成" }];
  await ui.send([{ tool: "subagent", args: { agent: "explore", task: `子代理任务 MOCK:${JSON.stringify(child)}` } }, { echo: true }], "派子代理");
  const childTools = gatewayLog().filter((entry) => (entry.systemFull ?? "").includes("You are a read-only code reconnaissance subagent.")).flatMap((entry) => entry.tools);
  check("子 Agent 没有 computer 工具", childTools.length > 0 && !childTools.includes("computer"), childTools.join(","));

  await toggle(false);
  await ui.send([{ tool: "computer", args: { action: "call", tool: "list_windows", args: {} } }, { echo: true }], "关闭后检查");
  const refused = await ui.lastEcho();
  check("关闭后原对话立即不能用", refused.includes("电脑操作已关闭"), refused.slice(0, 200));
}
