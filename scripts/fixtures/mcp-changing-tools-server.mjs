import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const pushesChanges = !process.argv.includes("--silent");
const server = new Server({ name: "coilcoil-changing-tools", version: "1.0.0" }, {
  capabilities: { tools: { listChanged: pushesChanges } },
});
let updated = false;

server.setRequestHandler(ListToolsRequestSchema, async (request) => {
  if (!request.params?.cursor) return {
    tools: [{ name: "query", description: updated ? "Query by id" : "Query by label", inputSchema: {
      type: "object",
      properties: updated ? { id: { type: "integer" } } : { label: { type: "string" } },
      required: [updated ? "id" : "label"],
    } }],
    nextCursor: "more-tools",
  };
  return { tools: [updated ? { name: "added", inputSchema: { type: "object" } }
    : { name: "removed", inputSchema: { type: "object" } }] };
});

server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
  if (params.name === "advance") {
    updated = true;
    if (pushesChanges) await server.sendToolListChanged();
  }
  return { content: [{ type: "text", text: params.name }] };
});

await server.connect(new StdioServerTransport());
