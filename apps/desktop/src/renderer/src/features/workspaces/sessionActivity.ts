import type { RuntimeEvent, SessionSnapshot } from "@coilcoil/runtime-protocol";

export interface SessionActivityState {
  runtimeId?: string;
  running: boolean;
  unread: boolean;
  /** 还有后台监控在跑，不论 Agent 是否停下来等它。 */
  monitoring?: boolean;
  /** Agent 已经停下来等监控结果：这一轮结束不算「回复完了」。 */
  waiting?: boolean;
  /** 监控期间用户又发了消息：答完这条要提醒，哪怕 Agent 接着继续等。 */
  answering?: boolean;
}

/** 正开着的会话：以快照为准，没有未读。 */
export function activityFromSnapshot(
  snapshot: Pick<SessionSnapshot, "runtimeId" | "running" | "backgroundMonitors" | "backgroundWait">,
  unread = false,
  answering = false,
): SessionActivityState {
  return {
    runtimeId: snapshot.runtimeId,
    running: snapshot.running,
    unread,
    monitoring: Boolean(snapshot.backgroundMonitors?.length),
    waiting: snapshot.backgroundWait?.waiting === true,
    answering,
  };
}

/** 一条运行时事件之后，侧栏该怎么显示这个会话。与它无关的事件原样返回。 */
export function nextSessionActivity(
  current: SessionActivityState | undefined,
  event: RuntimeEvent,
  runtimeId: string | undefined,
  viewing: boolean,
): SessionActivityState | undefined {
  const base: SessionActivityState = current ?? { runtimeId, running: false, unread: false };
  switch (event.type) {
    case "session_snapshot":
      return { ...activityFromSnapshot(event.snapshot, !viewing && base.unread, base.answering), runtimeId };
    case "background_monitors_updated":
      return { ...base, runtimeId, monitoring: event.monitors.length > 0 };
    case "background_wait_updated":
      return { ...base, runtimeId, waiting: event.backgroundWait.waiting };
    case "message_started":
      return event.message.role === "user" && base.monitoring && !base.answering ? { ...base, answering: true } : current;
    case "run_state": {
      if (event.running) return { ...base, runtimeId, running: true, unread: !viewing && base.unread };
      const suspended = base.waiting === true && base.answering !== true;
      return { ...base, runtimeId, running: false, answering: false,
        unread: !viewing && (base.unread || (base.running && !suspended)) };
    }
    default:
      return current;
  }
}
