import { createHash } from "node:crypto";
import { posix } from "node:path";
import type { ClaudeCodeSshTarget } from "../shared/claude-code";
import { isClaudeCodeSessionId } from "./claude-code-history";
import { validateSshHostAlias } from "./ssh-config";

export function sshClaudeSessionId(hostAlias: string, nativeId: string): string {
  validateSshHostAlias(hostAlias);
  if (!isClaudeCodeSessionId(nativeId)) throw new Error("无效的远程 Claude Code 会话 ID。");
  return `ssh:${createHash("sha256").update(hostAlias).digest("hex").slice(0, 24)}:${nativeId.toLowerCase()}`;
}

export function isSshClaudeSessionId(id: string): boolean {
  const parts = id.split(":");
  return parts.length === 3 && parts[0] === "ssh" && /^[0-9a-f]{24}$/.test(parts[1]!) && isClaudeCodeSessionId(parts[2]!);
}

export function validSshTarget(target: unknown): target is ClaudeCodeSshTarget {
  if (!target || typeof target !== "object" || Array.isArray(target)) return false;
  const { hostAlias, remoteCwd } = target as Record<string, unknown>;
  if (typeof hostAlias !== "string" || typeof remoteCwd !== "string" || !remoteCwd || remoteCwd.includes("\0") || remoteCwd.length > 32_768) return false;
  try { validateSshHostAlias(hostAlias); return true; } catch { return false; }
}

/** Remote paths belong to the remote filesystem; never realpath them locally. */
export function sshConfigIdentity(configDirectory: string): string {
  if (!posix.isAbsolute(configDirectory) || configDirectory.includes("\0")) throw new Error("无效的远程 Claude 配置目录。");
  return posix.normalize(configDirectory);
}
