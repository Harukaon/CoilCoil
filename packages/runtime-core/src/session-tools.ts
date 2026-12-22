import type { AgentSession, EventBusController } from "@earendil-works/pi-coding-agent";
import type { AgentMode, SessionRole } from "@coilcoil/runtime-protocol";
import {
  HIDDEN_AGENT_TOOLS,
  RUNTIME_BRIDGE_COMMAND_EVENT,
  RUNTIME_BRIDGE_REPLY_PREFIX,
} from "./runtime-constants.js";
import { shutdownAgentSession } from "./runtime-state.js";
import { isRecord } from "./runtime-utils.js";
import { expectCacheChange } from "./session-request-policy.js";

const LEGACY_BROWSER_TOOLS = new Set(["browser_open", "browser_navigate", "browser_click", "browser_type", "browser_tabs"]);

export const CHIEF_ALLOWED_BASE_TOOLS = [
  "read",
  "grep",
  "ls",
  "mcp",
  "workspace_sessions",
  "workspace_ledger",
  "session_monitor",
] as const;

export const CHIEF_EXCLUDED_TOOLS = [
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
  "find",
  "coilcoil",
  "model_tasks",
] as const;

export const NORMAL_SESSION_EXCLUDED_TOOLS = [
  "workspace_sessions",
  "workspace_ledger",
  "session_monitor",
] as const;

export function excludedToolsForRole(role?: SessionRole): string[] {
  return role === "chief"
    ? [...HIDDEN_AGENT_TOOLS, ...CHIEF_EXCLUDED_TOOLS]
    : [...HIDDEN_AGENT_TOOLS, ...NORMAL_SESSION_EXCLUDED_TOOLS];
}

/**
 * Re-apply role tool allowlist/denylist after `session.reload()` without
 * touching model configuration or requiring full workflow extensions.
 */
export function enforceSessionRoleTools(session: AgentSession, role?: SessionRole): void {
  const previous = session.getActiveToolNames();
  if (role === "chief") {
    const allowedSet = new Set<string>(CHIEF_ALLOWED_BASE_TOOLS);
    const filtered = new Set<string>(
      previous.filter((name) => allowedSet.has(name) || (name.startsWith("mcp__") && !name.startsWith("mcp__coilcoil_browser__"))),
    );
    for (const toolName of CHIEF_ALLOWED_BASE_TOOLS) {
      if (session.getToolDefinition(toolName)) filtered.add(toolName);
    }
    if (previous.length !== filtered.size || previous.some((name) => !filtered.has(name))) {
      session.setActiveToolsByName([...filtered]);
    }
    return;
  }
  const chiefOnly = new Set<string>(NORMAL_SESSION_EXCLUDED_TOOLS);
  const filtered = previous.filter(
    (name) => !chiefOnly.has(name) && !LEGACY_BROWSER_TOOLS.has(name) && !name.startsWith("mcp__coilcoil_browser__"),
  );
  if (filtered.length !== previous.length) {
    session.setActiveToolsByName(filtered);
  }
}

export async function applyInitialAgentMode(
  eventBus: EventBusController,
  session: AgentSession,
  initialAgentMode: AgentMode,
): Promise<void> {
  const requestId = `coilcoil-runtime-mode-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const replyChannel = `${RUNTIME_BRIDGE_REPLY_PREFIX}${requestId}`;
  try {
    await new Promise<void>((resolvePromise, rejectPromise) => {
      const unsubscribe = eventBus.on(replyChannel, (raw) => {
        if (!isRecord(raw)) return;
        clearTimeout(timer);
        unsubscribe();
        if (raw.ok === true) resolvePromise();
        else rejectPromise(new Error(typeof raw.error === "string" ? raw.error : "设置会话模式失败。"));
      });
      const timer = setTimeout(() => {
        unsubscribe();
        rejectPromise(new Error("设置会话模式超时。"));
      }, 8_000);
      eventBus.emit(RUNTIME_BRIDGE_COMMAND_EVENT, {
        version: 1,
        requestId,
        method: "set-agent-mode",
        agentMode: initialAgentMode,
      });
    });
  } catch (error) {
    await shutdownAgentSession(session, "quit").catch(() => undefined);
    throw error;
  }
}

/** Upgrade bundled capabilities on session restore, before starting a new turn. */
export async function configureSessionTools(
  session: AgentSession,
  effectiveModel: (model: NonNullable<AgentSession["model"]>) => NonNullable<AgentSession["model"]>,
  role?: SessionRole,
): Promise<void> {
  if (session.model) {
    const model = effectiveModel(session.model);
    if (model !== session.model) await session.setModel(model);
  }
  const previous = session.getActiveToolNames();
  if (role === "chief") {
    for (const toolName of ["workspace_sessions", "workspace_ledger", "session_monitor"] as const) {
      if (!session.getToolDefinition(toolName)) {
        await shutdownAgentSession(session, "quit").catch(() => undefined);
        throw new Error(`CoilCoil workflow did not register required chief tools: ${toolName}`);
      }
    }
    const allowedSet = new Set<string>(CHIEF_ALLOWED_BASE_TOOLS);
    const upgraded = new Set<string>(
      previous.filter((name) => allowedSet.has(name) || (name.startsWith("mcp__") && !name.startsWith("mcp__coilcoil_browser__"))),
    );
    for (const toolName of CHIEF_ALLOWED_BASE_TOOLS) upgraded.add(toolName);
    if (previous.length !== upgraded.size || previous.some((name) => !upgraded.has(name))) {
      expectCacheChange(session, "user_tools_changed");
    }
    session.setActiveToolsByName([...upgraded]);
    const active = new Set(session.getActiveToolNames());
    const missing = CHIEF_ALLOWED_BASE_TOOLS.filter((name) => !active.has(name));
    if (missing.length) {
      await shutdownAgentSession(session, "quit").catch(() => undefined);
      throw new Error(`CoilCoil workflow did not activate required chief tools: ${missing.join(", ")}`);
    }
    return;
  }
  if (!session.getToolDefinition("monitor")) {
    await shutdownAgentSession(session, "quit").catch(() => undefined);
    throw new Error("CoilCoil workflow did not register required tools: monitor");
  }
  const chiefOnly = new Set<string>(NORMAL_SESSION_EXCLUDED_TOOLS);
  const upgraded = new Set(previous.filter((name) => name !== "find" && !chiefOnly.has(name)
    && !LEGACY_BROWSER_TOOLS.has(name) && !name.startsWith("mcp__coilcoil_browser__")));
  upgraded.add("monitor");
  if (session.getToolDefinition("browser")) upgraded.add("browser");
  if (session.getToolDefinition("computer")) upgraded.add("computer");
  if (previous.length !== upgraded.size || previous.some((name) => !upgraded.has(name))) {
    // This application upgrade was requested by the user; it changes declarations
    // once, while the saved messages and system-prompt snapshot stay intact.
    expectCacheChange(session, "user_tools_changed");
  }
  session.setActiveToolsByName([...upgraded]);
  const active = new Set(session.getActiveToolNames());
  const required = ["read", "bash", "edit", "write", "grep", "ls", "terminal", "monitor", "mcp"];
  if (process.platform === "win32") required.push("powershell");
  const missing = required.filter((name) => !active.has(name));
  if (missing.length) {
    await shutdownAgentSession(session, "quit").catch(() => undefined);
    throw new Error(`CoilCoil workflow did not activate required tools: ${missing.join(", ")}`);
  }
}
