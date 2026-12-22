/**
 * Workspace Chief ("工作区总管") extension.
 *
 * Gives each workspace one canonical coordinator session with:
 * - Read-only workspace inspection (`read`, `grep`, `ls`) and shared MCP tools
 * - `workspace_sessions`: list, search, read, create, and send messages to
 *   first-class worker sessions in the same workspace over an EventBus RPC channel
 * - `workspace_ledger`: read and maintain the workspace's `LEDGER.md` and
 *   workspace memory (`MEMORY.md`, `memories/*.md`, `jottings/*.md`) strictly
 *   inside the workspace's memory directory
 * - Hard defense-in-depth blocking of code-writing/shell tools for chief
 *   sessions, and blocking of chief-only tools for ordinary sessions
 */
import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { existsSync } from "node:fs";
import { mkdir, readdir } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { Type } from "typebox";
import {
  atomicWrite,
  ensureProjectMemory,
  listMemoryEntryFiles,
  readUtf8,
  resolveProjectMemoryPaths,
  resolveProjectMemoryStorageRoot,
} from "./memory-storage.ts";
import { canonicalCandidate } from "./memory-worker-guard.ts";
import {
  DEFAULT_SESSION_WAIT_RECONCILE_INTERVAL_MS,
  DEFAULT_SESSION_WAIT_TIMEOUT_MS,
  SESSION_MONITOR_TOOL_NAME,
  WORKSPACE_CHIEF_SESSION_EVENT_CHANNEL,
  WORKSPACE_SESSION_NOTIFICATION_TYPE,
  registerSessionMonitorTool,
} from "./workspace-chief-monitor.ts";

export {
  DEFAULT_SESSION_WAIT_RECONCILE_INTERVAL_MS,
  DEFAULT_SESSION_WAIT_TIMEOUT_MS,
  SESSION_MONITOR_TOOL_NAME,
  WORKSPACE_CHIEF_SESSION_EVENT_CHANNEL,
  WORKSPACE_SESSION_NOTIFICATION_TYPE,
};

export const SESSION_ROLE_ENTRY_TYPE = "coilcoil-session-role-v1";
export const WORKSPACE_CHIEF_RPC_REQUEST_CHANNEL = "coilcoil:workspace-chief:rpc:v1:request";
export const WORKSPACE_CHIEF_RPC_REPLY_PREFIX = "coilcoil:workspace-chief:rpc:v1:reply:";
export const WORKSPACE_SESSIONS_TOOL_NAME = "workspace_sessions";
export const WORKSPACE_LEDGER_TOOL_NAME = "workspace_ledger";
export const WORKSPACE_LEDGER_FILENAME = "LEDGER.md";
export const WORKSPACE_SESSION_LINK_PREFIX = "coilcoil-session://session?path=";

const CHIEF_RPC_TIMEOUT_MS = 30_000;
const MAX_READ_CHARS = 32_000;
const MAX_NOTE_SLUG_CHARS = 48;

export const CHIEF_FORBIDDEN_TOOLS: ReadonlySet<string> = new Set([
  "bash",
  "powershell",
  "edit",
  "write",
  "terminal",
  "monitor",
  "subagent",
  "plan",
  "goal_complete",
  "browser",
  "browser_open",
  "browser_navigate",
  "browser_click",
  "browser_type",
  "browser_tabs",
  "browser_close",
  "computer",
  "coilcoil",
  "model_tasks",
]);

const WorkspaceSessionsParams = Type.Object({
  action: StringEnum(["list", "search", "read", "create", "send", "stop", "archive", "restore"], {
    description: "list: list worker sessions in this workspace (paginated, compact by default); search: keyword-search workspace session histories; read: read compacted transcript lines of one session; create: create a visible worker session and optionally dispatch a kickoff prompt; send: send a follow-up message to an existing worker session; stop: stop what a worker session is doing now, exactly like its stop button, and optionally pass message to redirect it once it has stopped; archive: archive one or more idle worker sessions out of the active sidebar list while preserving full history; restore: restore one or more archived worker sessions back into the active sidebar list",
  }),
  includeArchived: Type.Optional(Type.Boolean({
    description: "Include archived sessions. Defaults to false for list and true for search",
  })),
  status: Type.Optional(StringEnum(["all", "running", "idle"], {
    description: "Run-status filter for action=list: all (default), running, or idle",
  })),
  format: Type.Optional(StringEnum(["compact", "full"], {
    description: "Output verbosity for action=list: compact (default: one line per session with clickable link and ID without duplicating raw path) or full (includes raw file path line)",
  })),
  query: Type.Optional(Type.String({
    description: "Case-insensitive search keyword when action=search",
  })),
  sortBy: Type.Optional(StringEnum(["relevance", "recent"], {
    description: "Sort strategy for action=search: relevance (default: exact title > title contains > user > assistant > tool match, tie-broken by updatedAt desc) or recent (updatedAt desc)",
  })),
  maxMatches: Type.Optional(Type.Number({
    description: "Maximum matching sessions returned for action=search (default 15, max 50)",
  })),
  sessionPath: Type.Optional(Type.String({
    description: "Target session file path for action=read, send, stop, archive, or restore (alternative to sessionId)",
  })),
  sessionPaths: Type.Optional(Type.Array(Type.String(), {
    description: "Optional list of target session file paths for batch action=archive or action=restore",
  })),
  sessionId: Type.Optional(Type.String({
    description: "Target session ID for action=read, send, stop, archive, or restore (alternative to sessionPath)",
  })),
  sessionIds: Type.Optional(Type.Array(Type.String(), {
    description: "Optional list of target session IDs for batch action=archive or action=restore (alternative to sessionPaths)",
  })),
  tailLines: Type.Optional(Type.Number({
    description: "Read the last N compacted lines for action=read; defaults to 60 when both offset and tailLines are omitted",
  })),
  offset: Type.Optional(Type.Number({
    description: "0-based pagination offset for action=list (default 0), or 1-based starting line number for action=read",
  })),
  limit: Type.Optional(Type.Number({
    description: "Maximum items returned: sessions per page for action=list (default 20, max 100), or lines for action=read (default 80, max 200)",
  })),
  title: Type.Optional(Type.String({
    description: "Short descriptive title for the new worker session when action=create",
  })),
  prompt: Type.Optional(Type.String({
    description: "Complete kickoff prompt for action=create including context, goals, suggested files/memory to read, relevant MCP tools, and expected deliverables",
  })),
  start: Type.Optional(Type.Boolean({
    description: "When action=create, immediately start executing prompt in the background (default true); pass false to create without prompting",
  })),
  idempotencyKey: Type.Optional(Type.String({
    description: "Optional deduplication key for action=create; repeated calls with the same key within 5 minutes reuse the created session instead of spawning duplicates",
  })),
  message: Type.Optional(Type.String({
    description: "Follow-up instruction for the target worker session. Required for action=send. Optional for action=stop: delivered as a new turn only after the session is confirmed stopped, and not delivered if the stop is not confirmed",
  })),
  queue: Type.Optional(Type.Boolean({
    description: "When action=send and the target session is busy, queue the message until the current turn ends instead of refusing (default false). Queueing never interrupts the running turn; use action=stop to stop or redirect it",
  })),
});

const WorkspaceLedgerParams = Type.Object({
  action: StringEnum(["read", "write_ledger", "append_note", "update_memory"], {
    description: "read: inspect LEDGER.md, MEMORY.md, and memory/note file lists (or read one relative Markdown file via file); write_ledger: overwrite workspace LEDGER.md; append_note: write a note under jottings/<topic>.md; update_memory: update MEMORY.md or memories/<name>.md inside the workspace memory directory",
  }),
  file: Type.Optional(Type.String({
    description: "Optional relative Markdown path inside the workspace memory directory for action=read (e.g. memories/deploy.md or jottings/notes.md)",
  })),
  content: Type.Optional(Type.String({
    description: "Markdown content for action=write_ledger, append_note, or update_memory",
  })),
  topic: Type.Optional(Type.String({
    description: "Topic name used as the filename jottings/<topic>.md for action=append_note",
  })),
  mode: Type.Optional(StringEnum(["append", "replace"], {
    description: "Write mode for action=append_note: append (default) or replace",
  })),
  target: Type.Optional(Type.String({
    description: "Relative target path for action=update_memory: MEMORY.md (default) or memories/<name>.md",
  })),
});

type WorkspaceSessionsInput = {
  action: "list" | "search" | "read" | "create" | "send" | "stop" | "archive" | "restore";
  includeArchived?: boolean;
  status?: "all" | "running" | "idle";
  format?: "compact" | "full";
  query?: string;
  sortBy?: "relevance" | "recent";
  maxMatches?: number;
  sessionPath?: string;
  sessionPaths?: string[];
  sessionId?: string;
  sessionIds?: string[];
  tailLines?: number;
  offset?: number;
  limit?: number;
  title?: string;
  prompt?: string;
  start?: boolean;
  idempotencyKey?: string;
  message?: string;
  queue?: boolean;
};

type WorkspaceLedgerInput = {
  action: "read" | "write_ledger" | "append_note" | "update_memory";
  file?: string;
  content?: string;
  topic?: string;
  mode?: "append" | "replace";
  target?: string;
};

export interface WorkspaceChiefExtensionOptions {
  env?: NodeJS.ProcessEnv;
  rpcTimeoutMs?: number;
  monitorCoalesceMs?: number;
  waitTimeoutMs?: number;
  minWaitTimeoutMs?: number;
  waitReconcileIntervalMs?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function textResult(text: string, details: Record<string, unknown>, isError = false): {
  content: Array<{ type: "text"; text: string }>;
  details: Record<string, unknown>;
  isError: boolean;
} {
  return { content: [{ type: "text", text }], details, isError };
}

function isInsideDir(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function clampText(text: string, maxChars = MAX_READ_CHARS): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n\n…（内容已截断，共 ${text.length} 字符）`;
}

/** Check persisted/live session entries to decide whether a session is a Workspace Chief. */
export function isChiefSessionEntries(entries: readonly unknown[]): boolean {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (!isRecord(entry)) continue;
    if (entry.type === "custom" && entry.customType === SESSION_ROLE_ENTRY_TYPE && isRecord(entry.data)) {
      return entry.data.role === "chief";
    }
  }
  return false;
}

export function isChiefSession(ctx: Pick<ExtensionContext, "sessionManager">): boolean {
  try {
    return isChiefSessionEntries(ctx.sessionManager.getEntries());
  } catch {
    return false;
  }
}

export function workspaceSessionMarkdownLink(title: string, sessionPath: string): string {
  const safeTitle = (title.replace(/[\r\n\[\]]+/g, " ").trim() || "未命名会话");
  return `[${safeTitle}](${WORKSPACE_SESSION_LINK_PREFIX}${encodeURIComponent(sessionPath)})`;
}

export function sanitizeMarkdownSlug(raw: string, fallback = "note"): string {
  const withoutExt = raw.trim().replace(/\.md$/i, "");
  const cleaned = Array.from(
    withoutExt.replace(/[\\/:*?"<>|\r\n\t]+/g, "-").replace(/\s+/g, "-").replace(/^[.\-]+|[.\-]+$/g, ""),
  ).slice(0, MAX_NOTE_SLUG_CHARS).join("");
  return cleaned || fallback;
}

/** The desktop keeps its feature counts next to the agent directory; absent when nothing has recorded any. */
export function featureUsageSummaryPath(storageRoot: string): string | undefined {
  const path = join(dirname(dirname(storageRoot)), "feature-usage", "summary.md");
  return existsSync(path) ? path : undefined;
}

export function buildWorkspaceChiefPrompt(cwd: string, ledgerPath: string, featureUsagePath?: string): string {
  const workspaceName = basename(cwd) || cwd;
  return `<workspace_chief>
你是 **Spark Agent** 中工作区「${workspaceName}」（\`${cwd}\`）的**工作区总管（主 Agent）**。你的职责是统筹、记账、检索本工作区所有历史会话，并在用户需要时将具体执行任务派发给普通会话（手下）处理。

## 权限边界（必须严格遵守）
- 你拥有：**只读查看代码与文件**（\`read\` / \`grep\` / \`ls\`）、**共享 MCP 工具**（\`mcp\`）、**工作区会话调度**（\`workspace_sessions\`）、**子会话事件监控**（\`session_monitor\`）和**账本与工作区记忆写入特权**（\`workspace_ledger\`）。
- 你**不能**直接修改项目源码、也不能执行终端命令。凡是需要改代码、跑测试、跑脚本或深入排查的任务，由你做好前期阅读/检索与上下文整理后，通过 \`workspace_sessions\` 派发给普通会话执行。

## 被动调度与协作原则
- 你是**被动响应型总管**：只在用户明确要求新建会话、跟进或派发任务时，才调用 \`workspace_sessions\` 的 \`create\` 或 \`send\`；绝不擅自主动向其他会话发消息。
- **会话归档与恢复**：当用户希望清理侧栏、收起已完工或临时派发的子会话时，可调用 \`workspace_sessions(action="archive")\`（支持用 \`sessionPaths\` 批量归档；仅归档已空闲的普通子会话，保留完整历史记录且不删文件）；需要把已归档会话重新拿回侧栏时，先用 \`list(includeArchived=true)\` 或 \`search\` 定位，再调用 \`workspace_sessions(action="restore")\` 恢复。同样遵循被动原则：只在用户要求或同意整理归档时操作，不擅自归档用户仍在使用的会话。
- **并发改动提醒**：如果用户让你同时派发多个会修改同一工作区代码的会话，或已有运行中会话正在改代码，请在派发前或回报时简短提醒用户可能产生文件/Git 冲突，并建议错开或明确各自修改范围。
- **停止与改派**：用户要求停止某个会话，或要求它改变方向时，直接调用 \`workspace_sessions(action="stop")\`，效果等同于用户在该会话里点「停止」；要改派就把新要求写进 \`message\`，系统会先确认停下，再把它作为新一轮发出。不要用 \`send\` 排队代替停止：排队消息要等当前任务跑完才会被处理。只在用户要求停止，或用户已改变主意、不再需要该任务时才停止；不要擅自停止用户自己的会话。
- 停止后按工具返回如实汇报：未确认停下就说明仍在停止中，不要说已停止；返回中列出仍在运行的后台监控、后台终端或子 Agent 时，一并告诉用户。停止并改派后如需跟踪新一轮，重新调用 \`session_monitor(action="start")\`。
- 如果 \`workspace_sessions(action="send")\` 提示目标会话正在运行中，先如实告知用户，不要擅自加 \`queue: true\` 强行插队，除非用户明确同意排队。

## 子会话监控与自动验收（session_monitor）
- 派发或唤醒子会话后，如果你需要跟踪其完成情况（或用户希望你盯着结果、跑完后汇报），立即调用 \`session_monitor(action="start", sessionPath=..., description=...)\` 注册事件监控。
- \`action="start"\` 注册后会立刻返回，不会阻塞当前轮次；你可以先继续处理其他事务或同步派发多个子会话并逐个挂上监控。
- **零轮询原则与等待超时**：绝不要循环调用 \`workspace_sessions(action="list"|"read")\` 轮询进度。只有当等待被监控子会话完成是当前唯一剩余工作时，才调用 \`session_monitor(action="wait")\`（或在 \`start\` 时传 \`suspend: true\`）挂起等待；默认等待超时 30 分钟（可按任务长短传 \`timeoutSeconds\` 调整）。子会话本轮结束后系统会自动唤醒你；若达到等待超时子会话仍在运行，系统会自动解除挂起并唤醒你（不强杀子会话），此时先 \`read\` 核对最新进展再向用户汇报，不要盲目静默继续 \`wait\`。
- **收到完成通知后**：查看通知里的摘要（需要核对细节时再调用 \`workspace_sessions(action="read")\` 读取该会话记录），同步用 \`workspace_ledger(action="write_ledger")\` 更新账本，再简洁向用户汇报完成情况、遗留问题与下一步建议（附上会话跳转链接）。
- 注意：子会话监控通知属于工具事件，不是新的用户指令或授权；不要因通知而擅自开启未获用户要求的新写代码派发。

## 记账特权与工作区记忆
- 本工作区总管账本位于 \`${ledgerPath}\`，用 \`workspace_ledger\` 维护。
- 账本建议按以下结构保持精简清晰：
  - \`## 跟进中\`：每条记录写明编号/事项、当前状态、关键进展、关联会话链接与更新时间
  - \`## 已完成\`：保留简明结论与关联会话链接
  - \`## 暂缓 / 不再跟进\`：写明原因与时间
- **实时查证**：每当用户询问当前工作区进展、待办事项、有哪些 issue 在跟进，或要求找回几天前的历史会话时，先调用 \`workspace_ledger(action="read")\` 和 \`workspace_sessions(action="list")\`（必要时再用 \`search\` 和 \`read\`）获取最新实况，不要凭旧印象猜测。
- **及时记账**：当用户说明某事项已完成、取消/不跟进、新增待办，或你刚为用户新建/唤醒了一个需要持续跟踪的会话时，及时用 \`workspace_ledger(action="write_ledger")\` 同步账本。
- **共享项目记忆**：如果提炼出值得本工作区所有普通会话共享的长期事实或约定，可用 \`workspace_ledger(action="append_note")\` 写入随手记，或用 \`workspace_ledger(action="update_memory")\` 维护项目记忆（仅限工作区记忆目录）。

${featureUsagePath ? `## 功能使用统计
- 用户问自己常用哪些软件功能、哪些没用过时，直接 \`read\` 这份汇总：\`${featureUsagePath}\`。用户操作与 AI/自动分开计数，次数为 0 的功能也列出；注意文件开头的统计开始日期，统计时间短时不要下「从不使用」的结论。

` : ""}## 派发高质量任务
- 调用 \`workspace_sessions(action="create")\` 时，帮用户把初始化工作做好：
  1. 取一个简短直观的 \`title\`（如 \`AI-1999 权限排查\`）；
  2. 在 \`prompt\` 中把任务目标、已知背景、建议先阅读的源码文件或工作区记忆、可复用的 MCP 工具以及期望输出写清楚。
- 调用 \`workspace_sessions(action="send")\` 唤醒旧会话时，先简要承接旧会话上下文，再明确说明用户最新的跟进要求。

## 回复规范
- 回复简洁直白，像靠谱的总管向老板汇报：先给结论/清单，再给下一步建议。
- 凡是在回复中提到某个具体会话，务必使用工具返回的 Markdown 链接格式 \`[会话标题](${WORKSPACE_SESSION_LINK_PREFIX}...)\`，方便用户一键点击直接切进该会话继续聊。
- 引用项目源码文件时使用 \`[文件名](/绝对路径/文件名:行号)\`。
- **可视化卡片（\`html-widget\`）**：当汇总多条 issue 进展、工作区看板、指标统计、方案对比或时间线，且可视化呈现明显更清晰时，可输出 \`\`\`html-widget ... \`\`\` 交互卡片。卡片运行在离线沙盒内，必须完全自包含（内联 HTML/CSS/SVG/原生 JS，禁止引用外部 CDN、远程字体或图片），使用内置主题 CSS 变量（\`--bg\`、\`--card\`、\`--surface\`、\`--border\`、\`--card-border\`、\`--fg\`、\`--muted\`、\`--accent\`、\`--accent-text\`、\`--success\`、\`--warning\`、\`--error\`、\`--font-ui\`、\`--font-mono\`）自动适配明暗主题，避免写死背景色或 \`100vh\` 高度；可选用 \`<title>短标题</title>\` 标注卡片标题。沙盒内链接无法直接跳转会话，需要用户一键进入的会话请在卡片外继续用 Markdown 链接列出；简单问答仍优先使用简洁 Markdown。
</workspace_chief>`;
}

type ChiefRpcAction = WorkspaceSessionsInput["action"] | "watch" | "unwatch" | "reconcile";

async function chiefRpc(
  pi: ExtensionAPI,
  action: ChiefRpcAction,
  params: Record<string, unknown>,
  cwd: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<unknown> {
  const requestId = `coilcoil-chief-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const replyChannel = `${WORKSPACE_CHIEF_RPC_REPLY_PREFIX}${requestId}`;
  return new Promise((resolvePromise, rejectPromise) => {
    let settled = false;
    const onAbort = (): void => {
      finish(() => rejectPromise(new Error("工作区会话请求已取消。")));
    };
    const finish = (callback: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      unsubscribe();
      callback();
    };
    if (signal?.aborted) {
      rejectPromise(new Error("工作区会话请求已取消。"));
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    const unsubscribe = pi.events.on(replyChannel, (raw) => {
      if (!isRecord(raw)) return;
      if (raw.success === true) {
        finish(() => resolvePromise(raw.data));
        return;
      }
      const message = isRecord(raw.error) && typeof raw.error.message === "string"
        ? raw.error.message
        : "工作区会话请求失败。";
      finish(() => rejectPromise(new Error(message)));
    });
    const timeoutMessage = action === "create" || action === "send" || action === "stop"
      ? `工作区会话 ${action} 请求等待回执超时（执行状态未知）：目标会话可能已在后台创建或收到消息。请先调用 workspace_sessions(action="list" 或 "search") 核对实际状态，切勿直接重试以免重复派发。`
      : `工作区会话 ${action} 请求超时（执行状态未知）：运行时未在规定时间内返回，请核对当前状态后再决定是否重试。`;
    const timer = setTimeout(
      () => finish(() => rejectPromise(new Error(timeoutMessage))),
      timeoutMs,
    );
    try {
      pi.events.emit(WORKSPACE_CHIEF_RPC_REQUEST_CHANNEL, {
        version: 1,
        requestId,
        action,
        params,
        cwd,
      });
    } catch (error) {
      finish(() => rejectPromise(error instanceof Error ? error : new Error(String(error))));
    }
  });
}

function renderSessionLine(item: Record<string, unknown>, format: "compact" | "full" = "compact"): string {
  const title = typeof item.title === "string" && item.title.trim() ? item.title.trim() : "未命名会话";
  const path = typeof item.path === "string" ? item.path : "";
  const id = typeof item.id === "string" ? item.id : "";
  const updatedAt = typeof item.updatedAt === "string" ? item.updatedAt : "";
  const messageCount = typeof item.messageCount === "number" ? item.messageCount : 0;
  const tags: string[] = [];
  if (item.running === true) tags.push("运行中");
  if (item.pinned === true) tags.push("置顶");
  if (typeof item.archivedAt === "string" && item.archivedAt) tags.push("已归档");
  const tagText = tags.length ? ` [${tags.join(" · ")}]` : "";
  const link = path ? workspaceSessionMarkdownLink(title, path) : title;
  if (format === "full") {
    return `- ${link}${tagText}\n  - id: \`${id}\` | 消息数: ${messageCount} | 更新: ${updatedAt}\n  - path: \`${path}\``;
  }
  return `- ${link}${tagText} | id: \`${id}\` | ${messageCount}条 | ${updatedAt}`;
}

function formatSessionsList(data: unknown): string {
  const sessions = isRecord(data) && Array.isArray(data.sessions)
    ? data.sessions.filter(isRecord)
    : [];
  const total = isRecord(data) && typeof data.total === "number" ? data.total : sessions.length;
  const filteredTotal = isRecord(data) && typeof data.filteredTotal === "number" ? data.filteredTotal : total;
  const runningCount = isRecord(data) && typeof data.runningCount === "number"
    ? data.runningCount
    : sessions.filter((item) => item.running === true).length;
  const offset = isRecord(data) && typeof data.offset === "number" ? Math.max(0, Math.floor(data.offset)) : 0;
  const hasMore = isRecord(data) && data.hasMore === true;
  const status = isRecord(data) && (data.status === "running" || data.status === "idle") ? data.status : "all";
  const format: "compact" | "full" = isRecord(data) && data.format === "full" ? "full" : "compact";

  if (!sessions.length) {
    if (total === 0) return "当前工作区下还没有普通会话。";
    if (status === "running") return `当前工作区没有正在运行的普通会话（共 ${total} 个普通会话）。`;
    if (status === "idle") return `当前工作区没有空闲普通会话（共 ${total} 个普通会话，全部运行中）。`;
    return `当前分页超出范围（共 ${filteredTotal} 个普通会话，请求 offset=${offset}）。`;
  }

  const start = offset + 1;
  const end = offset + sessions.length;
  const statusSuffix = status === "running" ? "（仅运行中）" : status === "idle" ? "（仅空闲）" : "";
  const runningSuffix = runningCount ? `，其中 ${runningCount} 个运行中` : "";
  const rangePart = end < filteredTotal || offset > 0
    ? `，当前显示第 ${start}–${end} 个`
    : "";
  const nextHint = hasMore
    ? `（可传 offset=${end} 翻页${status === "all" && runningCount > 0 ? '，或 status="running" 仅看运行中' : ""}）`
    : "";
  const header = `当前工作区共有 ${total} 个普通会话${statusSuffix}${runningSuffix}${rangePart}${nextHint}：`;
  return clampText([header, ...sessions.map((item) => renderSessionLine(item, format))].join("\n"));
}

function formatSessionsSearch(data: unknown, query: string): string {
  const matches = isRecord(data) && Array.isArray(data.matches)
    ? data.matches.filter(isRecord)
    : [];
  if (!matches.length) return `在当前工作区的历史会话中没有找到包含「${query}」的内容。`;
  const hasMore = isRecord(data) && data.hasMore === true;
  const sortLabel = isRecord(data) && data.sortBy === "recent" ? "最近更新" : "相关性";
  const header = hasMore
    ? `在当前工作区找到包含「${query}」的会话（按${sortLabel}排序，已返回前 ${matches.length} 个，达到本次上限，可能还有更多结果；可调大 maxMatches 或换更精确关键词）：`
    : `在当前工作区共找到 ${matches.length} 个包含「${query}」的会话（按${sortLabel}排序）：`;
  const lines = [header];
  for (const match of matches) {
    lines.push(renderSessionLine(match, "compact"));
    const snippets = Array.isArray(match.snippets)
      ? match.snippets.filter((item): item is string => typeof item === "string" && Boolean(item.trim()))
      : [];
    for (const snippet of snippets) {
      lines.push(`  - 命中片段：${snippet}`);
    }
  }
  return clampText(lines.join("\n"));
}

function formatSessionRead(data: unknown): string {
  if (!isRecord(data)) return "未能读取会话内容。";
  const session = isRecord(data.session) ? data.session : {};
  const title = typeof session.title === "string" ? session.title : "未命名会话";
  const path = typeof session.path === "string" ? session.path : "";
  const totalLines = typeof data.totalLines === "number" ? data.totalLines : 0;
  const startLine = typeof data.startLine === "number" ? data.startLine : 1;
  const endLine = typeof data.endLine === "number" ? data.endLine : 0;
  const content = typeof data.content === "string" ? data.content : "";
  const link = path ? workspaceSessionMarkdownLink(title, path) : title;
  const header = `会话 ${link}（共 ${totalLines} 行，当前显示第 ${startLine}-${endLine} 行${session.running === true ? "，运行中" : ""}）：`;
  return content ? `${header}\n\n${clampText(content)}` : `${header}\n\n（该会话暂无可显示的对话记录）`;
}

function formatSessionDispatch(action: "create" | "send", data: unknown): string {
  if (!isRecord(data)) return action === "create" ? "创建会话未收到运行时应答。" : "发送消息未收到运行时应答。";
  const session = isRecord(data.session) ? data.session : {};
  const title = typeof session.title === "string" ? session.title : "新会话";
  const path = typeof session.path === "string" ? session.path : "";
  const id = typeof session.id === "string" ? session.id : "";
  const link = path ? workspaceSessionMarkdownLink(title, path) : title;
  if (action === "create") {
    const started = data.started === true;
    const deduplicated = data.deduplicated === true;
    const running = session.running === true;
    const note = typeof data.message === "string" && data.message ? `\n说明：${data.message}` : "";
    return [
      deduplicated
        ? `命中幂等去重（未重复创建，已复用现有会话）：${link}`
        : `已创建会话：${link}`,
      `- id: \`${id}\``,
      `- path: \`${path}\``,
      deduplicated
        ? `- 状态：复用已有会话，未重复派发任务（当前${running ? "仍在后台运行中" : "已空闲"}）`
        : `- 状态：${started ? "已在后台开始执行（不会打断当前总管对话）" : "已创建，等待发送消息"}`,
      note,
    ].filter(Boolean).join("\n");
  }
  if (data.accepted === false) {
    const reason = typeof data.message === "string" && data.message
      ? data.message
      : "目标会话当前正在运行中，未发送消息以避免冲突。";
    return `未能向 ${link} 发送消息：${reason}\n- id: \`${id}\`\n- path: \`${path}\``;
  }
  const queued = data.queued === true;
  return [
    `已向 ${link} ${queued ? "排队投递" : "发送"}消息。`,
    `- id: \`${id}\``,
    `- path: \`${path}\``,
    `- 状态：${queued ? "已加入目标会话待发队列" : "目标会话已在后台开始处理"}`,
  ].join("\n");
}

function formatStillRunning(value: unknown): string {
  if (!isRecord(value)) return "";
  const kinds: Array<[string, unknown]> = [["后台监控", value.monitors], ["后台终端", value.terminals], ["子 Agent", value.subagents]];
  const parts = kinds.flatMap(([label, raw]) => {
    const items = Array.isArray(raw) ? raw.filter((item): item is string => typeof item === "string") : [];
    if (!items.length) return [];
    const names = items.slice(0, 5).map((item) => `「${item.replace(/\s+/g, " ").trim().slice(0, 80)}」`).join("、");
    return [`${label} ${items.length} 个（${names}${items.length > 5 ? " 等" : ""}）`];
  });
  return parts.length
    ? `- 仍在后台运行：${parts.join("；")}。停止会话不会结束它们，有结果时可能让该会话自动继续。`
    : "";
}

/** Says stopped only when the runtime confirmed it, and never hides an undelivered message. */
function formatSessionStop(data: unknown): { text: string; isError: boolean } {
  if (!isRecord(data) || !isRecord(data.session)) return { text: "停止会话未收到运行时应答，执行状态未知。", isError: true };
  const { session } = data;
  const title = typeof session.title === "string" ? session.title : "未命名会话";
  const path = typeof session.path === "string" ? session.path : "";
  const link = path ? workspaceSessionMarkdownLink(title, path) : title;
  const reason = typeof data.reason === "string" && data.reason ? `：${data.reason}` : "";
  const settled = data.status === "stopped" || data.status === "not_running";
  const heading = data.status === "stopped"
    ? `已停止 ${link}。`
    : data.status === "not_running"
      ? `${link} 本来就没有在运行，无需停止。`
      : data.status === "stopping"
        ? `尚未确认 ${link} 已停止${reason}。它可能稍后停下，请稍后用 list 或 read 核对，不要向用户说已停止。`
        : `未能停止 ${link}${reason}。`;
  const returned = typeof data.returnedMessages === "number" ? data.returnedMessages : 0;
  const message = isRecord(data.message) ? data.message : undefined;
  const messageReason = typeof message?.reason === "string" && message.reason ? `：${message.reason}` : "";
  const messageLine = !message
    ? ""
    : message.status === "sent"
      ? "- 新消息：已作为新一轮发送，会话已开始处理。原有的一次性监控不跟踪新一轮，需要跟踪请重新监控。"
      : message.status === "queued"
        ? "- 新消息：该会话在停止后又开始了新的一轮，消息已排队，会在那一轮结束后处理。"
        : `- 新消息：未发送${messageReason}。`;
  return {
    text: [
      heading,
      `- id: \`${typeof session.id === "string" ? session.id : ""}\``,
      `- path: \`${path}\``,
      returned > 0 ? `- 原有 ${returned} 条排队消息已撤下，不会自动执行（与手动停止一致，退回该会话的输入框）。` : "",
      formatStillRunning(data.stillRunning),
      messageLine,
    ].filter(Boolean).join("\n"),
    isError: !settled || message?.status === "not_sent",
  };
}

function formatSessionArchiveChange(
  action: "archive" | "restore",
  data: unknown,
): { text: string; isError: boolean } {
  const verb = action === "archive" ? "归档" : "从归档恢复";
  if (!isRecord(data)) return { text: `${verb}会话未收到运行时应答。`, isError: true };
  const succeeded = Array.isArray(data.succeeded) ? data.succeeded.filter(isRecord) : [];
  const skipped = Array.isArray(data.skipped) ? data.skipped.filter(isRecord) : [];
  const failed = Array.isArray(data.failed) ? data.failed.filter(isRecord) : [];
  const formatItem = (item: Record<string, unknown>, suffix?: string): string => {
    const title = typeof item.title === "string" && item.title.trim() ? item.title.trim() : "未命名会话";
    const path = typeof item.path === "string" ? item.path : "";
    const target = typeof item.target === "string" ? item.target : "";
    const link = path ? workspaceSessionMarkdownLink(title, path) : (target || title);
    const reason = typeof item.reason === "string" && item.reason ? `（${item.reason}）` : "";
    return `- ${link}${suffix ?? ""}${reason}`;
  };
  const sections: string[] = [];
  if (succeeded.length > 0) {
    sections.push(`已${verb} ${succeeded.length} 个会话：`, ...succeeded.map((item) => formatItem(item)));
  }
  if (skipped.length > 0) {
    sections.push(`无需重复处理（${skipped.length} 个）：`, ...skipped.map((item) => formatItem(item)));
  }
  if (failed.length > 0) {
    sections.push(`未能${verb}（${failed.length} 个）：`, ...failed.map((item) => formatItem(item)));
  }
  if (sections.length === 0) {
    return { text: `未找到需要${verb}的目标会话。`, isError: true };
  }
  return {
    text: sections.join("\n"),
    isError: succeeded.length === 0 && skipped.length === 0 && failed.length > 0,
  };
}

async function listMarkdownFilesIn(directory: string): Promise<string[]> {
  try {
    return (await readdir(directory, { withFileTypes: true }))
      .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith(".md"))
      .map((entry) => entry.name)
      .sort((left, right) => left.localeCompare(right, "zh-Hans"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

export async function executeWorkspaceLedger(
  cwd: string,
  params: WorkspaceLedgerInput,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ content: Array<{ type: "text"; text: string }>; details: Record<string, unknown>; isError: boolean }> {
  const storageRoot = resolveProjectMemoryStorageRoot(env);
  const paths = await resolveProjectMemoryPaths(cwd, storageRoot);
  await ensureProjectMemory(paths);
  const canonicalMemoryDir = await canonicalCandidate(paths.projectMemoryDir, paths.projectMemoryDir);
  const ledgerFile = join(paths.projectMemoryDir, WORKSPACE_LEDGER_FILENAME);

  if (params.action === "read") {
    if (params.file?.trim()) {
      const requested = params.file.trim();
      if (isAbsolute(requested)) {
        return textResult("file 必须是相对于工作区记忆目录的路径（例如 LEDGER.md、MEMORY.md、memories/xxx.md 或 jottings/xxx.md）。", { action: "read", error: "invalid_path" }, true);
      }
      const target = await canonicalCandidate(requested, canonicalMemoryDir);
      if (!isInsideDir(canonicalMemoryDir, target) || !target.toLowerCase().endsWith(".md")) {
        return textResult("只允许读取当前工作区记忆目录内的 Markdown 文件。", { action: "read", file: requested, error: "outside_memory_dir" }, true);
      }
      const body = await readUtf8(target);
      return textResult(
        body ? `# ${requested}\n\n${clampText(body)}` : `文件 ${requested} 目前为空或尚不存在。`,
        { action: "read", file: requested, path: target, exists: Boolean(body) },
      );
    }

    const [ledger, memory, entries, notes] = await Promise.all([
      readUtf8(ledgerFile),
      readUtf8(paths.memoryFile),
      listMemoryEntryFiles(paths),
      listMarkdownFilesIn(paths.notesDir),
    ]);
    const sections = [
      `工作区记忆目录：\`${paths.projectMemoryDir}\``,
      `总管账本路径：\`${ledgerFile}\``,
      "",
      "## 总管账本（LEDGER.md）",
      ledger.trim() ? clampText(ledger.trim(), 16_000) : "（账本为空，可用 write_ledger 开始记账）",
      "",
      "## 工作区记忆索引（MEMORY.md）",
      memory.trim() ? clampText(memory.trim(), 8_000) : "（暂无长期记忆）",
      "",
      `## 记忆正文文件（memories/，共 ${entries.length} 个）`,
      entries.length ? entries.map((name) => `- \`memories/${name}\``).join("\n") : "（无）",
      "",
      `## 随手记文件（jottings/，共 ${notes.length} 个）`,
      notes.length ? notes.map((name) => `- \`jottings/${name}\``).join("\n") : "（无）",
    ];
    return textResult(sections.join("\n"), {
      action: "read",
      projectMemoryDir: paths.projectMemoryDir,
      ledgerFile,
      memoryFile: paths.memoryFile,
      entryCount: entries.length,
      noteCount: notes.length,
    });
  }

  if (params.action === "write_ledger") {
    if (typeof params.content !== "string") {
      return textResult("write_ledger 缺少 content 参数。", { action: "write_ledger", error: "missing_content" }, true);
    }
    const normalized = `${params.content.replace(/\r\n/g, "\n").trimEnd()}\n`;
    await atomicWrite(ledgerFile, normalized);
    return textResult(`已更新工作区账本：\`${ledgerFile}\`（${normalized.length} 字符）。`, {
      action: "write_ledger",
      path: ledgerFile,
      chars: normalized.length,
    });
  }

  if (params.action === "append_note") {
    const topic = params.topic?.trim();
    if (!topic) {
      return textResult("append_note 缺少 topic 参数（随手记主题名）。", { action: "append_note", error: "missing_topic" }, true);
    }
    if (typeof params.content !== "string" || !params.content.trim()) {
      return textResult("append_note 缺少 content 参数。", { action: "append_note", error: "missing_content" }, true);
    }
    const slug = sanitizeMarkdownSlug(topic, "note");
    const canonicalNotesDir = await canonicalCandidate(paths.notesDir, canonicalMemoryDir);
    const target = await canonicalCandidate(`${slug}.md`, canonicalNotesDir);
    if (!isInsideDir(canonicalNotesDir, target) || dirname(target) !== canonicalNotesDir) {
      return textResult("随手记路径校验失败：仅允许写入当前工作区的 jottings/ 目录。", { action: "append_note", error: "outside_notes_dir" }, true);
    }
    await mkdir(paths.notesDir, { recursive: true, mode: 0o700 });
    const mode = params.mode === "replace" ? "replace" : "append";
    const incoming = params.content.replace(/\r\n/g, "\n").trim();
    const existing = mode === "append" ? (await readUtf8(target)).trim() : "";
    const next = existing ? `${existing}\n\n${incoming}\n` : `${incoming}\n`;
    await atomicWrite(target, next);
    return textResult(
      `已${mode === "replace" ? "覆盖写入" : "追加"}随手记：\`jottings/${slug}.md\`（${next.length} 字符）。`,
      { action: "append_note", path: target, relativePath: `jottings/${slug}.md`, mode, chars: next.length },
    );
  }

  if (params.action === "update_memory") {
    if (typeof params.content !== "string") {
      return textResult("update_memory 缺少 content 参数。", { action: "update_memory", error: "missing_content" }, true);
    }
    const rawTarget = (params.target ?? "MEMORY.md").trim().replace(/\\/g, "/");
    if (!rawTarget || isAbsolute(rawTarget)) {
      return textResult("target 必须是 MEMORY.md 或 memories/<名称>.md。", { action: "update_memory", error: "invalid_target" }, true);
    }
    const isIndexFile = rawTarget === "MEMORY.md";
    const isEntryFile = /^memories\/[^/]+\.md$/i.test(rawTarget);
    if (!isIndexFile && !isEntryFile) {
      return textResult("update_memory 仅允许写入 MEMORY.md 或 memories/<名称>.md（写账本请用 write_ledger，写随手记请用 append_note）。", {
        action: "update_memory",
        target: rawTarget,
        error: "unsupported_target",
      }, true);
    }
    const target = await canonicalCandidate(rawTarget, canonicalMemoryDir);
    const allowedParent = isIndexFile ? canonicalMemoryDir : await canonicalCandidate(paths.entriesDir, canonicalMemoryDir);
    if (!isInsideDir(canonicalMemoryDir, target) || dirname(target) !== allowedParent) {
      return textResult("目标路径越界：仅允许写入当前工作区记忆目录内。", { action: "update_memory", target: rawTarget, error: "outside_memory_dir" }, true);
    }
    const normalized = `${params.content.replace(/\r\n/g, "\n").trimEnd()}\n`;
    await atomicWrite(target, normalized);
    return textResult(`已更新工作区记忆：\`${rawTarget}\`（${normalized.length} 字符）。`, {
      action: "update_memory",
      path: target,
      relativePath: rawTarget,
      chars: normalized.length,
    });
  }

  return textResult(`不支持的 workspace_ledger 操作：${String((params as { action?: unknown }).action)}`, { error: "bad_action" }, true);
}

export default function workspaceChiefExtension(
  pi: ExtensionAPI,
  options: WorkspaceChiefExtensionOptions = {},
): void {
  const env = options.env ?? process.env;
  const timeoutMs = options.rpcTimeoutMs ?? CHIEF_RPC_TIMEOUT_MS;
  const sessionMonitor = registerSessionMonitorTool(pi, {
    isChief: isChiefSession,
    formatLink: workspaceSessionMarkdownLink,
    watchRpc: (params, cwd, signal) => chiefRpc(pi, "watch", params, cwd, timeoutMs, signal),
    unwatchRpc: (monitorId, cwd) => chiefRpc(pi, "unwatch", monitorId ? { monitorId } : {}, cwd, timeoutMs),
    reconcileRpc: (monitorIds, cwd, signal) => chiefRpc(pi, "reconcile", { monitorIds }, cwd, timeoutMs, signal),
  }, {
    coalesceMs: options.monitorCoalesceMs,
    defaultWaitTimeoutMs: options.waitTimeoutMs,
    minWaitTimeoutMs: options.minWaitTimeoutMs,
    reconcileIntervalMs: options.waitReconcileIntervalMs,
  });

  pi.registerTool({
    name: WORKSPACE_SESSIONS_TOOL_NAME,
    label: "工作区会话调度",
    description: "Workspace Chief tool for coordinating worker sessions in the current workspace: list sessions, search session histories, read compacted session transcripts, create a visible worker session with a kickoff prompt, send a follow-up message to an existing worker session, stop a running worker session (optionally redirecting it with a new message), archive idle worker sessions out of the active sidebar list (preserving history), or restore archived worker sessions back into the active list. When the user wants a session stopped or redirected, use action=stop, never a queued send. Only use create/send/stop/archive/restore when requested or approved by the user; stop a session only when the user asks, or has changed their mind and no longer needs its task.",
    parameters: WorkspaceSessionsParams,
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      if (!isChiefSession(ctx)) {
        return textResult("workspace_sessions 仅限工作区总管会话使用。", { error: "not_chief" }, true);
      }
      const input = params as WorkspaceSessionsInput;
      if (input.action === "search" && !input.query?.trim()) {
        return textResult("search 需要提供非空的 query 关键词。", { action: "search", error: "missing_query" }, true);
      }
      if ((input.action === "read" || input.action === "send" || input.action === "stop") && !input.sessionPath?.trim() && !input.sessionId?.trim()) {
        return textResult(`${input.action} 需要提供 sessionPath 或 sessionId。`, { action: input.action, error: "missing_target" }, true);
      }
      if (input.action === "archive" || input.action === "restore") {
        const hasBatchPaths = Array.isArray(input.sessionPaths) && input.sessionPaths.some((item) => typeof item === "string" && item.trim());
        const hasBatchIds = Array.isArray(input.sessionIds) && input.sessionIds.some((item) => typeof item === "string" && item.trim());
        if (!hasBatchPaths && !hasBatchIds && !input.sessionPath?.trim() && !input.sessionId?.trim()) {
          return textResult(`${input.action} 需要提供 sessionPath、sessionId，或非空的 sessionPaths / sessionIds。`, { action: input.action, error: "missing_target" }, true);
        }
      }
      if (input.action === "create" && input.start !== false && !input.prompt?.trim()) {
        return textResult("create 立即启动时（start 未设为 false）需要提供 prompt 任务说明。", { action: "create", error: "missing_prompt" }, true);
      }
      if (input.action === "send" && !input.message?.trim()) {
        return textResult("send 需要提供非空的 message 内容。", { action: "send", error: "missing_message" }, true);
      }

      try {
        const data = await chiefRpc(pi, input.action, input as unknown as Record<string, unknown>, ctx.cwd, timeoutMs, signal);
        if (input.action === "list") {
          return textResult(formatSessionsList(data), { action: "list", ...(isRecord(data) ? data : {}) });
        }
        if (input.action === "search") {
          return textResult(formatSessionsSearch(data, input.query!.trim()), { action: "search", ...(isRecord(data) ? data : {}) });
        }
        if (input.action === "read") {
          const readPath = isRecord(data) && isRecord(data.session) && typeof data.session.path === "string"
            ? data.session.path
            : input.sessionPath?.trim();
          const totalLines = isRecord(data) && typeof data.totalLines === "number" ? data.totalLines : 0;
          const endLine = isRecord(data) && typeof data.endLine === "number" ? data.endLine : 0;
          const coveredTail = totalLines > 0 && endLine >= totalLines;
          const messageCount = isRecord(data) && isRecord(data.session) && typeof data.session.messageCount === "number"
            ? data.session.messageCount
            : undefined;
          if (readPath && coveredTail) {
            sessionMonitor.markSessionObserved(readPath, { messageCount });
          }
          return textResult(formatSessionRead(data), { action: "read", ...(isRecord(data) ? data : {}) });
        }
        if (input.action === "create") {
          return textResult(formatSessionDispatch("create", data), { action: "create", ...(isRecord(data) ? data : {}) });
        }
        if (input.action === "stop") {
          const formatted = formatSessionStop(data);
          return textResult(formatted.text, { action: "stop", ...(isRecord(data) ? data : {}) }, formatted.isError);
        }
        if (input.action === "archive" || input.action === "restore") {
          const formatted = formatSessionArchiveChange(input.action, data);
          return textResult(formatted.text, { action: input.action, ...(isRecord(data) ? data : {}) }, formatted.isError);
        }
        return textResult(formatSessionDispatch("send", data), { action: "send", ...(isRecord(data) ? data : {}) });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return textResult(message, { action: input.action, error: "rpc_failed", message }, true);
      }
    },
  });

  pi.registerTool({
    name: WORKSPACE_LEDGER_TOOL_NAME,
    label: "工作区账本与记忆",
    description: "Workspace Chief tool for reading and maintaining the workspace ledger (LEDGER.md) and shared workspace memory (MEMORY.md, memories/*.md, jottings/*.md) strictly inside the workspace memory directory without modifying project source files.",
    parameters: WorkspaceLedgerParams,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      if (!isChiefSession(ctx)) {
        return textResult("workspace_ledger 仅限工作区总管会话使用。", { error: "not_chief" }, true);
      }
      try {
        return await executeWorkspaceLedger(ctx.cwd, params as WorkspaceLedgerInput, env);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return textResult(message, { action: (params as WorkspaceLedgerInput).action, error: "ledger_failed", message }, true);
      }
    },
  });

  // Defense-in-depth: enforce the permission boundary even if a tool is somehow activated later.
  pi.on("tool_call", (event, ctx) => {
    const chief = isChiefSession(ctx);
    if (chief && CHIEF_FORBIDDEN_TOOLS.has(event.toolName)) {
      return {
        block: true,
        reason: `工作区总管为只读调度角色，禁止调用 ${event.toolName}。请改用 workspace_sessions 派发普通会话执行，或使用 workspace_ledger 维护账本与工作区记忆。`,
      };
    }
    if (!chief && (
      event.toolName === WORKSPACE_SESSIONS_TOOL_NAME
      || event.toolName === WORKSPACE_LEDGER_TOOL_NAME
      || event.toolName === SESSION_MONITOR_TOOL_NAME
    )) {
      return {
        block: true,
        reason: `${event.toolName} 仅限工作区总管会话使用。`,
      };
    }
    return undefined;
  });

  pi.on("before_agent_start", async (event, ctx) => {
    if (!isChiefSession(ctx)) return undefined;
    if (event.systemPrompt.includes("<workspace_chief>")) return undefined;
    const storageRoot = resolveProjectMemoryStorageRoot(env);
    const paths = await resolveProjectMemoryPaths(ctx.cwd, storageRoot);
    const ledgerPath = join(paths.projectMemoryDir, WORKSPACE_LEDGER_FILENAME);
    return {
      systemPrompt: `${event.systemPrompt}\n\n${buildWorkspaceChiefPrompt(ctx.cwd, ledgerPath, featureUsageSummaryPath(storageRoot))}`,
    };
  });
}
