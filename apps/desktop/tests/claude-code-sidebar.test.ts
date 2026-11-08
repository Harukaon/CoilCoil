import assert from "node:assert/strict";
import test from "node:test";
import { registerHooks } from "node:module";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ClaudeCodeSession } from "../src/shared/claude-code.ts";

test("official history renders with its engine icon and active selection without Coil archive controls", async (t) => {
  const styles = registerHooks({ load(url, context, next) {
    return url.endsWith(".css") ? { format: "module", source: "", shortCircuit: true } : next(url, context);
  } });
  t.after(() => styles.deregister());
  const { WorkspaceSidebar } = await import("../src/renderer/src/features/workspaces/WorkspaceSidebar.tsx");
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { configurable: true, value: { coilcoil: { platform: "darwin" }, localStorage: { getItem: () => null } } });
  t.after(() => { if (previous) Object.defineProperty(globalThis, "window", previous); else Reflect.deleteProperty(globalThis, "window"); });
  const project = { name: "project", path: "/project", kind: "workspace" as const };
  const session: ClaudeCodeSession = { id: "official", path: "/claude/official.jsonl", cwd: "/project", title: "Official CLI title",
    engine: "claude-code", activity: "running", processStatus: "running", createdAt: "2026-11-01T00:00:00Z", updatedAt: "2026-11-01T00:00:00Z", messageCount: 2 };
  const noop = () => {};
  const render = (value: ClaudeCodeSession) => renderToStaticMarkup(createElement(WorkspaceSidebar, {
    projects: [project], activeProject: project, activeSessionId: session.id, activeSessionPath: session.path,
    sessionsByProject: { [project.path]: [value] }, sessionActivity: { [value.path]: { running: value.activity === "running", unread: false } },
    expandedProjects: new Set([project.path]), expandedSessionLimits: {}, modelLabel: "Claude Code",
    claudeCodeAvailability: { available: true }, onNewConversation: noop, onNewClaudeCodeConversation: noop,
    onOpenProject: noop, onToggleProject: noop, onShowMoreSessions: noop, onOpenConversation: noop,
    onArchiveConversation: noop, onDeleteConversation: noop, onDeleteWorkspaceData: noop, onRenameConversation: noop,
    onPinConversation: noop, onForkConversation: noop, onMoveConversation: noop, onReorderProjects: noop, onRestoreSessions: noop,
    skillsOpen: false, onOpenSkills: noop, memoryOpen: false, onOpenMemory: noop, onOpenSettings: noop, onRemoveProject: noop, onError: noop,
  }));
  const markup = render(session);
  assert.match(markup, /aria-label="Claude Code"/);
  assert.match(markup, /Official CLI title/);
  assert.match(markup, /conversation-row active/);
  assert.doesNotMatch(markup, /conversation-archive-btn/);
  assert.match(markup, /aria-label="在 project 中新建对话"/);
  for (const activity of ["starting", "running", "idle", "waiting", "error"] as const) {
    const live = render({ ...session, activity, processStatus: "running" });
    assert.match(live, /class="conversation-engine-icon" data-process-status="running"/);
    assert.match(live, /已启动，进程仍占用资源/);
    if (activity !== "running") assert.doesNotMatch(live, /class="coil-orbit"/);
  }
  for (const activity of ["closed", "error"] as const) {
    const stopped = render({ ...session, activity, processStatus: "stopped" });
    assert.match(stopped, /class="conversation-engine-icon" data-process-status="stopped"/);
    assert.match(stopped, /未启动，没有运行中的 CLI 进程/);
    assert.doesNotMatch(stopped, /class="coil-orbit"/);
  }
});
