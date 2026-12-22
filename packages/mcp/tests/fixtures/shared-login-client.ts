/**
 * One CoilCoil process, for the tests about several sharing a login.
 *
 * Every session gets its own manager and its own store over the same file, as in
 * the app. Reports "connected", then calls a tool from all sessions at once each
 * time the parent says so.
 */
import type { McpServerConfiguration } from "@coilcoil/runtime-protocol";
import { McpAuthCallbackServer } from "../../src/auth-callback.ts";
import { McpCredentialStore } from "../../src/credential-store.ts";
import { McpManager } from "../../src/manager.ts";

const [file, url, sessions] = process.argv.slice(2);
const definition = {
  name: "rotating", scope: "global", transport: "http", args: [], env: {}, url, headers: {}, auth: "oauth",
  lifecycle: "lazy", exposeResources: false, directTools: false, excludeTools: [], debug: false, disabled: false,
  requestTimeoutMs: 20_000,
} as McpServerConfiguration;

const callback = new McpAuthCallbackServer([0]);
const managers = Array.from({ length: Number(sessions) }, () => new McpManager({
  loadServers: () => [definition],
  store: new McpCredentialStore(file),
  callback,
  openAuthorization: () => undefined,
}));

async function report(work: () => Promise<string>): Promise<void> {
  process.send?.(await work().catch((error: unknown) => String(error)));
}

process.on("message", () => void report(async () => {
  await Promise.all(managers.map((manager) => manager.callTool("rotating", "oauth-echo", { text: "hi" })));
  return "ok";
}));
process.on("disconnect", () => process.exit(0));

await report(async () => {
  const states = await Promise.all(managers.map((manager) => manager.connect("rotating")));
  return states.find((state) => state.status !== "connected")?.status ?? "connected";
});
