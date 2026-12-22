/** Session-local wait state shared by background monitors and loop drivers. */
export const BACKGROUND_WAIT_STATE_CHANNEL = "coilcoil:background-wait:state:v1";
export const BACKGROUND_WAIT_CANCEL_CHANNEL = "coilcoil:background-wait:cancel:v1";
export const BACKGROUND_WAKE_FAILURE_CHANNEL = "coilcoil:background-wait:wake-failed:v1";

export interface BackgroundWaitState {
  waiting: boolean;
  monitorIds: readonly string[];
}

/** The monitor owner acknowledges cancellation synchronously, then finishes cleanup. */
export interface BackgroundWaitCancelRequest {
  cancelled?: boolean;
  completion?: Promise<void>;
}

/** Every monitor still watching, whether or not the agent is suspended on it. */
export const BACKGROUND_MONITORS_CHANNEL = "coilcoil:background-monitors:state:v1";
export const BACKGROUND_MONITOR_STOP_CHANNEL = "coilcoil:background-monitors:stop:v1";

export type BackgroundMonitorSource = "terminal" | "session";

export interface ActiveBackgroundMonitor {
  id: string;
  description: string;
  startedAt: number;
}

export interface BackgroundMonitorsState {
  source: BackgroundMonitorSource;
  monitors: readonly ActiveBackgroundMonitor[];
}

/** The owner of `source` sets `stopped` synchronously, then finishes process cleanup. */
export interface BackgroundMonitorStopRequest {
  source: BackgroundMonitorSource;
  id: string;
  stopped?: boolean;
  completion?: Promise<void>;
}

export interface BackgroundWakeFailure {
  error: string;
}
