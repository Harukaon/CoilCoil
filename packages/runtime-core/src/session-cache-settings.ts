import { collectCacheMisses, type AgentSession } from "@earendil-works/pi-coding-agent";
import {
  SESSION_CACHE_MODES, SESSION_NOTICE_KINDS,
  type SessionCacheNotice, type SessionCacheSettings, type SessionCacheSettingsPatch,
} from "@coilcoil/runtime-protocol";
import { isRecord } from "./runtime-utils.js";

export function getSessionCacheSettings(session: AgentSession): SessionCacheSettings {
  const status = session.cacheWarmingStatus;
  return {
    mode: session.settingsManager.getCacheWarmingMode(),
    notices: session.settingsManager.getNotices(),
    warming: status ? { state: status.state, nextWarmAt: status.nextWarmAt, reason: status.reason } : undefined,
  };
}

export function setSessionCacheSettings(session: AgentSession, patch: SessionCacheSettingsPatch): void {
  const { mode, notice } = patch;
  if (mode !== undefined && !SESSION_CACHE_MODES.includes(mode)) throw new Error("缓存保温模式无效。");
  if (notice && (!SESSION_NOTICE_KINDS.includes(notice.kind) || typeof notice.enabled !== "boolean")) {
    throw new Error("会话提示设置无效。");
  }
  if (mode !== undefined) session.setCacheWarmingMode(mode);
  if (notice) session.settingsManager.setNotice(notice.kind, notice.enabled);
}

export function collectSessionCacheNotices(session: AgentSession, settings: SessionCacheSettings): SessionCacheNotice[] {
  const { notices } = settings;
  if (!SESSION_NOTICE_KINDS.some((kind) => notices[kind])) return [];
  const branch = session.sessionManager.getBranch();
  const misses = notices.cacheMisses ? collectCacheMisses(branch, session.modelRuntime) : undefined;
  const result: SessionCacheNotice[] = [];
  let previousDrop: { kind: string; count: number } | undefined;
  for (const entry of branch) {
    const base = { id: entry.id, at: Date.parse(entry.timestamp) };
    if (entry.type === "usage" && entry.kind === "cache_warm" && notices.cacheWarming) {
      result.push({ ...base, kind: "cacheWarming", tokens: entry.usage.totalTokens, cost: entry.usage.cost.total, reason: entry.note });
    }
    if ((entry.type === "compaction" || entry.type === "branch_summary") && entry.usage && notices.compactionCosts) {
      result.push({ ...base, kind: "compactionCosts", tokens: entry.usage.totalTokens, cost: entry.usage.cost.total,
        reason: entry.type === "branch_summary" ? "分支摘要" : undefined });
    }
    if (entry.type !== "message" || entry.message.role !== "assistant") continue;
    const miss = misses?.get(entry.message);
    if (miss) result.push({ ...base, kind: "cacheMisses", tokens: miss.missedTokens, cost: miss.missedCost });
    if (!notices.reasoningDrops) continue;
    let currentDrop: typeof previousDrop;
    for (const diagnostic of entry.message.diagnostics ?? []) {
      const type = diagnostic.type === "anthropic_input_transformations" ? "thinking_dropped"
        : diagnostic.type === "openai_input_transformations" ? "reasoning" : undefined;
      const transformations = diagnostic.details?.transformations;
      if (!type || !Array.isArray(transformations)) continue;
      const dropped = transformations.filter((item) => isRecord(item) && item.type === type);
      if (!dropped.length) continue;
      currentDrop = { kind: diagnostic.type, count: dropped.length };
      const count = dropped.length - (previousDrop?.kind === diagnostic.type ? previousDrop.count : 0);
      if (count > 0) result.push({ ...base, kind: "reasoningDrops", count });
      break;
    }
    previousDrop = currentDrop;
  }
  return result.slice(-20).reverse();
}
