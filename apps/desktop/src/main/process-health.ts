/**
 * 轻量级进程健康采样与异常 CPU / 内存告警。
 *
 * 平时每 60 秒用 Electron 自带 `app.getAppMetrics()` 采一次样，几乎零开销：
 * - 一旦某个进程（主进程 / 渲染 / GPU / 内置网页标签页 / Runtime）持续高 CPU，
 *   立即打 `warn` 并附带对应的网页域名（仅 hostname，不记路径或查询串），
 *   避免风扇狂转时事后查不到罪魁祸首。
 * - 每 5 分钟写一条汇总心跳（总 CPU%、总内存 MB、打开的标签页数、最高占用进程），
 *   供长期性能趋势与日汇总分析。
 */

export interface ProcessMetricSample {
  pid: number;
  type: string;
  name?: string;
  cpuPercent: number;
  memoryKB: number;
}

export interface BrowserTabOwnerInfo {
  tabId: string;
  owner: "agent" | "user";
  throttled: boolean;
  unresponsive: boolean;
  origin?: string;
  pid?: number;
}

export interface ProcessHealthHotspot {
  pid: number;
  type: string;
  name?: string;
  cpuPercent: number;
  memoryMB: number;
  tabId?: string;
  tabOwner?: "agent" | "user";
  tabOrigin?: string;
  tabThrottled?: boolean;
  tabUnresponsive?: boolean;
}

export interface ProcessHealthSnapshot {
  totalCpuPercent: number;
  totalMemoryMB: number;
  processCount: number;
  browserTabCount: number;
  throttledTabCount: number;
  unresponsiveTabCount: number;
  topCpu?: ProcessHealthHotspot;
  topMemory?: ProcessHealthHotspot;
  hotProcesses: ProcessHealthHotspot[];
}

export const HEALTH_SAMPLE_INTERVAL_MS = 60_000;
export const HEALTH_HEARTBEAT_EVERY_SAMPLES = 5;
export const HIGH_CPU_PROCESS_THRESHOLD = 80;
export const HIGH_CPU_TOTAL_THRESHOLD = 140;
export const HIGH_MEMORY_TOTAL_MB_THRESHOLD = 4_096;

/** 只保留协议 + 域名/端口，不把网页路径、查询参数或 hash 写进诊断日志。 */
export function safeUrlOrigin(rawUrl: string | undefined): string | undefined {
  if (!rawUrl) return undefined;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed === "about:blank") return trimmed || undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") return parsed.origin;
    return parsed.protocol.replace(/:$/, "");
  } catch {
    return undefined;
  }
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

export function evaluateProcessHealth(
  metrics: readonly ProcessMetricSample[],
  tabs: readonly BrowserTabOwnerInfo[],
  thresholds: {
    processCpu?: number;
    totalCpu?: number;
    totalMemoryMB?: number;
  } = {},
): { snapshot: ProcessHealthSnapshot; alertReason?: string } {
  const processCpuLimit = thresholds.processCpu ?? HIGH_CPU_PROCESS_THRESHOLD;
  const totalCpuLimit = thresholds.totalCpu ?? HIGH_CPU_TOTAL_THRESHOLD;
  const totalMemoryLimit = thresholds.totalMemoryMB ?? HIGH_MEMORY_TOTAL_MB_THRESHOLD;

  const tabByPid = new Map<number, BrowserTabOwnerInfo>();
  for (const tab of tabs) {
    if (tab.pid !== undefined && !tabByPid.has(tab.pid)) tabByPid.set(tab.pid, tab);
  }

  let totalCpu = 0;
  let totalMemoryKB = 0;
  const hotspots: ProcessHealthHotspot[] = [];

  for (const item of metrics) {
    const cpu = Number.isFinite(item.cpuPercent) && item.cpuPercent > 0 ? item.cpuPercent : 0;
    const memKB = Number.isFinite(item.memoryKB) && item.memoryKB > 0 ? item.memoryKB : 0;
    totalCpu += cpu;
    totalMemoryKB += memKB;
    const tab = tabByPid.get(item.pid);
    hotspots.push({
      pid: item.pid,
      type: item.type,
      ...(item.name ? { name: item.name } : {}),
      cpuPercent: round1(cpu),
      memoryMB: round1(memKB / 1024),
      ...(tab ? {
        tabId: tab.tabId,
        tabOwner: tab.owner,
        ...(tab.origin ? { tabOrigin: tab.origin } : {}),
        tabThrottled: tab.throttled,
        tabUnresponsive: tab.unresponsive,
      } : {}),
    });
  }

  const byCpu = [...hotspots].sort((a, b) => b.cpuPercent - a.cpuPercent);
  const byMem = [...hotspots].sort((a, b) => b.memoryMB - a.memoryMB);
  const hotProcesses = byCpu.filter((item) => item.cpuPercent >= processCpuLimit).slice(0, 5);
  const totalCpuPercent = round1(totalCpu);
  const totalMemoryMB = round1(totalMemoryKB / 1024);

  const snapshot: ProcessHealthSnapshot = {
    totalCpuPercent,
    totalMemoryMB,
    processCount: metrics.length,
    browserTabCount: tabs.length,
    throttledTabCount: tabs.filter((tab) => tab.throttled).length,
    unresponsiveTabCount: tabs.filter((tab) => tab.unresponsive).length,
    ...(byCpu[0] ? { topCpu: byCpu[0] } : {}),
    ...(byMem[0] ? { topMemory: byMem[0] } : {}),
    hotProcesses,
  };

  let alertReason: string | undefined;
  if (hotProcesses.length > 0) {
    const lead = hotProcesses[0]!;
    alertReason = `high_process_cpu:${lead.type}${lead.tabOrigin ? `(${lead.tabOrigin})` : ""}=${lead.cpuPercent}%`;
  } else if (totalCpuPercent >= totalCpuLimit) {
    alertReason = `high_total_cpu:${totalCpuPercent}%`;
  } else if (totalMemoryMB >= totalMemoryLimit) {
    alertReason = `high_total_memory:${totalMemoryMB}MB`;
  }

  return { snapshot, alertReason };
}

export class ProcessHealthMonitor {
  private timer?: ReturnType<typeof setInterval>;
  private ticks = 0;

  constructor(private readonly deps: {
    sample(): ProcessMetricSample[];
    browserTabs(): BrowserTabOwnerInfo[];
    log(level: "info" | "warn", event: string, data: Record<string, unknown>): void;
    intervalMs?: number;
    heartbeatEvery?: number;
  }) {}

  start(): void {
    if (this.timer) return;
    const intervalMs = this.deps.intervalMs ?? HEALTH_SAMPLE_INTERVAL_MS;
    this.timer = setInterval(() => this.runOnce(), intervalMs);
    this.timer.unref?.();
  }

  runOnce(): void {
    this.ticks += 1;
    let metrics: ProcessMetricSample[];
    let tabs: BrowserTabOwnerInfo[];
    try {
      metrics = this.deps.sample();
      tabs = this.deps.browserTabs();
    } catch {
      return;
    }
    const { snapshot, alertReason } = evaluateProcessHealth(metrics, tabs);
    const heartbeatEvery = this.deps.heartbeatEvery ?? HEALTH_HEARTBEAT_EVERY_SAMPLES;
    if (alertReason) {
      this.deps.log("warn", "high_resource_usage", {
        reason: alertReason,
        totalCpuPercent: snapshot.totalCpuPercent,
        totalMemoryMB: snapshot.totalMemoryMB,
        processCount: snapshot.processCount,
        browserTabCount: snapshot.browserTabCount,
        throttledTabCount: snapshot.throttledTabCount,
        unresponsiveTabCount: snapshot.unresponsiveTabCount,
        ...(snapshot.topCpu ? { topCpu: snapshot.topCpu } : {}),
        ...(snapshot.topMemory ? { topMemory: snapshot.topMemory } : {}),
        ...(snapshot.hotProcesses.length ? { hotProcesses: snapshot.hotProcesses } : {}),
      });
      return;
    }
    if (this.ticks % heartbeatEvery === 0) {
      this.deps.log("info", "health_heartbeat", {
        totalCpuPercent: snapshot.totalCpuPercent,
        totalMemoryMB: snapshot.totalMemoryMB,
        processCount: snapshot.processCount,
        browserTabCount: snapshot.browserTabCount,
        throttledTabCount: snapshot.throttledTabCount,
        unresponsiveTabCount: snapshot.unresponsiveTabCount,
        ...(snapshot.topCpu ? { topCpu: snapshot.topCpu } : {}),
        ...(snapshot.topMemory ? { topMemory: snapshot.topMemory } : {}),
      });
    }
  }

  stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = undefined;
  }
}
