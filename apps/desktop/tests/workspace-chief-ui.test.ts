import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ChatMessage, ProjectSelection, SessionSummary } from "@coilcoil/runtime-protocol";
import { parseMarkdownSessionHref } from "../src/renderer/src/features/conversation/markdownFileLinks.ts";
import {
  WORKSPACE_SESSION_NOTIFICATION_TYPE,
  parseSessionMonitorNotices,
  sessionNoticeStatusLabel,
} from "../src/renderer/src/features/conversation/sessionNotice.ts";
import { SessionNoticeCard } from "../src/renderer/src/features/conversation/SessionNoticeCard.tsx";
import { collectRecentSessions } from "../src/renderer/src/features/workspaces/recentSessions.ts";
import {
  collectPinnedSessions,
  nextSelectionAfterArchive,
  summarizeWorkspaceActivity,
  visibleProjectSessions,
} from "../src/renderer/src/features/workspaces/sessionList.ts";

const PROJECT: ProjectSelection = { name: "feedmob", path: "/workspaces/feedmob", kind: "workspace" };

function makeSession(overrides: Partial<SessionSummary>): SessionSummary {
  return {
    id: "s1",
    path: "/sessions/s1.jsonl",
    cwd: PROJECT.path,
    title: "普通对话",
    createdAt: "2026-12-17T00:00:00.000Z",
    updatedAt: "2026-12-17T01:00:00.000Z",
    messageCount: 2,
    ...overrides,
  };
}

test("chief sessions are hidden from worker, pinned, and recent lists while still rolling up workspace activity", () => {
  const chief = makeSession({ id: "chief", path: "/sessions/chief.jsonl", role: "chief", title: "feedmob · 总管", pinned: true });
  const worker = makeSession({ id: "worker", path: "/sessions/worker.jsonl", title: "AI-1999 排查" });

  const visible = visibleProjectSessions([chief, worker], 4);
  assert.deepEqual(visible.rows.map((s) => s.id), ["worker"]);
  assert.equal(visible.plainTotal, 1);

  assert.deepEqual(collectPinnedSessions([PROJECT], { [PROJECT.path]: [chief, worker] }), []);
  assert.deepEqual(
    collectRecentSessions([PROJECT], { [PROJECT.path]: [chief, worker] }).map((entry) => entry.session.id),
    ["worker"],
  );
  assert.equal(nextSelectionAfterArchive([chief, worker], worker.path), undefined);

  const activity = summarizeWorkspaceActivity([chief, worker], {
    [chief.path]: { running: true, unread: false },
  });
  assert.equal(activity.running, 0, "pinned sessions skip folder roll-up");

  const unpinnedChief = { ...chief, pinned: false };
  const activeRollup = summarizeWorkspaceActivity([unpinnedChief, worker], {
    [unpinnedChief.path]: { running: true, unread: false },
  });
  assert.equal(activeRollup.running, 1);
});

test("parseMarkdownSessionHref parses coilcoil-session links with paths, Unicode, and IDs", () => {
  const path = "/Users/hao/.pi/agent/sessions/工作区/ai 1999.jsonl";
  assert.deepEqual(
    parseMarkdownSessionHref(`coilcoil-session://session?path=${encodeURIComponent(path)}`),
    { path, id: undefined },
  );
  assert.deepEqual(
    parseMarkdownSessionHref("coilcoil-session://session?id=abc-123"),
    { path: undefined, id: "abc-123" },
  );
  assert.equal(parseMarkdownSessionHref("https://example.com"), undefined);
  assert.equal(parseMarkdownSessionHref("file:///Users/hao/a.ts"), undefined);
  assert.equal(parseMarkdownSessionHref("javascript:alert(1)"), undefined);
});

test("WorkspaceSidebar lists the chief as a fixed first row and leaves the project row to the project", async (t) => {
  const styles = registerHooks({
    load(url, context, next) {
      return url.endsWith(".css") ? { format: "module", source: "", shortCircuit: true } : next(url, context);
    },
  });
  t.after(() => styles.deregister());
  const { WorkspaceSidebar } = await import("../src/renderer/src/features/workspaces/WorkspaceSidebar.tsx");
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { coilcoil: { platform: "darwin" }, localStorage: { getItem: () => null } },
  });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "window", previous);
    else Reflect.deleteProperty(globalThis, "window");
  });

  const chief = makeSession({ id: "chief", path: "/sessions/chief.jsonl", role: "chief", title: "feedmob · 总管" });
  const noop = () => {};
  const render = (overrides: Record<string, unknown> = {}) => renderToStaticMarkup(createElement(WorkspaceSidebar, {
    projects: [PROJECT],
    activeProject: PROJECT,
    activeSessionId: chief.id,
    activeSessionPath: chief.path,
    activeSessionRole: "chief",
    sessionsByProject: { [PROJECT.path]: [chief] },
    sessionActivity: {},
    expandedProjects: new Set([PROJECT.path]),
    expandedSessionLimits: {},
    modelLabel: "Model",
    onNewConversation: noop,
    onOpenProject: noop,
    onToggleProject: noop,
    onOpenWorkspaceChief: noop,
    onShowMoreSessions: noop,
    onOpenConversation: noop,
    onArchiveConversation: noop,
    onDeleteConversation: noop,
    onDeleteWorkspaceData: noop,
    onRenameConversation: noop,
    onPinConversation: noop,
    onForkConversation: noop,
    onMoveConversation: noop,
    onReorderProjects: noop,
    onRestoreSessions: noop,
    skillsOpen: false,
    onOpenSkills: noop,
    memoryOpen: false,
    onOpenMemory: noop,
    onOpenSettings: noop,
    onRemoveProject: noop,
    onError: noop,
    ...overrides,
  }));
  const rowTitles = (markup: string) => {
    // The recent section lists the same conversations again, after the tree.
    const tree = markup.slice(markup.indexOf('class="project-tree')).split('class="recent-sessions-section"')[0];
    return [...tree.matchAll(/class="conversation-title-text">([^<]*)</g)].map((match) => match[1]);
  };
  const chiefRow = (markup: string) => /<button class="conversation-row chief-conversation-row.*?<\/button>/.exec(markup)?.[0] ?? "";

  const markup = render();
  // The project row is one expand/collapse button, with no trace of the chief.
  assert.match(markup, /class="project-toggle"[^>]*aria-expanded="true"[^>]*>.*?<span class="project-name">feedmob<\/span>.*?<\/button>/);
  assert.doesNotMatch(markup, /chief-active|project-chief/);
  assert.deepEqual(rowTitles(markup), ["总管"]);
  assert.match(chiefRow(markup), /chief-conversation-row active"/);
  assert.match(chiefRow(markup), /aria-current="page"/);
  // Chief session must not be rendered as a worker row or mislabeled as pinned.
  assert.doesNotMatch(markup, /feedmob · 总管/);
  assert.doesNotMatch(markup, /title="归档"/);
  assert.match(markup, /暂无对话/);
  assert.doesNotMatch(markup, /对话都在上面的置顶区/);

  // Never opened: the row is still there, just not selected.
  const fresh = render({ activeSessionId: undefined, activeSessionPath: undefined, activeSessionRole: undefined, sessionsByProject: {} });
  assert.deepEqual(rowTitles(fresh), ["总管"]);
  assert.doesNotMatch(chiefRow(fresh), /active"|aria-current/);

  // First regardless of recency, and outside the four-row quota.
  const workers = [1, 2, 3, 4, 5].map((n) => makeSession({
    id: `w${n}`, path: `/sessions/w${n}.jsonl`, title: `任务${n}`, updatedAt: "2026-12-18T00:00:00.000Z",
  }));
  const busy = render({
    activeSessionId: "w1", activeSessionPath: "/sessions/w1.jsonl", activeSessionRole: undefined,
    sessionsByProject: { [PROJECT.path]: [...workers, chief] },
    sessionActivity: { [chief.path]: { running: false, unread: true } },
  });
  assert.deepEqual(rowTitles(busy), ["总管", "任务1", "任务2", "任务3", "任务4"]);
  assert.match(busy, /aria-label="再显示 1 个对话"/);
  assert.doesNotMatch(chiefRow(busy), /active"|aria-current/);
  assert.match(chiefRow(busy), /conversation-unread/);
  assert.match(busy, /aria-label="1 个对话有新回复"/);
});

test("SessionNoticeCard parses workspace-session-notification and renders clickable jump link and preview", () => {
  const message: ChatMessage = {
    id: "n1",
    order: 10,
    role: "system",
    text: "Background session monitor event",
    timestamp: Date.now(),
    custom: {
      type: WORKSPACE_SESSION_NOTIFICATION_TYPE,
      details: {
        count: 1,
        notices: [
          {
            monitorId: "smon-1",
            sessionId: "s-1999",
            sessionPath: "/sessions/feedmob/ai-1999.jsonl",
            title: "AI-1999 权限排查",
            status: "completed",
            reason: "子会话已完成本轮任务",
            preview: "已完成排查，修复方案已验证。\n第二行详情。",
          },
        ],
      },
    },
  };

  const notices = parseSessionMonitorNotices(message);
  assert.equal(notices.length, 1);
  assert.equal(sessionNoticeStatusLabel(notices[0].status), "已完成");

  const markup = renderToStaticMarkup(createElement(SessionNoticeCard, { message }));
  assert.match(markup, /class="markdown-session-link"/);
  assert.match(markup, /data-session-path="\/sessions\/feedmob\/ai-1999\.jsonl"/);
  assert.match(markup, /AI-1999 权限排查/);
  assert.match(markup, /已完成/);
  assert.match(markup, /回复 2 行/);
});
