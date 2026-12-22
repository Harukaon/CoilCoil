import { Bell, ChevronDown, ChevronRight, MessageSquare } from "lucide-react";
import { useState } from "react";
import type { ChatMessage } from "@coilcoil/runtime-protocol";
import {
  parseSessionMonitorNotices,
  sessionNoticePreviewLine,
  sessionNoticeStatusLabel,
  type SessionMonitorNotice,
} from "./sessionNotice";

function SessionNoticeRow({ notice }: { notice: SessionMonitorNotice }): React.JSX.Element {
  const [expanded, setExpanded] = useState(false);
  const firstLine = sessionNoticePreviewLine(notice.preview);
  const lineCount = notice.preview ? notice.preview.split("\n").length : 0;
  const href = notice.sessionPath
    ? `coilcoil-session://session?path=${encodeURIComponent(notice.sessionPath)}`
    : `coilcoil-session://session?id=${encodeURIComponent(notice.sessionId)}`;
  const statusClass = notice.status === "completed" ? "exited" : notice.status;

  return (
    <section className={`terminal-notice status-${statusClass}`}>
      <div className="terminal-notice-head">
        <span className="terminal-notice-icon" aria-hidden="true"><Bell size={14} /></span>
        <span className="terminal-notice-copy">
          <strong>
            <a
              className="markdown-session-link"
              data-session-path={notice.sessionPath || undefined}
              data-session-id={notice.sessionId || undefined}
              href={href}
              title="点击跳转到该子会话"
            >
              <MessageSquare size={12} />
              <span className="markdown-session-link-label">{notice.title}</span>
            </a>
          </strong>
          <small>{notice.reason}</small>
        </span>
        <span className="terminal-notice-status">{sessionNoticeStatusLabel(notice.status)}</span>
        {notice.preview ? (
          <button
            className="terminal-notice-toggle"
            type="button"
            aria-expanded={expanded}
            aria-label={expanded ? "收起子会话回复摘要" : `展开子会话回复摘要，共 ${lineCount} 行`}
            onClick={() => setExpanded((value) => !value)}
          >
            {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
            <span>{expanded ? "收起摘要" : `回复 ${lineCount} 行`}</span>
          </button>
        ) : null}
      </div>
      {notice.preview ? (
        expanded
          ? <pre className="terminal-notice-output">{notice.preview}</pre>
          : firstLine ? <div className="terminal-notice-preview" title={firstLine}>{firstLine}</div> : null
      ) : null}
    </section>
  );
}

export function SessionNoticeCard({ message }: { message: ChatMessage }): React.JSX.Element | null {
  const notices = parseSessionMonitorNotices(message);
  if (notices.length === 0) return null;
  if (notices.length === 1 && notices[0]) return <SessionNoticeRow notice={notices[0]} />;
  return (
    <div className="terminal-notice-batch">
      {notices.map((notice, index) => (
        <SessionNoticeRow key={`${notice.monitorId}-${notice.sessionId}-${index}`} notice={notice} />
      ))}
    </div>
  );
}
