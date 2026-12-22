import { readFile, realpath } from "node:fs/promises";
import { basename, dirname, relative, resolve, sep } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { memorySessionRead } from "./memory-session-read.ts";
import { buildMemorySizeNotice, PROJECT_MEMORY_MAX_CHARS } from "./memory-settings.ts";

interface GuardConfig {
  sessionFile?: string;
  sessionFiles: string[];
  notesDir?: string;
  memoryFile: string;
  requestedMemoryFile: string;
  detailsDir: string;
  lockFile?: string;
  maximum: number;
}

export interface MemoryWorkerGuardOptions {
  env?: NodeJS.ProcessEnv;
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

async function canonicalExisting(path: string): Promise<string> {
  return realpath(resolve(path));
}

export async function canonicalCandidate(path: string, cwd: string): Promise<string> {
  const absolute = resolve(cwd, path);
  try {
    return await realpath(absolute);
  } catch (error) {
    if (!isNodeError(error) || error.code !== "ENOENT") throw error;
  }

  const suffix: string[] = [];
  let cursor = absolute;
  while (true) {
    const parent = dirname(cursor);
    if (parent === cursor) return absolute;
    suffix.unshift(basename(cursor));
    try {
      return resolve(await realpath(parent), ...suffix);
    } catch (error) {
      if (!isNodeError(error) || error.code !== "ENOENT") throw error;
      cursor = parent;
    }
  }
}

function requiredPath(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new Error(`记忆守卫缺少环境变量 ${name}`);
  return resolve(value);
}

async function loadGuardConfig(env: NodeJS.ProcessEnv): Promise<GuardConfig> {
  const sessionFiles: string[] = env.PI_MEMORY_WORKER_SESSION_FILES === undefined
    ? [await canonicalExisting(requiredPath(env, "PI_MEMORY_WORKER_SESSION_FILE"))]
    : await Promise.all((JSON.parse(env.PI_MEMORY_WORKER_SESSION_FILES) as string[]).map(canonicalExisting));
  const sessionFile = sessionFiles[0];
  const requestedMemoryFile = requiredPath(env, "PI_MEMORY_WORKER_MAIN_FILE");
  const memoryFile = await canonicalExisting(requestedMemoryFile);
  const detailsDir = await canonicalExisting(
    requiredPath(env, "PI_MEMORY_WORKER_DETAILS_DIR"),
  );
  const lockFile = env.PI_MEMORY_WORKER_LOCK_FILE?.trim();
  const maximum = Number.parseInt(env.PI_MEMORY_WORKER_MAX_CHARS?.trim() ?? "", 10);
  return {
    sessionFile,
    sessionFiles,
    notesDir: env.PI_MEMORY_WORKER_NOTES_DIR ? await canonicalCandidate(env.PI_MEMORY_WORKER_NOTES_DIR, detailsDir) : undefined,
    memoryFile,
    requestedMemoryFile,
    detailsDir,
    lockFile: lockFile ? resolve(lockFile) : undefined,
    maximum: Number.isFinite(maximum) && maximum > 0 ? maximum : PROJECT_MEMORY_MAX_CHARS,
  };
}

function isInside(detailsDir: string, path: string): boolean {
  const child = relative(detailsDir, path);
  return child === "" || (child !== ".." && !child.startsWith(`..${sep}`));
}

function isProjectMarkdown(detailsDir: string, path: string): boolean {
  return isInside(detailsDir, path) && path.toLowerCase().endsWith(".md");
}

function canRead(config: GuardConfig, path: string, toolName: string): boolean {
  if (config.sessionFiles.includes(path)) return true;
  if (toolName === "grep" && isInside(config.detailsDir, path)) return true;
  return isProjectMarkdown(config.detailsDir, path);
}

/** Said with every refused read, so the model's one retry can hit an allowed path. */
function allowedReads(config: GuardConfig): string {
  return [
    "只允许读取：",
    ...config.sessionFiles.map((file) => `- 来源会话（read/grep 的 path 直接填这个文件，不要填所在目录）：${file}`),
    `- 记忆索引：${config.memoryFile}`,
    `- 项目记忆目录里的 Markdown：${config.detailsDir}`,
  ].join("\n");
}

function canWrite(config: GuardConfig, path: string): boolean {
  return isProjectMarkdown(config.detailsDir, path) && !(config.notesDir && isInside(config.notesDir, path));
}

function blocked(reason: string): { block: true; reason: string } {
  return { block: true, reason: `记忆工作节点文件守卫：${reason}` };
}

export default function memoryWorkerGuard(
  pi: ExtensionAPI,
  options: MemoryWorkerGuardOptions = {},
): void {
  const env = options.env ?? process.env;
  const configPromise = loadGuardConfig(env);

  pi.on("tool_call", async (event, ctx) => {
    let config: GuardConfig;
    try {
      config = await configPromise;
    } catch (error) {
      return blocked(error instanceof Error ? error.message : String(error));
    }

    if (!["read", "grep", "write", "edit"].includes(event.toolName)) {
      return blocked(`工具 ${event.toolName} 不在允许列表中`);
    }

    const input = event.input as Record<string, unknown>;
    const rawPath = input.path;
    if (typeof rawPath !== "string" || !rawPath.trim()) {
      return blocked(`${event.toolName} 必须显式指定 path`);
    }

    let path: string;
    try {
      path = await canonicalCandidate(rawPath, ctx.cwd);
    } catch (error) {
      return blocked(`无法验证路径：${error instanceof Error ? error.message : String(error)}`);
    }

    if (event.toolName === "read" || event.toolName === "grep") {
      if (canRead(config, path, event.toolName)) {
        if (config.sessionFiles.includes(path)) input.path = path;
        return undefined;
      }
      // The worker's commonest mistake (21 of 24 blocks in a week of logs): grep
      // with the sessions directory as `path` when it means its own session file.
      // With a single source session there is nothing ambiguous to refuse.
      const enclosed = config.sessionFiles.filter((file) => file !== path && isInside(path, file));
      if (event.toolName === "grep" && enclosed.length === 1) {
        input.path = enclosed[0];
        return undefined;
      }
      return blocked(`禁止读取 ${path}\n${allowedReads(config)}`);
    }

    if (!canWrite(config, path)) return blocked(`禁止修改 ${path}`);
    return undefined;
  });

  // The character budget is reported here rather than by asking the model to
  // run `wc -m`: the worker has no shell at all now, and counting in-process
  // works the same on Windows as it does on macOS.
  pi.on("tool_result", async (event, ctx) => {
    if (event.isError) return undefined;
    if (event.toolName !== "read" && event.toolName !== "write" && event.toolName !== "edit") return undefined;
    let config: GuardConfig;
    try {
      config = await configPromise;
    } catch {
      return undefined;
    }
    const rawPath = (event.input as Record<string, unknown>).path;
    if (typeof rawPath !== "string" || !rawPath.trim()) return undefined;
    if (event.toolName === "read") {
      // The call guard already resolved the permitted source. Do not re-read
      // the file, touch ordinary Markdown, or alter a requested raw record.
      if (event.input.limit === 1 || !config.sessionFiles.includes(resolve(ctx.cwd, rawPath))) return undefined;
      return {
        content: event.content.map((part) => part.type === "text" ? { ...part, text: memorySessionRead(part.text) } : part),
      };
    }
    let path: string;
    try {
      path = await canonicalCandidate(rawPath, ctx.cwd);
    } catch {
      return undefined;
    }
    if (path !== config.memoryFile && path !== config.requestedMemoryFile) return undefined;
    let content: string;
    try {
      content = await readFile(path, "utf8");
    } catch {
      return undefined;
    }
    return {
      content: [
        ...event.content,
        { type: "text" as const, text: buildMemorySizeNotice(config.memoryFile, content, config.maximum) },
      ],
    };
  });

}
