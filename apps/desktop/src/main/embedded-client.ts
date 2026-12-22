import { randomUUID } from "node:crypto";

/** The socket every web client opens; the only request that is ever marked. */
export const REMOTE_WS_PATH = "/__remote/ws";
const HEADER = "x-spark-embedded-client";
/** Known only to this process, so no other page or device can pass for the built-in browser. */
const TOKEN = randomUUID();

/** Mark the web client when it is opened inside this app's own browser. Every other request stays as it was. */
export function markEmbeddedClient(url: string | undefined, headers: Record<string, string>): void {
  if (!url || !URL.canParse(url) || new URL(url).pathname !== REMOTE_WS_PATH) return;
  headers[HEADER] = TOKEN;
}

export function isEmbeddedClient(headers: Record<string, unknown>): boolean {
  return headers[HEADER] === TOKEN;
}
