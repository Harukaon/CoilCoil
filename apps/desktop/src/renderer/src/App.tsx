import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import type {
  AgentMode,
  ChatMessage,
  MoveSessionResult,
  PlanApprovalState,
  PlanExecutionTarget,
  ProjectSelection,
  ProjectSnapshot,
  PromptDocument,
  RuntimeBootstrap,
  RuntimeConfiguration,
  PromptImage,
  SessionSnapshot,
  SessionSummary,
  SubagentActivity,
  WorkspaceSnapshot,
  ToolRun,
} from "@coilcoil/runtime-protocol";
import { SESSION_OPEN_SUPERSEDED_ERROR } from "@coilcoil/runtime-protocol";
import { createPromptSubmissionHandler } from "./features/conversation/submitConversationPrompt";
import { SessionRestoreController } from "./features/conversation/sessionRestore";
import { buildConversationTimeline } from "./features/conversation/buildConversationTimeline";
import { SettingsDialog } from "./features/settings/SettingsDialog";
import { AppView } from "./AppView";
import { useClaudeCodeSessions } from "./features/claude-code/useClaudeCodeSessions";
import type { ClaudeCodeSshTarget } from "../../shared/claude-code";
import {
  conversationMessagesReducer,
  EMPTY_CONVERSATION_MESSAGES,
  selectConversationMessages,
  selectQueuedPrompts,
} from "./features/conversation/conversationMessages";
import { useBubbleHandoff } from "./hooks/useBubbleHandoff";
import { activityFromSnapshot, type SessionActivityState } from "./features/workspaces/sessionActivity";
import { upsertSessionSummary } from "./features/workspaces/sessionList";
import { useDockBadge } from "./features/workspaces/useDockBadge";
import { useSessionControls } from "./hooks/useSessionControls";
import { useConversationActions } from "./features/workspaces/useConversationActions";
import { useWorkspaceChief } from "./features/workspaces/useWorkspaceChief";
import { useWorkspaceInspector } from "./features/inspector/useWorkspaceInspector";
import { useComposerController } from "./features/composer/useComposerController";
import { supportsFast } from "./features/composer/modelPickerCapabilities";
import { useDraftRuntime } from "./features/runtime/useDraftRuntime";
import { usePanelLayout } from "./hooks/usePanelLayout";
import { isRemoteClient } from "./hooks/useMobileRemote";
import { diagnostics } from "./diagnostics";
import { useBufferedRuntimeEvents } from "./hooks/useBufferedRuntimeEvents";
import { useRuntimeEventHandler } from "./hooks/useRuntimeEventHandler";
import { useAgentActivityLine } from "./hooks/useAgentActivityLine";
import { useConversationViewport } from "./hooks/useConversationViewport";
import { useFilePathDrop } from "./hooks/useFilePathDrop";
import { toastError } from "./ui/toast";
import { rendererPlatform } from "./platform";
import type { AgentPhase } from "./features/conversation/agentActivity";
import {
  ACTIVE_PROJECT_STORAGE_KEY,
  EMPTY_PROJECT,
  loadOnboarding,
  loadStoredProjects,
  saveMountedProjects,
  uniqueProjects,
} from "./appState";
import { OnboardingScreen } from "./features/onboarding/OnboardingScreen";
import { useOnboarding } from "./features/onboarding/useOnboarding";

type WorkspaceSurface = "conversation" | "skills" | "memory" | "usage";

export default function App(): React.JSX.Element {
  const [projects, setProjects] = useState<ProjectSelection[]>([]);
  const [project, setProject] = useState<ProjectSelection | null>(null);
  const projectRef = useRef<ProjectSelection | null>(project);
  const [sessionsByProject, setSessionsByProject] = useState<Record<string, SessionSummary[]>>({});
  const claudeCode = useClaudeCodeSessions(projects, sessionsByProject);
  const deactivateClaudeCode = useCallback(() => {
    void claudeCode.deactivate().catch((error: unknown) => toastError(error instanceof Error ? error.message : String(error)));
  }, [claudeCode.deactivate]);
  const [snapshot, setSnapshot] = useState<SessionSnapshot>();
  const [conversationMessages, dispatchConversationMessages] = useReducer(
    conversationMessagesReducer,
    EMPTY_CONVERSATION_MESSAGES,
  );
  const messages = useMemo(() => selectConversationMessages(conversationMessages), [conversationMessages]);
  const queuedPrompts = useMemo(() => selectQueuedPrompts(conversationMessages), [conversationMessages]);
  // The composer is created before the send helpers exist; refs keep its
  // keyboard handler pointed at the current queue and promotion helper.
  const queuedPromptsRef = useRef(queuedPrompts);
  queuedPromptsRef.current = queuedPrompts;
  const promoteQueuedPromptRef = useRef<(id: string) => Promise<void>>(async () => undefined);
  const [tools, setTools] = useState<ToolRun[]>([]);
  const [subagents, setSubagents] = useState<SubagentActivity[]>([]);
  const [projectState, setProjectState] = useState<ProjectSnapshot>(EMPTY_PROJECT);
  const [configuration, setConfiguration] = useState<RuntimeConfiguration>();
  const inspector = useWorkspaceInspector(project?.path);
  const [sessionActivity, setSessionActivity] = useState<Record<string, SessionActivityState>>({});
  const [pendingProjectPath, setPendingProjectPath] = useState<string>();
  const [pendingAgentMode, setPendingAgentMode] = useState<AgentMode>("standard");
  const [pendingFast, setPendingFast] = useState(false);
  const draftFast = pendingFast && supportsFast(configuration?.modelId);
  useEffect(() => {
    if (!supportsFast(configuration?.modelId)) setPendingFast(false);
  }, [configuration?.modelId]);
  const [expandedSessionLimits, setExpandedSessionLimits] = useState<Record<string, number>>({});
  const [startingSession, setStartingSession] = useState(false);
  const [restoringSession, setRestoringSession] = useState(false);
  const [expandedProjects, setExpandedProjects] = useState<Set<string>>(new Set());
  const [sshFilesOpen, setSshFilesOpen] = useState(false);
  // While a Claude Code session is shown, the right track belongs to the SSH remote-files panel.
  const sshFilesShown = sshFilesOpen && Boolean(claudeCode.selection?.ssh) && !isRemoteClient();
  const { leftOpen, leftWidth, rightWidth, setLeftOpen, beginResize } = usePanelLayout({
    rightOpen: claudeCode.selection ? sshFilesShown : inspector.state.rightOpen,
    onRightOpenChange: claudeCode.selection ? setSshFilesOpen : inspector.setRightOpen,
  });
  const rightOpen = inspector.state.rightOpen;

  const [agentPhase, setAgentPhase] = useState<AgentPhase>();
  const [settingsOpen, setSettingsOpen] = useState(false);
  // 没走过引导就先走引导。它在的时候工作区一概不渲染。
  const onboarding = useOnboarding();
  const [settingsSection, setSettingsSection] = useState<"models" | "mcp" | "skills" | "appearance">("models");
  const [workspaceSurface, setWorkspaceSurface] = useState<WorkspaceSurface>("conversation");
  const [loading, setLoading] = useState(true);
  const composerSessionKey = snapshot?.session.path
    ?? (pendingProjectPath ? `pending:${pendingProjectPath}` : project?.path ? `pending:${project.path}` : "pending:empty");
  const composer = useComposerController({
    sessionKey: composerSessionKey,
    configuration,
    runtimeId: snapshot?.runtimeId,
    onDraftFastChange: setPendingFast,
    sessionThinkingLevel: snapshot?.pendingModel?.thinkingLevel ?? snapshot?.thinkingLevel ?? configuration?.thinkingLevel,
    onConfigurationChange: setConfiguration,
    // Enter queues; a second Enter on the now-empty composer interjects that
    // message into the running turn instead of waiting for it to finish.
    onEmptyEnter: () => {
      const latest = queuedPromptsRef.current.at(-1);
      if (latest?.status !== "queued") return false;
      void promoteQueuedPromptRef.current(latest.id);
      return true;
    },
    onError: (message) => { if (message) toastError(message); },
  });
  const {
    draft, document: draftDocument, images: draftImages, inputRef, modelMenuOpen, modelChanging,
    restoreDraft, restoreDocument, restoreSubmission, setModelMenuOpen,
    reset: resetComposer, focus: focusComposer, insertPaths: insertComposerPaths,
  } = composer;
  const timelineRef = useRef<HTMLDivElement>(null);
  const shouldAutoScrollRef = useRef(true);
  const snapshotRef = useRef<SessionSnapshot | undefined>(undefined);
  const snapshotCacheRef = useRef(new Map<string, SessionSnapshot>());
  const runtimeSessionRef = useRef(new Map<string, string>());
  const optimisticSessionsRef = useRef(new Map<string, SessionSummary>());
  const selectionRequestRef = useRef(0);
  const sessionRestoreRef = useRef<SessionRestoreController>(undefined);
  useEffect(() => window.coilcoil.onBrowserAgentActivated((scopeId) => {
    if (scopeId !== snapshotRef.current?.session.id) return; // 浏览器作用域就是会话 id
    inspector.openBrowserTab();
  }), [inspector.openBrowserTab]);
  const { fileDragActive, handleFileDragEnter, handleFileDragOver, handleFileDragLeave, handleFileDrop } = useFilePathDrop({
    onInsertPaths: insertComposerPaths,
    onError: (message) => { if (message) toastError(message); },
  });

  const applySnapshot = useCallback((next: SessionSnapshot): void => {
    // Kept at debug level so routine session snapshots do not flood main logs.
    diagnostics.debug("snapshot", "snapshot_applied", {
      sessionPath: next.session.path,
      revision: next.messageRevision,
      messages: next.messages.length,
      queued: next.promptQueue?.length ?? 0,
      running: next.running,
      aborting: next.aborting,
    });
    snapshotRef.current = next;
    if (next.session.path) snapshotCacheRef.current.set(next.session.path, next);
    if (next.runtimeId && next.session.path) runtimeSessionRef.current.set(next.runtimeId, next.session.path);
    setSnapshot(next);
    dispatchConversationMessages({
      type: "snapshot",
      sessionPath: next.session.path,
      messages: next.messages,
      promptQueue: next.promptQueue, steering: next.steering,
      revision: next.messageRevision ?? 0, runtimeId: next.runtimeId,
    });
    setTools(next.tools);
    setSubagents(next.subagents);
    setProjectState(next.project);
    if (next.session.path) {
      setSessionActivity((current) => ({
        ...current,
        [next.session.path]: activityFromSnapshot(next, false, current[next.session.path]?.answering),
      }));
    }
  }, []);

  const prepareConversationView = useCallback((selection: ProjectSelection): void => {
    sessionRestoreRef.current?.cancel();
    setRestoringSession(false);
    selectionRequestRef.current += 1;
    projectRef.current = selection;
    setProject(selection);
    window.localStorage.setItem(ACTIVE_PROJECT_STORAGE_KEY, selection.path);
    setExpandedProjects((current) => new Set(current).add(selection.path));
    setPendingProjectPath(selection.path);
    setWorkspaceSurface("conversation");
    snapshotRef.current = undefined;
    setSnapshot(undefined);
    dispatchConversationMessages({ type: "reset" });
    setTools([]);
    setSubagents([]);
    setProjectState({ ...EMPTY_PROJECT, cwd: selection.path });
    setPendingAgentMode("standard");
    setPendingFast(false);
    // 不清输入框：草稿按会话保存，切走时在这里清空会删掉刚离开的那个会话的草稿。
    setLoading(false);
    shouldAutoScrollRef.current = true;
    focusComposer();
  }, [focusComposer]);

  const startPendingConversation = useCallback((selection: ProjectSelection): void => {
    deactivateClaudeCode();
    prepareConversationView(selection);
  }, [deactivateClaudeCode, prepareConversationView]);

  const applyRuntimeEvent = useRuntimeEventHandler({
    snapshotRef,
    snapshotCacheRef,
    runtimeSessionRef,
    optimisticSessionsRef,
    applySnapshot,
    dispatchConversationMessages,
    restoreDraft,
    restoreDocument,
    restoreSubmission,
    setSnapshot,
    setSessionActivity,
    setConfiguration,
    setSessionsByProject,
    setAgentPhase,
    setTools,
    setProjectState,
    setSubagents,
  });
  // Streaming arrives token by token; applying it token by token is what used to
  // starve the renderer in long conversations. See useBufferedRuntimeEvents.
  const runtimeEventHandlerRef = useRef(applyRuntimeEvent);
  runtimeEventHandlerRef.current = applyRuntimeEvent;
  sessionRestoreRef.current ??= new SessionRestoreController(
    ({ event, runtimeId, deltaParts }) => runtimeEventHandlerRef.current(event, runtimeId, deltaParts),
    (runtimeId) => runtimeSessionRef.current.get(runtimeId),
  );
  const handleRuntimeEvent = useBufferedRuntimeEvents(useCallback((event, runtimeId, deltaParts) => {
    sessionRestoreRef.current!.handle({ event, runtimeId, deltaParts });
  }, []));

  const activateProject = useCallback(async (selection: ProjectSelection): Promise<void> => {
    deactivateClaudeCode();
    sessionRestoreRef.current?.cancel();
    setRestoringSession(false);
    const requestId = ++selectionRequestRef.current;
    projectRef.current = selection;
    setProject(selection);
    window.localStorage.setItem(ACTIVE_PROJECT_STORAGE_KEY, selection.path);
    setExpandedProjects((current) => new Set(current).add(selection.path));
    setPendingAgentMode("standard");
    setPendingFast(false);
    setLoading(true);
    setPendingProjectPath(undefined);
    snapshotRef.current = undefined;
    setSnapshot(undefined);
    dispatchConversationMessages({ type: "reset" });
    setTools([]);
    setSubagents([]);
    setProjectState({ ...EMPTY_PROJECT, cwd: selection.path });
    try {
      const { sessions, snapshot } = await window.coilcoil.request<WorkspaceSnapshot>({ type: "open_workspace", cwd: selection.path });
      if (requestId !== selectionRequestRef.current) return;
      setSessionsByProject((current) => ({ ...current, [selection.path]: sessions }));
      if (snapshot) {
        applySnapshot(snapshot);
      } else {
        // Keep the project open with a blank composer. The first prompt will
        // create a session; restoring a workspace must not pick a pinned tab.
        setPendingProjectPath(selection.path);
      }
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : String(caught);
      if (requestId === selectionRequestRef.current && message !== SESSION_OPEN_SUPERSEDED_ERROR) toastError(message);
    } finally {
      if (requestId === selectionRequestRef.current) {
        setLoading(false);
        focusComposer();
      }
    }
  }, [applySnapshot, focusComposer, deactivateClaudeCode]);

  useEffect(() => {
    document.documentElement.dataset.platform = rendererPlatform();
    const unsubscribe = window.coilcoil.onRuntimeEvent(handleRuntimeEvent);
    void (async () => {
      try {
        const bootstrapPromise = window.coilcoil.request<RuntimeBootstrap>({ type: "bootstrap" }).then((bootstrap) => {
          setConfiguration(bootstrap.configuration);
          return bootstrap;
        });
        const home = await window.coilcoil.homeProject();
        const mounted = uniqueProjects([home, ...loadStoredProjects()]);
        setProjects(mounted);
        const activePath = window.localStorage.getItem(ACTIVE_PROJECT_STORAGE_KEY);
        const activeProject = mounted.find((item) => item.path === activePath) ?? home;
        setExpandedProjects(new Set([activeProject.path]));
        const [bootstrap] = await Promise.all([bootstrapPromise, activateProject(activeProject)]);
        // Load inactive workspaces only after the active workspace is interactive so
        // cold startup never starves the visible pane behind background listings.
        void (async () => {
          for (const item of mounted.filter((entry) => entry.path !== activeProject.path)) {
            const listed = await window.coilcoil.request<SessionSummary[]>({ type: "list_sessions", cwd: item.path }).catch(() => undefined);
            if (listed) setSessionsByProject((current) => ({ ...current, [item.path]: listed }));
          }
        })();
        // 一个模型都没配就直接把设置推到脸上——这是引导出现之前的老做法。引导自己
        // 有配置模型那一步，正在走引导的时候不要抢。
        if (!bootstrap.configuration.configuredProviders.length && loadOnboarding() !== undefined) setSettingsOpen(true);
      } catch (caught) {
        toastError(caught instanceof Error ? caught.message : String(caught));
        setLoading(false);
      }
    })();
    return () => { unsubscribe(); sessionRestoreRef.current?.cancel(false); };
  }, [activateProject, handleRuntimeEvent]);

  const activityLine = useAgentActivityLine(snapshot?.running ?? false, agentPhase);
  const { handleTimelineScroll } = useConversationViewport({
    timelineRef,
    shouldAutoScrollRef,
    messages,
    tools,
    running: snapshot?.running ?? false,
    settingsOpen,
    conversationVisible: workspaceSurface === "conversation",
    conversationKey: snapshot?.session.path ?? pendingProjectPath ?? project?.path,
    loading,
  });

  const inspecting = !settingsOpen && !onboarding.active && rightOpen && workspaceSurface === "conversation"
    && inspector.state.activeTabId === "runtime";
  useEffect(() => {
    const runtimeId = snapshot?.runtimeId;
    if (!inspecting || !runtimeId) return;
    let cancelled = false;
    void window.coilcoil.request<SessionSnapshot["runtimeInspection"]>({ type: "get_runtime_inspection" }, runtimeId)
      .then((inspection) => {
        if (!cancelled && inspection) runtimeEventHandlerRef.current({ type: "runtime_inspection_updated", inspection }, runtimeId);
      })
      .catch((caught) => {
        if (!cancelled) toastError(caught instanceof Error ? caught.message : String(caught));
      });
    return () => { cancelled = true; };
  }, [inspecting, snapshot?.runtimeId]);

  useEffect(() => {
    const handler = (event: globalThis.KeyboardEvent): void => {
      // Native CLI bindings (including Ctrl+N) belong to xterm, not the Coil composer.
      if (event.target instanceof Element && event.target.closest(".claude-code-terminal")) return;
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "n") {
        event.preventDefault();
        if (projectRef.current) void startNewConversation();
      }
      if ((event.metaKey || event.ctrlKey) && event.key === ",") {
        event.preventDefault();
        setSettingsOpen(true);
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  });

  const combinedSessionActivity = useMemo(() => ({ ...sessionActivity, ...claudeCode.activity }), [sessionActivity, claudeCode.activity]);
  useDockBadge(combinedSessionActivity);

  const activeConversation = claudeCode.selection?.session ?? snapshot?.session;
  const running = snapshot?.running ?? false;
  const sessionModel = snapshot?.pendingModel ?? snapshot?.model;
  const selectedModel = configuration?.models.find((model) => sessionModel
    ? model.provider === sessionModel.provider && model.id === sessionModel.id
    : model.provider === configuration.provider && model.id === configuration.modelId);
  const modelConfigured = Boolean(
    selectedModel && configuration?.configuredProviders.includes(selectedModel.provider),
  );
  const draftRuntime = useDraftRuntime(
    pendingProjectPath, selectionRequestRef.current, inspecting,
    pendingAgentMode, modelConfigured && selectedModel && configuration ? {
      provider: selectedModel.provider, modelId: selectedModel.id, thinkingLevel: configuration.thinkingLevel,
    } : undefined,
  );
  const timeline = useMemo(
    () => buildConversationTimeline(messages, tools, subagents, projectState.planApproval, snapshot?.runtimeInspection),
    [messages, projectState.planApproval, snapshot?.runtimeInspection, subagents, tools],
  );

  const openProject = async (): Promise<void> => {
    const selection = await window.coilcoil.selectProject();
    if (!selection) return;
    const next = uniqueProjects([...projects, selection]);
    setProjects(next);
    saveMountedProjects(next);
    setSessionsByProject((current) => ({ ...current, [selection.path]: current[selection.path] ?? [] }));
    startPendingConversation(selection);
    void window.coilcoil.request<SessionSummary[]>({ type: "list_sessions", cwd: selection.path })
      .then((sessions) => setSessionsByProject((current) => ({ ...current, [selection.path]: sessions })))
      .catch((caught) => toastError(caught instanceof Error ? caught.message : String(caught)));
  };

  const removeProject = (target: ProjectSelection): void => {
    if (target.kind === "home") return;
    setProjects((current) => {
      const next = current.filter((item) => item.path !== target.path);
      saveMountedProjects(next);
      return next;
    });
    setExpandedProjects((current) => { const next = new Set(current); next.delete(target.path); return next; });
  };

  const startNewConversation = (owner = projectRef.current): void => {
    if (!owner) return;
    startPendingConversation(owner);
  };

  const startClaudeCodeConversation = async (owner = projectRef.current): Promise<void> => {
    if (!owner) return;
    if (!claudeCode.availability?.available) {
      toastError(claudeCode.availability?.reason ?? "正在检测 Claude Code，请稍后重试。");
      return;
    }
    prepareConversationView(owner);
    setPendingProjectPath(undefined);
    await claudeCode.open(owner.path);
  };

  const startClaudeCodeSshConversation = async (owner: ProjectSelection, ssh: ClaudeCodeSshTarget): Promise<void> => {
    prepareConversationView(owner);
    setPendingProjectPath(undefined);
    const result = await claudeCode.open(owner.path, undefined, ssh);
    if (result.status === "failed") throw new Error(result.error);
    if (result.status === "cancelled") throw new Error("会话选择已切换，请重新启动。");
  };

  const openConversation = async (owner: ProjectSelection, session: SessionSummary): Promise<void> => {
    if (session.engine === "claude-code") {
      prepareConversationView(owner);
      setPendingProjectPath(undefined);
      await claudeCode.open(owner.path, session);
      return;
    }
    deactivateClaudeCode();
    shouldAutoScrollRef.current = true;
    setWorkspaceSurface("conversation");
    sessionRestoreRef.current?.cancel();
    const requestId = ++selectionRequestRef.current;
    const cached = snapshotCacheRef.current.get(session.path);
    setLoading(!cached);
    setRestoringSession(true);
    setPendingProjectPath(undefined);
    shouldAutoScrollRef.current = true;
    try {
      projectRef.current = owner;
      setProject(owner);
      window.localStorage.setItem(ACTIVE_PROJECT_STORAGE_KEY, owner.path);
      if (cached) applySnapshot(cached);
      else {
        snapshotRef.current = undefined;
        setSnapshot(undefined);
        dispatchConversationMessages({ type: "reset" });
        setTools([]);
        setSubagents([]);
        setProjectState({ ...EMPTY_PROJECT, cwd: owner.path });
      }
      await sessionRestoreRef.current!.restore(session.path, cached?.runtimeId,
        () => window.coilcoil.request<SessionSnapshot>({ type: "open_session", cwd: owner.path, sessionPath: session.path }),
        (opened) => { if (requestId === selectionRequestRef.current) applySnapshot(opened); });
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : String(caught);
      if (requestId === selectionRequestRef.current && message !== SESSION_OPEN_SUPERSEDED_ERROR) toastError(message);
    } finally {
      if (requestId === selectionRequestRef.current) { setLoading(false); setRestoringSession(false); }
    }
  };
  // The bubble hands its conversation over by path; the runtime is already shared.
  useBubbleHandoff({ projects, sessionsByProject, openConversation, onError: toastError });
  const { openWorkspaceChief, openSessionTarget } = useWorkspaceChief({
    projects, sessionsByProject, projectRef, snapshotRef, snapshotCacheRef, optimisticSessionsRef, selectionRequestRef,
    sessionRestoreRef, shouldAutoScrollRef, setProject, setSessionsByProject, setExpandedProjects,
    setWorkspaceSurface, setPendingProjectPath, setLoading, setRestoringSession, setSnapshot,
    dispatchConversationMessages, setTools, setSubagents, setProjectState, applySnapshot,
    deactivateClaudeCode, focusComposer, openConversation,
  });

  const {
    archiveConversation, deleteConversation: deleteCoilConversation, deleteWorkspaceData,
    renameConversation, pinConversation, forkConversation, moveConversation, reorderProjects,
  } = useConversationActions({
    projects, sessionsByProject, sessionActivity, projectRef, snapshotRef, snapshotCacheRef,
    runtimeSessionRef, optimisticSessionsRef, setProjects, setSessionsByProject, setSessionActivity,
    setExpandedProjects, startPendingConversation, openConversation, removeProject,
  });

  const deleteConversation = useCallback(async (owner: ProjectSelection, session: SessionSummary): Promise<void> => {
    if (session.engine !== "claude-code") return deleteCoilConversation(owner, session);
    try { await claudeCode.remove(owner.path, session); }
    catch (error) { toastError(error instanceof Error ? error.message : String(error)); }
  }, [deleteCoilConversation, claudeCode.remove]);

  const {
    cancelQueuedPrompt, promoteQueuedPrompt, abortRun, stopBackgroundMonitor, stopSubagent, resumeSubagent,
  } = useSessionControls(snapshot?.runtimeId);
  promoteQueuedPromptRef.current = promoteQueuedPrompt;

  const rewindPrompt = async (message: ChatMessage, text: string, images: PromptImage[], promptDocument: PromptDocument, restoreCode: boolean): Promise<void> => {
    if (!message.entryId || !snapshot?.runtimeId) return;
    const previousConversationMessages = conversationMessages;
    const previousTools = tools;
    const clientMessageId = `client-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    const pendingMessage: ChatMessage = {
      id: clientMessageId,
      order: message.order,
      role: "user",
      text,
      promptDocument,
      images,
      timestamp: Date.now(),
      status: "running",
    };
    dispatchConversationMessages({ type: "truncate", order: message.order });
    dispatchConversationMessages({ type: "queue", message: pendingMessage, sessionPath: snapshot.session.path });
    setTools((current) => current.filter((item) => item.order < message.order));
    shouldAutoScrollRef.current = true;
    try {
      await window.coilcoil.request({ type: "rewind_prompt", entryId: message.entryId, text, promptDocument, images, clientMessageId, restoreCode }, snapshot.runtimeId);
    } catch (caught) {
      dispatchConversationMessages({ type: "restore", state: previousConversationMessages });
      setTools(previousTools);
      toastError(caught instanceof Error ? caught.message : String(caught));
    }
  };

  const approvePlan = async (planId: string, target: PlanExecutionTarget, agent?: string): Promise<PlanApprovalState> => {
    if (!snapshot?.runtimeId) throw new Error("当前会话尚未准备好。");
    const plan = await window.coilcoil.request<PlanApprovalState>({ type: "approve_plan", planId, target, agent }, snapshot.runtimeId);
    setProjectState((current) => ({ ...current, planApproval: plan }));
    return plan;
  };

  const rejectPlan = async (planId: string): Promise<PlanApprovalState> => {
    if (!snapshot?.runtimeId) throw new Error("当前会话尚未准备好。");
    const plan = await window.coilcoil.request<PlanApprovalState>({ type: "reject_plan", planId }, snapshot.runtimeId);
    setProjectState((current) => ({ ...current, planApproval: plan }));
    return plan;
  };

  const submitPrompt = createPromptSubmissionHandler({
    project, pendingProjectPath, pendingAgentMode, draftRuntimeId: draftRuntime?.runtimeId, draftFast,
    draftRuntimeError: draftRuntime?.error, draftRuntimeBusy: draftRuntime?.busy,
    startingSession, loading: loading || restoringSession || modelChanging, modelConfigured,
    configuration, selectedModel, draft, draftDocument, draftImages, composerSessionKey,
    snapshotRef, selectionRequestRef,
  }, {
    request: (command, runtimeId) => window.coilcoil.request(command, runtimeId),
    resetComposer, restoreSubmission, setSettingsOpen, setStartingSession,
    openRuntimeTab: () => inspector.openRuntimeTab(),
    scrollToBottom: () => { shouldAutoScrollRef.current = true; },
    queue: (message, sessionPath) => dispatchConversationMessages({ type: "queue", message, sessionPath }),
    reject: (id) => dispatchConversationMessages({ type: "reject", id }),
    created: (created, summary, clientMessageId, selected) => {
      const path = summary.path;
      if (path) {
        snapshotCacheRef.current.set(path, created);
        optimisticSessionsRef.current.set(path, summary);
        if (created.runtimeId) runtimeSessionRef.current.set(created.runtimeId, path);
        setSessionActivity((current) => ({ ...current, [path]: { runtimeId: created.runtimeId, running: true, unread: false } }));
      }
      setSessionsByProject((current) => ({ ...current, [summary.cwd]: upsertSessionSummary(current[summary.cwd] ?? [], summary) }));
      if (!selected) return;
      dispatchConversationMessages({ type: "bind_session", id: clientMessageId, sessionPath: path });
      snapshotRef.current = created;
      setSnapshot(created);
      setTools(created.tools);
      setSubagents(created.subagents);
      setProjectState(created.project);
      setPendingProjectPath(undefined);
    },
    creationFailed: (path) => setSessionActivity((current) => ({
      ...current, [path]: { ...current[path], running: false, unread: false },
    })),
    error: toastError,
  });

  if (onboarding.active) {
    return <OnboardingScreen
      configuration={configuration} onConfigurationSaved={setConfiguration}
      runtimeId={snapshot?.runtimeId} cwd={project?.path} projects={projects}
      onOpenProject={() => { void openProject(); }} onDone={onboarding.finish}
    />;
  }

  if (settingsOpen) {
    return <SettingsDialog
      configuration={configuration} open onSaved={setConfiguration}
      runtimeId={snapshot?.runtimeId} cwd={project?.path} initialSection={settingsSection}
      onReplayOnboarding={() => { setSettingsOpen(false); onboarding.replay(); }}
      onClose={() => { shouldAutoScrollRef.current = true; setSettingsOpen(false); }}
    />;
  }

  return (
    <AppView
      controller={{
        projects, project, activeConversation, pendingProjectPath, sessionsByProject: claudeCode.sessions,
        sessionActivity: combinedSessionActivity, expandedProjects, expandedSessionLimits, snapshot,
        leftOpen, leftWidth, rightOpen, rightWidth, sshFilesOpen, setSshFilesOpen, workspaceSurface, loading,
        timeline, queuedPrompts, running, activityLine, projectState, subagents, draftRuntime, draftFast,
        startingSession: startingSession || restoringSession, configuration, selectedModel, fileDragActive, timelineRef,
        agentMode: snapshot?.agentMode ?? pendingAgentMode, agentModeLocked: Boolean(snapshot) || startingSession, setPendingAgentMode,
        shouldAutoScrollRef, composer, inspector, setExpandedProjects,
        setExpandedSessionLimits, setSessionsByProject, setWorkspaceSurface,
        setSettingsOpen, setSettingsSection, setLeftOpen, beginResize,
        startNewConversation, startClaudeCodeConversation, startClaudeCodeSshConversation,
        claudeCodeAvailability: claudeCode.availability, claudeCodeSelection: claudeCode.selection,
        resumeClaudeCode: () => { const selection = claudeCode.selection; if (selection) void claudeCode.open(selection.cwd, selection.session, selection.session ? undefined : selection.ssh); },
        deactivateClaudeCode, openProject, removeProject, openConversation, openWorkspaceChief, openSessionTarget,
        archiveConversation, deleteConversation, deleteWorkspaceData, renameConversation,
        pinConversation, forkConversation, moveConversation, reorderProjects,
        rewindPrompt, cancelQueuedPrompt, promoteQueuedPrompt, abortRun, stopBackgroundMonitor, stopSubagent, resumeSubagent,
        approvePlan, rejectPlan, submitPrompt, handleTimelineScroll,
        handleFileDragEnter, handleFileDragOver, handleFileDragLeave, handleFileDrop,
      }}
    />
  );
}
