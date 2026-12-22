export const description = "后台监控：追加消息、停止回复都不影响监控，可单独停止；排队消息和草稿不丢";

const monitorStep = (label, seconds = 90) => ({
  tool: "monitor", args: { command: `sleep ${seconds}`, event: "exit", description: label, suspend: true },
});

export async function run({ page, ui, check, shot }) {
  const editor = page.locator(".prompt-editor").first();
  const list = page.getByRole("list", { name: "后台监控" });
  const stopReply = page.getByRole("button", { name: "停止当前回复" });
  const idle = () => ui.waitFor(async () => (await page.locator(".stop-button").count()) === 0, 20_000);
  const send = async (text) => {
    await editor.click();
    await page.keyboard.press("ControlOrMeta+A");
    await page.keyboard.insertText(text);
    await page.locator(".send-button").first().click();
  };
  const script = (label, steps) => `${label} MOCK:${JSON.stringify(steps)}`;

  await ui.newConversation("projA");
  await send(script("监控一", [monitorStep("等待构建完成")]));
  await list.getByText("等待构建完成").waitFor({ timeout: 30_000 });
  await idle();
  await shot("waiting");
  check("进入监控后栏目里能看到这一项", await list.isVisible());

  await send(script("追问", [{ text: "追问已回答" }]));
  await page.getByText("追问已回答", { exact: true }).waitFor({ timeout: 30_000 });
  await idle();
  check("追加消息并得到回答后，监控仍显示", await list.getByText("等待构建完成").isVisible());

  await send(script("长任务", [{ tool: "bash", args: { command: "sleep 60", block_until_ms: 10_000 } }, { text: "不该出现" }]));
  await stopReply.waitFor({ timeout: 15_000 });
  await page.waitForTimeout(800);
  await send("排队第一条");
  await send("排队第二条");
  await editor.click();
  await page.keyboard.insertText("正在写的");
  await stopReply.click();
  check("停止回复很快完成", await idle());
  const restored = await editor.innerText();
  const order = ["排队第一条", "排队第二条", "正在写的"].map((text) => restored.indexOf(text));
  check("停止后排队消息按顺序回到输入框，且不覆盖正在写的内容",
    order[0] >= 0 && order[0] < order[1] && order[1] < order[2], restored);
  if (await page.getByRole("tab", { name: /监控/ }).count()) await page.getByRole("tab", { name: /监控/ }).click();
  check("停止回复后监控还在", await list.getByText("等待构建完成").isVisible());
  await shot("stopped-reply");

  await page.waitForTimeout(600);
  await page.reload();
  await page.waitForFunction(() => Boolean(window.coilcoil));
  await page.locator(".prompt-editor").first().waitFor();
  check("重新加载后草稿还在", await ui.waitFor(async () => (await editor.innerText()).includes("排队第二条")), await editor.innerText());
  check("重新加载后监控还在", await ui.waitFor(() => list.getByText("等待构建完成").isVisible()));

  await list.getByRole("button", { name: "停止监控：等待构建完成" }).click();
  check("单独停止后这一项消失", await ui.waitFor(async () => (await list.count()) === 0));

  await ui.newConversation("projB");
  await send(script("监控二", [{ tool: "bash", args: { command: "sleep 4" } }, monitorStep("等待部署")]));
  await stopReply.waitFor({ timeout: 15_000 });
  await ui.openSidebarConversation("监控一");
  check("切回来，找回的草稿还在", (await editor.innerText()).includes("排队第二条"), await editor.innerText());
  const row = page.locator(".conversation-row, [class*=conversation-item]").filter({ hasText: "监控二" }).first();
  const icon = page.getByLabel("后台监控中");
  check("别的会话转入监控时显示监控图标", await ui.waitFor(async () => (await icon.count()) > 0, 20_000), await row.count() ? await row.innerHTML() : "no row");
  check("不会误显示为绿色未读", (await page.locator(".conversation-unread, .project-activity.unread").count()) === 0);
  await shot("sidebar");
}
