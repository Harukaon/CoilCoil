import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";

/**
 * Google's own Antigravity CLI, found and asked about itself.
 *
 * Antigravity's terms allow other software to run the unmodified CLI through its supported
 * interfaces (ACP, headless), and forbid using its sign-in anywhere else. So CoilCoil only ever
 * starts `agy`: signing in, listing models and reading quota are its own commands, and nothing
 * here opens its credential files or calls Google directly.
 */
export const ANTIGRAVITY_PROFILE = "antigravity";
export const ANTIGRAVITY_MODEL_PREFIX = "antigravity/";

const STATUS_TIMEOUT_MS = 30_000;
const LOGIN_TIMEOUT_MS = 5 * 60_000;

export function antigravityCommand(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const override = env.COILCOIL_ANTIGRAVITY_COMMAND?.trim();
  if (override) return existsSync(override) ? override : undefined;
  const name = process.platform === "win32" ? "agy.exe" : "agy";
  const folders = process.platform === "win32"
    ? [join(env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), "agy", "bin")]
    : [join(homedir(), ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin"];
  return [...folders, ...(env.PATH ?? "").split(delimiter).filter(Boolean)]
    .map((folder) => join(folder, name)).find((file) => existsSync(file));
}

/** The user's environment without CoilCoil internals, and without keys that would bill elsewhere than their plan. */
export function antigravityEnvironment(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] =>
    typeof entry[1] === "string"
    && !/^(COILCOIL_|ELECTRON_|GEMINI_API_KEY$|GOOGLE_API_KEY$|NODE_OPTIONS$)/.test(entry[0])));
}

function run(command: string, args: string[], timeout: number): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = execFile(command, args, { env: antigravityEnvironment(), timeout, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout, stderr) => resolve({ ok: !error, stdout, stderr }));
    child.stdin?.end();
  });
}

export interface AntigravityStatus {
  installed: boolean;
  signedIn: boolean;
  account?: string;
  models: Array<{ id: string; name: string }>;
  /** What is left of each quota window, 0 to 100. */
  quota: Array<{ id: string; window: "5h" | "weekly" | "other"; remainingPercent: number; resetsAt?: number }>;
}

export function parseAntigravityModels(stdout: string): AntigravityStatus["models"] {
  return stdout.split("\n").flatMap((line) => {
    const match = /^([A-Za-z0-9._-]+)\t(.+)$/.exec(line.trimEnd());
    return match ? [{ id: match[1], name: match[2].trim() }] : [];
  });
}

export function parseAntigravityQuota(stdout: string): AntigravityStatus["quota"] {
  try {
    const groups = (JSON.parse(stdout) as { command?: { data?: { groups?: Array<{ buckets?: unknown[] }> } } }).command?.data?.groups ?? [];
    return groups.flatMap((group) => (group.buckets ?? []).flatMap((raw) => {
      const bucket = raw as { id?: unknown; window?: unknown; remaining_fraction?: unknown; reset_time?: unknown };
      if (typeof bucket.id !== "string" || typeof bucket.remaining_fraction !== "number") return [];
      const reset = typeof bucket.reset_time === "string" ? Date.parse(bucket.reset_time) : NaN;
      return [{
        id: bucket.id,
        window: bucket.window === "5h" || bucket.window === "weekly" ? bucket.window : "other" as const,
        remainingPercent: Math.round(Math.min(1, Math.max(0, bucket.remaining_fraction)) * 100),
        // An unused window reports the Unix epoch.
        ...(reset > Date.now() ? { resetsAt: reset } : {}),
      }];
    }));
  } catch {
    return [];
  }
}

/** None of these commands runs a model, so asking costs no quota. */
export async function readAntigravityStatus(): Promise<AntigravityStatus> {
  const command = antigravityCommand();
  if (!command) return { installed: false, signedIn: false, models: [], quota: [] };
  const login = await run(command, ["login", "--status"], STATUS_TIMEOUT_MS);
  if (!login.ok) return { installed: true, signedIn: false, models: [], quota: [] };
  const [models, usage] = await Promise.all([
    run(command, ["models"], STATUS_TIMEOUT_MS),
    run(command, ["usage", "--json"], STATUS_TIMEOUT_MS),
  ]);
  return {
    installed: true,
    signedIn: true,
    account: /Signed in as (\S+)/.exec(login.stdout + login.stderr)?.[1],
    models: parseAntigravityModels(models.stdout),
    quota: parseAntigravityQuota(usage.stdout),
  };
}

/** Google's own browser sign-in, run by the CLI, which keeps the credentials itself. */
export async function loginAntigravity(): Promise<AntigravityStatus> {
  const command = antigravityCommand();
  if (!command) throw new Error("未安装反重力命令行工具（agy）。");
  const result = await run(command, ["login"], LOGIN_TIMEOUT_MS);
  if (!result.ok) throw new Error("反重力登录未完成，请重试。");
  return readAntigravityStatus();
}
