import { useCallback } from "react";
import type { BackgroundMonitor, SubagentActivity } from "@coilcoil/runtime-protocol";
import type { FeatureId } from "@coilcoil/runtime-protocol/feature-catalog";
import { toastError } from "../ui/toast";
import { countFeature } from "../featureUse";

export interface SessionControls {
  /** Withdraw a prompt that is still waiting its turn. */
  cancelQueuedPrompt: (id: string) => Promise<void>;
  /** Interject a queued prompt into the turn that is already running. */
  promoteQueuedPrompt: (id: string) => Promise<void>;
  /** Stop the running turn and hand queued messages back. Background monitors keep running. */
  abortRun: () => Promise<void>;
  /** Stop one background monitor; the conversation and other monitors carry on. */
  stopBackgroundMonitor: (monitor: BackgroundMonitor) => Promise<void>;
  /** Stop one subagent, leaving the parent turn and its other work running. */
  stopSubagent: (activity: SubagentActivity) => Promise<void>;
  resumeSubagent: (activity: SubagentActivity) => Promise<void>;
}

/**
 * The session commands that only need a runtime id and report their own errors.
 *
 * They are grouped here so the App component keeps to the conversation state it
 * actually owns.
 */
export function useSessionControls(runtimeId: string | undefined): SessionControls {
  const send = useCallback(async (command: Parameters<typeof window.coilcoil.request>[0], feature: FeatureId): Promise<void> => {
    if (!runtimeId) return;
    try {
      await window.coilcoil.request(command, runtimeId);
      countFeature(feature);
    } catch (caught) {
      toastError(caught instanceof Error ? caught.message : String(caught));
    }
  }, [runtimeId]);

  return {
    cancelQueuedPrompt: useCallback((id) => send({ type: "cancel_queued_prompt", id }, "chat.queue"), [send]),
    promoteQueuedPrompt: useCallback((id) => send({ type: "promote_queued_prompt", id }, "chat.queue"), [send]),
    abortRun: useCallback(() => send({ type: "abort" }, "chat.stop"), [send]),
    stopBackgroundMonitor: useCallback(
      (monitor) => send({ type: "stop_background_monitor", id: monitor.id, source: monitor.source }, "monitor.stop"),
      [send],
    ),
    stopSubagent: useCallback(
      (activity) => send({ type: "stop_subagent", id: activity.id, background: activity.background }, "subagent.control"),
      [send],
    ),
    resumeSubagent: useCallback((activity) => send({ type: "resume_subagent", id: activity.id }, "subagent.control"), [send]),
  };
}
