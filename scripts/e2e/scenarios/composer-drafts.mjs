export const description = "草稿：新建对话、来回切换、重新加载后，每个会话的草稿都还在";

export async function run({ page, ui, check }) {
  const editor = page.locator(".prompt-editor").first();
  const drafts = () => page.evaluate(() => Object.fromEntries(Object.entries(localStorage)
    .filter(([key]) => key.startsWith("coilcoil.composer-draft:"))
    .map(([key, value]) => [key.split("/").at(-1), JSON.parse(value).document.parts.map((part) => part.text).join("")])));
  await ui.newConversation("projA");
  await ui.send([{ tool: "read", args: { path: "README.md" } }, { echo: true }], "会话甲");
  await editor.click();
  await page.keyboard.insertText("甲的草稿");
  await page.waitForTimeout(500);
  check("停笔后已存到本机", Object.values(await drafts()).includes("甲的草稿"), JSON.stringify(await drafts()));

  await ui.newConversation("projB");
  check("新对话的输入框是空的", !(await editor.innerText()).includes("甲的草稿"), await editor.innerText());
  await ui.send([{ tool: "read", args: { path: "README.md" } }, { echo: true }], "会话乙");
  check("在新对话里发送不会动到原会话的草稿", Object.values(await drafts()).includes("甲的草稿"), JSON.stringify(await drafts()));
  await ui.openSidebarConversation("会话甲");
  check("切回来草稿还在", (await editor.innerText()).includes("甲的草稿"), await editor.innerText());

  await page.reload();
  await page.waitForFunction(() => Boolean(window.coilcoil));
  await editor.waitFor();
  await page.waitForTimeout(1500);
  await ui.openSidebarConversation("会话甲");
  check("重新加载后草稿还在", await ui.waitFor(async () => (await editor.innerText()).includes("甲的草稿")), JSON.stringify(await drafts()));
  await ui.newConversation("projB");
  await ui.openSidebarConversation("会话甲");
  check("重新加载、新建、再切回，草稿还在", (await editor.innerText()).includes("甲的草稿"), JSON.stringify(await drafts()));
}
