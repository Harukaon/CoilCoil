/**
 * A permanent per-day digest of the diagnostic logs.
 *
 * Archives are deleted after 7 days (30 for errors). That is right for the raw
 * lines, but it also deletes the only record of how each release behaved, and
 * comparing releases is why these logs are kept. A November audit could see
 * one week of runtime logs (beta.163–166) and nothing older.
 *
 * So every compressed archive is folded into `daily/<local date>.json` once,
 * before retention can remove it. The digest keeps counts per event, per
 * tool / MCP server / model, numeric totals (durations, tokens, bytes, cost)
 * with log2 latency histograms, the commonest error messages and the app
 * versions that ran. It holds no payloads: only what the redacted log lines
 * already carried, reduced to counts. `daily/` is outside the retention budget.
 *
 * `.errors.jsonl` mirrors are skipped: every error is also in the ordinary
 * stream, and counting both doubled every error.
 *
 * Runs inside maintainDiagnosticArchives, under its cross-process lock, so it
 * is the only writer of these files.
 */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { DiagnosticLogEntry } from "@coilcoil/runtime-protocol";
import { readDiagnosticLogFile, type DiagnosticLogFile } from "./archive.js";

export const DAILY_SUMMARY_DIRECTORY = "daily";
const SOURCES_FILE = ".sources.json";
const SUMMARY_VERSION = 1;
/** Distinct keys kept per map per day; beyond it everything lands in `other`. */
const MAX_KEYS = 2_000;
const MAX_ERROR_MESSAGES = 200;
const NUMERIC_FIELD = /(Ms|Tokens|Bytes|Percent|MB)$|^(cost|tokensBefore|toolCalls|attempt|averageTokensPerSecond)$/;

export interface NumberStat {
  n: number;
  sum: number;
  max: number;
  /** log2 buckets of millisecond fields: key `k` counts values in [2^k, 2^(k+1)). */
  hist?: Record<string, number>;
}

export interface DailyDiagnosticSummary {
  version: number;
  day: string;
  sources: string[];
  /** `process|level|scope|event` → count. */
  events: Record<string, number>;
  /** `scope|event|dimension|level` → count; the dimension is the tool, MCP server or provider/model. */
  byDimension: Record<string, number>;
  /** `scope|event|dimension|field` → totals; dimension-less keys use `*` and carry histograms. */
  numbers: Record<string, NumberStat>;
  /** `scope|event|message` → count, for error and warn entries. */
  errors: Record<string, number>;
  /** App version → number of process starts that reported it. */
  versions: Record<string, number>;
}

function localDay(ts: number): string {
  const date = new Date(ts);
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function emptySummary(day: string): DailyDiagnosticSummary {
  return { version: SUMMARY_VERSION, day, sources: [], events: {}, byDimension: {}, numbers: {}, errors: {}, versions: {} };
}

function bump(map: Record<string, number>, key: string, by = 1): void {
  if (!(key in map) && Object.keys(map).length >= MAX_KEYS) key = "other";
  map[key] = (map[key] ?? 0) + by;
}

function addNumber(map: Record<string, NumberStat>, key: string, value: number, histogram: boolean): void {
  if (!(key in map) && Object.keys(map).length >= MAX_KEYS) return;
  const stat = map[key] ?? (map[key] = { n: 0, sum: 0, max: 0 });
  stat.n += 1;
  stat.sum += value;
  stat.max = Math.max(stat.max, value);
  if (histogram) {
    const bucket = String(value < 1 ? 0 : Math.floor(Math.log2(value)));
    (stat.hist ??= {})[bucket] = (stat.hist[bucket] ?? 0) + 1;
  }
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value ? value.slice(0, 120) : undefined;
}

/** The one attribute worth grouping an event by, when it has one. */
function dimensionOf(entry: DiagnosticLogEntry): string | undefined {
  const data = (entry.data ?? {}) as Record<string, unknown>;
  if (entry.scope === "tool") return text(data.name);
  if (entry.scope === "command") return text(data.commandType);
  if (entry.scope === "browser") return text(data.origin);
  if (entry.scope === "mcp" || entry.scope === "mcp-auth" || entry.event.startsWith("mcp_")) return text(data.server);
  const provider = text(data.provider);
  const model = text(data.model);
  if (provider || model) return `${provider ?? "?"}/${model ?? "?"}`;
  return undefined;
}

export function normalizeMessage(message: string): string {
  return message.replace(/\d{3,}/g, "N").replace(/\s+/g, " ").trim().slice(0, 160);
}

/** Folds one log entry into its day's summary. Exported for tests. */
export function addEntry(summary: DailyDiagnosticSummary, entry: DiagnosticLogEntry): void {
  const data = (entry.data ?? {}) as Record<string, unknown>;
  bump(summary.events, `${entry.process}|${entry.level}|${entry.scope}|${entry.event}`);
  const dimension = dimensionOf(entry);
  if (dimension) bump(summary.byDimension, `${entry.scope}|${entry.event}|${dimension}|${entry.level}`);
  for (const [field, value] of Object.entries(data)) {
    if (typeof value !== "number" || !Number.isFinite(value) || !NUMERIC_FIELD.test(field)) continue;
    addNumber(summary.numbers, `${entry.scope}|${entry.event}|*|${field}`, value, field.endsWith("Ms"));
    if (dimension) addNumber(summary.numbers, `${entry.scope}|${entry.event}|${dimension}|${field}`, value, false);
  }
  if (entry.level === "error" || entry.level === "warn") {
    const message = entry.error?.message ?? text(data.error) ?? text(data.reason);
    if (message) bump(summary.errors, `${entry.scope}|${entry.event}|${normalizeMessage(message)}`);
  }
  if (entry.event === "app_started" || entry.event === "runtime_started") {
    const version = text(data.version) ?? text(data.appVersion);
    if (version) bump(summary.versions, version);
  }
}

function mergeInto(target: DailyDiagnosticSummary, source: DailyDiagnosticSummary): void {
  for (const name of source.sources) if (!target.sources.includes(name)) target.sources.push(name);
  for (const map of ["events", "byDimension", "errors", "versions"] as const) {
    for (const [key, count] of Object.entries(source[map])) bump(target[map], key, count);
  }
  for (const [key, stat] of Object.entries(source.numbers)) {
    if (!(key in target.numbers) && Object.keys(target.numbers).length >= MAX_KEYS) continue;
    const into = target.numbers[key] ?? (target.numbers[key] = { n: 0, sum: 0, max: 0 });
    into.n += stat.n;
    into.sum += stat.sum;
    into.max = Math.max(into.max, stat.max);
    for (const [bucket, count] of Object.entries(stat.hist ?? {})) (into.hist ??= {})[bucket] = (into.hist[bucket] ?? 0) + count;
  }
}

function trimErrors(summary: DailyDiagnosticSummary): void {
  const kept = Object.entries(summary.errors).sort((left, right) => right[1] - left[1]).slice(0, MAX_ERROR_MESSAGES);
  summary.errors = Object.fromEntries(kept);
}

async function readJson<T>(path: string): Promise<T | undefined> {
  try { return JSON.parse(await readFile(path, "utf8")) as T; } catch { return undefined; }
}

async function writeJson(path: string, value: unknown): Promise<void> {
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value)}\n`, { mode: 0o600 });
  await rename(temporary, path);
}

export async function readDailySummary(directory: string, day: string): Promise<DailyDiagnosticSummary | undefined> {
  return readJson<DailyDiagnosticSummary>(join(directory, DAILY_SUMMARY_DIRECTORY, `${day}.json`));
}

/**
 * Folds every compressed, not yet summarized ordinary archive into its days.
 * A file that cannot be read stays unsummarized and is retried next pass.
 */
export async function summarizeDiagnosticArchives(directory: string, files: readonly DiagnosticLogFile[]): Promise<void> {
  const daily = join(directory, DAILY_SUMMARY_DIRECTORY);
  await mkdir(daily, { recursive: true, mode: 0o700 });
  const sourcesPath = join(daily, SOURCES_FILE);
  const present = new Set(files.map((file) => file.name));
  // Names of archives that no longer exist can never come back, so the index stays bounded.
  const done = new Set((await readJson<string[]>(sourcesPath) ?? []).filter((name) => present.has(name)));
  const pending = files.filter((file) => file.compressed && !file.errors && !done.has(file.name));
  if (!pending.length) {
    await writeJson(sourcesPath, [...done]);
    return;
  }
  const byDay = new Map<string, DailyDiagnosticSummary>();
  for (const file of pending) {
    let content: string;
    try { content = readDiagnosticLogFile(file.path); } catch { continue; }
    for (const line of content.split("\n")) {
      if (!line) continue;
      let entry: DiagnosticLogEntry;
      try { entry = JSON.parse(line) as DiagnosticLogEntry; } catch { continue; }
      if (!Number.isFinite(entry.ts) || typeof entry.event !== "string") continue;
      const day = localDay(entry.ts);
      const summary = byDay.get(day) ?? emptySummary(day);
      byDay.set(day, summary);
      addEntry(summary, entry);
      if (!summary.sources.includes(file.name)) summary.sources.push(file.name);
    }
    done.add(file.name);
  }
  for (const [day, addition] of byDay) {
    const path = join(daily, `${day}.json`);
    const existing = await readJson<DailyDiagnosticSummary>(path);
    const merged = existing?.version === SUMMARY_VERSION ? existing : emptySummary(day);
    mergeInto(merged, addition);
    trimErrors(merged);
    await writeJson(path, merged);
  }
  await writeJson(sourcesPath, [...done]);
}
