import { useEffect, useMemo, useRef, useState } from "react";
import { Activity, ArrowDown, ArrowLeft, ArrowUp, ArrowUpDown, BarChart3, CheckCircle2, ChevronDown, ChevronLeft, ChevronRight, Database, FolderOpen, Gauge, Info, Layers3, LoaderCircle, Monitor, RefreshCw, Search, SlidersHorizontal, Sparkles, Trash2, TriangleAlert, Wallet, X } from "lucide-react";
import type { UsageRequest, UsageSource, UsageStatisticsQuery, UsageStatisticsResult, UsageSummary } from "../../../../shared/usage-statistics";
import { Select } from "../../ui/Select";
import { TextField } from "../../ui/form";
import { WindowDragBar } from "../../ui/WindowDragBar";
import { UsageActivityHeatmap, UsageBreakdown, UsageTokenComposition, UsageTrendChart } from "./UsageCharts";
import { localDateKey, projectName, usageCompact, usageInteger, usageMoney, usagePercent, usageRange, usageSourceLabel, usageSources } from "./usageFormat";
import "./usage-dashboard.css";
import { countFeature } from "../../featureUse";

const EMPTY_SUMMARY: UsageSummary = { requests: 0, sessions: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0, costUSD: 0, reportedCostUSD: 0, estimatedCostUSD: 0, unknownCostRequests: 0, cacheHitRate: 0 };
const PRESETS = [{ value: "today", label: "今天" }, { value: "7d", label: "近 7 天" }, { value: "30d", label: "近 30 天" }, { value: "90d", label: "近 90 天" }, { value: "all", label: "全部" }, { value: "custom", label: "自定义" }];
const SORT_LABELS = { timestamp: "时间", tokens: "Token", cost: "费用", speed: "输出速度" };
function remembered(key: string, fallback: string, allowed: string[]): string {
  try { const value = window.localStorage.getItem(key); return value && allowed.includes(value) ? value : fallback; } catch { return fallback; }
}
const timeLabel = (value: string): string => new Date(value).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });

function SummaryCard({ title, value, unit, note, icon: Icon, primary, detail, rawValue }: { title: string; value: string; unit?: string; note: string; icon: typeof Activity; primary?: boolean; detail?: string; rawValue?: number }): React.JSX.Element {
  return <article className={`usage-summary-card${primary ? " usage-summary-primary" : ""}`} title={detail} data-testid={primary ? "usage-total-tokens" : undefined} data-value={rawValue}>
    <div className="usage-summary-title"><span>{title}</span><Icon size={15} strokeWidth={1.7} /></div>
    <div className="usage-summary-value">{value}{unit ? <small>{unit}</small> : null}</div>
    <p>{note}</p>
  </article>;
}

function RequestDetail({ request }: { request: UsageRequest }): React.JSX.Element {
  return <div className="usage-request-detail">
    <dl><div><dt>未缓存输入</dt><dd>{usageInteger(request.inputTokens)}</dd></div><div><dt>输出</dt><dd>{usageInteger(request.outputTokens)}</dd></div><div><dt>缓存读取</dt><dd>{usageInteger(request.cacheReadTokens)}</dd></div><div><dt>缓存写入</dt><dd>{usageInteger(request.cacheWriteTokens)}</dd></div><div><dt>首字延迟</dt><dd>{request.firstTokenMs === undefined ? "未记录" : `${(request.firstTokenMs / 1000).toFixed(2)} s`}</dd></div><div><dt>生成耗时</dt><dd>{request.durationMs === undefined ? "未记录" : `${(request.durationMs / 1000).toFixed(2)} s`}</dd></div></dl>
    <p><span>会话</span><code>{request.sessionId}</code></p><p><span>日志</span><code>{request.filePath}</code></p>
  </div>;
}

export function UsageDashboard({ onBack }: { onBack?(): void }): React.JSX.Element {
  const [scope, setScope] = useState<"machine" | "coil">("machine");
  const [heatmapYear, setHeatmapYear] = useState(() => new Date().getFullYear());
  const [preset, setPreset] = useState(() => remembered("coilcoil.usage.range", "30d", PRESETS.filter((item) => item.value !== "custom").map((item) => item.value)));
  const [customFrom, setCustomFrom] = useState(() => usageRange("30d").from!);
  const [customTo, setCustomTo] = useState(() => localDateKey(new Date()));
  const [source, setSource] = useState("");
  const [provider, setProvider] = useState("");
  const [model, setModel] = useState("");
  const [project, setProject] = useState("");
  const [search, setSearch] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const [sort, setSort] = useState<NonNullable<UsageStatisticsQuery["sort"]>>("timestamp");
  const [order, setOrder] = useState<"asc" | "desc">("desc");
  const [snapshot, setSnapshot] = useState<UsageStatisticsResult>();
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string>();
  const [refreshKey, setRefreshKey] = useState(0);
  const [showSources, setShowSources] = useState(false);
  const [addingRoot, setAddingRoot] = useState(false);
  const [rootSource, setRootSource] = useState<UsageSource>("claude-code");
  const [rootError, setRootError] = useState<string>();
  const [expanded, setExpanded] = useState<string>();
  const [modelBreakdown, setModelBreakdown] = useState<"models" | "providers">("models");
  const [sourceBreakdown, setSourceBreakdown] = useState<"sources" | "projects">("sources");
  const mounted = useRef(false);
  const refreshInFlight = useRef(false);
  const requestRevision = useRef(0);
  const range = useMemo(() => preset === "custom" ? { from: customFrom, to: customTo } : usageRange(preset), [preset, customFrom, customTo]);
  const invalidRange = !range.from && preset === "custom" || !range.to && preset === "custom" || Boolean(range.from && range.to && range.from > range.to);
  const query = useMemo<UsageStatisticsQuery>(() => ({ ...range, scope, year: heatmapYear, source: source ? source as UsageSource : undefined, provider: provider || undefined, model: model || undefined, project: project || undefined, search: debouncedSearch || undefined, page, pageSize, sort, order }), [range, scope, heatmapYear, source, provider, model, project, debouncedSearch, page, pageSize, sort, order]);
  const currentQuery = useRef(query);
  currentQuery.current = query;

  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => {
    const timer = window.setTimeout(() => { if (search.trim()) countFeature("usage.filter"); setDebouncedSearch(search.trim()); setPage(1); }, 250);
    return () => window.clearTimeout(timer);
  }, [search]);
  useEffect(() => {
    if (preset !== "custom") window.localStorage.setItem("coilcoil.usage.range", preset);
  }, [preset]);
  useEffect(() => {
    if (invalidRange) return;
    let active = true;
    const revision = ++requestRevision.current;
    setLoading(true);
    // Opening the page and changing filters only query the last saved snapshot.
    void window.coilcoil.getUsageStatistics(query).then((result) => {
      if (!active || requestRevision.current !== revision) return;
      setSnapshot(result); setError(undefined);
      if (result.requests.page !== query.page) setPage(result.requests.page);
    }).catch((caught) => {
      if (active) setError(caught instanceof Error ? caught.message : String(caught));
    }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [query, refreshKey, invalidRange]);

  const refresh = () => {
    if (refreshInFlight.current || invalidRange) return;
    refreshInFlight.current = true;
    setRefreshing(true);
    void window.coilcoil.getUsageStatistics({ ...currentQuery.current, refresh: true }).then(() => {
      if (mounted.current) { setError(undefined); setRefreshKey((value) => value + 1); }
    }).catch((caught) => {
      if (mounted.current) setError(caught instanceof Error ? caught.message : String(caught));
    }).finally(() => { refreshInFlight.current = false; if (mounted.current) setRefreshing(false); });
  };
  const setFilter = (setter: (value: string) => void) => (value: string) => { countFeature("usage.filter"); setter(value); setPage(1); };
  const setRange = (value: string) => { countFeature("usage.filter"); setPreset(value); setPage(1); };
  const changeScope = (next: "machine" | "coil") => {
    if (scope === next) return;
    countFeature("usage.filter");
    setScope(next); setSource(""); setProvider(""); setModel(""); setProject(""); setSearch(""); setDebouncedSearch(""); setPage(1); setExpanded(undefined); setSnapshot(undefined); setLoading(true); setError(undefined);
  };
  const summary = snapshot?.summary ?? EMPTY_SUMMARY;
  const indexing = refreshing || Boolean(snapshot?.refreshing);
  const hasSnapshot = snapshot?.hasSnapshot ?? Boolean(snapshot && Date.parse(snapshot.generatedAt) > 0);
  const initialIndexing = !hasSnapshot;
  const filters = snapshot?.filters ?? { sources: [], providers: [], models: [], projects: [] };
  const activeFilters = [source, provider, model, project, search].filter(Boolean).length;
  const pageCount = Math.max(1, Math.ceil((snapshot?.requests.total ?? 0) / pageSize));
  const changeSort = (next: typeof sort) => { if (sort === next) setOrder((value) => value === "desc" ? "asc" : "desc"); else { setSort(next); setOrder("desc"); } setPage(1); };
  const sortHeading = (key: typeof sort) => <button type="button" className="usage-sort-button" onClick={() => changeSort(key)}>{SORT_LABELS[key]}{sort === key ? order === "desc" ? <ArrowDown size={11} /> : <ArrowUp size={11} /> : <ArrowUpDown size={11} />}</button>;

  const addRoot = async () => {
    setAddingRoot(true); setRootError(undefined);
    try {
      const path = await window.coilcoil.pickDirectory({ title: `添加 ${usageSourceLabel(rootSource)} 日志目录` });
      if (path) { await window.coilcoil.addUsageStatisticsRoot(path, rootSource); countFeature("usage.sources"); setRefreshKey((value) => value + 1); }
    } catch (caught) { setRootError(caught instanceof Error ? caught.message : String(caught)); }
    finally { setAddingRoot(false); }
  };
  const removeRoot = async (idOrPath: string) => {
    setRootError(undefined);
    try { await window.coilcoil.removeUsageStatisticsRoot(idOrPath); countFeature("usage.sources"); setRefreshKey((value) => value + 1); }
    catch (caught) { setRootError(caught instanceof Error ? caught.message : String(caught)); }
  };

  return <section className="shell-surface usage-dashboard" aria-label="全局用量统计">
    <div className="usage-dashboard-scroll" aria-busy={loading && !snapshot}>
      <div className="usage-dashboard-content">
        <div className="usage-scope-switch" role="group" aria-label="统计范围"><button type="button" aria-pressed={scope === "machine"} onClick={() => changeScope("machine")}><Monitor size={15} />本机全部用量</button><button type="button" aria-pressed={scope === "coil"} onClick={() => changeScope("coil")}><Sparkles size={15} />Coil 产生的用量</button></div>
        <div className="usage-page-intro"><div><h2>{scope === "machine" ? "本机用量概览" : "Coil 请求用量"}</h2><p>{scope === "machine" ? "汇总本机各客户端的历史请求，包含 Coil 和子代理用量。" : "统计从 Coil 发起的请求，包含 Coil 启动的 Claude Code 会话与子代理。"}</p></div><span className="usage-scope-badge"><Database size={13} />{scope === "machine" ? "本机全部日志" : "Coil 请求记录"}</span></div>

        <div className="usage-filters" aria-label="统计筛选">
          <div className="usage-filter-topline"><div className="usage-range-presets" role="group" aria-label="统计日期范围">{PRESETS.map((item) => <button type="button" key={item.value} aria-pressed={preset === item.value} onClick={() => setRange(item.value)}>{item.label}</button>)}</div><span className="usage-range-caption">{range.from && range.to ? `${range.from} — ${range.to}` : "全部历史记录"}</span></div>
          {preset === "custom" ? <div className="usage-custom-range"><label>开始日期<TextField className="usage-date-field" type="date" aria-label="统计开始日期" value={customFrom} onChange={(event) => { setCustomFrom(event.target.value); setPage(1); }} /></label><span>至</span><label>结束日期<TextField className="usage-date-field" type="date" aria-label="统计结束日期" value={customTo} onChange={(event) => { setCustomTo(event.target.value); setPage(1); }} /></label>{invalidRange ? <span className="usage-inline-error" role="alert">请选择有效的起止日期</span> : null}</div> : null}
          <div className="usage-filter-row"><SlidersHorizontal size={15} className="usage-filter-icon" />
            <Select className="usage-filter-select" ariaLabel="筛选数据来源" value={source} options={[{ value: "", label: "全部来源" }, ...filters.sources.map((value) => ({ value, label: usageSourceLabel(value) }))]} onChange={setFilter(setSource)} />
            <Select className="usage-filter-select" ariaLabel="筛选供应商" value={provider} searchable options={[{ value: "", label: "全部供应商" }, ...filters.providers.map((value) => ({ value, label: value || "未记录供应商" }))]} onChange={setFilter(setProvider)} />
            <Select className="usage-filter-select usage-model-filter" ariaLabel="筛选模型" value={model} searchable options={[{ value: "", label: "全部模型" }, ...filters.models.map((value) => ({ value, label: value || "未记录模型" }))]} onChange={setFilter(setModel)} />
            <Select className="usage-filter-select" ariaLabel="筛选项目" value={project} searchable options={[{ value: "", label: "全部项目" }, ...filters.projects.map((value) => ({ value, label: projectName(value), detail: value }))]} onChange={setFilter(setProject)} />
            {activeFilters ? <button className="usage-reset-button" type="button" onClick={() => { setSource(""); setProvider(""); setModel(""); setProject(""); setSearch(""); setDebouncedSearch(""); setPage(1); }}><X size={12} />重置筛选</button> : null}
            <button className={`usage-button usage-source-toggle${showSources ? " is-active" : ""}`} type="button" aria-expanded={showSources} onClick={() => setShowSources((value) => !value)}><Database size={13} />数据来源{snapshot?.warnings.length ? <span className="usage-warning-count">{snapshot.warnings.length}</span> : null}<ChevronDown size={12} /></button>
          </div>
        </div>

        {error ? <div className="usage-notice usage-error-notice" role="alert"><TriangleAlert size={16} /><div><strong>暂时无法更新统计</strong><p>{error}</p>{snapshot ? <p>继续显示最近一次成功读取的数据。</p> : null}</div><button className="usage-button" type="button" onClick={refresh}>重试</button></div> : null}
        {indexing ? <div className="usage-notice usage-index-notice" role="status"><LoaderCircle className="spin" size={16} /><div><strong>正在刷新用量统计</strong><p>正在读取历史日志，完成后更新图表。刷新期间继续显示上次的统计结果。</p></div></div> : null}
        {!showSources && (snapshot?.warnings.length ?? 0) > 0 ? <div className="usage-notice usage-warning-notice"><TriangleAlert size={15} /><span>部分来源未能完整读取，当前统计可能不完整。</span><button className="usage-text-button" type="button" onClick={() => setShowSources(true)}>查看 {snapshot!.warnings.length} 条提示<ChevronRight size={12} /></button></div> : null}

        {showSources ? <article className="usage-card usage-sources-panel"><div className="usage-card-heading"><div><h2>数据来源管理</h2><p>修改目录后，点击刷新才会读取日志并更新统计。原始会话文件保留。</p></div><button className="usage-icon-button" type="button" aria-label="收起数据来源" onClick={() => setShowSources(false)}><X size={16} /></button></div>
          <div className="usage-sources-add"><Select className="usage-filter-select" ariaLabel="新日志目录来源类型" value={rootSource} options={usageSources.map((value) => ({ value, label: usageSourceLabel(value) }))} onChange={(value) => setRootSource(value as UsageSource)} /><button className="usage-button" type="button" disabled={addingRoot} onClick={() => { void addRoot(); }}>{addingRoot ? <LoaderCircle size={13} className="spin" /> : <FolderOpen size={13} />}添加日志目录</button><span>支持非标准安装路径和备份目录</span></div>
          {rootError ? <p className="usage-inline-error" role="alert">{rootError}</p> : null}
          <div className="usage-source-roots">{snapshot?.roots.map((root) => <div className="usage-source-root" key={`${root.source}:${root.path}`}><span className={`usage-root-state ${root.exists ? "is-ready" : "is-missing"}`}>{root.status === "scanning" ? <LoaderCircle className="spin" size={14} /> : root.exists ? <CheckCircle2 size={14} /> : <Info size={14} />}</span><div><strong>{root.source === "auto" ? "自动识别" : usageSourceLabel(root.source)}{root.custom ? <small>自定义</small> : null}</strong><code title={root.path}>{root.path}</code></div><span className="usage-root-meta">{root.status === "scanning" ? "扫描中" : root.exists ? `${usageInteger(root.files)} 个文件` : "未找到目录"}</span>{root.custom ? <button className="usage-icon-button" type="button" aria-label={`移除扫描目录 ${root.path}`} title="仅移除扫描配置，保留日志" onClick={() => { void removeRoot(root.id ?? root.path); }}><Trash2 size={13} /></button> : null}</div>)}</div>
          {snapshot?.warnings.length ? <div className="usage-source-warnings">{snapshot.warnings.map((warning, index) => <div key={`${warning.path}:${index}`}><TriangleAlert size={13} /><p><strong>{warning.source === "index" ? "统计索引" : usageSourceLabel(warning.source)}</strong> · {warning.message}<code>{warning.path}</code></p></div>)}</div> : null}
        </article> : null}

        {loading && !snapshot ? <div className="usage-loading-state" role="status"><LoaderCircle className="spin" size={22} /><strong>正在加载已保存的统计</strong><span>点击刷新后才会读取日志并更新用量。</span></div> : <>
          <div className="usage-summary-grid">
            <SummaryCard title="总 Token" value={initialIndexing ? "—" : usageCompact(summary.totalTokens)} note="未缓存输入 + 输出 + 缓存读写" icon={Layers3} primary detail={`${usageInteger(summary.totalTokens)} Token`} rawValue={summary.totalTokens} />
            <SummaryCard title="模型请求" value={initialIndexing ? "—" : usageInteger(summary.requests)} note="流式分片去重，包含子代理请求" icon={Activity} />
            <SummaryCard title={summary.unknownCostRequests ? "已知费用（USD）" : "费用（USD）"} value={initialIndexing || summary.unknownCostRequests === summary.requests && summary.requests > 0 ? "—" : usageMoney(summary.costUSD)} note={summary.unknownCostRequests ? `${usageInteger(summary.unknownCostRequests)} 次请求未定价` : `已报告 ${usageMoney(summary.reportedCostUSD)} · 估算 ${usageMoney(summary.estimatedCostUSD)}`} icon={Wallet} detail={`已报告费用 ${usageMoney(summary.reportedCostUSD)}，估算费用 ${usageMoney(summary.estimatedCostUSD)}；未知价格不视为免费。`} />
            <SummaryCard title="缓存命中率" value={initialIndexing || summary.inputTokens + summary.cacheReadTokens + summary.cacheWriteTokens === 0 ? "—" : usagePercent(summary.cacheHitRate)} note={`${usageCompact(summary.cacheReadTokens)} Token 从缓存读取`} icon={Database} />
            <SummaryCard title="平均输出速度" value={summary.averageTokensPerSecond === undefined ? "—" : summary.averageTokensPerSecond.toFixed(1)} unit={summary.averageTokensPerSecond === undefined ? undefined : "tok/s"} note="仅统计记录了有效生成耗时的请求" icon={Gauge} />
            <SummaryCard title="活跃会话" value={initialIndexing ? "—" : usageInteger(summary.sessions)} note="所选范围内产生模型请求的会话" icon={BarChart3} />
          </div>

          {!indexing && summary.requests === 0 && !error ? <div className="usage-empty-banner"><Database size={21} /><div><strong>{!hasSnapshot ? "尚未刷新统计" : activeFilters ? "没有符合筛选条件的记录" : scope === "coil" ? "尚无 Coil 请求用量" : "尚未发现可统计的用量记录"}</strong><p>{!hasSnapshot ? "点击右上角的刷新按钮开始统计。本机全部用量与 Coil 用量均仅手动刷新。" : activeFilters ? "调整时间范围或筛选条件，查看已保存的请求。" : scope === "coil" ? "从 Coil 发起请求后，点击刷新更新用量。" : "点击刷新读取本机各客户端日志，也可以添加自定义目录。"}</p></div><button className="usage-button" type="button" onClick={() => setShowSources(true)}>查看数据来源<ChevronRight size={13} /></button></div> : null}
          <div className="usage-primary-charts"><UsageTrendChart daily={snapshot?.daily ?? []} from={range.from} to={range.to} /><UsageTokenComposition summary={summary} /></div>
          <UsageActivityHeatmap daily={snapshot?.heatmap ?? []} year={heatmapYear} years={snapshot?.availableYears} onYearChange={setHeatmapYear} />
          <div className="usage-breakdowns"><div className="usage-breakdown-section"><div className="usage-view-tabs" role="group" aria-label="模型或供应商分布"><button type="button" aria-pressed={modelBreakdown === "models"} onClick={() => setModelBreakdown("models")}>模型分布</button><button type="button" aria-pressed={modelBreakdown === "providers"} onClick={() => setModelBreakdown("providers")}>供应商分布</button></div><UsageBreakdown title={modelBreakdown === "models" ? "模型用量" : "供应商用量"} groups={snapshot?.[modelBreakdown] ?? []} /></div><div className="usage-breakdown-section"><div className="usage-view-tabs" role="group" aria-label="来源或项目分布"><button type="button" aria-pressed={sourceBreakdown === "sources"} onClick={() => setSourceBreakdown("sources")}>来源分布</button><button type="button" aria-pressed={sourceBreakdown === "projects"} onClick={() => setSourceBreakdown("projects")}>项目分布</button></div><UsageBreakdown title={sourceBreakdown === "sources" ? "来源用量" : "项目用量"} groups={snapshot?.[sourceBreakdown] ?? []} label={sourceBreakdown === "sources" ? usageSourceLabel : projectName} /></div></div>

          <article className="usage-card usage-requests-card"><div className="usage-card-heading"><div><h2>请求明细<span className="usage-count-badge">{usageInteger(snapshot?.requests.total ?? 0)}</span></h2><p>{scope === "machine" ? "本机各来源的独立模型请求" : "从 Coil 发起的独立模型请求"}，包含子代理</p></div><div className="usage-table-search"><Search size={14} /><TextField className="usage-search-input" look="plain" type="search" aria-label="搜索用量请求" placeholder="搜索模型、供应商、项目或会话" value={search} onChange={(event) => setSearch(event.target.value)} /></div></div>
            <div className="usage-table-scroll"><table className="usage-request-table"><thead><tr><th className="usage-expand-column" /><th aria-sort={sort === "timestamp" ? order === "asc" ? "ascending" : "descending" : "none"}>{sortHeading("timestamp")}</th><th>来源 / 模型</th><th>供应商 / 项目</th><th className="usage-table-number" aria-sort={sort === "tokens" ? order === "asc" ? "ascending" : "descending" : "none"}>{sortHeading("tokens")}</th><th className="usage-table-number" aria-sort={sort === "cost" ? order === "asc" ? "ascending" : "descending" : "none"}>{sortHeading("cost")}</th><th className="usage-table-number" aria-sort={sort === "speed" ? order === "asc" ? "ascending" : "descending" : "none"}>{sortHeading("speed")}</th></tr></thead><tbody>
              {snapshot?.requests.items.map((request) => <RequestRow key={request.id} request={request} expanded={expanded === request.id} onToggle={() => setExpanded((value) => value === request.id ? undefined : request.id)} />)}
              {!snapshot?.requests.items.length ? <tr><td colSpan={7}><div className="usage-table-empty">{indexing ? <><LoaderCircle size={18} className="spin" /><span>正在读取历史请求…</span></> : <><Search size={18} /><span>暂无符合条件的请求</span></>}</div></td></tr> : null}
            </tbody></table></div>
            <div className="usage-table-footer"><span>{snapshot?.requests.total ? `共 ${usageInteger(snapshot.requests.total)} 条 · 第 ${usageInteger((page - 1) * pageSize + 1)}–${usageInteger(Math.min(page * pageSize, snapshot.requests.total))} 条` : "0 条记录"}</span><div><Select className="usage-mini-select" ariaLabel="每页请求数量" value={String(pageSize)} options={[20, 50, 100].map((value) => ({ value: String(value), label: `${value} 条 / 页` }))} onChange={(value) => { setPageSize(Number(value)); setPage(1); }} /><button className="usage-icon-button" type="button" aria-label="上一页请求" disabled={page <= 1 || loading} onClick={() => setPage((value) => Math.max(1, value - 1))}><ChevronLeft size={16} /></button><span className="usage-page-number">{page} / {pageCount}</span><button className="usage-icon-button" type="button" aria-label="下一页请求" disabled={page >= pageCount || loading} onClick={() => setPage((value) => value + 1)}><ChevronRight size={16} /></button></div></div>
          </article>
          <footer className="usage-data-note"><Info size={13} /><p>{scope === "coil" ? "Coil 历史对话可回填，新请求独立记账，删除对话后仍保留用量。Claude Code 仅统计由 Coil 实际承载的时段；旧版未记录时段的请求不推断归属，外部 Claude 历史不混入。" : "数据来自本机历史日志，按请求 ID 去重。"} Token 包含缓存读写；费用分为日志报告与按模型价格估算，未定价请求显示“未知”。没有可靠生成耗时的请求不参与速度统计。</p></footer>
        </>}
      </div>
    </div>
    <header className="usage-dashboard-header window-drag-bar"><WindowDragBar /><div className="usage-header-title">{onBack ? <button className="usage-icon-button usage-back-button" type="button" aria-label="返回工作区" onClick={onBack}><ArrowLeft size={17} /></button> : null}<BarChart3 size={19} strokeWidth={1.7} /><h1>用量统计</h1></div><div className="usage-header-actions"><span className="usage-update-time">{indexing ? "正在刷新" : hasSnapshot ? `上次刷新 ${timeLabel(snapshot!.lastRefreshedAt ?? snapshot!.generatedAt)}` : "尚未刷新"}</span><button className="usage-button usage-refresh-button" type="button" onClick={refresh} disabled={loading || indexing || invalidRange}><RefreshCw size={13} className={loading || indexing ? "spin" : ""} />刷新</button></div></header>
  </section>;
}

function RequestRow({ request, expanded, onToggle }: { request: UsageRequest; expanded: boolean; onToggle(): void }): React.JSX.Element {
  const timestamp = new Date(request.timestamp);
  return <><tr className={expanded ? "is-expanded" : undefined}>
    <td className="usage-expand-column"><button className="usage-icon-button" type="button" aria-label={`${expanded ? "收起" : "查看"}请求详情 ${request.messageId}`} aria-expanded={expanded} onClick={onToggle}><ChevronRight size={13} className={expanded ? "usage-chevron-open" : ""} /></button></td>
    <td className="usage-time-cell"><span>{timestamp.toLocaleDateString("zh-CN", { year: "numeric", month: "2-digit", day: "2-digit" })}</span><small>{timestamp.toLocaleTimeString("zh-CN", { hour12: false })}</small></td>
    <td><div className="usage-request-source"><span className={`usage-source-dot usage-source-${request.source}`} />{usageSourceLabel(request.source)}{request.origin === "coil" ? <span className="usage-subagent-badge">经 Coil</span> : null}{request.subagent ? <span className="usage-subagent-badge">子代理</span> : null}</div><span className="usage-request-model" title={request.model}>{request.model || "未记录模型"}</span></td>
    <td><span className="usage-cell-primary" title={request.provider}>{request.provider || "未记录供应商"}</span><span className="usage-cell-secondary" title={request.project}>{projectName(request.project)}</span></td>
    <td className="usage-table-number"><strong className="usage-token-cell" title={`未缓存输入 ${usageInteger(request.inputTokens)} · 输出 ${usageInteger(request.outputTokens)} · 缓存读取 ${usageInteger(request.cacheReadTokens)} · 缓存写入 ${usageInteger(request.cacheWriteTokens)}`}>{usageInteger(request.totalTokens)}</strong><small className="usage-cell-secondary">入 {usageCompact(request.inputTokens)} / 出 {usageCompact(request.outputTokens)}</small></td>
    <td className="usage-table-number"><span className={request.costKind === "unknown" ? "usage-cell-muted" : "usage-cell-primary"}>{request.costKind === "unknown" ? "未知" : usageMoney(request.costUSD)}</span><small className="usage-cell-secondary">{request.costKind === "reported" ? "日志报告" : request.costKind === "estimated" ? "估算" : "未定价"}</small></td>
    <td className="usage-table-number"><span className="usage-cell-primary">{request.tokensPerSecond === undefined ? "—" : request.tokensPerSecond.toFixed(1)}</span><small className="usage-cell-secondary">{request.tokensPerSecond === undefined ? "耗时未记录" : "tok/s"}</small></td>
  </tr>{expanded ? <tr className="usage-detail-row"><td colSpan={7}><RequestDetail request={request} /></td></tr> : null}</>;
}
