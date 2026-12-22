import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const description = "连续两次清理后升级为模型摘要，下一次从头计数";

export async function run({ ui, check, page, root, gatewayLog, shot }) {
  // Shrink only the isolated fixture's retained tail so each pair of short
  // turns can be compacted without generating a long transcript.
  const settings = join(root, "data", "agent", "settings.json");
  writeFileSync(settings, JSON.stringify({
    ...JSON.parse(readFileSync(settings, "utf8")), compaction: { enabled: true, keepRecentTokens: 12 },
  }));
  await ui.newConversation("projA");
  const turn = [{ tool: "read", args: { path: "README.md" } }, { echo: true }];
  await ui.send(turn, "start");
  const marks = page.locator(".compaction-mark.done");
  for (const [index, layer] of [1, 1, 2, 1].entries()) {
    await ui.send(turn, `step-${index}`);
    const before = gatewayLog().length;
    await page.evaluate(() => window.coilcoil.request({ type: "run_compaction_now" }));
    const mark = marks.nth(index);
    await mark.waitFor({ timeout: 12_000 });
    const expected = layer === 2 ? "上下文已压缩" : `连续 ${index === 1 ? 2 : 1}/2 次`;
    check(`压缩 ${index + 1} 显示${expected}`, (await mark.innerText()).includes(expected), await mark.innerText());
    check(`压缩 ${index + 1} 只有完整摘要请求模型`, gatewayLog().length - before === (layer === 2 ? 1 : 0));
  }
  await ui.send(turn, "after");
  const ordered = await page.locator(".compaction-mark.done, .user-bubble-button").evaluateAll((nodes) =>
    nodes.map((node) => node.classList.contains("compaction-mark") ? "mark" : "user"));
  check("每次压缩都留在当时所在的对话位置", ordered.join() === "user,user,mark,user,mark,user,mark,user,mark,user", ordered.join());
  await shot("after");
  const labels = await marks.allTextContents();
  await ui.newConversation("projB");
  await page.locator(".sidebar .conversation-row", { hasText: "start" }).first().click();
  await marks.nth(3).waitFor({ timeout: 12_000 });
  check("重新打开后压缩层级和计数一致", (await marks.allTextContents()).join() === labels.join());
  await page.evaluate(() => window.coilcoil.request({
    type: "save_summarization_model_configuration", input: { model: "", maxConsecutiveCleanups: 0 },
  }));
  const before = gatewayLog().length;
  await page.evaluate(() => window.coilcoil.request({ type: "run_compaction_now" }));
  await marks.nth(4).waitFor({ timeout: 12_000 });
  check("切换为每次都总结后立即生效", (await marks.nth(4).innerText()).includes("上下文已压缩") && gatewayLog().length === before + 1);
}
