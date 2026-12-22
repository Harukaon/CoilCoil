import { summarizeMcpServers } from "@coilcoil/runtime-protocol";
import type {
  McpActionResult,
  McpConfigurationSnapshot,
  McpRuntimeStatus,
  McpServerRuntimeStatus,
  RuntimeCommand,
} from "@coilcoil/runtime-protocol";
import { failureNeedsReauthorization } from "./mcpAuthPresentation";

export interface McpStatusView {
  loading: boolean;
  refreshing: boolean;
  checking: ReadonlySet<string>;
  status?: McpRuntimeStatus;
  error?: string;
}

export const initialMcpStatus: McpStatusView = { loading: true, refreshing: false, checking: new Set() };

interface McpCheckOutcome {
  ok: boolean;
  text: string;
  needsAuth?: boolean;
  authorize?: boolean;
}

export function mcpCheckOutcome(server: string, result: McpActionResult, supportsAuth: boolean): McpCheckOutcome {
  const entry = result.status?.servers.find((item) => item.name === server);
  const failure = result.details?.error;
  if ((supportsAuth && entry?.status === "needs-auth") || (failure && failureNeedsReauthorization(entry, supportsAuth))) {
    return { ok: false, text: "需要认证", needsAuth: true, authorize: true };
  }
  if (typeof failure === "string" && failure) {
    const message = result.details?.message;
    return { ok: false, text: (typeof message === "string" && message) || result.text || failure };
  }
  if (entry?.status === "connected" || entry?.status === "cached") {
    return { ok: true, text: entry.toolCount ? `已连接 · ${entry.toolCount} 个工具` : "已连接" };
  }
  return { ok: false, text: result.text || "连不上，服务器没有说明原因。" };
}

// Configuration and status normally have identical ordering. Runtime-only
// servers can shift a row, so verify the name before using the direct lookup.
export function mcpStatusForRow(status: McpRuntimeStatus | undefined, index: number, name: string): McpServerRuntimeStatus | undefined {
  const row = status?.servers[index];
  return row?.name === name ? row : status?.servers.find((entry) => entry.name === name);
}

// The inspector also sees built-in session infrastructure, such as the
// browser. Its tools should not count toward the editable server list.
function settingsStatus(status: McpRuntimeStatus): McpRuntimeStatus {
  if (!status.servers.some((server) => server.builtin)) return status;
  return { ...status, ...summarizeMcpServers(status.servers.filter((server) => !server.builtin)) };
}

// Concurrent checks can return whole snapshots in reverse order. In that case
// only the checked server belongs to this reply. Preserve the other rows.
function mergeCheck(current: McpRuntimeStatus, reply: McpRuntimeStatus, name: string): McpRuntimeStatus {
  const row = reply.servers.find((entry) => entry.name === name);
  if (!row) return current;
  const servers = current.servers.map((entry) => entry.name === name ? row : entry);
  return { ...current, ...summarizeMcpServers(servers) };
}

/** One mounted project. Keep just the displayed state and in-flight operations. */
export function createMcpStatusRequests(
  request: <T>(command: RuntimeCommand, runtimeId?: string) => Promise<T>,
  cwd: string | undefined,
  runtimeId: string | undefined,
  render: (view: McpStatusView) => void,
) {
  let view = initialMcpStatus;
  let generation = 0;
  let revision = 0;
  let authIntent = 0;
  function update(change: Partial<McpStatusView>) {
    view = { ...view, ...change };
    render(view);
  }

  function applyStatus(status: McpRuntimeStatus) {
    revision++;
    update({ status: settingsStatus(status), refreshing: false, error: undefined });
  }

  async function load() {
    const id = ++generation;
    update({ ...initialMcpStatus, status: undefined, error: undefined });
    try {
      const { configuration, status } = await request<{ configuration: McpConfigurationSnapshot; status: McpRuntimeStatus }>(
        { type: "get_mcp_settings", cwd }, runtimeId,
      );
      if (id !== generation) return;
      update({ status: settingsStatus(status), loading: false });
      return configuration;
    } catch (error) {
      if (id === generation) update({ loading: false, error: error instanceof Error ? error.message : String(error) });
    }
  }

  async function refresh(afterEdit = false) {
    if (afterEdit) {
      generation++;
      update({ ...initialMcpStatus, loading: false, status: undefined });
    }
    if (view.loading || view.refreshing) return;
    const id = generation;
    const version = revision;
    update({ refreshing: true, error: undefined });
    try {
      const status = await request<McpRuntimeStatus>({ type: "get_mcp_status", cwd }, runtimeId);
      if (id === generation && version === revision) applyStatus(status);
    } catch (error) {
      if (id === generation && version === revision) {
        update({ refreshing: false, error: error instanceof Error ? error.message : String(error) });
      }
    }
  }

  async function check(name: string, supportsAuth: boolean): Promise<McpCheckOutcome | undefined> {
    if (view.loading || view.checking.has(name)) return;
    const id = generation;
    const version = revision;
    const intent = ++authIntent;
    update({ checking: new Set(view.checking).add(name) });
    try {
      const result = await request<McpActionResult>({ type: "connect_mcp_server", name, cwd }, runtimeId);
      if (id !== generation) return;
      if (result.status) {
        applyStatus(version !== revision && view.status ? mergeCheck(view.status, result.status, name) : result.status);
      }
      const outcome = mcpCheckOutcome(name, result, supportsAuth);
      // Switching away and back must not revive a previous request to sign in.
      if (outcome.authorize && intent !== authIntent) return { ...outcome, authorize: false };
      return outcome;
    } catch (error) {
      if (id === generation) return { ok: false, text: error instanceof Error ? error.message : String(error) };
    } finally {
      if (id === generation) {
        const checking = new Set(view.checking);
        checking.delete(name);
        update({ checking });
      }
    }
  }

  return {
    load, refresh, check, applyStatus,
    deferAuth: () => { authIntent++; },
    invalidate: () => { generation++; },
  };
}
