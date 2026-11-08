import { useMemo, useState } from "react";
import type { UsageDailyStats, UsageGroupStats, UsageSummary } from "../../../../shared/usage-statistics";
import { Select } from "../../ui/Select";
import { addCalendarDays, buildUsageChartPoints, localDateKey, shortDate, usageCompact, usageInteger, usageMoney, usagePercent } from "./usageFormat";

export const TOKEN_PARTS = [
  { key: "inputTokens", label: "未缓存输入", color: "var(--usage-input)" },
  { key: "outputTokens", label: "输出", color: "var(--usage-output)" },
  { key: "cacheReadTokens", label: "缓存读取", color: "var(--usage-read)" },
  { key: "cacheWriteTokens", label: "缓存写入", color: "var(--usage-write)" },
] as const;

export function UsageTrendChart({ daily, from, to }: { daily: UsageDailyStats[]; from?: string; to?: string }): React.JSX.Element {
  const [metric, setMetric] = useState<"tokens" | "requests" | "cost">("tokens");
  const [hover, setHover] = useState<number>();
  const { points, bucketDays } = useMemo(() => buildUsageChartPoints(daily, from, to), [daily, from, to]);
  const width = 860, height = 250, left = 60, right = 18, top = 16, bottom = 35;
  const innerWidth = width - left - right, innerHeight = height - top - bottom;
  const rawMax = Math.max(0, ...points.map((point) => metric === "tokens" ? point.totalTokens : metric === "requests" ? point.requests : point.costUSD));
  const max = metric === "requests" ? Math.max(4, Math.ceil(rawMax / 4) * 4) : rawMax > 0 ? rawMax * 1.12 : 1;
  const column = innerWidth / Math.max(1, points.length), barWidth = Math.min(38, column * .72);
  const selected = hover === undefined ? undefined : points[hover];
  const labelEvery = Math.max(1, Math.ceil(points.length / 7));
  return <article className="usage-card usage-trend-card">
    <div className="usage-card-heading"><div><h2>用量趋势</h2><p>{bucketDays === 1 ? "每日" : `每 ${bucketDays} 天汇总`} · {metric === "tokens" ? "Token 分类堆叠" : metric === "requests" ? "模型请求数" : "已知费用（USD）"}</p></div>
      <div className="usage-segment" role="group" aria-label="趋势指标">
        <button type="button" aria-pressed={metric === "tokens"} onClick={() => { setMetric("tokens"); setHover(undefined); }}>Token</button>
        <button type="button" aria-pressed={metric === "requests"} onClick={() => { setMetric("requests"); setHover(undefined); }}>请求</button>
        <button type="button" aria-pressed={metric === "cost"} onClick={() => { setMetric("cost"); setHover(undefined); }}>费用</button>
      </div>
    </div>
    <div className="usage-trend-plot" onMouseLeave={() => setHover(undefined)}>
      <svg className="usage-trend-svg" viewBox={`0 0 ${width} ${height}`} role="img" aria-label={metric === "tokens" ? "每日 Token 分类趋势图" : metric === "requests" ? "每日请求趋势图" : "每日费用趋势图"}>
        {[0, 1, 2, 3, 4].map((tick) => {
          const value = max * tick / 4, y = top + innerHeight * (1 - tick / 4);
          return <g key={tick}><line x1={left} y1={y} x2={width - right} y2={y} className="usage-chart-grid" /><text x={left - 10} y={y + 4} textAnchor="end" className="usage-chart-label">{metric === "tokens" ? usageCompact(value) : metric === "requests" ? usageInteger(value) : usageMoney(value)}</text></g>;
        })}
        {points.map((point, index) => {
          const x = left + column * (index + .5);
          let accumulated = 0;
          return <g key={point.date}>
            {metric === "tokens" ? TOKEN_PARTS.map((part) => {
              const value = point[part.key], barHeight = value / max * innerHeight;
              const y = top + innerHeight - accumulated - barHeight;
              accumulated += barHeight;
              return <rect key={part.key} x={x - barWidth / 2} y={y} width={barWidth} height={barHeight} fill={part.color} opacity={hover === undefined || hover === index ? 1 : .5} />;
            }) : <rect x={x - barWidth / 2} y={top + innerHeight - (metric === "requests" ? point.requests : point.costUSD) / max * innerHeight} width={barWidth} height={(metric === "requests" ? point.requests : point.costUSD) / max * innerHeight} rx={2} fill="var(--usage-output)" opacity={hover === undefined || hover === index ? 1 : .5} />}
            {(index % labelEvery === 0 || index === points.length - 1) && <text x={x} y={height - 10} textAnchor="middle" className="usage-chart-label">{shortDate(point.date)}</text>}
            <rect x={x - column / 2} y={top} width={column} height={innerHeight} fill="transparent" tabIndex={0} role="button" aria-label={`${point.date}${point.endDate === point.date ? "" : `至${point.endDate}`}，${usageInteger(point.totalTokens)} Token，${usageMoney(point.costUSD)}，${point.requests} 次请求`} onMouseEnter={() => setHover(index)} onFocus={() => setHover(index)} onBlur={() => setHover(undefined)} />
          </g>;
        })}
      </svg>
      {rawMax === 0 ? <div className="usage-chart-empty">所选范围暂无{metric === "tokens" ? "用量" : metric === "requests" ? "请求" : "已知费用"}记录</div> : null}
      {selected && <div className="usage-chart-tooltip" style={{ left: `${Math.max(10, Math.min(78, (left + column * (hover! + .5)) / width * 100))}%` }} role="status">
        <strong>{selected.date}{selected.date === selected.endDate ? "" : ` — ${selected.endDate}`}</strong>
        <span>{usageInteger(selected.requests)} 次请求</span>
        {metric === "tokens" ? TOKEN_PARTS.map((part) => <span key={part.key}><i style={{ background: part.color }} />{part.label}<b>{usageInteger(selected[part.key])}</b></span>) : metric === "cost" ? <><span>已知费用（USD）<b>{selected.requests > 0 && selected.unknownCostRequests === selected.requests ? "未知" : usageMoney(selected.costUSD)}</b></span>{selected.unknownCostRequests > 0 ? <span>{usageInteger(selected.unknownCostRequests)} 次请求未定价</span> : null}</> : <span>Token 总量<b>{usageInteger(selected.totalTokens)}</b></span>}
      </div>}
    </div>
    <div className="usage-chart-legend">{metric === "tokens" ? TOKEN_PARTS.map((part) => <span key={part.key}><i style={{ background: part.color }} />{part.label}</span>) : <span><i style={{ background: "var(--usage-output)" }} />{metric === "cost" ? "已知费用 · 未定价请求不计入" : "独立模型请求 · 流式分片去重"}</span>}</div>
  </article>;
}

export function UsageTokenComposition({ summary }: { summary: UsageSummary }): React.JSX.Element {
  let offset = 0;
  return <article className="usage-card usage-composition-card">
    <div className="usage-card-heading"><div><h2>Token 构成</h2><p>含缓存的实际 Token 总量</p></div></div>
    <div className="usage-donut-layout">
      <svg viewBox="0 0 180 180" className="usage-donut" role="img" aria-label="Token 分类占比环形图">
        <circle cx={90} cy={90} r={67} fill="none" stroke="var(--usage-track)" strokeWidth={17} />
        {TOKEN_PARTS.map((part) => {
          const percent = summary.totalTokens ? summary[part.key] / summary.totalTokens * 100 : 0;
          const start = offset; offset += percent;
          return <circle key={part.key} cx={90} cy={90} r={67} pathLength={100} fill="none" stroke={part.color} strokeWidth={17} strokeDasharray={`${percent} ${100 - percent}`} strokeDashoffset={-start} transform="rotate(-90 90 90)"><title>{`${part.label}：${usageInteger(summary[part.key])}（${usagePercent(percent / 100)}）`}</title></circle>;
        })}
        <text x={90} y={88} textAnchor="middle" className="usage-donut-total">{usageCompact(summary.totalTokens)}</text><text x={90} y={109} textAnchor="middle" className="usage-chart-label">Token</text>
      </svg>
      <dl className="usage-donut-legend">{TOKEN_PARTS.map((part) => <div key={part.key}><dt><i style={{ background: part.color }} />{part.label}</dt><dd>{usageCompact(summary[part.key])}<small>{usagePercent(summary.totalTokens ? summary[part.key] / summary.totalTokens : 0)}</small></dd></div>)}</dl>
    </div>
    <div className="usage-cache-caption"><span>输入缓存占比</span><strong>{summary.inputTokens + summary.cacheReadTokens + summary.cacheWriteTokens ? usagePercent(summary.cacheHitRate) : "—"}</strong><p>缓存读取 ÷（未缓存输入 + 缓存读取 + 缓存写入）</p></div>
  </article>;
}

export function UsageBreakdown({ title, groups, label = (value) => value, empty }: { title: string; groups: UsageGroupStats[]; label?(name: string): string; empty?: string }): React.JSX.Element {
  const [metric, setMetric] = useState<"tokens" | "requests" | "cost">("tokens");
  const value = (group: UsageGroupStats) => metric === "tokens" ? group.totalTokens : metric === "requests" ? group.requests : group.costUSD;
  const sorted = [...groups].sort((a, b) => value(b) - value(a));
  const rows = sorted.slice(0, 7);
  const max = Math.max(1, ...rows.map(value));
  const total = groups.reduce((sum, row) => sum + value(row), 0);
  return <article className="usage-card usage-breakdown-card"><div className="usage-card-heading"><div><h2>{title}</h2><p>{groups.length} 项 · 按{metric === "tokens" ? "Token" : metric === "requests" ? "请求" : "费用"}排序</p></div><Select className="usage-mini-select" ariaLabel={`${title}指标`} value={metric} options={[{ value: "tokens", label: "Token" }, { value: "requests", label: "请求" }, { value: "cost", label: "费用" }]} onChange={(next) => setMetric(next as typeof metric)} /></div>
    <div className="usage-breakdown-list">{rows.length ? rows.map((row, index) => <div className="usage-breakdown-row" key={row.name}>
      <div className="usage-breakdown-label"><span title={row.name}><small>{String(index + 1).padStart(2, "0")}</small>{label(row.name) || "未记录"}</span><strong>{metric === "cost" ? row.requests > 0 && row.unknownCostRequests === row.requests ? "未知" : usageMoney(value(row)) : usageCompact(value(row))}<small>{total ? usagePercent(value(row) / total) : "0%"}</small></strong></div>
      <div className="usage-breakdown-track"><span style={{ width: `${value(row) / max * 100}%` }} /></div>
    </div>) : <div className="usage-small-empty">{empty ?? "所选范围暂无记录"}</div>}</div>
    {groups.length > 7 ? <p className="usage-card-footnote">显示前 7 项，其余 {groups.length - 7} 项可通过顶部筛选查看。</p> : null}
  </article>;
}

export function UsageActivityHeatmap({ daily, year, years, onYearChange }: { daily: UsageDailyStats[]; year: number; years?: number[]; onYearChange(year: number): void }): React.JSX.Element {
  const currentYear = new Date().getFullYear();
  const availableYears = useMemo(() => [...new Set([currentYear, year, ...(years ?? []), ...daily.map((day) => Number(day.date.slice(0, 4)))])].sort((a, b) => b - a), [currentYear, year, years, daily]);
  const [hover, setHover] = useState<string>();
  const data = useMemo(() => new Map(daily.map((day) => [day.date, day])), [daily]);
  const first = new Date(year, 0, 1, 12), end = new Date(year, 11, 31, 12);
  const calendarStart = addCalendarDays(first, -((first.getDay() + 6) % 7));
  const days = Math.round((Date.UTC(year, 11, 31) - Date.UTC(year, 0, 1)) / 86_400_000) + 1;
  const weeks = Math.ceil((days + (first.getDay() + 6) % 7) / 7);
  const values = daily.filter((day) => day.date.startsWith(String(year)) && day.totalTokens > 0).map((day) => day.totalTokens).sort((a, b) => a - b);
  const thresholds = [.25, .5, .75].map((quantile) => values[Math.min(values.length - 1, Math.floor(values.length * quantile))] ?? Infinity);
  const active = daily.filter((day) => day.date.startsWith(String(year)) && day.requests > 0);
  const total = active.reduce((sum, day) => sum + day.totalTokens, 0);
  const hovered = hover ? data.get(hover) : undefined;
  const cellSize = 12, gap = 4, left = 28, top = 28;
  const monthLabels: { week: number; month: number }[] = [];
  let lastMonth = -1;
  for (let week = 0; week < weeks; week++) {
    const date = addCalendarDays(calendarStart, week * 7 + 3);
    if (date.getFullYear() === year && date.getMonth() !== lastMonth) { monthLabels.push({ week, month: date.getMonth() + 1 }); lastMonth = date.getMonth(); }
  }
  return <article className="usage-card usage-heatmap-card"><div className="usage-card-heading"><div><h2>年度活跃度</h2><p>{year} 年 · {active.length} 个活跃日 · {usageCompact(total)} Token <span className="usage-subtle-divider">/</span> 完整年度，不受日期范围限制</p></div><Select className="usage-mini-select" ariaLabel="热力图年份" value={String(year)} options={availableYears.map((value) => ({ value: String(value), label: `${value} 年` }))} onChange={(value) => { onYearChange(Number(value)); setHover(undefined); }} /></div>
    <div className="usage-heatmap-scroll" onMouseLeave={() => setHover(undefined)}><svg className="usage-heatmap-svg" viewBox={`0 0 ${left + weeks * (cellSize + gap)} ${top + 7 * (cellSize + gap)}`} role="img" aria-label={`${year}年每日Token活跃度热力图`}>
      {monthLabels.map(({ week, month }) => <text key={month} x={left + week * (cellSize + gap)} y={13} className="usage-chart-label">{month}月</text>)}
      {[0, 2, 4].map((day) => <text key={day} x={0} y={top + day * (cellSize + gap) + 10} className="usage-chart-label">{["一", "二", "三", "四", "五"][day]}</text>)}
      {Array.from({ length: weeks * 7 }, (_, index) => {
        const date = addCalendarDays(calendarStart, index), key = localDateKey(date);
        if (date < first || date > end) return null;
        const stat = data.get(key), tokens = stat?.totalTokens ?? 0;
        const level = tokens <= 0 ? 0 : tokens <= thresholds[0]! ? 1 : tokens <= thresholds[1]! ? 2 : tokens <= thresholds[2]! ? 3 : 4;
        const future = key > localDateKey(new Date());
        return <rect key={key} x={left + Math.floor(index / 7) * (cellSize + gap)} y={top + index % 7 * (cellSize + gap)} width={cellSize} height={cellSize} rx={2.5} className={`usage-heat-cell usage-heat-${level}${future ? " usage-heat-future" : ""}`} tabIndex={future ? undefined : 0} onMouseEnter={() => setHover(key)} onFocus={() => setHover(key)} onBlur={() => setHover(undefined)} aria-label={`${key}，${usageInteger(tokens)} Token，${stat?.requests ?? 0}次请求`}><title>{`${key} · ${usageInteger(tokens)} Token · ${stat?.requests ?? 0} 次请求`}</title></rect>;
      })}
    </svg></div>
    <div className="usage-heatmap-footer"><span role="status">{hover ? <>{hover} <b>{usageInteger(hovered?.totalTokens ?? 0)}</b> Token · {hovered?.requests ?? 0} 次请求 · {hovered && hovered.requests > 0 && hovered.unknownCostRequests === hovered.requests ? "费用未知" : usageMoney(hovered?.costUSD ?? 0)}</> : "悬停或聚焦日期，查看当天用量"}</span><div className="usage-heat-legend"><span>少</span>{[0, 1, 2, 3, 4].map((level) => <i key={level} className={`usage-heat-cell usage-heat-${level}`} />)}<span>多</span></div></div>
  </article>;
}
