import type { SessionSummary } from "@coilcoil/runtime-protocol";
import type { ClaudeCodeDesktopAPI, ClaudeCodeSession, ClaudeCodeSshTarget, ClaudeCodeTerminalSnapshot } from "../../../../shared/claude-code";

export function mergeClaudeCodeSessions(coil: readonly SessionSummary[], native: readonly ClaudeCodeSession[]): SessionSummary[] {
  return [...coil.filter((session) => session.engine !== "claude-code"), ...native]
    .sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt));
}

/** Serialize selection changes because the native deactivate operation targets the current view. */
export class ClaudeCodeSelectionController {
  private revision = 0;
  private pending: Promise<unknown> = Promise.resolve();
  constructor(private readonly api: Pick<ClaudeCodeDesktopAPI, "openClaudeCodeSession" | "deactivateClaudeCodeSession">
    & Partial<Pick<ClaudeCodeDesktopAPI, "deleteClaudeCodeSession">>) {}

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.pending.then(operation, operation);
    this.pending = next;
    return next;
  }

  open(cwd: string, sessionId?: string, ssh?: ClaudeCodeSshTarget): Promise<ClaudeCodeTerminalSnapshot | undefined> {
    const revision = ++this.revision;
    return this.enqueue(async () => {
      if (revision !== this.revision) return undefined;
      const snapshot = await this.api.openClaudeCodeSession(cwd, sessionId, ssh);
      return revision === this.revision ? snapshot : undefined;
    });
  }

  deactivate(): Promise<void> {
    this.revision += 1;
    return this.enqueue(() => this.api.deactivateClaudeCodeSession());
  }

  remove(cwd: string, sessionId: string, cancelSelection: boolean): Promise<void> {
    if (cancelSelection) this.revision += 1;
    return this.enqueue(() => {
      if (!this.api.deleteClaudeCodeSession) throw new Error("Claude Code 会话删除接口不可用。");
      return this.api.deleteClaudeCodeSession(cwd, sessionId);
    });
  }
}
