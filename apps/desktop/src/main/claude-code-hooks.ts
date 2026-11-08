import { randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { join } from "node:path";

// Official CHANGELOG: exec-form args arrived in 2.1.139; Stop background/cron
// snapshots arrived in 2.1.145. Both are required to manage native lifetimes.
export const MIN_CLAUDE_CODE_VERSION = "2.1.145";
export function supportsClaudeCodeLifecycle(version: string): boolean {
  const parts = version.match(/^(\d+)\.(\d+)\.(\d+)$/)?.slice(1).map(Number);
  if (!parts) return false;
  const [major, minor, patch] = parts as [number, number, number];
  return major > 2 || (major === 2 && (minor > 1 || (minor === 1 && patch >= 145)));
}

/** Only lifecycle metadata crosses this bridge; hook output never changes Claude's decisions. */
export interface ClaudeCodeHookEvent {
  host_pid: number;
  hook_event_name: string;
  session_id: string;
  source?: string;
  /** Added only by the authenticated SSH supervisor for a native selection. */
  continuation_after?: string;
  cwd?: string;
  transcript_path?: string;
  prompt?: string;
  session_title?: string;
  notification_type?: string;
  tool_name?: string;
  agent_id?: string;
  error?: string;
  error_details?: string;
  background_tasks?: unknown[];
  session_crons?: unknown[];
}

const HOOK_NAMES = [
  "SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "PostToolUseFailure",
  "PermissionRequest", "Notification", "Stop", "StopFailure",
] as const;

// Written into Coil's own data directory, so the packaged main bundle needs no
// source-tree paths or extra resources. Electron's Node mode runs this helper.
const HELPER = `const http = require('node:http');
let input = ''; let tooLarge = false;
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => { if (input.length + chunk.length > 2097152) tooLarge = true; else input += chunk; });
process.stdin.on('end', () => {
  if (tooLarge) return;
  try {
    const source = JSON.parse(input); const event = {host_pid:Number(process.argv[2] || process.ppid)};
    for (const key of ['hook_event_name','session_id','source','notification_type','tool_name','agent_id','error','error_details','session_title']) {
      if (typeof source[key] === 'string') event[key] = source[key].slice(0, 2048);
    }
    for (const key of ['cwd','transcript_path']) {
      if (typeof source[key] === 'string' && source[key].length < 32768) event[key] = source[key];
    }
    if (typeof source.prompt === 'string') event.prompt = source.prompt.slice(0, 256);
    for (const key of ['background_tasks','session_crons']) {
      if (Array.isArray(source[key])) event[key] = source[key].slice(0, 256).map(item => ({id: item.id, type: item.type, status: item.status}));
    }
    const request = http.request(process.env.COILCOIL_CLAUDE_HOOK_URL, {method:'POST', headers:{'content-type':'application/json'}}, response => response.resume());
    request.setTimeout(1500, () => request.destroy());
    request.on('error', () => {});
    request.end(JSON.stringify(event));
  } catch {}
});
`;

export class ClaudeCodeHookBridge {
  private server: Server | undefined;
  private baseUrl = "";
  private readonly secret = randomBytes(24).toString("hex");
  private readonly handlers = new Map<string, (event: ClaudeCodeHookEvent) => void>();

  constructor(private readonly directory: string, private readonly nodeExecutable = process.execPath) {}

  async start(): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    await writeFile(join(this.directory, "lifecycle-hook.cjs"), HELPER, { mode: 0o600 });
    const server = createServer((request, response) => {
      const generation = request.url?.startsWith(`/${this.secret}/`) ? request.url.slice(this.secret.length + 2) : "";
      const handler = this.handlers.get(generation);
      if (request.method !== "POST" || !handler) {
        response.writeHead(404).end();
        request.resume();
        return;
      }
      let body = "";
      request.setEncoding("utf8");
      request.on("data", (chunk: string) => {
        body += chunk;
        if (body.length > 131_072) request.destroy();
      });
      request.on("error", () => undefined);
      request.on("end", () => {
        try {
          const event = JSON.parse(body) as ClaudeCodeHookEvent;
          if (typeof event.session_id !== "string" || !Number.isSafeInteger(event.host_pid)
            || !HOOK_NAMES.includes(event.hook_event_name as typeof HOOK_NAMES[number])) {
            response.writeHead(400).end();
            return;
          }
          // An old helper request must not regain ownership after a restart.
          if (this.handlers.get(generation) === handler) handler(event);
          response.writeHead(200, { "content-type": "application/json" }).end("{}");
        } catch {
          response.writeHead(400).end();
        }
      });
    });
    server.unref();
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
    this.server = server;
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Claude Code lifecycle bridge did not bind.");
    this.baseUrl = `http://127.0.0.1:${address.port}/${this.secret}`;
  }

  register(generation: string, handler: (event: ClaudeCodeHookEvent) => void): { url: string; settings: unknown } {
    if (!this.server) throw new Error("Claude Code lifecycle bridge is not running.");
    this.handlers.set(generation, handler);
    const helper = join(this.directory, "lifecycle-hook.cjs");
    // Exec-form hooks are spawned directly by Claude. Shell-form hooks can be
    // wrapped by CLAUDE_CODE_SHELL_PREFIX, making the helper's parent ambiguous.
    const invocation = process.platform === "win32"
      ? {
        command: "powershell.exe",
        args: ["-NoProfile", "-NonInteractive", "-Command",
          `$env:ELECTRON_RUN_AS_NODE='1'; $coilParent=(Get-CimInstance Win32_Process -Filter \"ProcessId=$PID\").ParentProcessId; & '${this.nodeExecutable.replaceAll("'", "''")}' '${helper.replaceAll("'", "''")}' $coilParent`],
      }
      : { command: "/usr/bin/env", args: ["ELECTRON_RUN_AS_NODE=1", this.nodeExecutable, helper] };
    return {
      url: `${this.baseUrl}/${generation}`,
      settings: { hooks: Object.fromEntries(HOOK_NAMES.map((name) => [name, [{ hooks: [{
        type: "command", ...invocation, timeout: 3,
      }] }]])) },
    };
  }

  unregister(generation: string): void {
    this.handlers.delete(generation);
  }

  dispose(): void {
    this.handlers.clear();
    this.server?.closeAllConnections();
    this.server?.close();
    this.server = undefined;
  }
}
