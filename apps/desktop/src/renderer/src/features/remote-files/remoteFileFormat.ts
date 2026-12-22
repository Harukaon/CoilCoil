import type { SshFileEntry, SshFileTransfer } from "../../../../shared/ssh-files";

const UNITS = ["B", "KB", "MB", "GB", "TB"];

export function formatBytes(bytes: number): string {
  let value = Math.max(0, bytes);
  let unit = 0;
  while (value >= 1024 && unit < UNITS.length - 1) { value /= 1024; unit += 1; }
  return `${unit === 0 || value >= 100 ? Math.round(value) : value.toFixed(1)} ${UNITS[unit]}`;
}

export function parentPath(path: string): string {
  const index = path.lastIndexOf("/");
  return index <= 0 ? "/" : path.slice(0, index);
}

/** `ls -l` style permission string, e.g. rwxr-xr-x. */
function permissions(mode: number): string {
  return [0o400, 0o200, 0o100, 0o40, 0o20, 0o10, 0o4, 0o2, 0o1].map((bit, index) => mode & bit ? "rwx"[index % 3] : "-").join("");
}

export function entryTooltip(entry: SshFileEntry): string {
  if (entry.broken) return `${entry.path}\n失效的链接`;
  const lines = [entry.path];
  if (entry.kind === "file") lines.push(formatBytes(entry.size));
  if (entry.modifiedAt) lines.push(`修改于 ${new Date(entry.modifiedAt).toLocaleString()}`);
  if (entry.mode !== undefined) lines.push(permissions(entry.mode));
  if (entry.symlink) lines.push("符号链接");
  return lines.join("\n");
}

export function transferSummary(transfer: SshFileTransfer): string {
  const skipped = transfer.skippedCount ? `，跳过 ${transfer.skippedCount} 项` : "";
  switch (transfer.status) {
    case "connecting": return "正在连接…";
    case "preparing": return transfer.direction === "download" ? "正在统计远程文件…" : "正在准备…";
    case "running": {
      const seconds = (Date.now() - transfer.startedAt) / 1000;
      const speed = seconds > 1 ? ` · ${formatBytes(transfer.transferred / seconds)}/s` : "";
      return `${formatBytes(transfer.transferred)} / ${formatBytes(transfer.total)}${speed}`;
    }
    case "done": return `已完成 · ${formatBytes(transfer.transferred)}${transfer.files > 1 ? ` · ${transfer.files} 个文件` : ""}${skipped}`;
    case "cancelled": return "已取消";
    case "error": return transfer.error ?? "传输失败";
  }
}

export function transferRatio(transfer: SshFileTransfer): number {
  if (transfer.status === "done") return 1;
  return transfer.total > 0 ? Math.min(1, transfer.transferred / transfer.total) : 0;
}

export const isTransferActive = (transfer: SshFileTransfer): boolean =>
  transfer.status === "connecting" || transfer.status === "preparing" || transfer.status === "running";
