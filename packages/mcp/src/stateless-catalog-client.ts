import { setTimeout as delay } from "node:timers/promises";
import {
  McpClient,
  STATELESS_PROTOCOL_VERSION,
  StdioTransport,
  StreamableHttpTransport,
  type McpFetch,
  type Root,
} from "@earendil-works/pi-mcp";
import { auth, extractWWWAuthenticateParams, UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import type { McpLaunch } from "./definition.js";
import type { McpOAuthProvider } from "./oauth-provider.js";
import { SseReconnectBackoff } from "./retry-policy.js";

export function rejectedInitialize(error: unknown): boolean {
  if (error instanceof McpError) {
    return error.code !== ErrorCode.ConnectionClosed && error.code !== ErrorCode.RequestTimeout;
  }
  if (!(error instanceof Error)) return false;
  if (error.message.includes(`Unsupported protocol version: ${STATELESS_PROTOCOL_VERSION}`)) return true;
  return "code" in error && error.code === 400 && /"jsonrpc"\s*:\s*"2\.0"/.test(error.message)
    && /"error"\s*:\s*\{/.test(error.message);
}

export class StatelessCatalogClient {
  private readonly client: McpClient;
  private readonly transport: StdioTransport | StreamableHttpTransport;
  private readonly shutdown = new AbortController();
  onclose?: () => void;
  onerror?: (error: Error) => void;

  constructor({
    name, version, launch, oauth, fetch, timeout, roots, onStderr,
  }: {
    name: string;
    version: string;
    launch: McpLaunch;
    oauth?: McpOAuthProvider;
    fetch: McpFetch;
    timeout: number;
    roots: () => Root[];
    onStderr: (chunk: string) => void;
  }) {
    this.client = new McpClient({ name, version, protocol: STATELESS_PROTOCOL_VERSION, connectTimeoutMs: timeout, roots });
    this.client.onError((error) => this.onerror?.(error));
    this.client.onClose(() => {
      this.shutdown.abort();
      this.onclose?.();
    });
    this.transport = launch.kind === "stdio"
      ? new StdioTransport({ ...launch, inheritEnv: false, onStderr })
      : new StreamableHttpTransport({
        url: launch.url,
        headers: launch.headers,
        fetch,
        authProvider: oauth ? {
          token: async () => oauth.tokens()?.access_token,
          onUnauthorized: async ({ response, serverUrl, token }) => {
            const current = oauth.tokens()?.access_token;
            if (current && current !== token) return;
            const { resourceMetadataUrl, scope } = extractWWWAuthenticateParams(response);
            const result = await oauth.withAuthContext(() => auth(oauth, { serverUrl, resourceMetadataUrl, scope, fetchFn: fetch }), token);
            if (result !== "AUTHORIZED") throw new UnauthorizedError();
          },
        } : undefined,
      });
  }

  async connect(): Promise<void> {
    await this.client.connect(this.transport);
  }

  checkHealth(timeout: number): Promise<void> {
    // Pi maps ping to server/discover on the stateless protocol.
    return this.client.ping({ timeoutMs: timeout });
  }

  get supportsResources(): boolean {
    return Boolean(this.client.serverCapabilities?.resources);
  }

  readToolCatalog(timeout: number) {
    return this.client.listTools({ timeoutMs: timeout });
  }

  readResourceCatalog(timeout: number) {
    return this.client.listResources({ timeoutMs: timeout });
  }

  invokeTool(name: string, args: Record<string, unknown>, timeout: number, signal?: AbortSignal) {
    return this.client.callTool(name, args, { timeoutMs: timeout, signal });
  }

  watchToolChanges(listener: () => void): void {
    this.client.onNotification("notifications/tools/list_changed", listener);
  }

  get supportsToolNotifications(): boolean {
    return this.client.serverCapabilities?.tools?.listChanged === true;
  }

  /** Stateless notifications arrive on an explicit stream, renewed while connected. */
  async startToolNotifications(): Promise<void> {
    if (!this.supportsToolNotifications) return;
    const { signal } = this.shutdown;
    const backoff = new SseReconnectBackoff();
    while (!signal.aborted) {
      try {
        const wait = backoff.next(Date.now());
        if (wait > 0) await delay(wait, undefined, { signal, ref: false });
        backoff.started(Date.now());
        const subscription = await this.client.listen({ toolsListChanged: true }, { signal });
        await subscription.closed;
      } catch (error) {
        if (!signal.aborted && error instanceof Error) this.onerror?.(error);
      }
    }
  }

  async close(): Promise<void> {
    this.shutdown.abort();
    await this.client.close();
    await this.transport.close();
  }
}
