import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { open, readdir, readFile, stat } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import type { UsageRequest, UsageScanRoot, UsageScanWarning, UsageSource } from "../shared/usage-statistics";

type ExternalSource = "codex" | "gemini" | "opencode";
type Value = Record<string, unknown>;
const object = (value: unknown): value is Value => value !== null && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown): string | undefined => typeof value === "string" && value.trim() ? value.trim() : undefined;
const count = (value: unknown): number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
const time = (value: unknown): number | undefined => {
  const parsed = typeof value === "number" ? value : typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
};
const hash = (value: string): string => createHash("sha256").update(value).digest("hex").slice(0, 24);
const MAX_LINE = 2 * 1024 * 1024;
const MAX_DOCUMENT = 64 * 1024 * 1024;

function localDate(timestamp: number, timezone?: string): string {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(timestamp);
  return ["year", "month", "day"].map((kind) => parts.find((part) => part.type === kind)!.value).join("-");
}

function request(source: ExternalSource, path: string, session: string, id: string, timestamp: number,
  model: string, provider: string, project: string, values: { input: number; output: number; cacheRead: number; cacheWrite: number },
  timezone?: string): UsageRequest | undefined {
  const totalTokens = values.input + values.output + values.cacheRead + values.cacheWrite;
  if (!Number.isSafeInteger(totalTokens) || totalTokens <= 0) return undefined;
  return { id: `${source}:${id}`, source, filePath: path, sessionId: session, messageId: id,
    timestamp: new Date(timestamp).toISOString(), date: localDate(timestamp, timezone), model, provider, project,
    inputTokens: values.input, outputTokens: values.output, cacheReadTokens: values.cacheRead, cacheWriteTokens: values.cacheWrite,
    totalTokens, costKind: "unknown", subagent: false };
}

interface Counters { input: number; cached: number; write: number; output: number }
function codexCounters(value: unknown): Counters | undefined {
  if (!object(value) || !["input_tokens", "output_tokens", "cached_input_tokens", "cache_read_input_tokens"].some((key) => key in value)) return undefined;
  // An invalid present counter must not erase the cumulative baseline.
  for (const key of ["input_tokens", "output_tokens", "cached_input_tokens", "cache_read_input_tokens", "cache_write_input_tokens"]) {
    if (value[key] !== undefined && (typeof value[key] !== "number" || !Number.isSafeInteger(value[key]) || Number(value[key]) < 0)) return undefined;
  }
  return { input: count(value.input_tokens), cached: count(value.cached_input_tokens ?? value.cache_read_input_tokens),
    write: count(value.cache_write_input_tokens), output: count(value.output_tokens) };
}
const nonzero = (value: Counters): boolean => value.input + value.output + value.cached + value.write > 0;
const counterKey = (value?: Counters): string => value ? `${value.input}:${value.cached}:${value.write}:${value.output}` : "";
const difference = (current: Counters, previous?: Counters): Counters => ({
  input: Math.max(0, current.input - (previous?.input ?? 0)), cached: Math.max(0, current.cached - (previous?.cached ?? 0)),
  write: Math.max(0, current.write - (previous?.write ?? 0)), output: Math.max(0, current.output - (previous?.output ?? 0)),
});
const highWater = (current: Counters, previous?: Counters): Counters => ({
  input: Math.max(current.input, previous?.input ?? 0), cached: Math.max(current.cached, previous?.cached ?? 0),
  write: Math.max(current.write, previous?.write ?? 0), output: Math.max(current.output, previous?.output ?? 0),
});

interface CodexEvent {
  timestamp: number; total?: Counters; last?: Counters; model: string; provider: string; project: string;
  lane: string; responseId?: string; usageOnly?: boolean;
}
export interface ParsedCodexUsageFile {
  path: string; sessionId: string; parentId?: string; createdAt?: number; subagent: boolean;
  events: CodexEvent[]; model: string; provider: string; project: string;
}
function newCodexFile(path: string): ParsedCodexUsageFile {
  return { path, sessionId: basename(path, ".jsonl"), subagent: false, events: [], model: "unknown", provider: "Codex · 会话日志", project: "未知项目" };
}
function acceptCodexRecord(parsed: ParsedCodexUsageFile, record: unknown, fallback: number): void {
  if (!object(record) || !object(record.payload)) return;
  const payload = record.payload;
  if (record.type === "session_meta") {
    if (parsed.createdAt !== undefined) return; // Replayed ancestor metadata never changes file identity.
    parsed.sessionId = text(payload.id) ?? parsed.sessionId;
    parsed.createdAt = time(payload.timestamp) ?? time(record.timestamp) ?? fallback;
    parsed.project = text(payload.cwd) ?? parsed.project;
    parsed.provider = text(payload.model_provider) ?? parsed.provider;
    const source = object(payload.source) && object(payload.source.subagent) ? payload.source.subagent : undefined;
    const spawn = source && object(source.thread_spawn) ? source.thread_spawn : undefined;
    parsed.parentId = text(payload.forked_from_id) ?? text(spawn?.parent_thread_id);
    parsed.subagent = Boolean(source) || typeof payload.source === "string" && /subagent/i.test(payload.source);
    return;
  }
  if (record.type === "turn_context") {
    parsed.model = text(payload.model) ?? parsed.model;
    parsed.provider = text(payload.model_provider) ?? parsed.provider;
    parsed.project = text(payload.cwd) ?? parsed.project;
    return;
  }
  if (record.type === "event_msg" && payload.type === "thread_settings_applied" && object(payload.thread_settings)) {
    parsed.model = text(payload.thread_settings.model) ?? parsed.model;
    return;
  }
  if (record.type === "token_usage_record") {
    const usage = codexCounters(payload.usage);
    if (usage && nonzero(usage)) parsed.events.push({ timestamp: time(record.timestamp) ?? fallback, last: usage, usageOnly: true,
      model: parsed.model, provider: parsed.provider, project: parsed.project, lane: "", responseId: text(payload.response_id) });
    return;
  }
  if (record.type !== "event_msg" || payload.type !== "token_count" || !object(payload.info)) return;
  const info = payload.info, total = codexCounters(info.total_token_usage), last = codexCounters(info.last_token_usage);
  if (!total && !last) return;
  parsed.model = text(info.model) ?? text(info.model_name) ?? text(payload.model) ?? parsed.model;
  parsed.events.push({ timestamp: time(record.timestamp) ?? fallback, total, last,
    model: parsed.model, provider: parsed.provider, project: parsed.project, lane: text(payload.limit_id) ?? text(payload.source) ?? "" });
}

/** Pure usage-only projection, also used by regression fixtures. */
export function parseCodexUsageLines(lines: readonly unknown[], path = "rollout.jsonl"): ParsedCodexUsageFile {
  const parsed = newCodexFile(path);
  for (const record of lines) acceptCodexRecord(parsed, record, 0);
  return parsed;
}

/** Merge before charging: archived copies, continued rollouts and inherited fork history overlap. */
export function mergeCodexUsageFiles(files: readonly ParsedCodexUsageFile[], timezone?: string): UsageRequest[] {
  const threads = new Map<string, ParsedCodexUsageFile[]>();
  for (const file of files) threads.set(file.sessionId, [...(threads.get(file.sessionId) ?? []), file]);
  const output = new Map<string, UsageRequest>(), completed = new Set<string>(), visiting = new Set<string>();
  const timelines = new Map<string, Array<{ timestamp: number; total: Counters }>>();
  const process = (id: string): void => {
    if (completed.has(id) || visiting.has(id)) return;
    visiting.add(id);
    const segments = threads.get(id) ?? [];
    const meta = segments.find((file) => file.parentId) ?? segments[0];
    if (!meta) return;
    if (meta.parentId) process(meta.parentId);
    const events = segments.flatMap((file) => file.events.map((event) => ({ ...event, path: file.path })))
      .sort((a, b) => a.timestamp - b.timestamp);
    const parentTimeline = meta.parentId ? timelines.get(meta.parentId) : undefined;
    let baseline = parentTimeline?.filter((point) => point.timestamp <= (meta.createdAt ?? 0)).at(-1)?.total;
    let inheritedBaselinePending = Boolean(meta.parentId);
    const timeline: Array<{ timestamp: number; total: Counters }> = [];
    const lastSignatureByLane = new Map<string, string>();
    let previousSignature: string | undefined;
    let pending: typeof events[number] | undefined;
    const emit = (event: typeof events[number], usage: Counters, suffix: string): void => {
      const cacheRead = Math.min(usage.cached, usage.input), cacheWrite = Math.min(usage.write, usage.input - cacheRead);
      const row = request("codex", event.path, id, `${id}:${suffix}`, event.timestamp, event.model, event.provider, event.project,
        { input: usage.input - cacheRead - cacheWrite, output: usage.output, cacheRead, cacheWrite }, timezone);
      if (row) { row.subagent = meta.subagent; output.set(row.id, row); }
    };
    for (const event of events) {
      if (meta.parentId && event.timestamp < (meta.createdAt ?? 0)) {
        if (event.total) baseline = highWater(event.total, baseline);
        continue;
      }
      if (event.usageOnly) { pending = event; continue; }
      const signature = `${counterKey(event.total)}|${counterKey(event.last)}`;
      const duplicate = event.total && (lastSignatureByLane.get(event.lane) === signature || previousSignature === signature);
      if (event.total) lastSignatureByLane.set(event.lane, signature);
      previousSignature = signature;
      if (pending) {
        if (event.last && !nonzero(event.last) && pending.last) emit(pending, pending.last, `response:${pending.responseId ?? hash(`${pending.timestamp}|${counterKey(pending.last)}`)}`);
        pending = undefined;
      }
      let delta: Counters | undefined;
      if (!duplicate) {
        const advanced = event.total ? difference(event.total, baseline) : undefined;
        const sameInheritedBaseline = inheritedBaselinePending && event.total && baseline && counterKey(event.total) === counterKey(baseline);
        delta = sameInheritedBaseline ? undefined : event.last ?? advanced;
      }
      inheritedBaselinePending = false;
      if (event.total) { baseline = highWater(event.total, baseline); timeline.push({ timestamp: event.timestamp, total: baseline }); }
      if (delta && nonzero(delta)) emit(event, delta, hash(`${event.timestamp}|${signature}`));
    }
    timelines.set(id, timeline); visiting.delete(id); completed.add(id);
  };
  for (const id of threads.keys()) process(id);
  return [...output.values()];
}

interface Stamp { size: number; mtimeMs: number; ctimeMs: number; ino: number; dev: number }
interface CodexCache { stamp: Stamp; parsed: ParsedCodexUsageFile; prefix: Buffer; pending: Buffer; dropping: boolean }
const codexCache = new Map<string, CodexCache>();
const documentCache = new Map<string, { stamp: string; records: UsageRequest[] }>();
const stampKey = (value: Stamp): string => `${value.dev}:${value.ino}:${value.size}:${value.mtimeMs}:${value.ctimeMs}`;

async function readCodexFile(path: string, signal?: AbortSignal): Promise<ParsedCodexUsageFile> {
  signal?.throwIfAborted();
  const info = await stat(path), cached = codexCache.get(path);
  if (cached && stampKey(cached.stamp) === stampKey(info)) return cached.parsed;
  const file = await open(path, "r");
  const prefix = Buffer.alloc(Math.min(4096, info.size));
  try { await file.read(prefix, 0, prefix.length, 0); } finally { await file.close(); }
  const append = cached && info.dev === cached.stamp.dev && info.ino === cached.stamp.ino && info.size > cached.stamp.size
    && prefix.subarray(0, cached.prefix.length).equals(cached.prefix);
  const parsed = append ? { ...cached.parsed, events: [...cached.parsed.events] } : newCodexFile(path);
  let pending = append ? cached.pending : Buffer.alloc(0), dropping = append ? cached.dropping : false;
  const start = append ? cached.stamp.size : 0;
  if (info.size > start) for await (const chunk of createReadStream(path, { start, end: info.size - 1, highWaterMark: 256 * 1024 }) as AsyncIterable<Buffer>) {
    signal?.throwIfAborted();
    let offset = 0;
    while (offset < chunk.length) {
      const newline = chunk.indexOf(10, offset), end = newline < 0 ? chunk.length : newline;
      if (!dropping) {
        const part = chunk.subarray(offset, end);
        if (pending.length + part.length > MAX_LINE) { pending = Buffer.alloc(0); dropping = true; }
        else pending = pending.length ? Buffer.concat([pending, part]) : Buffer.from(part);
      }
      if (newline < 0) break;
      if (!dropping && ["\"token_count\"", "\"session_meta\"", "\"turn_context\"", "\"token_usage_record\"", "\"thread_settings_applied\""].some((key) => pending.includes(key))) {
        try { acceptCodexRecord(parsed, JSON.parse(pending.toString("utf8")), info.mtimeMs); } catch { /* Malformed records never abort another session. */ }
      }
      pending = Buffer.alloc(0); dropping = false; offset = newline + 1;
    }
  }
  codexCache.set(path, { stamp: info, parsed, prefix, pending, dropping });
  return parsed;
}

export function parseGeminiUsageDocument(value: unknown, path: string, timezone?: string): UsageRequest[] {
  if (!object(value) || !Array.isArray(value.messages)) return [];
  const session = text(value.sessionId) ?? basename(path), project = text(value.projectHash) ?? text(value.project) ?? "未知项目";
  const records = new Map<string, UsageRequest>();
  for (const message of value.messages) {
    if (!object(message) || message.type !== "gemini" || !object(message.tokens)) continue;
    const id = text(message.id), at = time(message.timestamp) ?? time(value.startTime);
    if (!id || at === undefined) continue;
    const usage = message.tokens, prompt = count(usage.input), cacheRead = Math.min(count(usage.cached), prompt);
    const row = request("gemini", path, session, `${session}:${id}`, at, text(message.model) ?? "unknown", "Gemini CLI · 会话日志", project,
      { input: prompt - cacheRead, output: count(usage.output) + count(usage.thoughts), cacheRead, cacheWrite: 0 }, timezone);
    if (row) records.set(row.id, row);
  }
  return [...records.values()];
}

export function parseOpenCodeUsageMessage(value: unknown, path: string, timezone?: string, context: Value = {}): UsageRequest | undefined {
  if (!object(value) || !object(value.tokens) || !["assistant", "compaction"].includes(text(value.role) ?? text(context.type) ?? "")) return undefined;
  const timing = object(value.time) ? value.time : {}, at = time(timing.created) ?? time(context.time_created);
  const complete = time(timing.completed) !== undefined || context.type === "compaction" && ["completed", "failed"].includes(String(value.status));
  const id = text(value.id) ?? text(context.id), session = text(value.sessionID) ?? text(context.session_id);
  if (!complete || !id || !session || at === undefined) return undefined;
  const usage = value.tokens, cache = object(usage.cache) ? usage.cache : {}, model = object(value.model) ? value.model : {};
  const row = request("opencode", path, session, id, at, text(value.modelID) ?? text(value.model) ?? text(model.id) ?? "unknown",
    text(value.providerID) ?? text(model.providerID) ?? "OpenCode · 会话日志", text(value.directory) ?? text(context.directory) ?? "未知项目",
    { input: count(usage.input), output: count(usage.output) + count(usage.reasoning), cacheRead: count(cache.read), cacheWrite: count(cache.write) }, timezone);
  if (row) {
    const cost = typeof value.cost === "number" && Number.isFinite(value.cost) && value.cost >= 0 ? value.cost : undefined;
    if (cost !== undefined) { row.costUSD = cost; row.costKind = "reported"; }
    const end = time(timing.streamed) ?? time(timing.completed);
    if (end !== undefined && end > at) row.durationMs = end - at;
    row.subagent = Boolean(text(context.parent_id) ?? text(value.parentID));
  }
  return row;
}

async function readOpenCodeDatabase(path: string, timezone?: string, signal?: AbortSignal): Promise<UsageRequest[]> {
  const { DatabaseSync } = await import("node:sqlite");
  const database = new DatabaseSync(path, { readOnly: true });
  try {
    const tables = new Set((database.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((row) => row.name));
    const records = new Map<string, UsageRequest>();
    let scanned = 0;
    for (const table of ["message", "session_message"].filter((name) => tables.has(name))) {
      // Select only accounting and attribution fields. Conversation content never leaves SQLite.
      const sessions = tables.has("session_v2") && table === "session_message" ? "session_v2" : tables.has("session") ? "session" : undefined;
      const sessionColumns = sessions ? new Set((database.prepare(`PRAGMA table_info(${sessions})`).all() as Array<{ name: string }>).map((row) => row.name)) : new Set<string>();
      const sql = `SELECT m.id, m.session_id, m.time_created, ${table === "session_message" ? "m.type" : "NULL AS type"},
        ${sessions && sessionColumns.has("directory") ? "s.directory" : "NULL AS directory"},
        ${sessions && sessionColumns.has("parent_id") ? "s.parent_id" : "NULL AS parent_id"},
        json_object('role',json_extract(data,'$.role'),'tokens',json_extract(data,'$.tokens'),
        'time',json_extract(data,'$.time'),'modelID',json_extract(data,'$.modelID'),'model',json_extract(data,'$.model'),
        'providerID',json_extract(data,'$.providerID'),'cost',json_extract(data,'$.cost'),
        'directory',json_extract(data,'$.directory'),'status',json_extract(data,'$.status')) AS accounting
        FROM ${table} m ${sessions ? `LEFT JOIN ${sessions} s ON s.id = m.session_id` : ""}
        WHERE json_valid(data) AND json_type(data,'$.tokens') = 'object'`;
      for (const raw of database.prepare(sql).iterate()) {
        signal?.throwIfAborted();
        const row = raw as unknown as Value;
        const parsed = parseOpenCodeUsageMessage(JSON.parse(String(row.accounting)), path, timezone, row);
        if (parsed) records.set(parsed.id, parsed);
        if (++scanned % 1_000 === 0) await new Promise<void>((done) => setImmediate(done));
      }
    }
    return [...records.values()];
  } finally { database.close(); }
}

export interface ExternalUsageSourceOptions {
  homeDir: string; env: NodeJS.ProcessEnv; roots?: Array<{ path: string; source?: UsageSource | "auto" }>; timezone?: string;
  disableDefaultRoots?: boolean;
  signal?: AbortSignal;
  onProgress?(scanned: number, total: number): void;
}

export async function scanExternalUsageSources(options: ExternalUsageSourceOptions): Promise<{ records: UsageRequest[]; roots: UsageScanRoot[]; warnings: UsageScanWarning[] }> {
  const env = options.env, home = options.homeDir;
  const codexHome = resolve(env.CODEX_HOME ?? join(home, ".codex"));
  const geminiHome = resolve(env.GEMINI_CLI_HOME ?? env.GEMINI_CONFIG_DIR ?? join(home, ".gemini"));
  const opencodeHome = resolve(env.OPENCODE_DATA_DIR ?? join(env.XDG_DATA_HOME ?? join(home, ".local", "share"), "opencode"));
  const selected: Array<{ path: string; source: ExternalSource | "auto" }> = [
    { path: join(codexHome, "sessions"), source: "codex" }, { path: join(codexHome, "archived_sessions"), source: "codex" },
    { path: join(geminiHome, "tmp"), source: "gemini" }, { path: join(opencodeHome, "storage", "message"), source: "opencode" },
    { path: join(opencodeHome, "opencode.db"), source: "opencode" },
  ];
  if (options.disableDefaultRoots) selected.length = 0;
  for (const root of options.roots ?? []) if (!root.source || ["auto", "codex", "gemini", "opencode"].includes(root.source)) selected.push({ path: resolve(root.path), source: root.source && root.source !== "auto" ? root.source as ExternalSource : "auto" });
  const roots: UsageScanRoot[] = [], warnings: UsageScanWarning[] = [], codexFiles: ParsedCodexUsageFile[] = [], records: UsageRequest[] = [];
  const visited = new Set<string>();
  let scanned = 0;
  const visit = async (path: string, selectedSource: ExternalSource | "auto", root: UsageScanRoot, depth: number): Promise<void> => {
    options.signal?.throwIfAborted();
    const warningSource = selectedSource === "auto" ? "index" : selectedSource;
    if (visited.has(`${selectedSource}:${path}`) || depth > 12) return;
    visited.add(`${selectedSource}:${path}`);
    let info;
    try { info = await stat(path); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") warnings.push({ source: warningSource, path, message: "无法读取统计来源。" }); return; }
    if (info.isDirectory()) {
      let entries;
      try { entries = await readdir(path, { withFileTypes: true }); }
      catch { warnings.push({ source: warningSource, path, message: "无法读取统计来源目录。" }); return; }
      for (const entry of entries) if (!entry.isSymbolicLink() && (entry.isDirectory() || /\.(jsonl?|db)$/.test(entry.name))) await visit(join(path, entry.name), selectedSource, root, depth + 1);
      return;
    }
    if (!info.isFile() || !/\.(jsonl?|db)$/.test(path)) return;
    let source: ExternalSource;
    if (selectedSource === "auto") {
      if (path.endsWith(".db")) source = "opencode";
      else if (/^session-.*\.jsonl?$/.test(basename(path))) source = "gemini";
      else if (path.endsWith(".jsonl")) {
        try {
          const handle = await open(path, "r");
          const buffer = Buffer.alloc(Math.min(16_384, info.size));
          try { await handle.read(buffer, 0, buffer.length, 0); } finally { await handle.close(); }
          if (!buffer.includes('"session_meta"')) return;
        } catch { warnings.push({ source: "index", path, message: "无法读取统计来源文件。" }); return; }
        source = "codex";
      } else if (/^msg[_-]/.test(basename(path))) source = "opencode";
      else return;
    } else source = selectedSource;
    if (source === "codex" && !path.endsWith(".jsonl") || source === "gemini" && !basename(path).startsWith("session-")) return;
    root.files++;
    try {
      if (source === "codex") { codexFiles.push(await readCodexFile(path, options.signal)); return; }
      let stamp = stampKey(info);
      if (path.endsWith(".db")) { const wal = await stat(`${path}-wal`).catch(() => undefined); stamp += wal ? stampKey(wal) : ""; }
      const key = `${source}:${path}:${options.timezone ?? ""}`, cached = documentCache.get(key);
      if (cached?.stamp === stamp) { records.push(...cached.records); return; }
      let rows: UsageRequest[];
      if (source === "opencode" && path.endsWith(".db")) rows = await readOpenCodeDatabase(path, options.timezone, options.signal);
      else {
        if (info.size > MAX_DOCUMENT) { warnings.push({ source, path, message: "统计文件超过 64MiB，无法安全解析此文档。" }); return; }
        const document = await readFile(path, "utf8");
        if (source === "gemini") {
          let value: unknown;
          try { value = JSON.parse(document); } catch { const messages = document.split("\n").flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; } }); value = { messages, sessionId: basename(path) }; }
          rows = parseGeminiUsageDocument(value, path, options.timezone);
        } else { const row = parseOpenCodeUsageMessage(JSON.parse(document), path, options.timezone); rows = row ? [row] : []; }
      }
      documentCache.set(key, { stamp, records: rows }); records.push(...rows);
    } catch (error) {
      if (options.signal?.aborted) throw error;
      warnings.push({ source, path, message: "此来源的用量记录无法解析，其余来源仍可统计。" });
    } finally { scanned++; options.onProgress?.(scanned, scanned); }
  };
  for (const entry of selected) {
    if (roots.some((root) => root.path === entry.path && root.source === entry.source)) continue;
    const exists = await stat(entry.path).then(() => true).catch(() => false), root = { ...entry, exists, files: 0 };
    roots.push(root); if (exists) await visit(entry.path, entry.source, root, 0);
  }
  records.push(...mergeCodexUsageFiles(codexFiles, options.timezone));
  return { records: [...new Map(records.map((row) => [row.id, row])).values()], roots, warnings };
}
