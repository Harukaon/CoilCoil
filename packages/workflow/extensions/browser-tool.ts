import { StringEnum, validateToolArguments, type ToolCall } from "@earendil-works/pi-ai";
import { convertMcpResult, limitMcpContent, type ExtensionAPI, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { requestMcpManager } from "./mcp-tools.ts";
import { BROWSER_MCP_SERVER } from "./browser-bridge.ts";
import type { McpToolSummary } from "@coilcoil/mcp";

export type BrowserAction = Pick<ToolDefinition, "name" | "description" | "parameters" | "execute">;

async function result(value: unknown, details: Record<string, unknown> = {}, isError = false) {
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  const limited = await limitMcpContent([{ type: "text", text }]);
  return { content: limited.content, details: { ...details, ...(limited.fullOutputPath ? { fullOutputPath: limited.fullOutputPath } : {}) }, isError };
}

// Explicit discovery stays available, but common calls should take one model turn.
// Keep the advertised argument names in sync with the actual local schemas.
function signature(action: BrowserAction): string {
  const schema = action.parameters as { properties?: Record<string, unknown>; required?: string[] };
  const fields = Object.keys(schema.properties ?? {}).filter((name) => name !== "pageId");
  return action.name + "{" + fields.map((name) => schema.required?.includes(name) ? name : name + "?").join(",") + "}";
}

function validateBrowserArgs(id: string, tool: string, definition: BrowserAction | McpToolSummary, args: Record<string, unknown>) {
  const parameters = "parameters" in definition ? definition.parameters : definition.inputSchema ?? { type: "object", properties: {} };
  try {
    return validateToolArguments({ name: tool, description: definition.description ?? "", parameters: parameters as BrowserAction["parameters"] },
      { type: "toolCall", id, name: tool, arguments: args as ToolCall["arguments"] });
  } catch (error) {
    // The validator normally echoes all input, including scripts and form data.
    const problem = (error instanceof Error ? error.message : String(error)).split("\n\nReceived arguments:")[0];
    throw new Error(`${problem}\nUse action=tools with tool=${tool} for its schema.`);
  }
}

// Short names seen in discovery calls. Only lookups accept shorthand. Never run
// an operation inferred from a typo, especially a request to close a page.
function discoveryName(name: string): string | undefined {
  const raw = name.replace(/^devtools\./, "");
  if (raw === "close") return "devtools.close_page";
  if (raw === "evaluate") return "devtools.evaluate_script";
  if (name === "devtools" || name === "devtools.") return undefined;
  return "devtools." + raw;
}

// chrome-devtools-mcp 1.7 reports this refusal in normal text without isError.
export function closeRefused(text: string): boolean {
  return /^The last open page cannot be closed\./m.test(text);
}

export function registerBrowserGateway(pi: ExtensionAPI, actions: ReadonlyMap<string, BrowserAction>): void {
  const common = [...actions.values()].map((action) => ({ name: action.name, signature: signature(action) }));
  const calls = common.map((item) => item.signature).join(", ");
  const unknownTool = (tool: string) => result(
    `Unknown browser operation. Common calls: ${calls}. Use action=tools for devtools.* names.`,
    { error: "unknown_tool", tool }, true);
  pi.registerTool({
    name: "browser",
    label: "Browser",
    description: [
      `Built-in browser. action=call, tool and args: ${calls}. ? means optional. open returns a handle. Use tabs for existing pages. Close temporary pages with close, never navigate to about:blank for cleanup. Only change user pages when asked.`,
      "DevTools calls accept optional numeric pageId: devtools.take_snapshot{} for uids, devtools.evaluate_script{function}, devtools.take_screenshot{fullPage?}. devtools.close_page requires pageId.",
      "action=tools with tool gives its schema, without tool lists names. action=list gives shortcuts. Reuse pages (8 per conversation).",
    ].join(" "),
    parameters: Type.Object({
      action: StringEnum(["list", "tools", "call"] as const),
      tool: Type.Optional(Type.String({ description: "Operation name, required for call" })),
      args: Type.Optional(Type.Object({}, { additionalProperties: true, description: "Arguments matching the selected operation's input schema" })),
    }, { additionalProperties: false }),
    async execute(id, params, signal, onUpdate, ctx) {
      try {
        signal?.throwIfAborted();
        const requested = params.tool?.trim();
        const input = (params.args ?? {}) as Record<string, unknown>;
        const action = requested ? actions.get(requested) : undefined;
        if (params.action === "list") return result({ operations: common, next: "Call directly with action=call, tool and args. Use action=tools for devtools.*." });
        if (action) {
          if (params.action === "tools") return result({ name: action.name, description: action.description, inputSchema: action.parameters });
          const args = validateBrowserArgs(id, action.name, action, input);
          return await action.execute(id, args, signal, onUpdate, ctx);
        }
        const tool = requested ? discoveryName(requested) : undefined;
        if (params.action === "call") {
          if (!requested) return result(`call requires tool. Common calls: ${calls}.`, { error: "missing_target" }, true);
          if (!requested.startsWith("devtools.") || !tool || requested !== tool) return unknownTool(requested);
        }
        const manager = requestMcpManager(pi.events);
        if (!manager) return result("内置浏览器客户端当前不可用。", { error: "manager_unavailable" }, true);
        if (params.action === "tools") {
          const available = await manager.serverTools(BROWSER_MCP_SERVER);
          signal?.throwIfAborted();
          if (available.status !== "connected") return result(available.failure ?? "内置浏览器当前不可用。", { status: available.status }, true);
          if (!tool) return result({ operations: [
            ...common,
            ...available.tools.map(({ name, description }) => ({ name: `devtools.${name}`, description })),
          ], next: "Use action=tools with one tool name for its input schema." });
          const definition = available.tools.find((entry) => `devtools.${entry.name}` === tool);
          if (!definition) return unknownTool(tool);
          return result({ name: tool, description: definition.description, inputSchema: definition.inputSchema ?? { type: "object", properties: {} } });
        }
        if (!tool) return unknownTool(requested ?? "");
        const rawName = tool.slice("devtools.".length);
        if (rawName === "close_page" && !Number.isSafeInteger(input.pageId)) throw new Error("devtools.close_page requires pageId.");
        const raw = await manager.callTool(BROWSER_MCP_SERVER, rawName, input, signal, {
          sessionId: ctx?.sessionManager?.getSessionId(), sessionPath: ctx?.sessionManager?.getSessionFile(), cwd: ctx?.cwd, toolCallId: id,
        }, (definition, args) => {
          if (!definition) throw new Error("Unknown browser operation. Use action=tools to discover operations.");
          return validateBrowserArgs(id, tool, definition, args);
        }) as Parameters<typeof convertMcpResult>[2];
        if (rawName === "close_page" && raw.content?.some(part => part.type === "text" && closeRefused(part.text))) {
          return result("最后一个页面未关闭。请用 tabs 确认句柄，再用 close 关闭自己的临时页。", { error: "close_refused" }, true);
        }
        const converted = await convertMcpResult(BROWSER_MCP_SERVER, rawName, { ...raw, content: raw.content ?? [] });
        return { ...converted, isError: raw.isError === true };
      } catch (error) {
        signal?.throwIfAborted();
        return result(error instanceof Error ? error.message : String(error), { error: "browser_failed" }, true);
      }
    },
  });
}
