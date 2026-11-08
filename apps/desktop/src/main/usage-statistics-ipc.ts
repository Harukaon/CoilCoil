import { ipcMain } from "electron";
import type { UsageSource, UsageStatisticsQuery } from "../shared/usage-statistics";
import type { UsageStatisticsService } from "./usage-statistics";

export const USAGE_STATISTICS_CHANNELS = {
  get: "usage-statistics:get", addRoot: "usage-statistics:add-root", removeRoot: "usage-statistics:remove-root",
} as const;

const SOURCES = new Set<UsageSource>(["claude-code", "coil", "pi", "codex", "gemini", "opencode"]);
function path(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.includes("\0") || value.length > 32_768) throw new Error("无效的统计目录。");
  return value;
}

export function dispatchUsageStatistics(service: UsageStatisticsService, channel: string, args: unknown[]): unknown {
  switch (channel) {
    case USAGE_STATISTICS_CHANNELS.get: {
      // JSON transports represent an omitted array argument as null.
      const query = args[0] ?? undefined;
      if (query !== undefined && (!query || typeof query !== "object" || Array.isArray(query))) throw new Error("无效的统计筛选条件。");
      return service.get(query as UsageStatisticsQuery | undefined);
    }
    case USAGE_STATISTICS_CHANNELS.addRoot: {
      const source = args[1];
      if (source !== undefined && !SOURCES.has(source as UsageSource)) throw new Error("无效的统计来源。");
      return service.addRoot(path(args[0]), source as UsageSource | undefined);
    }
    case USAGE_STATISTICS_CHANNELS.removeRoot: return service.removeRoot(path(args[0]));
    default: throw new Error("不支持的统计操作。");
  }
}

export function registerUsageStatisticsIPC(getService: () => UsageStatisticsService): void {
  for (const channel of Object.values(USAGE_STATISTICS_CHANNELS)) {
    ipcMain.handle(channel, (_event, ...args: unknown[]) => dispatchUsageStatistics(getService(), channel, args));
  }
}
