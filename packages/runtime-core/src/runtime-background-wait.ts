import type { EventBusController } from "@earendil-works/pi-coding-agent";
import type { BackgroundMonitor, BackgroundWaitState, RuntimeEvent } from "@coilcoil/runtime-protocol";
import { BACKGROUND_WAIT_CANCEL_CHANNEL, BACKGROUND_WAIT_STATE_CHANNEL, BACKGROUND_WAKE_FAILURE_CHANNEL,
  BACKGROUND_MONITORS_CHANNEL, BACKGROUND_MONITOR_STOP_CHANNEL,
  type BackgroundMonitorStopRequest, type BackgroundWaitCancelRequest } from "@coilcoil/workflow/extensions/background-wait.js";
import type { ActiveSession } from "./runtime-state.js";
import { isRecord } from "./runtime-utils.js";

export function installBackgroundWaitState(eventBus: EventBusController, options: {
  installed: () => ActiveSession | undefined;
  current: () => ActiveSession | undefined;
  emit: (event: RuntimeEvent) => void;
}): { getState: () => BackgroundWaitState | undefined; getMonitors: () => BackgroundMonitor[] } {
  const bySource = new Map<string, BackgroundMonitor[]>();
  const monitors = (): BackgroundMonitor[] => [...bySource.values()].flat();
  let state: BackgroundWaitState | undefined;
  eventBus.on(BACKGROUND_WAKE_FAILURE_CHANNEL, (value) => {
    const active = options.installed();
    if (active && options.current() === active && isRecord(value) && typeof value.error === "string") {
      options.emit({ type: "runtime_error", message: `后台监控失败：${value.error}` });
    }
  });
  eventBus.on(BACKGROUND_WAIT_STATE_CHANNEL, (value) => {
    if (!isRecord(value) || typeof value.waiting !== "boolean" || !Array.isArray(value.monitorIds)
      || !value.monitorIds.every((id) => typeof id === "string")) return;
    state = { waiting: value.waiting, monitorIds: [...value.monitorIds] };
    const active = options.installed();
    if (!active) return;
    active.backgroundWait = state;
    if (options.current() === active) options.emit({ type: "background_wait_updated",
      backgroundWait: { waiting: state.waiting, monitorIds: [...state.monitorIds] } });
  });
  eventBus.on(BACKGROUND_MONITORS_CHANNEL, (value) => {
    if (!isRecord(value) || (value.source !== "terminal" && value.source !== "session") || !Array.isArray(value.monitors)) return;
    const source = value.source;
    bySource.set(source, value.monitors.flatMap((item) => isRecord(item) && typeof item.id === "string"
      && typeof item.description === "string" && typeof item.startedAt === "number"
      ? [{ id: item.id, source, description: item.description, startedAt: item.startedAt }] : []));
    const active = options.installed();
    if (!active) return;
    active.backgroundMonitors = monitors();
    if (options.current() === active) options.emit({ type: "background_monitors_updated", monitors: monitors() });
  });
  return { getState: () => state, getMonitors: monitors };
}

/** Stop one monitor. The conversation, its running reply and every other monitor are untouched. */
export function stopBackgroundMonitor(
  active: ActiveSession, target: Pick<BackgroundMonitor, "id" | "source">, reportError: (error: unknown) => void,
): { stopped: boolean } {
  const request: BackgroundMonitorStopRequest = { source: target.source, id: target.id };
  active.eventBus.emit(BACKGROUND_MONITOR_STOP_CHANNEL, request);
  request.completion?.catch(reportError);
  return { stopped: request.stopped === true };
}

/** Revoke watches and queued notices before yielding to any asynchronous stop. */
export function cancelBackgroundWait(active: ActiveSession, reportError: (error: unknown) => void): BackgroundWaitCancelRequest {
  const request: BackgroundWaitCancelRequest = {};
  active.eventBus.emit(BACKGROUND_WAIT_CANCEL_CHANNEL, request);
  // Observe cleanup failures immediately: stopping Goal may await its journal.
  if (request.completion) request.completion = request.completion.catch(reportError);
  return request;
}
