import type { McpServerConfiguration } from "@coilcoil/runtime-protocol";
import { bundledBrowserSensitiveValues } from "./browser-mcp.js";
import { sensitiveConfigurationKey } from "./runtime-utils.js";

/** The panel has extra ownership metadata. A change of view must never close
 * a live connection, reset backoff or discard an outstanding OAuth callback. */
export function connectionDefinition(server: McpServerConfiguration): McpServerConfiguration {
  return { ...server, scope: "global", source: undefined, sourceKind: undefined, importKind: undefined };
}

/** Derive these only on error, from the exact definitions used for this action. */
export function mcpSensitiveValues(servers: McpServerConfiguration[]): string[] {
  const secrets: string[] = bundledBrowserSensitiveValues();
  for (const server of servers) {
    for (const [key, value] of [...Object.entries(server.env), ...Object.entries(server.headers)]) {
      if (sensitiveConfigurationKey(key) && value && !/^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/.test(value)) secrets.push(value);
    }
    if (server.url) {
      try {
        const parsed = new URL(server.url);
        if (parsed.username) secrets.push(decodeURIComponent(parsed.username));
        if (parsed.password) secrets.push(decodeURIComponent(parsed.password));
        for (const [key, value] of parsed.searchParams) if (sensitiveConfigurationKey(key) && value) secrets.push(value);
      } catch {
        // Invalid URLs are rejected when saved; imported malformed entries have no safe structured secrets to inspect.
      }
    }
  }
  return secrets;
}
