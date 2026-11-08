import type { UsageDailyStats, UsageSource } from "../../../../shared/usage-statistics";

export const usageSourceLabel = (source: string): string => ({ "claude-code": "Claude Code", coil: "Coil", pi: "Pi", codex: "Codex", gemini: "Gemini", opencode: "OpenCode" })[source] ?? source;
export const usageSources: UsageSource[] = ["claude-code", "coil", "pi", "codex", "gemini", "opencode"];
export const usageInteger = (value: number): string => Math.round(value).toLocaleString("zh-CN");
export function usageCompact(value: number): string {
  if (value >= 1_000_000_000) return `${(value / 1_000_000_000).toFixed(2)}B`;
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(value < 10_000 ? 2 : 1)}K`;
  return usageInteger(value);
}
export function usageMoney(value?: number): string {
  if (value === undefined || !Number.isFinite(value)) return "—";
  return `$${value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: value > 0 && value < 0.01 ? 6 : 2 })}`;
}
export const usagePercent = (value: number): string => `${(Math.max(0, Math.min(1, value)) * 100).toFixed(1)}%`;
export const localDateKey = (date: Date): string => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
export const parseLocalDate = (key: string): Date => new Date(`${key}T12:00:00`);
export const addCalendarDays = (date: Date, days: number): Date => new Date(date.getFullYear(), date.getMonth(), date.getDate() + days, 12);
export const shortDate = (key: string): string => `${Number(key.slice(5, 7))}/${Number(key.slice(8, 10))}`;
export const projectName = (path: string): string => path ? path.replace(/[\\/]+$/, "").split(/[\\/]/).at(-1) ?? path : "未记录项目";
export function usageRange(preset: string, now = new Date()): { from?: string; to?: string } {
  if (preset === "all") return {};
  const days = preset === "today" ? 1 : Number.parseInt(preset, 10);
  return { from: localDateKey(addCalendarDays(now, -(days - 1))), to: localDateKey(now) };
}

export interface UsageChartPoint {
  date: string; endDate: string; inputTokens: number; outputTokens: number;
  cacheReadTokens: number; cacheWriteTokens: number; totalTokens: number; costUSD: number; requests: number; unknownCostRequests: number;
}

/** Keep zero-usage calendar days visible; very long histories use labelled day buckets. */
export function buildUsageChartPoints(daily: UsageDailyStats[], from?: string, to?: string): { points: UsageChartPoint[]; bucketDays: number } {
  if (!daily.length && (!from || !to)) return { points: [], bucketDays: 1 };
  const sorted = [...daily].sort((a, b) => a.date.localeCompare(b.date));
  const start = parseLocalDate(from ?? sorted[0]!.date);
  const end = parseLocalDate(to ?? sorted.at(-1)!.date);
  const dayCount = Math.max(1, Math.round((Date.UTC(end.getFullYear(), end.getMonth(), end.getDate()) - Date.UTC(start.getFullYear(), start.getMonth(), start.getDate())) / 86_400_000) + 1);
  const bucketDays = Math.max(1, Math.ceil(dayCount / 90));
  const lookup = new Map(sorted.map((day) => [day.date, day]));
  const points: UsageChartPoint[] = [];
  for (let offset = 0; offset < dayCount; offset += bucketDays) {
    const date = localDateKey(addCalendarDays(start, offset));
    const point: UsageChartPoint = { date, endDate: localDateKey(addCalendarDays(start, Math.min(dayCount - 1, offset + bucketDays - 1))), inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0, costUSD: 0, requests: 0, unknownCostRequests: 0 };
    for (let day = offset; day < Math.min(offset + bucketDays, dayCount); day++) {
      const value = lookup.get(localDateKey(addCalendarDays(start, day)));
      if (!value) continue;
      point.inputTokens += value.inputTokens; point.outputTokens += value.outputTokens;
      point.cacheReadTokens += value.cacheReadTokens; point.cacheWriteTokens += value.cacheWriteTokens;
      point.totalTokens += value.totalTokens; point.costUSD += value.costUSD; point.requests += value.requests; point.unknownCostRequests += value.unknownCostRequests;
    }
    points.push(point);
  }
  return { points, bucketDays };
}
