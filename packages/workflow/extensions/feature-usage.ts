import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/**
 * Tells the runtime which product features the AI used.
 *
 * Only a feature id ever leaves this file: no arguments, paths, addresses or
 * text. What a person does is recorded by the interface, never from here, so
 * the two are counted apart by construction.
 */
export const FEATURE_USE_REPORTER_REQUEST = "coilcoil:feature-use:reporter:v1";
export interface FeatureUseReporterRequest { report?: (feature: string) => void }

type Events = Pick<ExtensionAPI["events"], "emit">;

/** The runtime owns the sink, so a report survives extension reload and works from child sessions. */
export function featureReporter(events: Events): (feature: string) => void {
  let sink: ((feature: string) => void) | undefined;
  return (feature) => {
    try {
      if (!sink) {
        const request: FeatureUseReporterRequest = {};
        events.emit(FEATURE_USE_REPORTER_REQUEST, request);
        sink = request.report;
      }
      sink?.(feature);
    } catch {
      // Counting must never disturb the work being counted.
    }
  };
}

type Args = Record<string, unknown>;
const text = (value: unknown): string => typeof value === "string" ? value.trim() : "";

const BROWSER_OPEN = new Set(["open", "navigate", "new_page", "navigate_page"]);
const BROWSER_INTERACT = new Set(["click", "type", "click_at", "drag", "evaluate_script", "fill", "fill_form", "handle_dialog",
  "hover", "press_key", "type_text", "upload_file"]);

function browserFeatures(tool: string): string[] {
  const name = tool.replace(/^devtools\./, "");
  if (BROWSER_OPEN.has(name)) return ["browser.open"];
  if (BROWSER_INTERACT.has(name)) return ["browser.interact"];
  return name === "take_screenshot" ? ["browser.screenshot"] : [];
}

const SETUP_FEATURES: Record<string, Record<string, string>> = {
  mcp: {
    save: "mcp.manage", remove: "mcp.manage", enable: "mcp.manage", disable: "mcp.manage",
    import: "mcp.import", enable_imports: "mcp.import", save_json: "mcp.json",
    auth_start: "mcp.auth", logout: "mcp.auth",
    session_enable: "runtime.session-mcp", session_disable: "runtime.session-mcp",
  },
  skill: {
    install: "skills.manage", enable: "skills.manage", disable: "skills.manage", remove: "skills.manage", delete: "skills.manage",
    session_enable: "runtime.session-skill", session_disable: "runtime.session-skill",
  },
  model: {
    save: "provider.manage", remove: "provider.manage", enable: "provider.manage", disable: "provider.manage", ws_save: "provider.manage",
    auth_start: "provider.subscription", logout: "provider.subscription", test: "provider.test",
  },
};

/** Looking at the screen is not operating it. */
const COMPUTER_READS = /^(?:list_|get_|verify_|zoom$|clipboard_read$|end_session$)/;

const TOOL_FEATURES: Record<string, (args: Args) => string[]> = {
  browser: (args) => args.action === "call" ? browserFeatures(text(args.tool)) : [],
  mcp: (args) => {
    if (args.action !== "call") return [];
    return args.server === "coilcoil-browser" ? browserFeatures(text(args.tool)) : ["mcp.call"];
  },
  read: (args) => /(?:^|[/\\])SKILL\.md$/.test(text(args.path)) ? ["skills.use"] : [],
  plan: () => ["plan.create"],
  subagent: (args) => {
    const action = text(args.action) || "run";
    if (action === "run") return ["subagent.run"];
    return action === "stop" || action === "resume" ? ["subagent.control"] : [];
  },
  monitor: (args) => {
    const action = text(args.action) || "start";
    return action === "start" ? ["monitor.start"] : action === "stop" ? ["monitor.stop"] : [];
  },
  computer: (args) => args.action === "call" && !COMPUTER_READS.test(text(args.tool)) ? ["computer.act"] : [],
  model_tasks: (args) => args.action === "generate_images" ? ["image.generate"] : args.action === "classify" ? ["classify.run"] : [],
  coilcoil: (args) => {
    const feature = SETUP_FEATURES[text(args.area)]?.[text(args.op)];
    if (!feature) return [];
    // Testing a connection changes nothing.
    return feature === "provider.test" ? [feature] : ["ai.configure", feature];
  },
  workspace_sessions: (args) => {
    switch (args.action) {
      case "create": return text(args.prompt) && args.start !== false ? ["chat.new", "chat.send"] : ["chat.new"];
      case "send": return ["chat.send"];
      case "stop": return text(args.message) ? ["chat.stop", "chat.send"] : ["chat.stop"];
      case "search": return ["session.search"];
      case "archive": return ["session.archive"];
      case "restore": return ["session.restore"];
      default: return [];
    }
  },
  workspace_ledger: () => ["chief.ledger"],
  session_monitor: (args) => (text(args.action) || "start") === "start" ? ["chief.watch"] : [],
};

/** Tools that are the AI's own hands rather than a product feature. A new tool must land here or above. */
export const UNCOUNTED_TOOLS: ReadonlySet<string> = new Set(["bash", "powershell", "terminal", "goal_complete", "edit", "write", "grep", "ls", "find"]);

export function isKnownTool(name: string): boolean {
  return Object.hasOwn(TOOL_FEATURES, name) || UNCOUNTED_TOOLS.has(name) || name.startsWith("mcp__");
}

/** The features one successful tool call used. */
export function toolFeatures(name: string, args: unknown): string[] {
  const input = args && typeof args === "object" ? args as Args : {};
  if (Object.hasOwn(TOOL_FEATURES, name)) return TOOL_FEATURES[name]!(input);
  if (name.startsWith("mcp__coilcoil_browser__")) return browserFeatures(name.slice("mcp__coilcoil_browser__".length));
  return name.startsWith("mcp__") ? ["mcp.call"] : [];
}

/** Rich blocks drawn by one finished reply. */
export function replyFeatures(message: unknown): string[] {
  const reply = message as { role?: unknown; stopReason?: unknown; content?: unknown } | undefined;
  if (reply?.role !== "assistant" || reply.stopReason === "error" || reply.stopReason === "aborted" || !Array.isArray(reply.content)) return [];
  return reply.content.flatMap((part: { type?: unknown; text?: unknown }) => part?.type === "text" && typeof part.text === "string"
    ? [...part.text.matchAll(/^ {0,3}```(html-widget|mermaid)\b/gm)].map((match) => match[1] === "mermaid" ? "chat.diagram" : "chat.widget")
    : []);
}

/** Also loaded into subagent sessions, whose tools the parent conversation never sees one by one. */
export function toolFeatureUse(pi: ExtensionAPI): void {
  const report = featureReporter(pi.events);
  const running = new Map<string, string[]>();
  pi.on("tool_execution_start", (event) => {
    const features = toolFeatures(event.toolName, event.args);
    if (features.length) running.set(event.toolCallId, features);
  });
  pi.on("tool_execution_end", (event) => {
    const features = running.get(event.toolCallId);
    running.delete(event.toolCallId);
    if (!event.isError) features?.forEach(report);
  });
}

export default function featureUsage(pi: ExtensionAPI): void {
  toolFeatureUse(pi);
  const report = featureReporter(pi.events);
  pi.on("message_end", (event) => { replyFeatures(event.message).forEach(report); });
  pi.on("session_compact", (event) => { if (event.reason !== "manual") report("chat.compact"); });
}
