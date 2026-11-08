import { createReadStream } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { canonicalWorkspacePath } from "./workspace-path";

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const EMPTY_SELECTION_METADATA = new Set(["ai-title", "agent-name", "session-owner", "cost-state"]);
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const missing = (error: unknown) => ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "");

export interface ClaudeContinuationLocation { id: string; path: string }
export interface ClaudeContinuationProof {
  from: string;
  to: string;
  sourcePath: string;
  targetPath: string;
  /** Byte offset of the native continued-in record. */
  offset: number;
  timestamp?: string;
}
export interface ClaudeContinuationFileProof {
  path: string; id: string; size: number; mtimeMs: number; ctimeMs: number; ino: number; dev: number;
}
export interface ClaudeContinuationIssue { code: string; path: string; id: string; targetId?: string }
export type ClaudeContinuationStatus = "unchanged" | "resolved" | "ambiguous" | "unresolved" | "invalid-source" | "missing-source" | "budget-exceeded";
export interface ClaudeContinuationResult {
  status: ClaudeContinuationStatus;
  original: ClaudeContinuationLocation;
  final?: ClaudeContinuationLocation;
  chain: ClaudeContinuationProof[];
  /** All files used as evidence, for a caller's final stale-proof check before replacing membership. */
  files: ClaudeContinuationFileProof[];
  issues: ClaudeContinuationIssue[];
  candidates?: ClaudeContinuationLocation[];
}
export interface ClaudeContinuationOptions extends ClaudeContinuationLocation {
  configDirectory: string;
  cwd: string;
  /** An explicit native resume ignores handoffs at or before this ISO timestamp. */
  after?: string;
  maxHops?: number;
  maxFileBytes?: number;
  maxTotalBytes?: number;
  maxLineBytes?: number;
  signal?: AbortSignal;
}
interface Link { id: string; offset: number; timestamp?: string }
interface ParsedFile {
  proof: ClaudeContinuationFileProof;
  firstCwd?: string;
  matchedId: boolean;
  hasContent: boolean;
  selectionMetadataOnly: boolean;
  lastContentOffset: number;
  links: Link[];
  invalid?: string;
  maxLineBytes: number;
}
const fileCache = new Map<string, ParsedFile>();

function recoverable(record: Record<string, unknown>): boolean {
  if (record.type === "summary") return typeof record.summary === "string" && Boolean(record.summary.trim());
  if (record.type !== "user" && record.type !== "assistant" || !object(record.message)) return false;
  if (record.message.model === "<synthetic>" || record.isMeta === true && record.isCompactSummary !== true) return false;
  const content = record.message.content;
  if (typeof content === "string") return Boolean(content.trim()) && !/^\s*<(?:local-command|command-name|command-message|task-notification)/.test(content);
  if (!Array.isArray(content)) return false;
  return content.some((block) => object(block) && (block.type === "text" ? typeof block.text === "string" && Boolean(block.text.trim())
    && !/^\s*<(?:local-command|command-name|command-message|task-notification)/.test(block.text)
    : ["image", "document", "thinking", "tool_use", "tool_result"].includes(String(block.type))));
}
function sameFile(left: ClaudeContinuationFileProof, right: ClaudeContinuationFileProof): boolean {
  return left.path === right.path && left.id === right.id && left.size === right.size && left.mtimeMs === right.mtimeMs
    && left.ctimeMs === right.ctimeMs && left.ino === right.ino && left.dev === right.dev;
}
function limit(value: number | undefined, fallback: number, maximum = Number.MAX_SAFE_INTEGER): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) throw new Error("Invalid Claude continuation read limit");
  return value;
}

/**
 * Resolve only native links reachable from an already owned, exact transcript.
 * This grants no process ownership and does not discover or import sessions.
 * Internal Claude records are not a stable API: malformed/ambiguous evidence
 * is surfaced instead of falling back to a stale or newly created conversation.
 */
export async function resolveClaudeCodeContinuation(options: ClaudeContinuationOptions): Promise<ClaudeContinuationResult> {
  const original = { id: options.id.toLowerCase(), path: options.path };
  const issues: ClaudeContinuationIssue[] = [], files = new Map<string, ClaudeContinuationFileProof>();
  const result = (status: ClaudeContinuationStatus, extra: Partial<ClaudeContinuationResult> = {}): ClaudeContinuationResult =>
    ({ status, original, chain: [], files: [...files.values()], issues, ...extra });
  const maxHops = limit(options.maxHops, 16, 16), maxFileBytes = limit(options.maxFileBytes, 256 * 1024 * 1024);
  const maxTotalBytes = limit(options.maxTotalBytes, 512 * 1024 * 1024), maxLineBytes = limit(options.maxLineBytes, 8 * 1024 * 1024);
  const after = options.after === undefined ? undefined : Date.parse(options.after);
  if (options.after !== undefined && (typeof options.after !== "string" || !/^\d{4}-\d{2}-\d{2}T.+(?:Z|[+-]\d{2}:\d{2})$/.test(options.after)
    || !Number.isFinite(after))) throw new Error("Invalid Claude continuation after timestamp");
  const issue = (code: string, location: ClaudeContinuationLocation, targetId?: string) => issues.push({ code, ...location, ...(targetId ? { targetId } : {}) });
  if (!UUID.test(original.id) || !isAbsolute(options.path) || !isAbsolute(options.configDirectory) || !isAbsolute(options.cwd)
    || [options.path, options.configDirectory, options.cwd].some((value) => value.includes("\0"))) {
    issue("invalid-anchor", original); return result("invalid-source");
  }
  let projects: string, project: string, sourcePath: string;
  try {
    projects = await realpath(join(options.configDirectory, "projects"));
    sourcePath = await realpath(original.path);
    const parts = relative(projects, sourcePath).split(sep);
    if (parts.length !== 2 || parts[0] === ".." || parts[0] === "" || basename(sourcePath).toLowerCase() !== `${original.id}.jsonl`) {
      issue("source-outside-project", original); return result("invalid-source");
    }
    project = dirname(sourcePath);
  } catch (error) {
    issue(missing(error) ? "source-missing" : "source-unreadable", original);
    return result(missing(error) ? "missing-source" : "invalid-source");
  }
  const cwd = canonicalWorkspacePath(options.cwd);
  let bytes = 0, budgetExceeded = false, unsafeGraph = false;
  const nodes = new Map<string, Promise<ParsedFile | undefined>>();
  const read = (location: ClaudeContinuationLocation): Promise<ParsedFile | undefined> => {
    const existing = nodes.get(location.id);
    if (existing) return existing;
    const pending = (async () => {
      if (options.signal?.aborted) { issue("aborted", location); unsafeGraph = true; return; }
      if (nodes.size >= 128) { issue("file-limit", location); budgetExceeded = true; return; }
      let path: string;
      try {
        path = await realpath(location.path);
        if (dirname(path) !== project || basename(path).toLowerCase() !== `${location.id}.jsonl`) { issue("target-outside-project", location); return; }
        const info = await stat(path);
        if (!info.isFile()) { issue("not-a-file", location); return; }
        const proof = { path, id: location.id, size: info.size, mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs, ino: info.ino, dev: info.dev };
        if (info.size > maxFileBytes) { issue("file-byte-limit", location); budgetExceeded = true; return; }
        const cached = fileCache.get(path);
        if (cached && sameFile(cached.proof, proof) && cached.maxLineBytes <= maxLineBytes) { files.set(path, proof); return cached; }
        if (bytes + info.size > maxTotalBytes) { issue("total-byte-limit", location); budgetExceeded = true; return; }
        bytes += info.size;
        const parsed: ParsedFile = { proof, matchedId: false, hasContent: false, selectionMetadataOnly: true, lastContentOffset: -1, links: [], maxLineBytes: 0 };
        let tail = Buffer.alloc(0), offset = 0, lineOffset = 0;
        const accept = (line: Buffer) => {
          parsed.maxLineBytes = Math.max(parsed.maxLineBytes, line.length);
          if (!line.toString().trim()) return;
          let record: unknown;
          try { record = JSON.parse(line.toString()); } catch { parsed.invalid ??= "malformed-record"; return; }
          if (!object(record)) { parsed.selectionMetadataOnly = false; return; }
          parsed.selectionMetadataOnly &&= EMPTY_SELECTION_METADATA.has(String(record.type))
            && typeof record.sessionId === "string" && record.sessionId.toLowerCase() === location.id
            && !["message", "summary", "continuedInSessionId"].some((key) => key in record)
            && (!("cwd" in record) || typeof record.cwd === "string" && isAbsolute(record.cwd)
              && (parsed.firstCwd === undefined || canonicalWorkspacePath(record.cwd) === parsed.firstCwd));
          if (record.isSidechain === true) parsed.invalid ??= "sidechain";
          if (record.sessionId !== undefined) {
            if (typeof record.sessionId !== "string" || record.sessionId.toLowerCase() !== location.id) parsed.invalid ??= "session-id-mismatch";
            else parsed.matchedId = true;
          }
          if (parsed.firstCwd === undefined && typeof record.cwd === "string") {
            parsed.firstCwd = isAbsolute(record.cwd) ? canonicalWorkspacePath(record.cwd) : record.cwd;
          }
          if (recoverable(record)) { parsed.hasContent = true; parsed.lastContentOffset = lineOffset; }
          if (record.type === "continued-in") {
            if (typeof record.continuedInSessionId !== "string" || !UUID.test(record.continuedInSessionId)) parsed.invalid ??= "invalid-continuation-id";
            else if (parsed.links.length >= 4096) { budgetExceeded = true; parsed.invalid ??= "link-limit"; }
            else parsed.links.push({ id: record.continuedInSessionId.toLowerCase(), offset: lineOffset,
              ...(typeof record.timestamp === "string" && Number.isFinite(Date.parse(record.timestamp)) ? { timestamp: record.timestamp } : {}) });
          }
        };
        if (info.size) for await (const chunk of createReadStream(path, { start: 0, end: info.size - 1, highWaterMark: 64 * 1024 }) as AsyncIterable<Buffer>) {
          if (options.signal?.aborted) { issue("aborted", location); unsafeGraph = true; return; }
          let begin = 0;
          while (begin < chunk.length) {
            const newline = chunk.indexOf(10, begin), end = newline < 0 ? chunk.length : newline, segment = chunk.subarray(begin, end);
            if (tail.length + segment.length > maxLineBytes) { issue("line-byte-limit", location); budgetExceeded = true; return; }
            tail = tail.length ? Buffer.concat([tail, segment]) : Buffer.from(segment);
            offset += segment.length;
            if (newline < 0) break;
            accept(tail); tail = Buffer.alloc(0); offset += 1; lineOffset = offset; begin = newline + 1;
          }
        }
        if (tail.length) accept(tail);
        const after = await stat(path);
        if (!sameFile(proof, { ...proof, size: after.size, mtimeMs: after.mtimeMs, ctimeMs: after.ctimeMs, ino: after.ino, dev: after.dev })) {
          issue("file-changed-during-read", location); unsafeGraph = true; return;
        }
        files.set(path, proof);
        fileCache.delete(path); fileCache.set(path, parsed);
        while (fileCache.size > 64) fileCache.delete(fileCache.keys().next().value!);
        return parsed;
      } catch (error) { issue(missing(error) ? "target-missing" : "file-unreadable", location); }
    })();
    nodes.set(location.id, pending);
    return pending;
  };
  const valid = (parsed: ParsedFile, location: ClaudeContinuationLocation): boolean => {
    if (parsed.invalid) { issue(parsed.invalid, location); return false; }
    if (!parsed.matchedId || parsed.firstCwd !== cwd) { issue(!parsed.matchedId ? "unverified-session-id" : "initial-cwd-mismatch", location); return false; }
    return true;
  };
  type Leaf = { final: ClaudeContinuationLocation; chain: ClaudeContinuationProof[] };
  const walk = async (location: ClaudeContinuationLocation, chain: ClaudeContinuationProof[], visited: ReadonlySet<string>): Promise<Leaf[]> => {
    if (visited.has(location.id)) { issue("cycle", location); unsafeGraph = true; return []; }
    const parsed = await read(location);
    if (!parsed || !valid(parsed, location)) return [];
    if (chain.length && !parsed.hasContent) { issue("no-recoverable-content", location); return []; }
    const nextVisited = new Set(visited).add(location.id);
    const active = parsed.links.filter((link) => link.offset > parsed.lastContentOffset);
    if (after !== undefined && active.some((link) => link.timestamp === undefined)) {
      issue("missing-continuation-timestamp", location); unsafeGraph = true; return [];
    }
    // Apply the explicit-choice boundary to every node on each invocation;
    // the shared file cache retains unfiltered native metadata only.
    const links = [...new Map(active.filter((link) => after === undefined || Date.parse(link.timestamp!) > after).map((link) => [link.id, link])).values()];
    if (!links.length) {
      // The caller already owns the original; a native startup-only transcript
      // is allowed to remain itself. Only adopting a target requires context.
      return [{ final: { id: location.id, path: parsed.proof.path }, chain }];
    }
    if (chain.length >= maxHops) { issue("hop-limit", location); budgetExceeded = true; return []; }
    const leaves: Leaf[] = [];
    let ignoredEmptySelections = 0;
    for (const link of links) {
      const target = { id: link.id, path: join(project, `${link.id}.jsonl`) };
      const destination = await read(target);
      // Opening and cancelling the native session picker can leave a UUID
      // containing only title/owner metadata. It is not a conversation to adopt,
      // and must not make the existing complete conversation impossible to open.
      if (destination && !destination.invalid && destination.selectionMetadataOnly && destination.matchedId
        && !destination.hasContent && !destination.links.length
        && (destination.firstCwd === undefined || destination.firstCwd === cwd)) {
        issue("empty-selection-destination", target);
        ignoredEmptySelections += 1;
        continue;
      }
      const proof: ClaudeContinuationProof = { from: location.id, to: link.id, sourcePath: parsed.proof.path, targetPath: target.path, offset: link.offset,
        ...(link.timestamp ? { timestamp: link.timestamp } : {}) };
      leaves.push(...await walk(target, [...chain, proof], nextVisited));
    }
    // Only positively identified empty picker destinations permit keeping the
    // original. Missing or unverified targets retain the existing error behavior.
    // A missing/empty further handoff must not hide a proven continuation.
    if (!leaves.length && parsed.hasContent && (chain.length || ignoredEmptySelections === links.length)) {
      return [{ final: { id: location.id, path: parsed.proof.path }, chain }];
    }
    return leaves;
  };
  const anchor = { id: original.id, path: sourcePath };
  const source = await read(anchor);
  if (budgetExceeded) return result("budget-exceeded");
  if (!source || !valid(source, anchor)) return result("invalid-source");
  const leaves = await walk(anchor, [], new Set());
  if (budgetExceeded) return result("budget-exceeded");
  if (unsafeGraph) return result("unresolved");
  const unique = new Map<string, Leaf>();
  for (const leaf of leaves) if (!unique.has(leaf.final.id) || unique.get(leaf.final.id)!.chain.length < leaf.chain.length) unique.set(leaf.final.id, leaf);
  if (unique.size > 1) return result("ambiguous", { candidates: [...unique.values()].map((leaf) => leaf.final) });
  const selected = unique.values().next().value as Leaf | undefined;
  if (!selected) return result("unresolved");
  return result(selected.chain.length ? "resolved" : "unchanged", selected);
}
