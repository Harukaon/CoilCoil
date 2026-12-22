import { app } from "electron";
import { probeMcpHttp } from "@coilcoil/mcp";
import type { McpConnectionTest, McpConnectionTestInput } from "../shared/desktop-api";

const TIMEOUT_MS = 15_000;

/**
 * Ask an HTTP MCP server to shake hands, and report exactly what it said.
 *
 * A misconfigured server is otherwise indistinguishable from a broken one: the
 * adapter reports "failed" and the Agent says the MCP has a problem, while the
 * server itself was answering something specific like "Invalid API key". This
 * sends the same initialize request the adapter would and hands the status line
 * and body straight back, so the answer comes from the server rather than from
 * a guess.
 */
export async function testMcpConnection(input: McpConnectionTestInput): Promise<McpConnectionTest> {
  const url = input.url.trim();
  if (!url) return { ok: false, error: "请先填写服务器地址。" };
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    return { ok: false, error: "服务器地址不是合法的 URL。" };
  }
  if (target.protocol !== "https:" && target.protocol !== "http:") {
    return { ok: false, error: "只能测试 http/https 地址。" };
  }

  return probeMcpHttp({
    url: target,
    headers: input.headers,
    protocol: input.protocol,
    version: app.getVersion(),
    timeoutMs: TIMEOUT_MS,
  });
}
