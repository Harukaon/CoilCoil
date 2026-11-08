import { clipboard, ipcMain } from "electron";
import { CLAUDE_CODE_CHANNELS as channels, type ClaudeCodeAttachmentInput, type ClaudeCodeSshTarget } from "../shared/claude-code";
import type { ClaudeCodeRuntimeManager } from "./claude-code-runtime";
import { listSshConfigHosts, validateSshHostAlias } from "./ssh-config";
import { inspectSshClaudeCode } from "./claude-code-ssh";

function text(value: unknown, name: string): string {
  if (typeof value !== "string" || value.includes("\0")) throw new Error(`无效的 ${name}。`);
  return value;
}

function sshTarget(value: unknown): ClaudeCodeSshTarget {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("无效的 SSH 目标。");
  const target = value as Record<string, unknown>;
  const hostAlias = validateSshHostAlias(text(target.hostAlias, "SSH 主机"));
  const remoteCwd = text(target.remoteCwd, "远程目录").trim();
  if (!remoteCwd || remoteCwd.length > 32_768) throw new Error("请填写有效的远程目录。");
  return { hostAlias, remoteCwd };
}

/** One dispatcher keeps the preload and optional remote transport on the same contract. */
export function dispatchClaudeCode(manager: ClaudeCodeRuntimeManager, channel: string, args: unknown[], ownerId: string): unknown {
  switch (channel) {
    case channels.availability: return manager.availability();
    case channels.sshHosts: return listSshConfigHosts();
    case channels.sshInspect: return inspectSshClaudeCode(sshTarget(args[0]));
    case channels.list: return manager.list(text(args[0], "工作目录"));
    case channels.open: return manager.open(text(args[0], "工作目录"), args[1] == null ? undefined : text(args[1], "会话 ID"), ownerId,
      args[2] == null ? undefined : sshTarget(args[2]));
    case channels.deactivate: return manager.deactivate(ownerId);
    case channels.get: return manager.get(text(args[0], "会话 ID"));
    case channels.write: {
      // PTY input is a byte stream: Ctrl+Space legitimately produces NUL.
      if (typeof args[1] !== "string") throw new Error("无效的终端输入。");
      return manager.write(text(args[0], "会话 ID"), args[1]);
    }
    case channels.resize: {
      const [id, cols, rows] = args;
      if (typeof cols !== "number" || typeof rows !== "number" || !Number.isFinite(cols) || !Number.isFinite(rows)
        || cols < 1 || rows < 1 || cols > 1_000 || rows > 1_000) throw new Error("无效的终端尺寸。");
      return manager.resize(text(id, "会话 ID"), Math.floor(cols), Math.floor(rows));
    }
    case channels.close: return manager.close(text(args[0], "会话 ID"));
    case channels.delete: return manager.remove(text(args[0], "工作目录"), text(args[1], "会话 ID"));
    case channels.attachments: return manager.prepareAttachments(text(args[0], "会话 ID"), text(args[1], "终端版本"), args[2] as ClaudeCodeAttachmentInput[], ownerId);
    case channels.clipboardImage: return manager.prepareClipboardImage(text(args[0], "会话 ID"), text(args[1], "终端版本"), ownerId, () => {
      const image = clipboard.readImage();
      return image.isEmpty() ? undefined : image.toPNG();
    });
    default: throw new Error("不支持的 Claude Code 操作。");
  }
}

export function registerClaudeCodeIPC(getManager: () => ClaudeCodeRuntimeManager): void {
  for (const channel of [channels.availability, channels.sshHosts, channels.sshInspect, channels.list, channels.open, channels.deactivate,
    channels.get, channels.write, channels.resize, channels.close, channels.delete, channels.attachments, channels.clipboardImage]) {
    ipcMain.handle(channel, (event, ...args: unknown[]) => dispatchClaudeCode(getManager(), channel, args, `window:${event.sender.id}`));
  }
}
