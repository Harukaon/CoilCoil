import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const AUDIT_ENTRY_TYPE = "coilcoil-tool-purpose-audit";
const AUDIT_PROJECTION_REQUEST = "coilcoil:audit-projection:v1";
const SCHEMA_MARKER = Symbol.for("coilcoil-workflow.tool-purpose-field");
const PURPOSE_REGISTRY = Symbol.for("coilcoil-workflow.tool-purpose-registry");
const PURPOSE_SCOPE = Symbol.for("coilcoil-workflow.tool-purpose-scope");
const POLICY_STATE = Symbol.for("coilcoil-workflow.tool-purpose-policy-state");
const MAX_PURPOSE_LENGTH = 100;
const PURPOSE_DESCRIPTION = `本次工具调用的具体目的，1至${MAX_PURPOSE_LENGTH}字`;
const PURPOSE_FIELDS = ["purpose", "_auditPurpose", "__auditPurpose"] as const;
const MAX_PURPOSE_RECORDS = 5_000;

const TOOL_AUDIT_POLICY = `<tool_audit_policy>
每次调用任何工具时，都必须填写工具 schema 中的目的字段（通常为 purpose）：用 1 至 ${MAX_PURPOSE_LENGTH} 个字符具体说明本次调用的直接目的，不得使用“执行操作”“调用工具”等空泛表述。该字段只用于观察和审计，不代表向用户请求批准。
</tool_audit_policy>`;

type JsonRecord = Record<string, unknown>;

interface AuditEntryData {
  toolCallId: string;
  toolName: string;
  purpose: string;
  timestamp: number;
  /** Set when the model left the purpose out and the runtime wrote a fallback from the arguments. */
  auto?: true;
}

/**
 * Which copy of a tool schema is being patched.
 *
 * - `payload`: the schema sent to the model. The purpose is required and bounded, so the
 *   model is asked for it on every call exactly as before.
 * - `local`: the schema Pi validates arguments against before any extension runs. The
 *   purpose is only declared there, never required or bounded: a call that forgets it
 *   (or writes 120 characters) still runs and receives a fallback, instead of failing
 *   validation and costing a full extra model round trip.
 */
type PatchMode = "local" | "payload";

interface SchemaMarker {
  field: string;
}

function getPurposeRegistry(): Map<string, AuditEntryData> {
  const globals = globalThis as Record<PropertyKey, unknown>;
  const existing = globals[PURPOSE_REGISTRY];
  if (existing instanceof Map) {
    return existing as Map<string, AuditEntryData>;
  }

  const registry = new Map<string, AuditEntryData>();
  globals[PURPOSE_REGISTRY] = registry;
  return registry;
}

/**
 * Registry key for one tool call.
 *
 * Tool call ids are NOT unique across sessions: several providers number them
 * per response, so `call_0` is handed out again by every new conversation. The
 * registry lives on globalThis and is shared by every session open in this
 * process, so keying it on the bare id let one conversation's purpose text be
 * rendered on another conversation's tool card. The session id disambiguates.
 */
function purposeKey(sessionId: string, toolCallId: string): string {
  return `${sessionId}\u0000${toolCallId}`;
}

/** The session whose cards the process-wide renderer patch is drawing. */
function setActiveScope(sessionId: string): void {
  (globalThis as Record<PropertyKey, unknown>)[PURPOSE_SCOPE] = sessionId;
}

function rememberPurpose(sessionId: string, data: AuditEntryData): void {
  const registry = getPurposeRegistry();
  registry.set(purposeKey(sessionId, data.toolCallId), data);
  while (registry.size > MAX_PURPOSE_RECORDS) {
    const oldest = registry.keys().next().value as string | undefined;
    if (!oldest) break;
    registry.delete(oldest);
  }
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function decodeJsonPointerSegment(segment: string): string {
  return segment.replace(/~1/g, "/").replace(/~0/g, "~");
}

function resolveLocalRef(root: JsonRecord, ref: string): JsonRecord | undefined {
  if (!ref.startsWith("#/")) return undefined;

  let current: unknown = root;
  for (const rawSegment of ref.slice(2).split("/")) {
    if (!isRecord(current)) return undefined;
    current = current[decodeJsonPointerSegment(rawSegment)];
  }

  return isRecord(current) ? current : undefined;
}

function collectRootSchemaNodes(root: JsonRecord): JsonRecord[] {
  const nodes: JsonRecord[] = [];
  const seen = new Set<JsonRecord>();

  const visit = (node: JsonRecord): void => {
    if (seen.has(node)) return;
    seen.add(node);
    nodes.push(node);

    for (const keyword of ["allOf", "anyOf", "oneOf"] as const) {
      const branches = node[keyword];
      if (!Array.isArray(branches)) continue;
      for (const branch of branches) {
        if (isRecord(branch)) visit(branch);
      }
    }

    if (typeof node.$ref === "string") {
      const target = resolveLocalRef(root, node.$ref);
      if (target) visit(target);
    }
  };

  visit(root);
  return nodes;
}

function isOurPurposeSchema(value: unknown): boolean {
  return isRecord(value) && value.description === PURPOSE_DESCRIPTION;
}

function choosePurposeField(nodes: JsonRecord[]): string {
  for (const candidate of PURPOSE_FIELDS) {
    const conflicts = nodes.some((node) => {
      if (!isRecord(node.properties)) return false;
      const existing = node.properties[candidate];
      return existing !== undefined && !isOurPurposeSchema(existing);
    });
    if (!conflicts) return candidate;
  }

  return `__auditPurpose_${Date.now().toString(36)}`;
}

function getSchemaMarker(schema: JsonRecord): SchemaMarker | undefined {
  const marker = (schema as JsonRecord & { [SCHEMA_MARKER]?: unknown })[
    SCHEMA_MARKER
  ];
  return isRecord(marker) && typeof marker.field === "string"
    ? { field: marker.field }
    : undefined;
}

function setSchemaMarker(schema: JsonRecord, field: string): void {
  Object.defineProperty(schema, SCHEMA_MARKER, {
    configurable: true,
    enumerable: false,
    value: { field },
  });
}

function purposeFieldSchema(mode: PatchMode): JsonRecord {
  return mode === "payload"
    ? { type: "string", minLength: 1, maxLength: MAX_PURPOSE_LENGTH, description: PURPOSE_DESCRIPTION }
    : { type: "string", description: PURPOSE_DESCRIPTION };
}

function patchSchema(schema: unknown, requestedField?: string, mode: PatchMode = "local"): string | undefined {
  if (!isRecord(schema)) return undefined;

  const existingMarker = getSchemaMarker(schema);
  const nodes = collectRootSchemaNodes(schema);
  const field = requestedField ?? existingMarker?.field ?? choosePurposeField(nodes);

  for (const node of nodes) {
    if (!Object.isExtensible(node)) return undefined;

    const currentProperties = node.properties;
    if (currentProperties !== undefined && !isRecord(currentProperties)) {
      return undefined;
    }

    const existingFieldSchema = isRecord(currentProperties)
      ? currentProperties[field]
      : undefined;
    if (existingFieldSchema !== undefined && !isOurPurposeSchema(existingFieldSchema)) {
      return undefined;
    }

    node.properties = {
      ...(isRecord(currentProperties) ? currentProperties : {}),
      [field]: purposeFieldSchema(mode),
    };

    const required = node.required;
    if (required !== undefined && !Array.isArray(required)) return undefined;
    const existingRequired = Array.isArray(required)
      ? required.filter((item): item is string => typeof item === "string")
      : [];
    if (mode === "payload") {
      node.required = [...new Set([...existingRequired, field])];
    } else if (Array.isArray(required)) {
      node.required = existingRequired.filter((item) => item !== field);
    }
  }

  setSchemaMarker(schema, field);
  return field;
}

function patchPayloadDescriptor(
  descriptor: JsonRecord,
  fieldsByTool: Map<string, string>,
): boolean {
  let changed = false;

  // Providers build descriptors around the tool's own `parameters` object, so
  // patching in place would write `required` back into the schema Pi validates
  // against. The payload gets a patched copy instead; it serializes identically
  // to the in-place patch it replaces, so cached prefixes are unaffected.
  const patchNamedSchema = (name: unknown, holder: JsonRecord, key: string): void => {
    if (typeof name !== "string") return;
    const field = fieldsByTool.get(name);
    const schema = holder[key];
    if (!field || !isRecord(schema)) return;
    const copy = JSON.parse(JSON.stringify(schema)) as JsonRecord;
    if (patchSchema(copy, field, "payload")) {
      holder[key] = copy;
      changed = true;
    }
  };

  patchNamedSchema(descriptor.name, descriptor, "parameters");
  patchNamedSchema(descriptor.name, descriptor, "input_schema");
  patchNamedSchema(descriptor.name, descriptor, "parametersJsonSchema");

  if (isRecord(descriptor.function)) {
    patchNamedSchema(descriptor.function.name, descriptor.function, "parameters");
  }

  if (isRecord(descriptor.toolSpec) && isRecord(descriptor.toolSpec.inputSchema)) {
    patchNamedSchema(descriptor.toolSpec.name, descriptor.toolSpec.inputSchema, "json");
  }

  const functionDeclarations = descriptor.functionDeclarations;
  if (Array.isArray(functionDeclarations)) {
    for (const declaration of functionDeclarations) {
      if (isRecord(declaration)) {
        changed = patchPayloadDescriptor(declaration, fieldsByTool) || changed;
      }
    }
  }

  return changed;
}

function patchProviderPayload(
  payload: unknown,
  fieldsByTool: Map<string, string>,
): boolean {
  const seen = new Set<object>();
  let changed = false;

  const visit = (value: unknown, key?: string): void => {
    if (!isRecord(value) || seen.has(value)) return;
    seen.add(value);

    if (
      key === "tools" ||
      key === "toolConfig" ||
      key === "functionDeclarations" ||
      "parameters" in value ||
      "input_schema" in value ||
      "toolSpec" in value
    ) {
      changed = patchPayloadDescriptor(value, fieldsByTool) || changed;
    }

    for (const [childKey, child] of Object.entries(value)) {
      if (Array.isArray(child)) {
        for (const item of child) visit(item, childKey);
      } else if (isRecord(child)) {
        visit(child, childKey);
      }
    }
  };

  visit(payload);
  return changed;
}

/** One line, at most MAX_PURPOSE_LENGTH characters; anything that is not a string becomes empty. */
export function normalizePurpose(value: unknown): string {
  if (typeof value !== "string") return "";
  const singleLine = value.replace(/[\u0000-\u001f\u007f\s]+/g, " ").trim();
  return Array.from(singleLine).slice(0, MAX_PURPOSE_LENGTH).join("").trim();
}

const FALLBACK_HINT_FIELDS = ["command", "path", "file_path", "pattern", "url", "query", "action"] as const;

/**
 * A caption for a call whose model left the purpose out: the tool name plus the
 * argument that best says what the call touches (`bash: npm test`,
 * `read: src/app.ts`, `mcp: brain/search`). It is recorded with `auto: true`.
 */
export function fallbackPurpose(toolName: string, input: Record<string, unknown>): string {
  const server = input.server;
  const tool = input.tool;
  if (typeof server === "string" && server && typeof tool === "string" && tool) {
    return normalizePurpose(`${toolName}: ${server}/${tool}`);
  }
  for (const key of FALLBACK_HINT_FIELDS) {
    const value = input[key];
    if (typeof value === "string" && value.trim()) {
      return normalizePurpose(`${toolName}: ${value}`);
    }
  }
  return normalizePurpose(toolName) || "tool";
}

/** Removes every purpose field from the arguments and returns the first value found. */
function takePurpose(input: Record<string, unknown>, preferredField: string | undefined): unknown {
  let value: unknown;
  for (const field of [preferredField, ...PURPOSE_FIELDS]) {
    if (typeof field !== "string" || !(field in input)) continue;
    if (value === undefined) value = input[field];
    delete input[field];
  }
  return value;
}

function auditEnabled(): boolean {
  const state = (globalThis as Record<PropertyKey, unknown>)[POLICY_STATE];
  return state instanceof Map ? state.get("*") !== false : true;
}

/** Summary requests bypass Pi's before_provider_request hooks. Ask this session
 * for just its schema transform without broadcasting the transcript. */
export function requestAuditProjection(events: ExtensionAPI["events"]): ((payload: unknown) => void) | undefined {
  const request: { project?: (payload: unknown) => void } = {};
  events.emit(AUDIT_PROJECTION_REQUEST, request);
  return request.project;
}

export default function auditPolicyExtension(pi: ExtensionAPI): void {
  const fieldsByTool = new Map<string, string>();
  const warnedTools = new Set<string>();
  const unsubscribe = pi.events.on(AUDIT_PROJECTION_REQUEST, (request) => {
    if (!isRecord(request)) return;
    request.project = (payload: unknown) => {
      if (auditEnabled()) patchProviderPayload(payload, fieldsByTool);
    };
  });
  pi.on("session_shutdown", () => unsubscribe());

  const patchAllToolSchemas = (): string[] => {
    const failed: string[] = [];

    for (const tool of pi.getAllTools()) {
      const field = patchSchema(tool.parameters);
      if (field) fieldsByTool.set(tool.name, field);
      else failed.push(tool.name);
    }

    return failed;
  };

  const reportPatchFailures = (failed: string[], hasUI: boolean, notify: (message: string) => void): void => {
    const newlyFailed = failed.filter((toolName) => !warnedTools.has(toolName));
    if (newlyFailed.length === 0) return;
    for (const toolName of newlyFailed) warnedTools.add(toolName);
    if (hasUI) {
      notify(`这些工具无法加入目的审计字段：${newlyFailed.join(", ")}`);
    }
  };

  pi.on("session_start", (_event, ctx) => {
    if (!auditEnabled()) return;
    // Entries are keyed by session, so seeding this one cannot overwrite the
    // live entries of any other conversation open in the same process, and
    // rememberPurpose() self-bounds via MAX_PURPOSE_RECORDS eviction.
    const sessionId = ctx.sessionManager.getSessionId();
    setActiveScope(sessionId);
    for (const entry of ctx.sessionManager.getEntries()) {
      if (
        entry.type === "custom" &&
        entry.customType === AUDIT_ENTRY_TYPE &&
        isRecord(entry.data) &&
        typeof entry.data.toolCallId === "string" &&
        typeof entry.data.toolName === "string" &&
        typeof entry.data.purpose === "string" &&
        typeof entry.data.timestamp === "number"
      ) {
        rememberPurpose(sessionId, entry.data as unknown as AuditEntryData);
      }
    }

    const failed = patchAllToolSchemas();
    reportPatchFailures(failed, ctx.hasUI, (message) =>
      ctx.ui.notify(message, "warning"),
    );
  });

  pi.on("turn_start", () => {
    if (!auditEnabled()) return;
    patchAllToolSchemas();
  });

  pi.on("before_agent_start", (event) => {
    if (!auditEnabled()) return;
    patchAllToolSchemas();

    let systemPrompt = event.systemPrompt;
    if (!systemPrompt.includes("<tool_audit_policy>")) {
      systemPrompt += `\n\n${TOOL_AUDIT_POLICY}`;
    }
    return { systemPrompt };
  });

  pi.on("before_provider_request", (event) => {
    if (!auditEnabled()) return;
    patchAllToolSchemas();
    if (patchProviderPayload(event.payload, fieldsByTool)) {
      return event.payload;
    }
    return undefined;
  });

  pi.on("tool_result", () => {
    if (!auditEnabled()) return;
    patchAllToolSchemas();
  });

  pi.on("tool_call", (event, ctx) => {
    if (!auditEnabled()) return;
    const input = event.input as Record<string, unknown>;
    // The field is stripped before the tool runs either way. A missing, empty or
    // over-long purpose never blocks the call: the model is still asked for it
    // in the schema and the policy, but rejecting the call made it resend the
    // whole context for nothing (827 such retries in the Aug–Nov session logs).
    const given = normalizePurpose(takePurpose(input, fieldsByTool.get(event.toolName)));
    const auditEntry: AuditEntryData = {
      toolCallId: event.toolCallId,
      toolName: event.toolName,
      purpose: given || fallbackPurpose(event.toolName, input),
      timestamp: Date.now(),
      ...(given ? {} : { auto: true as const }),
    };
    const sessionId = ctx.sessionManager.getSessionId();
    setActiveScope(sessionId);
    rememberPurpose(sessionId, auditEntry);
    pi.appendEntry<AuditEntryData>(AUDIT_ENTRY_TYPE, auditEntry);
    return undefined;
  });
}

/**
 * Subagent sessions run without the audit extension, yet their models still send
 * `purpose`: the built-in tools share schema objects with the parent session, so
 * they advertise the field, and the model carries the habit over to every tool.
 * A tool whose schema forbids extra properties (the terminal extension's `bash`)
 * then failed validation — 123 times in the Aug–Nov logs. This extension only
 * declares the field on every tool and strips it before execution. It records
 * nothing, adds nothing to the prompt and never touches the process-wide
 * purpose registry or active scope, which belong to top-level sessions.
 */
export function purposeToleranceExtension(pi: ExtensionAPI): void {
  const fieldsByTool = new Map<string, string>();
  const declare = (): void => {
    if (!auditEnabled()) return;
    for (const tool of pi.getAllTools()) {
      const field = patchSchema(tool.parameters);
      if (field) fieldsByTool.set(tool.name, field);
    }
  };
  pi.on("session_start", declare);
  pi.on("turn_start", declare);
  pi.on("before_agent_start", declare);
  pi.on("tool_call", (event) => {
    takePurpose(event.input as Record<string, unknown>, fieldsByTool.get(event.toolName));
    return undefined;
  });
}
