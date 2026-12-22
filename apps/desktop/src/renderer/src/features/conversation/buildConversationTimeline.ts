import type { ChatMessage, PlanApprovalState, RuntimeInspectionSnapshot, SubagentActivity, ToolRun } from "@coilcoil/runtime-protocol";
import { buildCompactionMarks } from "./compactionMarks";
import type { ConversationTimelineItem, TimelineItem } from "./ConversationTimeline";

/**
 * 此刻有没有一次压缩正在跑。
 *
 * 压缩那条横线自带转圈，并且写清了在干什么；底下那个「正在思考」的常规转圈同时在转的
 * 话，是同一件事说两遍——而且后一遍还不准，因为模型此刻没在答题，它在被摘要。
 */
export function hasRunningCompaction(items: readonly ConversationTimelineItem[]): boolean {
  return items.some((item) => item.kind === "compaction" && item.marks.some((mark) => mark.status === "running"));
}

export function buildConversationTimeline(
  messages: ChatMessage[],
  tools: ToolRun[],
  subagents: SubagentActivity[] = [],
  planApproval?: PlanApprovalState,
  // Compaction marks are derived here rather than passed in: they come entirely
  // from the inspection snapshot the caller already holds, and deriving them
  // beside the timeline keeps the two orderings from drifting apart.
  inspection?: Pick<RuntimeInspectionSnapshot, "summaryEvents" | "contextClearings">,
): ConversationTimelineItem[] {
  // 工具调用和消息共用一套序号，所以横线也必须同时对着这两样放。只对着消息放，
  // 一次还在跑的压缩就会把它之前跑完的命令甩到线下面去。
  const compactionMarks = buildCompactionMarks(messages, inspection?.summaryEvents, inspection?.contextClearings, tools);
  const subagentsByParent = new Map<string, SubagentActivity[]>();
  for (const activity of subagents) {
    const parent = activity.parentToolId ?? activity.runId;
    const group = subagentsByParent.get(parent) ?? [];
    group.push(activity);
    subagentsByParent.set(parent, group);
  }
  type OrderedItem =
    | { kind: "message"; order: number; message: ChatMessage }
    | { kind: "tool"; order: number; tool: ToolRun }
    | { kind: "plan"; order: number; plan: PlanApprovalState }
    | { kind: "subagent"; order: number; activity: SubagentActivity };
  const ordered: OrderedItem[] = [
    ...messages
      .filter((message) => message.role !== "tool" && (message.text || message.thinking || message.images?.length))
      .map((message) => ({ kind: "message" as const, order: message.order, message })),
  ];
  const latestPlanTool = [...tools].filter((tool) => tool.name === "plan").sort((left, right) => right.order - left.order)[0];
  for (const tool of tools) {
    if (planApproval && latestPlanTool?.id === tool.id) {
      ordered.push({ kind: "plan", order: tool.order, plan: planApproval });
      continue;
    }
    const activities = tool.name === "subagent" ? subagentsByParent.get(tool.id) ?? [] : [];
    if (!activities.length) {
      ordered.push({ kind: "tool", order: tool.order, tool });
      continue;
    }
    activities
      .sort((left, right) => left.index - right.index || left.updatedAt - right.updatedAt)
      .forEach((activity, index) => ordered.push({ kind: "subagent", order: tool.order + index / 1000, activity }));
  }
  ordered.sort((left, right) => left.order - right.order);

  const turns: ConversationTimelineItem[] = [];
  // A compaction rule is a divider, never part of a turn: whatever follows it is
  // a fresh turn, because the model's view of everything above just changed.
  //
  // 但「新的一段」不等于「新的一轮回答」。压缩常常正好落在一轮回答中间，下半截
  // 还是同一轮在接着说；它要是再报一次模型名，看上去就像模型又答了一遍。所以这
  // 里记一笔，让下半截知道自己是被切开的，而不是新起的。
  let lastTurn: ConversationTimelineItem | undefined;
  let nextMark = 0;
  const drainMarksBefore = (order: number): void => {
    while (nextMark < compactionMarks.length && compactionMarks[nextMark].order <= order) {
      const mark = compactionMarks[nextMark++];
      // 落在同一处的几条合成一段，共用一道线：一次清理紧跟着一次压缩失败是长会话
      // 的常态，画成两道挨着的横线只是看着乱。
      const previous = turns.at(-1);
      if (previous?.kind === "compaction") previous.marks.push(mark);
      else turns.push({ kind: "compaction", order: mark.order, marks: [mark] });
    }
  };
  for (const entry of ordered) {
    // Check every call before coalescing tools. A group spanning a divider
    // would otherwise pull all later calls up to the first call's position.
    drainMarksBefore(entry.order);
    const previous = turns.at(-1);
    const lastItem = previous?.kind === "agent" ? previous.items.at(-1) : undefined;
    if (entry.kind === "tool" && lastItem?.kind === "tools") {
      lastItem.tools.push(entry.tool);
      continue;
    }
    const item: TimelineItem = entry.kind === "tool"
      ? { kind: "tools", order: entry.order, tools: [entry.tool] }
      : entry;
    if (item.kind === "message" && item.message.role === "user") {
      lastTurn = { kind: "user", order: item.order, message: item.message };
      turns.push(lastTurn);
      continue;
    }
    const model = item.kind === "message" && item.message.role === "assistant" ? item.message.model : undefined;
    if (previous?.kind === "agent") {
      previous.items.push(item);
      previous.model ??= model;
      continue;
    }
    const continuation = previous?.kind === "compaction" && lastTurn?.kind === "agent";
    lastTurn = { kind: "agent", order: item.order, items: [item], model, ...(continuation ? { continuation } : {}) };
    turns.push(lastTurn);
  }
  drainMarksBefore(Number.POSITIVE_INFINITY);
  return turns;
}
