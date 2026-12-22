import { McpClient, McpHttpError, StreamableHttpTransport } from "@earendil-works/pi-mcp";
import type { McpProtocol } from "@coilcoil/runtime-protocol";

export type McpHttpProbeResult =
  | { ok: true; status: number; statusText: string; body: string; protocol?: string }
  | { ok: false; error: string };

/** Handshake only. Use the same protocol negotiation as a regular connection. */
export async function probeMcpHttp({
  url, headers, protocol, version, timeoutMs,
}: {
  url: URL;
  headers?: Record<string, string>;
  protocol?: McpProtocol;
  version: string;
  timeoutMs: number;
}): Promise<McpHttpProbeResult> {
  const timeout = AbortSignal.timeout(timeoutMs);
  const client = new McpClient({ name: "CoilCoil", version, protocol, connectTimeoutMs: timeoutMs });
  let handshake: { status: number; statusText: string } | undefined;
  const transport = new StreamableHttpTransport({
    url, headers, openGetStream: false,
    fetch: async (target, init) => {
      const response = await fetch(target, {
        ...init,
        signal: init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout,
      });
      if (typeof init?.body === "string" && /"method":"(?:initialize|server\/discover)"/.test(init.body)) {
        handshake = { status: response.status, statusText: response.statusText };
      }
      return response;
    },
  });
  try {
    const result = await client.connect(transport);
    return { ok: true, ...(handshake ?? { status: 200, statusText: "OK" }), body: JSON.stringify(result).slice(0, 400), protocol: result.protocolVersion };
  } catch (error) {
    if (error instanceof McpHttpError) {
      return { ok: true, status: error.status, statusText: "", body: (error.body || error.message).slice(0, 400) };
    }
    return {
      ok: false,
      error: timeout.aborted ? `连接超时（${timeoutMs / 1000} 秒）。` : error instanceof Error ? error.message : String(error),
    };
  } finally {
    await client.close().catch(() => undefined);
  }
}
