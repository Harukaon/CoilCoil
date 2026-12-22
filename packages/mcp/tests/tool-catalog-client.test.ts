import assert from "node:assert/strict";
import test from "node:test";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import { ToolCatalogClient } from "../src/tool-catalog-client.ts";

test("refresh reuses output validators across pages and replaces changed or removed schemas", async (t) => {
  const client = new ToolCatalogClient({ name: "test", version: "1" });
  const server = new Server({ name: "fixture", version: "1" }, { capabilities: { tools: {} } });
  const [local, remote] = InMemoryTransport.createLinkedPair();
  t.after(() => Promise.all([client.close(), server.close()]));

  const schemaId = "urn:coilcoil:test:value";
  let expected = "string";
  let output: unknown = "ok";
  let paginated = true;
  server.setRequestHandler(ListToolsRequestSchema, ({ params }) => {
    const inputSchema = { type: "object" as const };
    if (params?.cursor) return {
      tools: [{ name: "last", inputSchema, outputSchema: { type: "object", $ref: schemaId } }],
    };
    return {
      tools: [{ name: "first", inputSchema, outputSchema: {
        $id: schemaId, type: "object", required: ["value"], properties: { value: { type: expected } },
      } }],
      ...(paginated && { nextCursor: "last" }),
    };
  });
  server.setRequestHandler(CallToolRequestSchema, () => ({ content: [], structuredContent: { value: output } }));
  await server.connect(remote);
  await client.connect(local);
  const compile = t.mock.method(AjvJsonSchemaValidator.prototype, "getValidator");
  for (let i = 0; i < 100; i++) await client.readToolCatalog(1000);
  assert.equal(compile.mock.callCount(), 2, "polls of unchanged schemas must not compile more code");
  await client.callTool({ name: "last" });

  expected = "integer";
  await client.readToolCatalog(1000);
  await assert.rejects(client.callTool({ name: "last" }), /data\/value must be integer/);
  output = 42;
  await client.callTool({ name: "last" });

  paginated = false;
  await client.readToolCatalog(1000);
  paginated = true;
  await client.readToolCatalog(1000);
  await client.callTool({ name: "last" });

  expected = "invalid-type";
  await assert.rejects(client.readToolCatalog(1000));
  expected = "boolean";
  await client.readToolCatalog(1000);
  await assert.rejects(client.callTool({ name: "last" }), /data\/value must be boolean/);
  output = true;
  await client.callTool({ name: "last" });
});
