import { isDeepStrictEqual } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ErrorCode, ListToolsResultSchema, McpError, ToolListChangedNotificationSchema, type Implementation } from "@modelcontextprotocol/sdk/types.js";
import type { JsonSchemaType, JsonSchemaValidator } from "@modelcontextprotocol/sdk/validation";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";

/**
 * listTools gives Ajv new schema objects on every poll. Its identity cache holds
 * those objects and their generated code for the lifetime of the SDK client.
 * Keep one compiler per catalog, including schemas from earlier pages for $ref.
 */
class CatalogValidators {
  private compiler = new AjvJsonSchemaValidator();
  private readonly entries: Array<{ schema: JsonSchemaType; validate: JsonSchemaValidator<unknown> }> = [];
  private position = 0;

  getValidator<T>(schema: JsonSchemaType): JsonSchemaValidator<T> {
    const previous = this.entries[this.position];
    if (previous && isDeepStrictEqual(previous.schema, schema)) {
      this.position++;
      return previous.validate as JsonSchemaValidator<T>;
    }

    if (previous) this.rebuildPrefix();
    const validate = this.compiler.getValidator<T>(schema);
    this.entries.push({ schema, validate });
    this.position++;
    return validate;
  }

  finish(): void {
    if (this.position < this.entries.length) this.rebuildPrefix();
    this.position = 0;
  }

  discard(): void {
    this.position = 0;
    this.rebuildPrefix();
  }

  private rebuildPrefix(): void {
    this.compiler = new AjvJsonSchemaValidator();
    this.entries.length = this.position;
    for (const entry of this.entries) entry.validate = this.compiler.getValidator(entry.schema);
  }
}

export async function collectPages<T>(list: (cursor: string | undefined) => Promise<{ items: T[]; nextCursor?: string }>): Promise<T[]> {
  const items: T[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await list(cursor);
    items.push(...page.items);
    cursor = page.nextCursor;
    if (cursor !== undefined) {
      if (seen.has(cursor)) throw new Error("MCP 服务器返回了重复的分页游标。");
      seen.add(cursor);
    }
  } while (cursor !== undefined);
  return items;
}

function unsupportedPing(error: unknown): boolean {
  if (error instanceof McpError) return error.code === ErrorCode.MethodNotFound;
  if (!(error instanceof StreamableHTTPError)) return false;
  // Non-2xx JSON-RPC errors are embedded in the SDK's HTTP error message.
  return error.code === 405 || error.code === 501
    || (error.code === 400 && /"error"\s*:\s*\{[^{}]*"code"\s*:\s*-32601\b/.test(error.message));
}

export class ToolCatalogClient extends Client {
  private readonly validators: CatalogValidators;

  constructor(info: Implementation) {
    const validators = new CatalogValidators();
    super(info, { capabilities: {}, jsonSchemaValidator: validators });
    this.validators = validators;
  }

  async checkHealth(timeout: number): Promise<void> {
    const deadline = Date.now() + timeout;
    try {
      await this.ping({ timeout });
    } catch (error) {
      if (!unsupportedPing(error)) throw error;
      // Older servers may implement tools/list but no ping. Validate just one
      // page without replacing validators owned by a concurrent catalog refresh.
      await this.request({ method: "tools/list" }, ListToolsResultSchema, { timeout: Math.max(1, deadline - Date.now()) });
    }
  }

  get supportsResources(): boolean {
    return Boolean(this.getServerCapabilities()?.resources);
  }

  /** Discovery and refresh are serial per client. One catalog may span several pages. */
  async readToolCatalog(timeout: number) {
    try {
      const tools = await collectPages(async (cursor) => {
        const page = await this.listTools(cursor === undefined ? undefined : { cursor }, { timeout });
        return { items: page.tools, nextCursor: page.nextCursor };
      });
      this.validators.finish();
      return tools;
    } catch (error) {
      // Ajv can cache even a schema that failed to compile.
      this.validators.discard();
      throw error;
    }
  }

  readResourceCatalog(timeout: number) {
    return collectPages(async (cursor) => {
      const page = await this.listResources(cursor === undefined ? undefined : { cursor }, { timeout });
      return { items: page.resources, nextCursor: page.nextCursor };
    });
  }

  invokeTool(name: string, args: Record<string, unknown>, timeout: number, signal?: AbortSignal) {
    return this.callTool({ name, arguments: args }, undefined, { timeout, signal });
  }

  watchToolChanges(listener: () => void): void {
    this.setNotificationHandler(ToolListChangedNotificationSchema, listener);
  }

  get supportsToolNotifications(): boolean {
    return this.getServerCapabilities()?.tools?.listChanged === true;
  }
}
