import { useRef } from "react";
import type { Dispatch, MutableRefObject, SetStateAction } from "react";
import type {
  ProjectSelection,
  ProjectSnapshot,
  SessionSnapshot,
  SessionSummary,
  SubagentActivity,
  ToolRun,
} from "@coilcoil/runtime-protocol";
import { SESSION_OPEN_SUPERSEDED_ERROR } from "@coilcoil/runtime-protocol";
import { ACTIVE_PROJECT_STORAGE_KEY, EMPTY_PROJECT } from "../../appState";
import type { ConversationMessagesAction } from "../conversation/conversationMessages";
import type { MarkdownSessionTarget } from "../conversation/markdownFileLinks";
import type { SessionRestoreController } from "../conversation/sessionRestore";
import { upsertSessionSummary } from "./sessionList";
import { toastError } from "../../ui/toast";

type WorkspaceSurface = "conversation" | "skills" | "memory" | "usage";

/**
 * Workspace Chief entry and session-jump handlers.
 *
 * Lives outside App.tsx to keep App within the renderer's module line limit.
 */
export function useWorkspaceChief({
  projects,
  sessionsByProject,
  projectRef,
  snapshotRef,
  snapshotCacheRef,
  optimisticSessionsRef,
  selectionRequestRef,
  sessionRestoreRef,
  shouldAutoScrollRef,
  setProject,
  setSessionsByProject,
  setExpandedProjects,
  setWorkspaceSurface,
  setPendingProjectPath,
  setLoading,
  setRestoringSession,
  setSnapshot,
  dispatchConversationMessages,
  setTools,
  setSubagents,
  setProjectState,
  applySnapshot,
  deactivateClaudeCode,
  focusComposer,
  openConversation,
}: {
  projects: ProjectSelection[];
  sessionsByProject: Record<string, SessionSummary[]>;
  projectRef: MutableRefObject<ProjectSelection | null>;
  snapshotRef: MutableRefObject<SessionSnapshot | undefined>;
  snapshotCacheRef: MutableRefObject<Map<string, SessionSnapshot>>;
  optimisticSessionsRef: MutableRefObject<Map<string, SessionSummary>>;
  selectionRequestRef: MutableRefObject<number>;
  sessionRestoreRef: MutableRefObject<SessionRestoreController | undefined>;
  shouldAutoScrollRef: MutableRefObject<boolean>;
  setProject: Dispatch<SetStateAction<ProjectSelection | null>>;
  setSessionsByProject: Dispatch<SetStateAction<Record<string, SessionSummary[]>>>;
  setExpandedProjects: Dispatch<SetStateAction<Set<string>>>;
  setWorkspaceSurface: Dispatch<SetStateAction<WorkspaceSurface>>;
  setPendingProjectPath: Dispatch<SetStateAction<string | undefined>>;
  setLoading: Dispatch<SetStateAction<boolean>>;
  setRestoringSession: Dispatch<SetStateAction<boolean>>;
  setSnapshot: Dispatch<SetStateAction<SessionSnapshot | undefined>>;
  dispatchConversationMessages: Dispatch<ConversationMessagesAction>;
  setTools: Dispatch<SetStateAction<ToolRun[]>>;
  setSubagents: Dispatch<SetStateAction<SubagentActivity[]>>;
  setProjectState: Dispatch<SetStateAction<ProjectSnapshot>>;
  applySnapshot(snapshot: SessionSnapshot): void;
  deactivateClaudeCode(): void;
  focusComposer(): void;
  openConversation(owner: ProjectSelection, session: SessionSummary): Promise<void>;
}): {
  openWorkspaceChief(owner: ProjectSelection): Promise<void>;
  openSessionTarget(target: MarkdownSessionTarget): Promise<void>;
} {
  const projectsRef = useRef(projects);
  projectsRef.current = projects;
  const sessionsByProjectRef = useRef(sessionsByProject);
  sessionsByProjectRef.current = sessionsByProject;

  const openWorkspaceChief = async (owner: ProjectSelection): Promise<void> => {
    deactivateClaudeCode();
    shouldAutoScrollRef.current = true;
    setWorkspaceSurface("conversation");
    sessionRestoreRef.current?.cancel();
    const requestId = ++selectionRequestRef.current;
    const knownChief = (sessionsByProjectRef.current[owner.path] ?? []).find((item) => item.role === "chief");
    const cached = knownChief?.path ? snapshotCacheRef.current.get(knownChief.path) : undefined;
    setLoading(!cached);
    setRestoringSession(true);
    setPendingProjectPath(undefined);
    projectRef.current = owner;
    setProject(owner);
    window.localStorage.setItem(ACTIVE_PROJECT_STORAGE_KEY, owner.path);
    // The chief is a row in the project's list; opening it from a link or the
    // project menu must not leave that row hidden in a collapsed folder.
    setExpandedProjects((current) => new Set(current).add(owner.path));
    if (cached) {
      applySnapshot(cached);
    } else {
      snapshotRef.current = undefined;
      setSnapshot(undefined);
      dispatchConversationMessages({ type: "reset" });
      setTools([]);
      setSubagents([]);
      setProjectState({ ...EMPTY_PROJECT, cwd: owner.path });
    }
    try {
      const load = () => window.coilcoil.request<SessionSnapshot>({
        type: "open_workspace_chief",
        cwd: owner.path,
      });
      const finish = (opened: SessionSnapshot): void => {
        if (requestId !== selectionRequestRef.current) return;
        applySnapshot(opened);
        if (opened.session.path) optimisticSessionsRef.current.set(opened.session.path, opened.session);
        setSessionsByProject((current) => ({
          ...current,
          [owner.path]: upsertSessionSummary(current[owner.path] ?? [], opened.session),
        }));
      };
      if (sessionRestoreRef.current) {
        await sessionRestoreRef.current.restore(knownChief?.path ?? "", cached?.runtimeId, load, finish);
      } else {
        finish(await load());
      }
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : String(caught);
      if (requestId === selectionRequestRef.current && message !== SESSION_OPEN_SUPERSEDED_ERROR) {
        toastError(message);
      }
    } finally {
      if (requestId === selectionRequestRef.current) {
        setLoading(false);
        setRestoringSession(false);
        focusComposer();
      }
    }
  };

  const findSessionEntry = (
    target: MarkdownSessionTarget,
    map: Record<string, SessionSummary[]>,
  ): { owner: ProjectSelection; session: SessionSummary } | undefined => {
    for (const owner of projectsRef.current) {
      const list = map[owner.path] ?? [];
      const found = list.find((item) => (
        (target.path && item.path === target.path) || (target.id && item.id === target.id)
      ));
      if (found) return { owner, session: found };
    }
    return undefined;
  };

  const openSessionTarget = async (target: MarkdownSessionTarget): Promise<void> => {
    let match = findSessionEntry(target, sessionsByProjectRef.current);
    const activeOwner = projectRef.current;
    if (!match && activeOwner) {
      try {
        const refreshed = await window.coilcoil.request<SessionSummary[]>({
          type: "list_sessions",
          cwd: activeOwner.path,
        });
        setSessionsByProject((current) => ({ ...current, [activeOwner.path]: refreshed }));
        match = findSessionEntry(target, { ...sessionsByProjectRef.current, [activeOwner.path]: refreshed });
      } catch {
        // Fall through to archived lookup below.
      }
    }
    if (!match && activeOwner) {
      try {
        const archived = await window.coilcoil.request<SessionSummary[]>({
          type: "list_archived_sessions",
          cwd: activeOwner.path,
        });
        const archivedMatch = archived.find((item) => (
          (target.path && item.path === target.path) || (target.id && item.id === target.id)
        ));
        if (archivedMatch) {
          const restoredList = await window.coilcoil.request<SessionSummary[]>({
            type: "restore_session",
            cwd: activeOwner.path,
            sessionPath: archivedMatch.path,
          });
          setSessionsByProject((current) => ({ ...current, [activeOwner.path]: restoredList }));
          const restored = restoredList.find((item) => item.path === archivedMatch.path) ?? archivedMatch;
          match = { owner: activeOwner, session: restored };
        }
      } catch {
        // Fall through to direct open / error notice.
      }
    }
    if (match) {
      if (match.session.role === "chief") {
        await openWorkspaceChief(match.owner);
        return;
      }
      setExpandedProjects((current) => new Set(current).add(match!.owner.path));
      await openConversation(match.owner, match.session);
      return;
    }
    if (target.path && activeOwner) {
      const now = new Date().toISOString();
      setExpandedProjects((current) => new Set(current).add(activeOwner.path));
      await openConversation(activeOwner, {
        id: target.id || target.path,
        path: target.path,
        cwd: activeOwner.path,
        title: "对话",
        createdAt: now,
        updatedAt: now,
        messageCount: 0,
      });
      return;
    }
    toastError("未能找到该会话，可能已被归档或删除。");
  };

  return { openWorkspaceChief, openSessionTarget };
}
