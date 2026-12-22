import { Database } from "lucide-react";
import { useEffect, useState } from "react";
import {
  SESSION_NOTICE_KINDS, type PromptCacheDiagnostics, type RuntimeInspectionSnapshot, type SessionCacheMode,
  type SessionCacheNotice, type SessionCacheSettings, type SessionCacheSettingsPatch,
} from "@coilcoil/runtime-protocol";
import { Checkbox, Field } from "../../ui/form";
import { Select } from "../../ui/Select";
import { toastError } from "../../ui/toast";
import { RuntimeSection } from "./RuntimeSection";
import { tokenNumber } from "./runtimePresentation";
import { countFeature } from "../../featureUse";

const reasons: Record<string, string> = {
  cold_start: "首次建立缓存", hit: "正常复用", uncached: "本次无缓存读写", model_changed: "模型变化",
  scope_changed: "提供商或路由变化", tools_changed: "工具定义变化", system_changed: "系统提示变化",
  parameters_changed: "推理或请求参数变化", messages_changed: "历史内容变化", ttl_expired: "超过缓存有效期",
  cache_policy_changed: "缓存 TTL 或 scope 变化",
  unknown: "原因待确认", compaction: "压缩后的预期重建", user_tools_changed: "用户修改工具", user_rewind: "用户回溯历史",
};
const outcomes = { cold: "冷启动", hit: "命中", miss: "意外下降", expected: "预期重建", uncached: "未缓存" };
const purposes = { conversation: "主会话", compaction: "压缩摘要", branch_summary: "分支总结" };

const noticeLabels = {
  cacheMisses: "缓存未命中", cacheWarming: "保温费用", compactionCosts: "上下文压缩费用", reasoningDrops: "推理内容丢弃",
};
const modeOptions = [
  { value: "off", label: "关闭" },
  { value: "streaming", label: "仅生成期间" },
  { value: "idle", label: "空闲时也保温" },
];
const time = (at: number) => new Date(at).toLocaleTimeString("zh-CN", { hour12: false });
const noticePrice = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 6 });

function WarmingSettings({ settings, notices, runtimeId, active }: {
  settings: SessionCacheSettings;
  notices?: SessionCacheNotice[];
  runtimeId?: string;
  active: boolean;
}): React.JSX.Element {
  const [saving, setSaving] = useState(false);
  const [live, setLive] = useState<{ settings: SessionCacheSettings; warming: SessionCacheSettings["warming"] }>();
  const [expanded, setExpanded] = useState(false);
  const warming = live?.settings === settings ? live.warming : settings.warming;
  useEffect(() => {
    if (!active || !expanded || settings.mode === "off") return;
    let disposed = false;
    let checking = false;
    const interval = window.setInterval(() => {
      if (checking) return;
      checking = true;
      void window.coilcoil.request<SessionCacheSettings>({ type: "get_session_cache_settings" }, runtimeId)
        .then((current) => { if (!disposed && current) setLive({ settings, warming: current.warming }); })
        .catch(() => undefined).finally(() => { checking = false; });
    }, 3_000);
    return () => { disposed = true; window.clearInterval(interval); };
  }, [active, expanded, runtimeId, settings]);
  const save = async (patch: SessionCacheSettingsPatch): Promise<void> => {
    setSaving(true);
    try {
      await window.coilcoil.request<RuntimeInspectionSnapshot>({ type: "set_session_cache_settings", patch }, runtimeId);
      countFeature("runtime.cache");
    } catch (error) {
      toastError(error instanceof Error ? error.message : String(error));
    } finally {
      setSaving(false);
    }
  };
  const status = warming?.state === "refreshing" ? "正在保温"
    : warming?.state === "scheduled" ? `已安排保温${warming.nextWarmAt ? ` · ${time(warming.nextWarmAt)}` : ""}`
    : "当前未安排保温";
  return <details className="runtime-summary-card" onToggle={(event) => setExpanded(event.currentTarget.open)}>
    <summary><span>保温与提示</span><small>{settings.mode === "off" ? "已关闭" : status}</small></summary>
    <div className="runtime-summary-body runtime-cache-controls">
      <Field>保温模式<Select
        ariaLabel="缓存保温模式" value={settings.mode} options={modeOptions} disabled={saving}
        onChange={(mode) => void save({ mode: mode as SessionCacheMode })}
      /></Field>
      <div className="runtime-cache-notice-options">
        {SESSION_NOTICE_KINDS.map((kind) => <Field className="checkbox-setting" key={kind}>
          <Checkbox checked={settings.notices[kind]} disabled={saving} onChange={(event) => void save({ notice: { kind, enabled: event.target.checked } })} />
          {noticeLabels[kind]}
        </Field>)}
      </div>
      {notices?.length ? <ul className="runtime-cache-notices">{notices.map((notice) => <li key={`${notice.kind}:${notice.id}`}>
        <time>{time(notice.at)}</time>
        <span>{noticeLabels[notice.kind]}{notice.reason ? ` · ${notice.reason}` : ""}</span>
        {notice.count !== undefined ? <small>{notice.count} 个区块</small> : null}
        {notice.tokens !== undefined ? <small>{tokenNumber(notice.tokens)} Token</small> : null}
        {notice.cost ? <small>{noticePrice.format(notice.cost)}</small> : null}
      </li>)}</ul> : null}
    </div>
  </details>;
}

function CacheDiagnostics({ value }: { value: PromptCacheDiagnostics }): React.JSX.Element {
  return <>
    <dl className="runtime-metric-strip">
      <div><dt>请求</dt><dd>{value.requests}</dd></div>
      <div><dt>意外下降</dt><dd>{value.misses}</dd></div>
      <div><dt>预期重建</dt><dd>{value.expected}</dd></div>
      <div><dt>5 分钟写入</dt><dd>{tokenNumber(Math.max(0, value.write - value.write1h))}</dd></div>
      <div><dt>1 小时写入</dt><dd>{tokenNumber(value.write1h)}</dd></div>
    </dl>
    <p className="runtime-section-footnote">包含主会话、压缩摘要与分支总结。命中比例为读取量除以总输入；失效原因由请求变化和实际 usage 判断，缓存存活状态无法保证。</p>
    {value.recent.slice(-10).reverse().map((item, index) => <details className="runtime-summary-card" key={`${item.at}-${index}`}>
      <summary><span>{purposes[item.purpose]} · {outcomes[item.outcome]}</span><small>{time(item.at)}</small></summary>
      <div className="runtime-summary-body">
        <p>{reasons[item.reason] ?? item.reason} · {item.model}</p>
        <p>读取 {tokenNumber(item.read)} · 写入 {tokenNumber(item.write)} · 普通输入 {tokenNumber(item.input)}</p>
        <p>有效期 {item.ttl === 3_600_000 ? "1 小时" : item.ttl > 0 ? "5 分钟" : "关闭"}{item.parentPinned ? " · 已标记匹配的父边界" : ""}</p>
        {item.diagnostic ? <p>服务端诊断：{reasons[item.diagnostic] ?? item.diagnostic}</p> : null}
      </div>
    </details>)}
  </>;
}

export function CacheSection({ value, settings, notices, runtimeId, active }: {
  value?: PromptCacheDiagnostics;
  settings?: SessionCacheSettings;
  notices?: SessionCacheNotice[];
  runtimeId?: string;
  active: boolean;
}): React.JSX.Element | null {
  if (!settings && !value?.requests) return null;
  const total = value ? value.input + value.read + value.write : 0;
  const badge = value && total ? `累计 ${(value.read / total * 100).toFixed(1)}%` : undefined;
  return <RuntimeSection title="提示词缓存" icon={<Database size={14} />} badge={badge}>
    {settings ? <WarmingSettings settings={settings} notices={notices} runtimeId={runtimeId} active={active} /> : null}
    {value?.requests ? <CacheDiagnostics value={value} /> : null}
  </RuntimeSection>;
}
