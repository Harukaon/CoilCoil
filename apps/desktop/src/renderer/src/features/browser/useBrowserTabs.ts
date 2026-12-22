import { useCallback, useEffect, useRef, useState } from "react";
import type { BrowserStateSnapshot } from "../../../../shared/desktop-api";
import { toastError } from "../../ui/toast/toastStore";
import { shouldCloseBrowserEntry } from "../inspector/inspectorTabs";

const EMPTY_STATE = (scopeId: string): BrowserStateSnapshot => ({ scopeId, tabs: [], zoom: 1 });

/**
 * 界面上这个会话用哪一批浏览器标签页。
 *
 * 一个会话一批：取会话 id，和 Agent 那一侧交给浏览器 MCP 的作用域是同一个值
 * （runtime-core 的 refreshAgentMcpConfiguration），两边才对得上。不取 runtimeId：
 * 同一个会话重新打开会换运行时，标签页不能因此丢。新对话还没建出会话时先落在
 * 工作区这一份上。
 */
export function browserScopeId(
  snapshot: { session: { id: string } } | undefined,
  projectPath: string | undefined,
): string {
  return snapshot?.session.id || projectPath || "default";
}

/** State pushes can precede an earlier command's reply, including the last close. */
export function acceptsBrowserSnapshot(scopeId: string, previous: BrowserStateSnapshot | undefined, next: BrowserStateSnapshot): boolean {
  if (next.scopeId !== scopeId) return false;
  return previous?.scopeId !== scopeId || next.revision === undefined || previous.revision === undefined
    || next.revision > previous.revision;
}

/**
 * Observe the main process; observing a scope must never create a WebContents.
 * New pages are requested explicitly by the user, a link, or an automation command.
 */
export function useBrowserTabs({ scopeId, workspacePath, open, onEmpty, onRestore }: {
  scopeId: string;
  workspacePath?: string;
  open: boolean;
  onEmpty(): void;
  onRestore(): void;
}): {
  state: BrowserStateSnapshot;
  setState: (next: BrowserStateSnapshot) => void;
} {
  const [state, render] = useState<BrowserStateSnapshot>();
  const latest = useRef<BrowserStateSnapshot | undefined>(undefined);
  const current = useRef({ scopeId, open, onEmpty, onRestore });
  current.current = { scopeId, open, onEmpty, onRestore };

  const setState = useCallback((next: BrowserStateSnapshot) => {
    const view = current.current;
    if (!acceptsBrowserSnapshot(view.scopeId, latest.current, next)) return;
    const previous = latest.current;
    const entering = previous?.scopeId !== view.scopeId;
    latest.current = next;
    render(next);
    if (shouldCloseBrowserEntry(next)) {
      // An automation command can open and close its page before the first
      // React commit. Queue the close behind the pending open in that case.
      if (view.open || (!entering && previous && !shouldCloseBrowserEntry(previous))) view.onEmpty();
    } else if (entering && !view.open) {
      // Returning to a conversation restores its actual pages, even if the
      // intervening conversation had no browser entry in the workspace strip.
      view.onRestore();
    }
  }, []);

  useEffect(() => window.coilcoil.onBrowserStateUpdated(setState), [setState]);

  useEffect(() => {
    let cancelled = false;
    void window.coilcoil.setBrowserScope(scopeId, workspacePath).then((next) => {
      if (!cancelled) setState(next);
    }).catch((error: unknown) => {
      if (cancelled) return;
      if (current.current.open && latest.current?.scopeId !== scopeId) current.current.onEmpty();
      toastError(error instanceof Error ? error.message : String(error));
    });
    return () => { cancelled = true; };
  }, [scopeId, workspacePath, setState]);

  return { state: state?.scopeId === scopeId ? state : EMPTY_STATE(scopeId), setState };
}
