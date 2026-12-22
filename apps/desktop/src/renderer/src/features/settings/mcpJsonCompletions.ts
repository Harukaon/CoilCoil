import { MCP_STATELESS_PROTOCOL } from "@coilcoil/runtime-protocol";
import { getLanguageService, type JSONSchema } from "vscode-json-languageservice";
import { TextDocument } from "vscode-languageserver-textdocument";

const stringMap: JSONSchema = { type: "object", additionalProperties: { type: "string" } };
const stringList: JSONSchema = { type: "array", items: { type: "string" } };
const schema: JSONSchema = {
  type: "object",
  properties: {
    $schema: { type: "string" },
    imports: { type: "array", items: { enum: ["cursor", "claude-code", "claude-desktop", "codex", "opencode", "windsurf", "vscode"] } },
    settings: { type: "object" },
    mcpServers: {
      type: "object",
      additionalProperties: {
        type: "object",
        properties: {
          command: { type: "string" },
          args: stringList,
          cwd: { type: "string" },
          env: stringMap,
          url: { type: "string", default: "https://example.com/mcp" },
          headers: stringMap,
          auth: { enum: ["oauth", "bearer", false] },
          bearerTokenEnv: { type: "string" },
          protocol: { enum: ["auto", MCP_STATELESS_PROTOCOL], default: "auto", description: "自动协商或直接连接无状态 MCP。" },
          lifecycle: { enum: ["lazy", "keep-alive", "eager"], default: "lazy" },
          idleTimeout: { type: "number", minimum: 0 },
          requestTimeoutMs: { type: "number", minimum: 0 },
          exposeResources: { type: "boolean", default: true },
          directTools: { anyOf: [{ type: "boolean" }, stringList] },
          excludeTools: stringList,
          disabled: { type: "boolean", default: false },
          debug: { type: "boolean", default: false },
        },
      },
    },
  },
};

const service = getLanguageService({});
service.configure({ schemas: [
  { uri: "coilcoil://schemas/mcp.json", fileMatch: ["mcp.json"], schema },
  // The shared fields are compatible. CoilCoil validates its own extensions locally.
  { uri: "https://pi.dev/schemas/mcp.schema.json", schema },
] });

export interface McpJsonCompletion {
  label: string;
  text: string;
  start: number;
  end: number;
}

export async function mcpJsonCompletions(text: string, offset: number): Promise<McpJsonCompletion[]> {
  const document = TextDocument.create("file:///mcp.json", "json", 0, text);
  const items = await service.doComplete(document, document.positionAt(offset), service.parseJSONDocument(document));
  return (items?.items ?? []).flatMap((item) => {
    const edit = item.textEdit;
    if (!edit) return [];
    const range = "range" in edit ? edit.range : edit.replace;
    const replacement = item.insertTextFormat === 2
      ? edit.newText.replace(/\$\{\d+(?::((?:\\.|[^}])*))?\}|\$\d+/g, (_match, fallback?: string) => fallback ?? "").replace(/\\([\\}$])/g, "$1")
      : edit.newText;
    return [{ label: item.label, text: replacement, start: document.offsetAt(range.start), end: document.offsetAt(range.end) }];
  });
}
