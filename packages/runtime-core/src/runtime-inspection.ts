import type { SessionManager } from "@earendil-works/pi-coding-agent";
import { CLEANED_HEADER } from "@coilcoil/workflow/extensions/compaction/text.js";
import type {
  RuntimeInspectionSnapshot,
  RuntimeSummaryEvent,
  RuntimeSummaryUsage,
} from "@coilcoil/runtime-protocol";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finiteNumber(value: unknown): number | undefined {
  const number = Number(value);
  return Number.isFinite(number) ? number : undefined;
}

function stringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const list = value.filter((item): item is string => typeof item === "string" && Boolean(item.trim()));
  return list.length ? list : undefined;
}

function projectUsage(value: unknown): RuntimeSummaryUsage | undefined {
  if (!isRecord(value)) return undefined;
  const input = finiteNumber(value.input) ?? 0;
  const output = finiteNumber(value.output) ?? 0;
  const cacheRead = finiteNumber(value.cacheRead) ?? 0;
  const cacheWrite = finiteNumber(value.cacheWrite) ?? 0;
  const total = finiteNumber(value.totalTokens) ?? input + output + cacheRead + cacheWrite;
  const cost = isRecord(value.cost) ? finiteNumber(value.cost.total) : undefined;
  return { input, output, cacheRead, cacheWrite, total, cost };
}

function projectFiles(details: unknown): Pick<RuntimeSummaryEvent, "readFiles" | "modifiedFiles"> {
  if (!isRecord(details)) return {};
  return {
    readFiles: stringList(details.readFiles),
    modifiedFiles: stringList(details.modifiedFiles),
  };
}

function cleanupCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function projectCompaction(details: unknown, summary: string): Partial<RuntimeSummaryEvent> {
  const data = isRecord(details) && isRecord(details.coilcoil) ? details.coilcoil : {};
  const layer = data.layer === 1 || data.layer === 2 ? data.layer : summary?.startsWith(CLEANED_HEADER) ? 1 : undefined;
  return {
    ...(layer ? { layer } : {}),
    // A cleaned transcript can be hundreds of kilobytes. It belongs in the session, not every snapshot.
    ...(layer === 1 ? {} : { summary }),
    ...(typeof data.estimatedAfter === "number" && Number.isFinite(data.estimatedAfter) && data.estimatedAfter >= 0
      ? { estimatedTokensAfter: data.estimatedAfter } : {}),
    ...(cleanupCount(data.consecutiveCleanups) ? { consecutiveCleanups: data.consecutiveCleanups } : {}),
    ...(cleanupCount(data.maxConsecutiveCleanups) ? { maxConsecutiveCleanups: data.maxConsecutiveCleanups } : {}),
  };
}

/** The retained context may start at metadata, well before the compaction event. */
function firstKeptMessageId(
  branch: ReturnType<SessionManager["getBranch"]> | undefined,
  firstKeptEntryId: string | undefined,
): string | undefined {
  if (!branch || !firstKeptEntryId) return firstKeptEntryId;
  const index = branch.findIndex((entry) => entry.id === firstKeptEntryId);
  if (index < 0) return firstKeptEntryId;
  for (let cursor = index; cursor < branch.length; cursor += 1) {
    if (branch[cursor].type === "message") return branch[cursor].id;
  }
  return undefined;
}

/** Tool results update the cards of their originating assistant entry. In
 * particular, parallel results may arrive in a different order from the calls. */
export function previousTranscriptEntryId(
  branch: ReturnType<SessionManager["getBranch"]>,
  end = branch.length,
): string | undefined {
  for (let index = end - 1; index >= 0; index--) {
    const entry = branch[index];
    if (entry.type === "custom_message" && entry.display !== false) return entry.id;
    if (entry.type === "message" && (entry.message?.role === "user" || entry.message?.role === "assistant")) return entry.id;
  }
  return undefined;
}

export function summaryEventFromEntry(
  entry: ReturnType<SessionManager["getEntries"]>[number],
  activeIds: ReadonlySet<string>,
  branch?: ReturnType<SessionManager["getBranch"]>,
): RuntimeSummaryEvent | undefined {
  if (entry.type === "compaction") {
    const previousEntryId = branch && activeIds.has(entry.id)
      ? previousTranscriptEntryId(branch, branch.findIndex((item) => item.id === entry.id))
      : undefined;
    return {
      id: entry.id,
      kind: "compaction",
      status: "succeeded",
      timestamp: Date.parse(entry.timestamp),
      active: activeIds.has(entry.id),
      ...projectCompaction(entry.details, entry.summary),
      tokensBefore: entry.tokensBefore,
      firstKeptEntryId: firstKeptMessageId(branch, entry.firstKeptEntryId),
      ...(previousEntryId ? { previousEntryId } : {}),
      usage: projectUsage(entry.usage),
      ...projectFiles(entry.details),
    };
  }
  if (entry.type === "branch_summary") {
    return {
      id: entry.id,
      kind: "branch_summary",
      status: "succeeded",
      timestamp: Date.parse(entry.timestamp),
      active: activeIds.has(entry.id),
      summary: entry.summary,
      fromId: entry.fromId,
      usage: projectUsage(entry.usage),
      ...projectFiles(entry.details),
    };
  }
  return undefined;
}

export function buildRuntimeInspection(
  manager: SessionManager,
  sessionRevision: number,
  liveSummary?: RuntimeSummaryEvent,
): RuntimeInspectionSnapshot {
  const branch = manager.getBranch();
  const activeIds = new Set(branch.map((entry) => entry.id));
  const projected = manager.getEntries()
    .map((entry) => summaryEventFromEntry(entry, activeIds, branch))
    .filter((event): event is RuntimeSummaryEvent => Boolean(event));

  if (liveSummary) {
    const index = projected.findIndex((event) => event.id === liveSummary.id);
    const next: RuntimeSummaryEvent = {
      ...(index >= 0 ? projected[index] : {}),
      ...liveSummary,
      active: index >= 0 ? activeIds.has(liveSummary.id) : liveSummary.active,
    };
    // Pi also sends the raw text and its own chars/4 estimate on compaction_end.
    // Keep the same projection and estimate while live and after reopening the session.
    if (next.kind === "compaction") {
      if (projected[index]?.estimatedTokensAfter !== undefined) next.estimatedTokensAfter = projected[index].estimatedTokensAfter;
      if (next.layer === 1 || (next.layer === undefined && next.summary?.startsWith(CLEANED_HEADER))) {
        next.layer = 1;
        delete next.summary;
      }
    }
    if (index >= 0) projected[index] = next;
    else projected.push(next);
  }

  projected.sort((left, right) => left.timestamp - right.timestamp);
  return {
    sessionRevision,
    activeLeafId: manager.getLeafId() ?? undefined,
    summaryEvents: projected,
    systemPromptOverride: false,
    estimates: {},
    tools: [],
    skills: [],
    capabilities: {
      editSystemPrompt: true,
      removeOriginalSessionItems: false,
      removeOriginalSessionItemsReason: "Pi 当前没有安全修改原 Session 中间历史的 API；未执行任何修改。",
    },
  };
}
