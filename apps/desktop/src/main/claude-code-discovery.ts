import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import type { ClaudeCodeAvailability } from "../shared/claude-code";

const run = promisify(execFile);
const ENV_MARKER = "\0COIL_CLAUDE_ENV\0";
// A fixed command, never interpolated with a workspace, account or user prompt.
const LOGIN_ENV_COMMAND = "printf '\\0COIL_CLAUDE_ENV\\0%s\\0%s\\0' \"$PATH\" \"${CLAUDE_CONFIG_DIR-}\"";

export interface ClaudeCodeInstallation {
  executable: string;
  version: string;
  configDirectory: string;
  env: NodeJS.ProcessEnv;
}

export interface ClaudeCodeDiscoveryOptions {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  platform?: NodeJS.Platform;
  shell?: string | false;
  timeoutMs?: number;
  executable?: string;
  /** Explicit candidates for isolated tests or a host-managed installation. */
  knownExecutables?: readonly string[];
}

export interface ClaudeCodeDiscovery {
  availability: ClaudeCodeAvailability;
  installation?: ClaudeCodeInstallation;
}

/** Discover and inspect the official CLI without authenticating or making a model request. */
export async function discoverClaudeCode(options: ClaudeCodeDiscoveryOptions = {}): Promise<ClaudeCodeDiscovery> {
  const env = { ...(options.env ?? process.env) };
  const home = options.homeDir ?? homedir();
  const platform = options.platform ?? process.platform;
  const timeout = options.timeoutMs ?? 3_000;
  // Cold macOS executable inspection can contend with Electron startup. Keep
  // the shell profile bound short, but allow the CLI its own startup budget.
  const versionTimeout = options.timeoutMs ?? 10_000;
  let shellWarning = false;
  if (platform !== "win32" && options.shell !== false) {
    const shell = options.shell ?? env.SHELL ?? (platform === "darwin" ? "/bin/zsh" : "/bin/bash");
    if (isAbsolute(shell)) {
      try {
        const { stdout } = await run(shell, ["-ilc", LOGIN_ENV_COMMAND], {
          cwd: home, env, timeout, killSignal: "SIGKILL", maxBuffer: 64 * 1024, encoding: "utf8", windowsHide: true,
        });
        const marker = stdout.lastIndexOf(ENV_MARKER);
        if (marker < 0) shellWarning = true;
        else {
          const [path, configDirectory] = stdout.slice(marker + ENV_MARKER.length).split("\0");
          if (path) env.PATH = path;
          if (configDirectory) env.CLAUDE_CONFIG_DIR = configDirectory;
          else delete env.CLAUDE_CONFIG_DIR;
        }
      } catch {
        // GUI launch environments often omit shell PATH. A broken shell profile
        // must still allow an executable explicitly present on the inherited PATH.
        shellWarning = true;
      }
    }
  }
  const configDirectory = resolve(home, env.CLAUDE_CONFIG_DIR || ".claude");
  // This directory locates transcripts; it is not a default launch override.
  // Explicit CLAUDE_CONFIG_DIR also moves ~/.claude.json and changes Claude's
  // macOS Keychain namespace, even when its value is the default ~/.claude.
  if (env.CLAUDE_CONFIG_DIR) env.CLAUDE_CONFIG_DIR = configDirectory;
  const executableName = platform === "win32" ? "claude.exe" : "claude";
  const separator = platform === "win32" ? ";" : delimiter;
  const paths = (env.PATH ?? "").split(separator).filter((path) => path && isAbsolute(path));
  const known = options.knownExecutables ?? [
    join(home, ".local", "bin", executableName), join(home, ".claude", "local", executableName),
    ...(platform === "win32" ? [] : ["/opt/homebrew/bin/claude", "/usr/local/bin/claude", "/usr/bin/claude"]),
  ];
  const override = options.executable ?? env.COILCOIL_CLAUDE_EXECUTABLE;
  if (override !== undefined && (!override.trim() || !isAbsolute(override))) {
    return { availability: { available: false, reason: "指定的 Claude Code 路径必须是绝对路径。" } };
  }
  // An explicit override is authoritative, including on failure. Never launch
  // a different account/installation silently after a configured path fails.
  const candidates = override ? [override] : [...new Set([...paths.map((path) => join(path, executableName)), ...known])];
  let foundInvalid = false;
  for (const executable of candidates) {
    try {
      await access(executable, platform === "win32" ? constants.F_OK : constants.X_OK);
      if (!(await stat(executable)).isFile()) continue;
    } catch (error) {
      if (["ENOENT", "ENOTDIR", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) continue;
      throw error;
    }
    try {
      const { stdout } = await run(executable, ["--version"], {
        cwd: home, env, timeout: versionTimeout, killSignal: "SIGKILL", maxBuffer: 8 * 1024, encoding: "utf8", windowsHide: true,
      });
      const match = stdout.trim().match(/^(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)\s+\(Claude Code\)$/);
      if (!match) { foundInvalid = true; continue; }
      const version = match[1]!;
      return { availability: { available: true, executable, version }, installation: { executable, version, configDirectory, env } };
    } catch {
      foundInvalid = true;
    }
  }
  return { availability: { available: false, reason: foundInvalid
    ? "找到 claude 命令，但无法确认 Claude Code 版本，请检查官方 CLI 安装。"
    : shellWarning ? "未找到 Claude Code，且登录 Shell 环境读取失败，请检查 Shell 配置和官方 CLI 安装。"
      : "未找到 Claude Code，请先安装官方 CLI。" } };
}
