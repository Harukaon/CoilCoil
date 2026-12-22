import { useEffect, useMemo, useState } from "react";
import type { AgentMode, RuntimeInspectionSnapshot, SessionModelSelection, SessionSnapshot } from "@coilcoil/runtime-protocol";

export interface DraftRuntime {
  runtimeId?: string;
  inspection?: RuntimeInspectionSnapshot;
  busy?: boolean;
  error?: string;
  retry(): void;
}

function discard(runtimeId?: string): void {
  if (runtimeId) void window.coilcoil.request({ type: "discard_session_draft" }, runtimeId).catch(() => undefined);
}

/** Only the inspector sees a prepared runtime. The editor, browser tabs and
 * sidebar stay attached to the draft until create_session claims it. */
export function useDraftRuntime(
  cwd: string | undefined, generation: number, active: boolean, agentMode: AgentMode, model?: SessionModelSelection,
): DraftRuntime | undefined {
  const [attempt, setAttempt] = useState(0);
  const { provider, modelId, thinkingLevel } = model ?? {};
  const scope = useMemo(() => ({
    cwd, generation, runtimeId: undefined as string | undefined, retired: false, released: false, tail: Promise.resolve(),
  }), [cwd, generation]);
  const [state, setState] = useState<{ scope: typeof scope } & Omit<DraftRuntime, "retry">>();

  useEffect(() => {
    if (!scope.cwd) return;
    scope.retired = false;
    const unsubscribe = window.coilcoil.onRuntimeEvent((event, runtimeId) => {
      if (!runtimeId || runtimeId !== scope.runtimeId) return;
      if (event.type === "runtime_inspection_updated") {
        setState((previous) => previous?.scope === scope ? { ...previous, inspection: event.inspection } : previous);
      } else if (event.type === "runtime_released") {
        scope.runtimeId = undefined;
        scope.released = true;
        setState({ scope, error: "草稿运行时已释放。请重新加载并检查本次对话的设置。" });
      }
    });
    return () => {
      unsubscribe();
      scope.retired = true;
      discard(scope.runtimeId);
    };
  }, [scope]);

  useEffect(() => {
    if (!active || !cwd || scope.released) return;
    setState((previous) => ({ ...(previous?.scope === scope ? previous : {}), scope, busy: true, error: undefined }));
    // Serialize a rapid mode / model change with the initial preparation. A
    // late answer from another draft must never address the selected project.
    scope.tail = scope.tail.then(async () => {
      if (scope.retired || scope.released) return;
      const prepared = await window.coilcoil.request<SessionSnapshot>({
        type: "prepare_session", cwd, agentMode,
        model: provider && modelId && thinkingLevel ? { provider, modelId, thinkingLevel } : undefined,
      }, scope.runtimeId);
      if (!prepared.runtimeId) throw new Error("无法取得新对话的运行时。");
      if (scope.retired || scope.released) return discard(prepared.runtimeId);
      scope.runtimeId = prepared.runtimeId;
      // Source discovery can finish between the initial snapshot and our
      // subscription acquiring its id. Read it back once to close that gap.
      const inspection = await window.coilcoil.request<RuntimeInspectionSnapshot>({ type: "get_runtime_inspection" }, prepared.runtimeId);
      if (!scope.retired && scope.runtimeId === prepared.runtimeId) {
        setState({ scope, runtimeId: prepared.runtimeId, inspection });
      }
    }).catch((error: unknown) => {
      if (!scope.retired && !scope.released) setState({ scope, runtimeId: scope.runtimeId, error: error instanceof Error ? error.message : String(error) });
    });
  }, [active, agentMode, attempt, cwd, modelId, provider, scope, thinkingLevel]);

  if (!cwd) return undefined;
  return {
    ...(state?.scope === scope ? state : {}),
    retry: () => { scope.released = false; setAttempt((value) => value + 1); },
  };
}
