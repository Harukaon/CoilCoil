import { Clock, LoaderCircle, Radar, Square } from "lucide-react";
import { useEffect, useState } from "react";
import type { BackgroundMonitor } from "@coilcoil/runtime-protocol";
import { monitorElapsed } from "./monitorPresentation";

const REFRESH_MS = 1_000;

function monitorKey(monitor: BackgroundMonitor): string {
  return `${monitor.source}:${monitor.id}`;
}

/** 后台监控清单。每项单独停止，不影响会话和其他监控。 */
export function MonitorList({ monitors, onStop }: {
  monitors: BackgroundMonitor[];
  onStop?: (monitor: BackgroundMonitor) => Promise<void> | void;
}): React.JSX.Element {
  const [now, setNow] = useState(Date.now());
  const [stopping, setStopping] = useState<ReadonlySet<string>>(new Set());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), REFRESH_MS);
    return () => clearInterval(timer);
  }, []);

  const stop = async (monitor: BackgroundMonitor): Promise<void> => {
    const key = monitorKey(monitor);
    setStopping((current) => new Set(current).add(key));
    try { await onStop?.(monitor); }
    finally {
      setStopping((current) => {
        const next = new Set(current);
        next.delete(key);
        return next;
      });
    }
  };

  return (
    <ol className="composer-queue-list composer-monitor-list" aria-label="后台监控">
      {monitors.map((monitor) => {
        const busy = stopping.has(monitorKey(monitor));
        return (
          <li key={monitorKey(monitor)}>
            <Radar className="composer-monitor-icon" size={12} aria-hidden="true" />
            <span className="composer-queue-text" title={monitor.description}>{monitor.description}</span>
            <span className="composer-queue-badge">{monitorElapsed(monitor.startedAt, now)}</span>
            {onStop ? (
              <button type="button" aria-label={`停止监控：${monitor.description}`} title="停止监控" disabled={busy} onClick={() => void stop(monitor)}>
                {busy ? <LoaderCircle className="spin" size={12} /> : <Square size={10} fill="currentColor" />}
              </button>
            ) : null}
          </li>
        );
      })}
      <li className="composer-queue-hint"><Clock size={10} />有结果后自动继续；停止回复不影响监控</li>
    </ol>
  );
}
