import { FolderTree, PanelLeft, PanelRight } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { isRemoteClient, MOBILE_DECK_QUERY } from "./hooks/useMobileRemote";

import type {
  ComponentProps,
  Dispatch,
  FormEvent,
  MutableRefObject,
  SetStateAction,
} from "react";
import type {
  AgentMode,
  ChatMessage,
  PlanApprovalState,
  PlanExecutionTarget,
  ProjectSelection,
  ProjectSnapshot,
  PromptDocument,
  PromptImage,
  RuntimeConfiguration,
  SessionSnapshot,
  SessionSummary,
  BackgroundMonitor,
  SubagentActivity,
} from "@coilcoil/runtime-protocol";
import type { BrowserElementSelection } from "../../shared/desktop-api";
import { browserScopeId } from "./features/browser/useBrowserTabs";
import { useInAppBrowserLinks } from "./features/browser/useInAppBrowserLinks";
import { ConversationPane } from "./features/conversation/ConversationPane";
import type { MarkdownSessionTarget } from "./features/conversation/markdownFileLinks";
import { MemoryWorkspace } from "./features/memory/MemoryWorkspace";
import { SkillsWorkspace } from "./features/settings/SkillsWorkspace";
import { SETTINGS_FEATURES } from "./features/settings/settingsFeatures";
import { WorkspaceInspector } from "./features/inspector/WorkspaceInspector";
import { useWorkspaceInspector } from "./features/inspector/useWorkspaceInspector";
import type { DraftRuntime } from "./features/runtime/useDraftRuntime";
import {
  WorkspaceSidebar,
} from "./features/workspaces/WorkspaceSidebar";
import type { SessionActivityState } from "./features/workspaces/sessionActivity";
import type { useComposerController } from "./features/composer/useComposerController";
import type { usePanelLayout } from "./hooks/usePanelLayout";
import { toastError } from "./ui/toast";
import type { ClaudeCodeAvailability, ClaudeCodeSshTarget } from "../../shared/claude-code";
import type { ClaudeCodeSelection } from "./features/claude-code/useClaudeCodeSessions";
import { ClaudeCodeTerminalPane } from "./features/claude-code/ClaudeCodeTerminalPane";
import { SshClaudeCodeDialog } from "./features/claude-code/SshClaudeCodeDialog";
import { RemoteFilesPanel } from "./features/remote-files/RemoteFilesPanel";
import { WindowDragBar } from "./ui/WindowDragBar";
import { UsageDashboard } from "./features/usage/UsageDashboard";
import { countFeature } from "./featureUse";

type WorkspaceSurface = "conversation" | "skills" | "memory" | "usage";
type ConversationProps = ComponentProps<typeof ConversationPane>;


export interface AppViewController {
  projects: ProjectSelection[];
  project: ProjectSelection | null;
  activeConversation?: SessionSummary;
  pendingProjectPath?: string;
  sessionsByProject: Record<string, SessionSummary[]>;
  sessionActivity: Record<string, SessionActivityState>;
  expandedProjects: Set<string>;
  expandedSessionLimits: Record<string, number>;
  snapshot?: SessionSnapshot;
  draftRuntime?: DraftRuntime;
  draftFast?: boolean;
  leftOpen: boolean;
  leftWidth: number;
  rightOpen: boolean;
  rightWidth: number;
  /** The SSH remote-files panel; it takes the right track while an SSH Claude Code session is shown. */
  sshFilesOpen: boolean;
  setSshFilesOpen(open: boolean): void;
  workspaceSurface: WorkspaceSurface;
  loading: boolean;
  timeline: ConversationProps["timeline"];
  queuedPrompts: ChatMessage[];
  running: boolean;
  activityLine: string;
  projectState: ProjectSnapshot;
  subagents: SubagentActivity[];
  startingSession: boolean;
  configuration?: RuntimeConfiguration;
  selectedModel: ConversationProps["selectedModel"];
  agentMode: AgentMode;
  agentModeLocked: boolean;
  fileDragActive: boolean;
  timelineRef: ConversationProps["timelineRef"];
  shouldAutoScrollRef: MutableRefObject<boolean>;
  composer: ReturnType<typeof useComposerController>;
  inspector: ReturnType<typeof useWorkspaceInspector>;
  setExpandedProjects: Dispatch<SetStateAction<Set<string>>>;
  setExpandedSessionLimits: Dispatch<SetStateAction<Record<string, number>>>;
  setSessionsByProject: Dispatch<SetStateAction<Record<string, SessionSummary[]>>>;
  setWorkspaceSurface: Dispatch<SetStateAction<WorkspaceSurface>>;
  setSettingsOpen: Dispatch<SetStateAction<boolean>>;
  setSettingsSection: Dispatch<SetStateAction<"models" | "mcp" | "skills" | "appearance">>;
  setPendingAgentMode: Dispatch<SetStateAction<AgentMode>>;
  setLeftOpen(open: boolean): void;
  beginResize: ReturnType<typeof usePanelLayout>["beginResize"];
  startNewConversation(owner?: ProjectSelection): void;
  startClaudeCodeConversation(owner?: ProjectSelection): Promise<void>;
  startClaudeCodeSshConversation(owner: ProjectSelection, ssh: ClaudeCodeSshTarget): Promise<void>;
  claudeCodeAvailability?: ClaudeCodeAvailability;
  claudeCodeSelection?: ClaudeCodeSelection;
  resumeClaudeCode(): void;
  deactivateClaudeCode(): void;
  openProject(): Promise<void>;
  removeProject(owner: ProjectSelection): void;
  openConversation(owner: ProjectSelection, session: SessionSummary): Promise<void>;
  openWorkspaceChief(owner: ProjectSelection): Promise<void>;
  openSessionTarget(target: MarkdownSessionTarget): Promise<void>;
  archiveConversation(owner: ProjectSelection, session: SessionSummary): Promise<void>;
  deleteConversation(owner: ProjectSelection, session: SessionSummary): Promise<void>;
  deleteWorkspaceData(owner: ProjectSelection): Promise<void>;
  renameConversation(owner: ProjectSelection, session: SessionSummary, name: string): Promise<void>;
  pinConversation(owner: ProjectSelection, session: SessionSummary, pinned: boolean): Promise<void>;
  forkConversation(owner: ProjectSelection, session: SessionSummary): Promise<void>;
  moveConversation(owner: ProjectSelection, session: SessionSummary, target: ProjectSelection): Promise<void>;
  reorderProjects(fromPath: string, toPath: string): void;
  rewindPrompt(message: ChatMessage, text: string, images: PromptImage[], document: PromptDocument, restoreCode: boolean): Promise<void>;
  cancelQueuedPrompt(id: string): Promise<void>;
  promoteQueuedPrompt(id: string): Promise<void>;
  abortRun(): Promise<void>;
  stopBackgroundMonitor(monitor: BackgroundMonitor): Promise<void>;
  stopSubagent(activity: SubagentActivity): Promise<void>;
  resumeSubagent(activity: SubagentActivity): Promise<void>;
  approvePlan(planId: string, target: PlanExecutionTarget, agent?: string): Promise<PlanApprovalState>;
  rejectPlan(planId: string): Promise<PlanApprovalState>;
  submitPrompt(event?: FormEvent, intent?: "queue" | "steer", override?: string, overrideImages?: PromptImage[]): Promise<void>;
  handleTimelineScroll(): void;
  handleFileDragEnter: ConversationProps["onDragEnter"];
  handleFileDragOver: ConversationProps["onDragOver"];
  handleFileDragLeave: ConversationProps["onDragLeave"];
  handleFileDrop: ConversationProps["onDrop"];
}

export function AppView({ controller }: { controller: AppViewController }): React.JSX.Element {
  const {
    projects, project, activeConversation, pendingProjectPath, sessionsByProject,
    sessionActivity, expandedProjects, expandedSessionLimits, snapshot,
    leftOpen, leftWidth, rightOpen, rightWidth, sshFilesOpen, setSshFilesOpen, workspaceSurface, loading,
    timeline, queuedPrompts, running, activityLine, projectState, subagents,
    startingSession, configuration, selectedModel, agentMode, agentModeLocked, fileDragActive, timelineRef, draftRuntime, draftFast,
    shouldAutoScrollRef, composer, inspector, setExpandedProjects,
    setExpandedSessionLimits, setSessionsByProject, setWorkspaceSurface,
    setSettingsOpen, setSettingsSection, setPendingAgentMode, setLeftOpen, beginResize,
    startNewConversation, startClaudeCodeConversation, startClaudeCodeSshConversation, claudeCodeAvailability, claudeCodeSelection, resumeClaudeCode, deactivateClaudeCode, openProject, removeProject, openConversation, openWorkspaceChief, openSessionTarget,
    archiveConversation, deleteConversation, deleteWorkspaceData,
    renameConversation, pinConversation, forkConversation,
    moveConversation, reorderProjects,
    rewindPrompt, cancelQueuedPrompt, promoteQueuedPrompt, abortRun, stopBackgroundMonitor, stopSubagent, resumeSubagent,
    approvePlan, rejectPlan, submitPrompt, handleTimelineScroll,
    handleFileDragEnter, handleFileDragOver, handleFileDragLeave, handleFileDrop,
  } = controller;
  const {
    draft, document: draftDocument, images: draftImages, inputRef, modelMenuOpen, modelChanging,
    setDocument: setDraftDocument, setImages: setDraftImages, setModelMenuOpen,
    insertBrowserElement,
  } = composer;
  const shellRef = useRef<HTMLElement | null>(null);
  const [sshProject, setSshProject] = useState<ProjectSelection>();
  /* A workspace pane is mounted on demand. Align the motion state in a layout
     effect, before the browser paints the newly mounted pane. A normal effect
     would leave one paint where the pane can still use the grid's static
     origin, which is the top-left flash seen on Skills/Memory. */
  const [motionReadySurface, setMotionReadySurface] = useState<WorkspaceSurface>(workspaceSurface);
  useLayoutEffect(() => {
    if (motionReadySurface === workspaceSurface) return;
    setMotionReadySurface(workspaceSurface);
  }, [motionReadySurface, workspaceSurface]);
  const workspaceLayoutPending = motionReadySurface !== workspaceSurface;

  const [inspectorAddControlTarget, setInspectorAddControlTarget] = useState<HTMLDivElement | null>(null);
  const mobileRemote = isRemoteClient() && window.matchMedia(MOBILE_DECK_QUERY).matches;
  // Uploads and downloads use this computer's file dialogs, so the panel is desktop-only.
  const sshFilesTarget = workspaceSurface === "conversation" && !isRemoteClient() ? claudeCodeSelection?.ssh : undefined;
  const sshFilesVisible = Boolean(sshFilesTarget) && sshFilesOpen;
  const shellRightOpen = claudeCodeSelection && workspaceSurface === "conversation" ? sshFilesVisible : rightOpen;
  const attachBrowserElement = (selection: BrowserElementSelection): void => {
    insertBrowserElement(selection);
    composer.focus();
  };
  // On a phone the three panes are one horizontal snap track, and its natural
  // resting place is the first pane — the sidebar. The conversation is what the
  // app opens on, so the track starts one pane in, leaving the sidebar a swipe
  // to the left and the inspector a swipe to the right.
  useEffect(() => {
    const shell = shellRef.current;
    if (!shell || !isRemoteClient() || !window.matchMedia(MOBILE_DECK_QUERY).matches) return;
    const frame = window.requestAnimationFrame(() => {
      shell.scrollLeft = shell.clientWidth;
    });
    return () => window.cancelAnimationFrame(frame);
  }, []);

  useInAppBrowserLinks({
    scopeId: browserScopeId(snapshot, project?.path),
    openBrowser: inspector.openBrowserTab,
    openFile: inspector.openFilePath,
    openSession: (target) => { countFeature("session.open"); void openSessionTarget(target); },
    reportError: toastError,
  });

  return (
    <main
      ref={shellRef}
      className={`app-shell workspace-${workspaceSurface} ${motionReadySurface === workspaceSurface ? "workspace-motion-ready" : ""} ${leftOpen ? "" : "left-collapsed"} ${shellRightOpen ? "" : "right-collapsed"} ${sshFilesVisible ? "ssh-files-open" : ""}`}
      style={{ "--sidebar-width": `${leftWidth}px`, "--inspector-width": `${rightWidth}px` } as React.CSSProperties}
    >
      {/* 固定的全窗口顶栏拖动层不跟随三栏布局移动，避免侧栏动画后 Electron 继续使用旧矩形。 */}
      <WindowDragBar className="app-window-drag-region" />
      <WorkspaceSidebar
        projects={projects}
        activeProject={project}
        activeSessionId={activeConversation?.id}
        activeSessionPath={activeConversation?.path}
        activeSessionRole={pendingProjectPath ? undefined : activeConversation?.role}
        sessionsByProject={sessionsByProject}
        sessionActivity={sessionActivity}
        expandedProjects={expandedProjects}
        expandedSessionLimits={expandedSessionLimits}
        modelLabel={claudeCodeSelection ? "Claude Code" : snapshot?.model ? `${snapshot.model.provider}/${snapshot.model.name}` : "本地 Agent"}
        onNewConversation={startNewConversation}
        onNewClaudeCodeConversation={(owner) => { void startClaudeCodeConversation(owner); }}
        onNewClaudeCodeSshConversation={(owner) => setSshProject(owner ?? project ?? undefined)}
        claudeCodeAvailability={claudeCodeAvailability}
        onOpenProject={() => { void openProject(); }}
        onToggleProject={(path) => setExpandedProjects((current) => {
          const next = new Set(current);
          if (next.has(path)) next.delete(path); else next.add(path);
          return next;
        })}
        onShowMoreSessions={(path, limit) => setExpandedSessionLimits((current) => ({ ...current, [path]: limit }))}
        onOpenWorkspaceChief={(owner) => { countFeature("chief.open"); void openWorkspaceChief(owner); }}
        onOpenConversation={(owner, session) => { countFeature(session.engine === "claude-code" ? "claude.continue" : "session.open"); void openConversation(owner, session); }}
        onArchiveConversation={(owner, session) => { void archiveConversation(owner, session); }}
        onDeleteConversation={(owner, session) => { void deleteConversation(owner, session); }}
        onDeleteWorkspaceData={(owner) => { void deleteWorkspaceData(owner); }}
        onRenameConversation={renameConversation}
        onPinConversation={(owner, session, pinned) => { void pinConversation(owner, session, pinned); }}
        onForkConversation={(owner, session) => { void forkConversation(owner, session); }}
        onMoveConversation={(owner, session, target) => { void moveConversation(owner, session, target); }}
        onReorderProjects={(from, to) => { countFeature("workspace.reorder"); reorderProjects(from, to); }}
        onRestoreSessions={(owner, sessions) => setSessionsByProject((current) => ({ ...current, [owner.path]: sessions }))}
        skillsOpen={workspaceSurface === "skills"}
        onOpenSkills={() => { countFeature("skills.open"); deactivateClaudeCode(); setModelMenuOpen(false); setWorkspaceSurface("skills"); }}
        memoryOpen={workspaceSurface === "memory"}
        onOpenMemory={() => { countFeature("memory.open"); deactivateClaudeCode(); setModelMenuOpen(false); setWorkspaceSurface("memory"); }}
        usageOpen={workspaceSurface === "usage"}
        onOpenUsage={() => { countFeature("usage.open"); deactivateClaudeCode(); setModelMenuOpen(false); setWorkspaceSurface("usage"); }}
        onOpenSettings={() => { countFeature(SETTINGS_FEATURES.models); setSettingsSection("models"); setSettingsOpen(true); }}
        onRemoveProject={(owner) => { countFeature("workspace.remove"); removeProject(owner); }}
        onError={(message) => { if (message) toastError(message); }}
      />
      {sshProject ? <SshClaudeCodeDialog key={sshProject.path} open workspacePath={sshProject.path}
        onClose={() => setSshProject(undefined)} onStart={target => startClaudeCodeSshConversation(sshProject, target)} /> : null}
      {leftOpen ? <div className="panel-resizer left-resizer" role="separator" aria-label="调整左侧栏宽度" aria-orientation="vertical" onPointerDown={(event) => beginResize("left", event)} /> : null}

      {workspaceSurface === "skills" ? (
        <SkillsWorkspace
          runtimeId={snapshot?.runtimeId}
          cwd={project?.path}
          layoutPending={workspaceLayoutPending}
          onClose={() => { shouldAutoScrollRef.current = true; setWorkspaceSurface("conversation"); }}
        />
      ) : workspaceSurface === "memory" ? (
        <MemoryWorkspace
          runtimeId={snapshot?.runtimeId}
          cwd={project?.path}
          layoutPending={workspaceLayoutPending}
          onClose={() => { shouldAutoScrollRef.current = true; setWorkspaceSurface("conversation"); }}
        />
      ) : workspaceSurface === "usage" ? (
        <UsageDashboard onBack={() => setWorkspaceSurface("conversation")} />
      ) : claudeCodeSelection ? (
        <>
          <ClaudeCodeTerminalPane
            selection={claudeCodeSelection}
            onResume={resumeClaudeCode}
            headerActions={sshFilesTarget ? (
              <button
                className="icon-button claude-code-files-toggle no-drag"
                type="button"
                title={sshFilesOpen ? "收起远程文件" : "远程文件"}
                aria-label={sshFilesOpen ? "收起远程文件" : "展开远程文件"}
                aria-pressed={sshFilesOpen}
                onClick={() => { if (!sshFilesOpen) countFeature("sshfiles.open"); setSshFilesOpen(!sshFilesOpen); }}
              >
                <FolderTree size={17} />
              </button>
            ) : null}
          />
          {/* Mounted while hidden so the tree and its cache survive a toggle; keyed by host and directory. */}
          {sshFilesTarget ? (
            <RemoteFilesPanel
              key={`${sshFilesTarget.hostAlias}\0${sshFilesTarget.remoteCwd}`}
              target={sshFilesTarget}
              open={sshFilesOpen}
              onClose={() => setSshFilesOpen(false)}
            />
          ) : null}
          {sshFilesVisible ? <div className="panel-resizer right-resizer" role="separator" aria-label="调整远程文件栏宽度" aria-orientation="vertical" onPointerDown={(event) => beginResize("right", event)} /> : null}
        </>
      ) : (
        <>
          <ConversationPane
            fileDragActive={fileDragActive}
            layoutPending={workspaceLayoutPending}
            pendingProjectPath={pendingProjectPath}
            activeConversation={activeConversation}
            project={project}
            loading={loading}
            timeline={timeline}
            queuedPrompts={queuedPrompts}
            onCancelQueuedPrompt={(id) => { void cancelQueuedPrompt(id); }}
            onPromoteQueuedPrompt={(id) => { void promoteQueuedPrompt(id); }}
            onStopMonitor={stopBackgroundMonitor}
            onStopSubagent={(activity) => { void stopSubagent(activity); }}
            onResumeSubagent={(activity) => { void resumeSubagent(activity); }}
            running={running}
            timelineRef={timelineRef}
            activityLine={activityLine}
            projectState={projectState}
            subagents={subagents}
            snapshot={snapshot}
            startingSession={startingSession}
            draft={draft}
            draftDocument={draftDocument}
            draftImages={draftImages}
            inputRef={inputRef}
            configuration={configuration}
            selectedModel={selectedModel}
            agentMode={agentMode}
            agentModeLocked={agentModeLocked}
            modelMenuOpen={modelMenuOpen}
            modelChanging={modelChanging || startingSession}
            draftFast={draftFast}
            onDragEnter={handleFileDragEnter}
            onDragOver={handleFileDragOver}
            onDragLeave={handleFileDragLeave}
            onDrop={handleFileDrop}
            onTimelineScroll={handleTimelineScroll}
            onRewind={rewindPrompt}
            onError={(message) => { if (message) toastError(message); }}
            onSubmit={(event) => { void submitPrompt(event); }}
            onDocumentChange={setDraftDocument}
            onReplaceTextRange={composer.replaceTextRange}
            onImagesChange={setDraftImages}
            onPaste={composer.handlePaste}
            onCompositionStart={composer.handleCompositionStart}
            onCompositionEnd={composer.handleCompositionEnd}
            onKeyDown={composer.handleKeyDown}
            onModelMenuOpenChange={setModelMenuOpen}
            onSelectModel={(model) => { void composer.selectModel(model); }}
            onConfigureModelOptions={composer.configureModelOptions}
            onFastChange={composer.setFast}
            onAgentModeChange={setPendingAgentMode}
            onOpenSettings={(section) => {
              setModelMenuOpen(false);
              countFeature(SETTINGS_FEATURES[section ?? "models"]);
              setSettingsSection(section ?? "models");
              setSettingsOpen(true);
            }}
            onAbort={() => { void abortRun(); }}
            onStopGoal={() => { void window.coilcoil.request({ type: "stop_goal" }, snapshot?.runtimeId); }}
            onApprovePlan={approvePlan}
            onRejectPlan={rejectPlan}
          />
          <WorkspaceInspector
            tabs={inspector.state.tabs}
            activeTab={inspector.activeTab}
            activeTabId={inspector.state.activeTabId}
            selectedFilePath={inspector.state.selectedFilePath}
            rightOpen={rightOpen}
            projectPath={project?.path}
            projectState={projectState}
            snapshot={snapshot}
            draftRuntime={draftRuntime}
            configuration={configuration}
            onOpenBrowser={inspector.openBrowserTab}
            onOpenTerminal={inspector.openTerminalTab}
            onRebindTerminal={inspector.rebindTerminalTab}
            onOpenFile={inspector.openFileTab}
            onSelectTab={inspector.selectTab}
            onCloseTab={inspector.closeTab}
            onRemovePath={inspector.removePath}
            onOpenOption={inspector.openOption}
            onBrowserElementPicked={attachBrowserElement}
            addControlTarget={mobileRemote ? null : inspectorAddControlTarget}
            showAddControl={mobileRemote || rightOpen}
          />
          {rightOpen ? <div className="panel-resizer right-resizer" role="separator" aria-label="调整右侧栏宽度" aria-orientation="vertical" onPointerDown={(event) => beginResize("right", event)} /> : null}
        </>
      )}
      <div className="app-sidebar-control">
        <div className="app-sidebar-control-bar window-drag-bar">
            <WindowDragBar />
            <button
              className="icon-button app-sidebar-toggle no-drag"
              type="button"
              aria-label={leftOpen ? "收起侧栏" : "展开侧栏"}
              aria-expanded={leftOpen}
              onClick={() => setLeftOpen(!leftOpen)}
            >
              <PanelLeft size={17} />
            </button>
        </div>
      </div>
      {workspaceSurface === "conversation" && !claudeCodeSelection ? (
        <div className="conversation-inspector-control">
          <div className="conversation-inspector-control-bar window-drag-bar">
            <WindowDragBar />
            <div ref={setInspectorAddControlTarget} className="conversation-inspector-add-slot no-drag" />
            <button
              className="icon-button conversation-inspector-toggle no-drag"
              type="button"
              aria-label={rightOpen ? "收起右侧栏" : "展开作业栏"}
              aria-expanded={rightOpen}
              onClick={() => inspector.setRightOpen(!rightOpen)}
            >
              <PanelRight size={17} />
            </button>
          </div>
        </div>
      ) : null}
    </main>
  );
}
