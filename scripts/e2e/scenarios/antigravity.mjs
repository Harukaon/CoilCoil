import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const description = "反重力：设置里显示账号和额度、选模型后主对话能派活并收到结果（用假的 agy，不联网）";

const folder = mkdtempSync(join(tmpdir(), "coilcoil-agy-"));
const command = join(folder, "agy.cjs");
writeFileSync(command, `#!${process.execPath}
const [name] = process.argv.slice(2);
if (name === "login") { console.log("Signed in as e2e@example.com (Google OAuth)."); process.exit(0); }
if (name === "models") { console.log("gemini-e2e-low\\tGemini E2E (Low)"); process.exit(0); }
if (name === "usage") { console.log(JSON.stringify({ command: { data: { groups: [{ buckets: [{ id: "g", window: "5h", remaining_fraction: 0.5 }] }] } } })); process.exit(0); }
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
let buffer = "";
process.stdin.on("end", () => process.exit(0));
process.stdin.on("data", (chunk) => { buffer += chunk; for (let at; (at = buffer.indexOf("\\n")) >= 0;) {
  const m = JSON.parse(buffer.slice(0, at)); buffer = buffer.slice(at + 1);
  if (m.method === "session/prompt") {
    send({ method: "session/update", params: { sessionId: "s", update: { sessionUpdate: "tool_call", toolCallId: "t", title: "cat a.txt", kind: "execute", status: "completed" } } });
    send({ method: "session/update", params: { sessionId: "s", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "反重力报告：已完成" } } } });
  }
  if (m.id !== undefined && m.method) send({ id: m.id, result: m.method === "session/new" ? { sessionId: "s" } : m.method === "session/prompt" ? { stopReason: "end_turn" } : {} });
} });
`, { mode: 0o755 });

export const launchOptions = { env: { COILCOIL_ANTIGRAVITY_COMMAND: command } };

export async function run({ page, ui, check, shot, gatewayLog }) {
  await page.getByRole("button", { name: "设置", exact: false }).first().click();
  await page.getByRole("button", { name: "子 Agent", exact: true }).click();
  await page.getByText("e2e@example.com · 5 小时剩余 50%").waitFor({ timeout: 30_000 });
  await page.getByLabel("Antigravity（反重力） 默认模型").click();
  await page.getByText("Gemini E2E (Low)").first().click();
  await page.getByRole("button", { name: "保存配置" }).click();
  await page.getByText(/已保存子 Agent 模型配置/).waitFor();
  await shot("settings");
  await page.getByRole("button", { name: "返回工作区" }).click();

  await ui.newConversation("projA");
  await ui.send([{ tool: "subagent", args: { agent: "antigravity", task: "做点事" } }, { echo: true }], "派反重力");
  const echo = await ui.lastEcho();
  check("主对话收到反重力的结果", echo.includes("反重力报告：已完成"), echo.slice(0, 300));
  check("结果里写明用的模型", echo.includes("antigravity/gemini-e2e-low"));
  check("主对话的派发说明里有反重力", gatewayLog().some((entry) => JSON.stringify(entry).includes("Google Antigravity")));
  await shot("dispatched");
}
