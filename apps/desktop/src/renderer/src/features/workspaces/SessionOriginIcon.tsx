import { Waypoints } from "lucide-react";
import type { SessionSummary } from "@coilcoil/runtime-protocol";

/**
 * Marks a conversation the workspace chief opened, with the chief row's own icon.
 *
 * It sits next to the title rather than in the status slot: where a conversation
 * came from never changes, so no running, unread or pin marker may replace it.
 */
export function SessionOriginIcon({ session }: { session: SessionSummary }): React.JSX.Element | null {
  if (session.origin !== "chief") return null;
  return <span className="conversation-origin-icon" role="img" title="总管派发" aria-label="总管派发"><Waypoints size={11} strokeWidth={2} aria-hidden="true" /></span>;
}
