import {
  ArrowUp,
  Brain,
  Cable,
  ChevronDown,
  ChevronUp,
  Clock,
  LoaderCircle,
  Sparkles,
  Square,
  Terminal,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { BackgroundMonitor, ChatMessage, GoalState, SubagentActivity } from "@coilcoil/runtime-protocol";
import type { SlashMenuItem } from "../composer/useSlashSkills";
import { SubagentCard } from "../subagents/SubagentActivity";
import { MonitorList } from "./MonitorList";
import { goalStatusLine, goalToggleLabel } from "./goalPresentation";

type PermanentTab = "goal" | "queue" | "monitors" | "subagents";
type ActivityTab = PermanentTab | "commands";

function commandIcon(item: SlashMenuItem): React.JSX.Element {
  if (item.kind === "skill") return <Sparkles size={14} />;
  if (item.kind === "mcp") return <Cable size={14} />;
  if (item.kind === "command") return <Brain size={14} />;
  return <Terminal size={14} />;
}

export function ActivityPanel({
  goal,
  subagents,
  queued,
  monitors,
  commands,
  commandIndex = 0,
  onSelectCommand,
  onOpenSubagent,
  onCancelQueued,
  onPromoteQueued,
  onStopMonitor,
  onStopGoal,
  onStopSubagent,
  onResumeSubagent,
}: {
  goal?: GoalState;
  subagents: SubagentActivity[];
  /** Accepted but not yet sent, oldest first. */
  queued?: ChatMessage[];
  /** Background monitors still watching, oldest first. */
  monitors?: BackgroundMonitor[];
  commands?: SlashMenuItem[];
  commandIndex?: number;
  onSelectCommand?: (item: SlashMenuItem) => void;
  onOpenSubagent: (activity: SubagentActivity) => void;
  onCancelQueued?: (id: string) => void;
  /** Interject a queued message into the turn that is already running. */
  onPromoteQueued?: (id: string) => void;
  onStopMonitor?: (monitor: BackgroundMonitor) => Promise<void> | void;
  onStopGoal?: () => void;
  onStopSubagent?: (activity: SubagentActivity) => void;
  onResumeSubagent?: (activity: SubagentActivity) => void;
}): React.JSX.Element | null {
  const commandsActive = commands !== undefined;
  const commandItems = commands ?? [];
  const queuedItems = useMemo(() => queued ?? [], [queued]);
  const monitorCount = monitors?.length ?? 0;
  const goalLive = goal !== undefined;
  const permanentTabs = useMemo<PermanentTab[]>(() => [
    ...(goalLive ? ["goal" as const] : []),
    ...(queuedItems.length ? ["queue" as const] : []),
    ...(monitorCount ? ["monitors" as const] : []),
    ...(subagents.length ? ["subagents" as const] : []),
  ], [goalLive, monitorCount, queuedItems.length, subagents.length]);
  const availableTabs = useMemo<ActivityTab[]>(() => [
    ...permanentTabs,
    ...(commandsActive ? ["commands" as const] : []),
  ], [permanentTabs, commandsActive]);

  const [tab, setTab] = useState<ActivityTab>(availableTabs[0] ?? "subagents");
  const [expanded, setExpanded] = useState(true);
  const previousPermanentTab = useRef<PermanentTab>(permanentTabs[0] ?? "subagents");
  const activeCommandRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (tab !== "commands") previousPermanentTab.current = tab;
  }, [tab]);

  // A goal loop governs everything the agent does next, so starting one opens
  // its tab the way the banner used to announce itself.
  const hadGoal = useRef(goalLive);
  useEffect(() => {
    if (goalLive && !hadGoal.current && !commandsActive) {
      setTab("goal");
      setExpanded(true);
    }
    hadGoal.current = goalLive;
  }, [commandsActive, goalLive]);

  // A message the user just queued is the thing they want to act on, so the
  // panel surfaces it rather than waiting to be opened.
  const hadQueued = useRef(queuedItems.length > 0);
  useEffect(() => {
    const hasQueued = queuedItems.length > 0;
    if (hasQueued && !hadQueued.current && !commandsActive) {
      setTab("queue");
      setExpanded(true);
    }
    hadQueued.current = hasQueued;
  }, [commandsActive, queuedItems.length]);

  useEffect(() => {
    if (commandsActive) {
      setTab("commands");
      setExpanded(true);
      return;
    }
    setTab((current) => {
      if (current !== "commands") return current;
      const fallback = permanentTabs.includes(previousPermanentTab.current)
        ? previousPermanentTab.current
        : permanentTabs[0];
      return fallback ?? "subagents";
    });
  }, [permanentTabs, commandsActive]);

  useEffect(() => {
    if (!availableTabs.includes(tab)) setTab(availableTabs[0] ?? "subagents");
  }, [availableTabs, tab]);

  useEffect(() => {
    if (!commandsActive || tab !== "commands") return;
    const item = activeCommandRef.current;
    const scroller = item?.closest("ol");
    if (!item || !(scroller instanceof HTMLElement)) return;
    // Composer tucks over the activity panel; leave room so the active row is fully visible.
    const overlap = Number.parseFloat(getComputedStyle(scroller).scrollPaddingBottom) || 20;
    const itemRect = item.getBoundingClientRect();
    const scrollerRect = scroller.getBoundingClientRect();
    const visibleBottom = scrollerRect.bottom - overlap;
    if (itemRect.bottom > visibleBottom) {
      scroller.scrollTop += itemRect.bottom - visibleBottom;
      return;
    }
    if (itemRect.top < scrollerRect.top) {
      scroller.scrollTop -= scrollerRect.top - itemRect.top;
    }
  }, [commandIndex, commandsActive, commandItems.length, tab]);

  if (!availableTabs.length) return null;

  const runningAgents = subagents.filter((item) => item.status === "pending" || item.status === "running").length;
  const failedAgents = subagents.filter((item) => item.status === "failed").length;
  const stoppedAgents = subagents.filter((item) => item.status === "stopped").length;
  const showTabs = availableTabs.length > 1;
  const title = tab === "commands" ? "命令" : tab === "goal" ? "目标" : tab === "queue" ? "队列" : tab === "monitors" ? "监控" : "代理";
  const waitingCount = queuedItems.filter((item) => item.status === "queued").length;
  const toggleExpanded = (): void => setExpanded((value) => !value);
  const toggleLabel = tab === "commands"
    ? `${commandItems.length}`
    : tab === "goal" && goal
      ? goalToggleLabel(goal)
      : tab === "queue"
        ? (waitingCount ? `${waitingCount} 条待发` : "正在发送")
        : tab === "monitors"
          ? `${monitorCount} 项监控中`
        : runningAgents
          ? `${runningAgents} 个运行中`
          : failedAgents
            ? `${failedAgents} 个失败`
            : stoppedAgents
              ? "已结束"
              : "全部完成";

  return (
    <section className={`composer-activity ${expanded ? "expanded" : "collapsed"}`} aria-label="Agent 活动">
      <div
        className="composer-activity-header"
        role="button"
        tabIndex={0}
        aria-label={expanded ? "收起活动" : "展开活动"}
        aria-expanded={expanded}
        onClick={(event) => {
          if ((event.target as HTMLElement).closest("button")) return;
          toggleExpanded();
        }}
        onKeyDown={(event) => {
          if (event.target !== event.currentTarget) return;
          if (event.key !== "Enter" && event.key !== " ") return;
          event.preventDefault();
          toggleExpanded();
        }}
      >
        {showTabs ? (
          <div className="composer-activity-tabs" role="tablist" aria-label="活动类型">
            {permanentTabs.includes("goal") ? (
              <button className={tab === "goal" ? "active" : ""} type="button" role="tab" aria-selected={tab === "goal"} onClick={() => { setTab("goal"); setExpanded(true); }}>目标</button>
            ) : null}
            {permanentTabs.includes("queue") ? (
              <button className={tab === "queue" ? "active" : ""} type="button" role="tab" aria-selected={tab === "queue"} onClick={() => { setTab("queue"); setExpanded(true); }}>队列 <small>{queuedItems.length}</small></button>
            ) : null}
            {permanentTabs.includes("monitors") ? (
              <button className={tab === "monitors" ? "active" : ""} type="button" role="tab" aria-selected={tab === "monitors"} onClick={() => { setTab("monitors"); setExpanded(true); }}>监控 <small>{monitorCount}</small></button>
            ) : null}
            {permanentTabs.includes("subagents") ? (
              <button className={tab === "subagents" ? "active" : ""} type="button" role="tab" aria-selected={tab === "subagents"} onClick={() => { setTab("subagents"); setExpanded(true); }}>代理</button>
            ) : null}
            {commandsActive ? (
              <button className={tab === "commands" ? "active" : ""} type="button" role="tab" aria-selected={tab === "commands"} onClick={() => { setTab("commands"); setExpanded(true); }}>命令 <small>{commandItems.length}</small></button>
            ) : null}
          </div>
        ) : <strong>{title}</strong>}
        <button className="composer-activity-toggle" type="button" aria-label={expanded ? "收起活动" : "展开活动"} aria-expanded={expanded} onClick={toggleExpanded}>
          <small>{toggleLabel}</small>
          {expanded ? <ChevronDown size={14} /> : <ChevronUp size={14} />}
        </button>
      </div>
      <div className="composer-activity-body">
        {tab === "commands" && commandsActive ? (
          commandItems.length ? (
            <ol className="composer-command-list" role="listbox" aria-label="斜杠命令">
              {commandItems.map((item, index) => (
                <li key={item.id}>
                  <button
                    ref={index === commandIndex ? activeCommandRef : undefined}
                    type="button"
                    role="option"
                    aria-selected={index === commandIndex}
                    className={index === commandIndex ? "active" : ""}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => onSelectCommand?.(item)}
                  >
                    <span className="composer-command-icon">{commandIcon(item)}</span>
                    <span className="composer-command-copy">
                      <strong>{item.title}</strong>
                      <small>{item.description}</small>
                    </span>
                  </button>
                </li>
              ))}
            </ol>
          ) : (
            <div className="composer-command-empty">没有匹配的命令。</div>
          )
        ) : tab === "goal" && goal ? (
          <div className="composer-goal">
            <p className="composer-goal-text">{goal.goal}</p>
            <div className="composer-goal-meta">
              <small>{goalStatusLine(goal)}</small>
              {goal.status === "running" && onStopGoal ? (
                <button className="composer-goal-stop" type="button" onClick={onStopGoal}>
                  <Square size={11} fill="currentColor" />
                  <span>停止</span>
                </button>
              ) : null}
            </div>
          </div>
        ) : tab === "queue" ? (
          <ol className="composer-queue-list" aria-label="排队中的消息">
            {queuedItems.map((item, index) => {
              const deliveryLabel = item.status === "sending" ? "正在发送" : item.status === "running" ? "正在介入当前轮次" : undefined;
              return (
              <li key={item.id}>
                <span className="composer-queue-index" aria-hidden="true">{index + 1}</span>
                <span className="composer-queue-text" title={item.text}>{item.text}</span>
                {item.images?.length ? <span className="composer-queue-badge">{item.images.length} 图</span> : null}
                {onPromoteQueued ? (
                  <button
                    type="button"
                    aria-label={deliveryLabel ? `第 ${index + 1} 条排队消息${deliveryLabel}` : `让第 ${index + 1} 条排队消息介入当前轮次`}
                    title={deliveryLabel ?? "介入当前轮次"}
                    disabled={Boolean(deliveryLabel)}
                    onClick={() => onPromoteQueued(item.id)}
                  >
                    {deliveryLabel ? <LoaderCircle className="spin" size={12} /> : <ArrowUp size={12} />}
                  </button>
                ) : null}
                {onCancelQueued ? (
                  <button
                    type="button"
                    aria-label={`撤回第 ${index + 1} 条排队消息`}
                    title={deliveryLabel ? "正在发送，无法撤回" : "撤回"}
                    disabled={Boolean(deliveryLabel)}
                    onClick={() => onCancelQueued(item.id)}
                  >
                    <X size={12} />
                  </button>
                ) : null}
              </li>
              );
            })}
            <li className="composer-queue-hint"><Clock size={10} />当前回复结束后按顺序发送；↑ 立即介入这一轮</li>
          </ol>
        ) : tab === "monitors" ? (
          <MonitorList monitors={monitors ?? []} onStop={onStopMonitor} />
        ) : (
          <ol className="composer-subagent-list">
            {subagents.map((activity) => (
              <li key={activity.id}>
                <SubagentCard
                  activity={activity}
                  variant="panel"
                  onOpen={onOpenSubagent}
                  onStop={onStopSubagent}
                  onResume={onResumeSubagent}
                />
              </li>
            ))}
          </ol>
        )}
      </div>
    </section>
  );
}
