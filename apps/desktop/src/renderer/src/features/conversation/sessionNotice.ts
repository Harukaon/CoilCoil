import type { ChatMessage } from "@coilcoil/runtime-protocol";

export const WORKSPACE_SESSION_NOTIFICATION_TYPE = "workspace-session-notification";

export interface SessionMonitorNotice {
  monitorId: string;
  sessionId: string;
  sessionPath: string;
  title: string;
  status: "completed" | "failed" | "aborted" | "idle";
  reason: string;
  preview: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function stringField(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  return typeof value === "string" ? value.trim() : "";
}

function parseStatus(value: string): SessionMonitorNotice["status"] {
  if (value === "failed" || value === "aborted" || value === "idle") return value;
  return "completed";
}

export function parseSessionMonitorNotices(message: ChatMessage): SessionMonitorNotice[] {
  if (message.custom?.type !== WORKSPACE_SESSION_NOTIFICATION_TYPE) return [];
  const details = message.custom.details;
  const rawList = Array.isArray(details?.notices) ? details.notices : [];
  const notices: SessionMonitorNotice[] = [];
  for (const item of rawList) {
    if (!isRecord(item)) continue;
    const sessionPath = stringField(item, "sessionPath");
    const sessionId = stringField(item, "sessionId");
    const title = stringField(item, "title") || "子会话";
    const reason = stringField(item, "reason") || "子会话已完成本轮任务";
    if (!sessionPath && !sessionId) continue;
    notices.push({
      monitorId: stringField(item, "monitorId") || "smon",
      sessionId,
      sessionPath,
      title,
      status: parseStatus(stringField(item, "status")),
      reason,
      preview: typeof item.preview === "string" ? item.preview.trim() : "",
    });
  }
  return notices;
}

export function sessionNoticeStatusLabel(status: SessionMonitorNotice["status"]): string {
  if (status === "failed") return "失败";
  if (status === "aborted") return "已中断";
  if (status === "idle") return "空闲";
  return "已完成";
}

export function sessionNoticePreviewLine(preview: string): string {
  const firstLine = preview.split("\n").map((line) => line.trim()).find(Boolean);
  return firstLine ?? "";
}
