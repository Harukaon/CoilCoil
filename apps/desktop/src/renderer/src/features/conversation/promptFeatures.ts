import type { FeatureId } from "@coilcoil/runtime-protocol/feature-catalog";
import { manualCompactionCommand } from "@coilcoil/runtime-protocol";

/** `/goal` with one of these controls a running goal instead of starting one. */
const GOAL_CONTROLS = new Set(["", "stop", "off", "cancel", "停止", "结束", "取消", "停下", "status", "状态", "查看"]);

/** The features one submitted message used. Only ids come out; the text goes no further than this function. */
export function promptFeatures(prompt: string, context: { created: boolean; chief: boolean; images: boolean; unrestricted: boolean }): FeatureId[] {
  const created: FeatureId[] = context.created ? ["chat.new", ...context.unrestricted ? ["chat.unrestricted" as const] : []] : [];
  if (!context.images) {
    if (manualCompactionCommand(prompt)) return [...created, "chat.compact"];
    if (prompt === "/memory") return [...created, "memory.run"];
    if (/^\/mcp-health(?:\s|$)/.test(prompt)) return [...created, "mcp.health"];
    if (/^\/fast(?:\s|$)/.test(prompt)) return [...created, "chat.fast"];
  }
  const goal = /^\/goal(?:\s+([\s\S]*))?$/.exec(prompt);
  if (goal) return [...created, ...GOAL_CONTROLS.has((goal[1] ?? "").trim().toLowerCase()) ? [] : ["goal.run" as const]];
  return [
    ...created,
    context.chief ? "chief.send" : "chat.send",
    ...context.images ? ["chat.image" as const] : [],
    ...(/(?:^|\s)\/skill:\S/.test(prompt) ? ["skills.use" as const] : []),
    ...(/(?:^|\s)\/mcp\s+\S/.test(prompt) ? ["mcp.mention" as const] : []),
  ];
}
