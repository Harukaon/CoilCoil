import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { CLEANED_HEADER, estimateMessageTokens } from "./text.ts";

export const DEFAULT_MAX_CONSECUTIVE_CLEANUPS = 2;
export const CLEANUP_LIMITS = [0, 1, 2, 3] as const;

export function validCleanupLimit(value: unknown): value is number {
  return typeof value === "number" && CLEANUP_LIMITS.some((limit) => limit === value);
}

type Compaction = Extract<SessionEntry, { type: "compaction" }>;

function metadata(entry: Compaction) {
  return (entry.details as { coilcoil?: {
    layer?: number; estimatedAfter?: number; rawEstimate?: number; contextWindow?: number;
  } } | undefined)?.coilcoil;
}

function isCleanup(entry: Compaction): boolean {
  const layer = metadata(entry)?.layer;
  return layer === 1 || (layer === undefined && entry.summary.startsWith(CLEANED_HEADER));
}

/** Only committed entries on the selected path count. Resuming or rewinding a
 * branch must give the same decision as staying in the original session. */
export function consecutiveCleanups(branch: readonly SessionEntry[]): number {
  let count = 0;
  for (let index = branch.length - 1; index >= 0; index--) {
    const entry = branch[index];
    if (entry.type !== "compaction") continue;
    if (!isCleanup(entry)) break;
    count++;
  }
  return count;
}

/** Learn the token estimator's error from the first actual request following
 * the last cleanup. Never apply the correction to an already corrected number.
 * Later turns, a different model and large intervening prompts are not samples. */
export function cleanupEstimateFactor(
  branch: readonly SessionEntry[], model: { provider: string; id: string; contextWindow: number },
): number {
  let index = branch.length - 1;
  while (index >= 0 && branch[index].type !== "compaction") index--;
  const previous = branch[index];
  if (previous?.type !== "compaction" || !isCleanup(previous)) return 1;
  const data = metadata(previous);
  const raw = data?.rawEstimate ?? data?.estimatedAfter;
  if (data?.contextWindow !== model.contextWindow || !raw || !Number.isFinite(raw) || raw < 1) return 1;
  let added = 0;
  for (const entry of branch.slice(index + 1)) {
    if (entry.type === "context_edit" || entry.type === "custom_message" || entry.type === "branch_summary") return 1;
    if (entry.type !== "message") continue;
    const message = entry.message;
    if (message.role !== "assistant") {
      if (message.role !== "user") return 1;
      added += estimateMessageTokens(message);
      if (added > raw * 0.05) return 1;
      continue;
    }
    if (message.provider !== model.provider || message.model !== model.id
      || message.stopReason === "error" || message.stopReason === "aborted") return 1;
    const usage = message.usage;
    const actual = usage?.input + usage?.cacheRead + usage?.cacheWrite;
    return Number.isFinite(actual) ? Math.min(2, Math.max(1, actual / (raw + added))) : 1;
  }
  return 1;
}
