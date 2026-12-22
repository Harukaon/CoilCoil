import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { appendFile, mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { FEATURES, isFeatureId, type Feature, type FeatureId } from "@coilcoil/runtime-protocol/feature-catalog";

/** `auto` is the AI or a background job; the other two are a person, by the way they came in. */
export type FeatureUseSource = "desktop" | "web" | "auto";

interface FeatureUse {
  at: string;
  feature: FeatureId;
  source: FeatureUseSource;
}

interface FeatureTotals {
  desktop: number;
  web: number;
  auto: number;
  first?: string;
  lastUser?: string;
  lastAuto?: string;
}

/** When each feature joined the count, so a new one is not mistaken for an unwanted one. */
type Tracking = Partial<Record<FeatureId, string>>;

export interface FeatureUsageOptions {
  dir: string;
  now?: () => Date;
  flushDelayMs?: number;
  onError?: (error: unknown) => void;
}

const FLUSH_DELAY_MS = 3_000;
/** A disk that stays broken must not turn into a memory leak. */
const MAX_PENDING = 2_000;
const EVENT_FILE = /^events-\d{4}-\d{2}\.jsonl$/;
const SOURCES: ReadonlySet<unknown> = new Set(["desktop", "web", "auto"]);

export const FEATURE_USAGE_DIRECTORY = "feature-usage";
export const FEATURE_USAGE_CHANNEL = "feature-usage:record";

/**
 * Whether this process may record at all.
 *
 * A development build shares the packaged app's user data, so it never records
 * unless a test asks for it and brings a data directory of its own.
 */
export function featureUsageEnabled(input: { packaged: boolean; ownDataDirectory: boolean; requested: boolean }): boolean {
  return input.packaged || (input.requested && input.ownDataDirectory);
}

function parseUse(line: string): FeatureUse | undefined {
  try {
    const value = JSON.parse(line) as Partial<FeatureUse> | null;
    if (!value || !isFeatureId(value.feature) || !SOURCES.has(value.source)
      || typeof value.at !== "string" || !Number.isFinite(Date.parse(value.at))) return undefined;
    return { at: value.at, feature: value.feature, source: value.source as FeatureUseSource };
  } catch {
    return undefined;
  }
}

function eventLine(use: FeatureUse): string {
  return `${JSON.stringify({ at: use.at, feature: use.feature, source: use.source })}\n`;
}

const pad = (value: number): string => String(value).padStart(2, "0");
function localDay(iso: string): string {
  const at = new Date(iso);
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`;
}
function localMinute(iso: string | undefined): string {
  if (!iso) return "—";
  const at = new Date(iso);
  return `${localDay(iso)} ${pad(at.getHours())}:${pad(at.getMinutes())}`;
}

/**
 * Local counts of which features are used, by whom.
 *
 * `events-YYYY-MM.jsonl` is the record: one line per use, holding an id from
 * the catalog, a time and a source. `summary.md` is derived from it and small
 * enough for one read by an agent that cannot run commands. Nothing here
 * throws at a caller, and nothing touches the disk on the caller's turn.
 */
export class FeatureUsageStore {
  private readonly totals = new Map<FeatureId, FeatureTotals>();
  private readonly tracking: Tracking = {};
  private pending: FeatureUse[] = [];
  private timer?: ReturnType<typeof setTimeout>;
  private loading?: Promise<void>;
  private loaded = false;
  private writing: Promise<void> = Promise.resolve();
  private lastWebDay = "";
  private failed = false;

  constructor(private readonly options: FeatureUsageOptions) {}

  /** Read the history and leave an up-to-date summary behind, including for a first run with no uses. */
  start(): Promise<void> {
    return this.flush();
  }

  /** Accepts anything: the id may come from a page in a browser. */
  record(feature: unknown, source: FeatureUseSource): void {
    if (!isFeatureId(feature) || this.pending.length >= MAX_PENDING) return;
    this.pending.push({ at: this.now().toISOString(), feature, source });
    if (this.timer) return;
    this.timer = setTimeout(() => { void this.flush(); }, this.options.flushDelayMs ?? FLUSH_DELAY_MS);
    this.timer.unref?.();
  }

  flush(): Promise<void> {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.writing = this.writing.then(() => this.write()).then(() => { this.failed = false; }, (error: unknown) => this.report(error));
    return this.writing;
  }

  /** The last few seconds, written before the process goes away. */
  dispose(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    const uses = this.pending;
    this.pending = [];
    if (!uses.length) return;
    try {
      mkdirSync(this.options.dir, { recursive: true, mode: 0o700 });
      const batch = this.withFirstWebUse(uses);
      for (const [file, lines] of this.byFile(batch)) appendFileSync(file, lines, { encoding: "utf8", mode: 0o600 });
      if (!this.loaded) return;
      for (const use of batch) this.add(use);
      writeFileSync(this.summaryFile(), this.summary(), { encoding: "utf8", mode: 0o600 });
    } catch (error) {
      this.report(error);
    }
  }

  private now(): Date {
    return this.options.now?.() ?? new Date();
  }

  private report(error: unknown): void {
    // Once per outage, not once per click.
    if (this.failed) return;
    this.failed = true;
    try { this.options.onError?.(error); } catch { /* nothing left to tell */ }
  }

  private async write(): Promise<void> {
    await mkdir(this.options.dir, { recursive: true, mode: 0o700 });
    await (this.loading ??= this.load().catch((error: unknown) => { this.loading = undefined; throw error; }));
    // Taken only once the directory is known to work; a failure keeps the uses for the next try.
    const uses = this.pending;
    this.pending = [];
    const batch = this.withFirstWebUse(uses);
    const files = [...this.byFile(batch)];
    for (const [index, [file, lines]] of files.entries()) {
      try {
        await appendFile(file, lines, { encoding: "utf8", mode: 0o600 });
      } catch (error) {
        if (index === 0) this.pending = [...uses, ...this.pending].slice(0, MAX_PENDING);
        throw error;
      }
    }
    for (const use of batch) this.add(use);
    const temporary = `${this.summaryFile()}.tmp`;
    await writeFile(temporary, this.summary(), { encoding: "utf8", mode: 0o600 });
    await rename(temporary, this.summaryFile());
  }

  private async load(): Promise<void> {
    this.totals.clear();
    for (const name of (await readdir(this.options.dir)).filter((file) => EVENT_FILE.test(file)).sort()) {
      for (const line of (await readFile(join(this.options.dir, name), "utf8")).split("\n")) {
        const use = line ? parseUse(line) : undefined;
        if (use) this.add(use);
      }
    }
    await this.loadTracking();
    this.loaded = true;
  }

  private async loadTracking(): Promise<void> {
    const file = join(this.options.dir, "tracking.json");
    let stored: Record<string, unknown> = {};
    try {
      stored = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown> ?? {};
    } catch {
      // First run, or a damaged file: fall back to the earliest use on record below.
    }
    const now = this.now().toISOString();
    const earliest = [...this.totals.values()].map((entry) => entry.first ?? now).sort()[0] ?? now;
    const known = Object.keys(stored).length > 0;
    let changed = false;
    for (const { id } of FEATURES) {
      const since = stored[id];
      if (typeof since === "string" && Number.isFinite(Date.parse(since))) this.tracking[id] = since;
      else {
        this.tracking[id] = known ? now : earliest;
        changed = true;
      }
    }
    if (changed) await writeFile(file, `${JSON.stringify({ ...stored, ...this.tracking }, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  }

  /** Using the web client is itself a feature, counted once a day rather than once a reconnect. */
  private withFirstWebUse(uses: FeatureUse[]): FeatureUse[] {
    let day = this.lastWebDay;
    return uses.flatMap((use) => {
      if (use.source !== "web" || use.feature === "remote.use" || localDay(use.at) === day) return [use];
      day = localDay(use.at);
      return [{ at: use.at, feature: "remote.use" as const, source: "web" as const }, use];
    });
  }

  private byFile(uses: readonly FeatureUse[]): Map<string, string> {
    const files = new Map<string, string>();
    for (const use of uses) {
      const file = join(this.options.dir, `events-${use.at.slice(0, 7)}.jsonl`);
      files.set(file, (files.get(file) ?? "") + eventLine(use));
    }
    return files;
  }

  private add(use: FeatureUse): void {
    const entry = this.totals.get(use.feature) ?? { desktop: 0, web: 0, auto: 0 };
    entry[use.source] += 1;
    if (!entry.first || use.at < entry.first) entry.first = use.at;
    const last = use.source === "auto" ? "lastAuto" : "lastUser";
    if (!entry[last] || use.at > entry[last]) entry[last] = use.at;
    this.totals.set(use.feature, entry);
    if (use.feature === "remote.use" && localDay(use.at) > this.lastWebDay) this.lastWebDay = localDay(use.at);
  }

  private summaryFile(): string {
    return join(this.options.dir, "summary.md");
  }

  private summary(): string {
    const started = Object.values(this.tracking).sort()[0] ?? this.now().toISOString();
    const groups = new Map<string, Feature[]>();
    for (const feature of FEATURES) groups.set(feature.group, [...groups.get(feature.group) ?? [], feature]);
    const row = (feature: Feature): string => {
      const entry = this.totals.get(feature.id) ?? { desktop: 0, web: 0, auto: 0 };
      const person = feature.actor !== "auto";
      const since = this.tracking[feature.id];
      const notes = [
        feature.disabled ? "已停用" : "",
        feature.actor === "auto" ? "仅 AI/自动" : "",
        since && localDay(since) !== localDay(started) ? `${localDay(since)} 起统计` : "",
      ].filter(Boolean).join("；");
      return `| ${[feature.name, feature.id, person ? entry.desktop : "—", person ? entry.web : "—",
        feature.actor === "user" ? "—" : entry.auto, localMinute(entry.first), localMinute(entry.lastUser), localMinute(entry.lastAuto), notes].join(" | ")} |`;
    };
    return [
      "# Spark Agent 功能使用统计",
      "",
      `- 统计开始：${localDay(started)}`,
      `- 更新时间：${localMinute(this.now().toISOString())}`,
      `- 功能总数：${FEATURES.length}（次数为 0 的也列出）`,
      "- 「桌面」「网页」是用户亲自操作的次数；「AI/自动」是 AI 调用或后台自动触发的次数，两者不相加。",
      "- 「—」表示不适用。备注「已停用」的功能没有入口，「仅 AI/自动」的功能没有给人用的入口，都不能算用户不用。",
      "- 只在本机记录功能、时间和来源，不含聊天内容、路径或网址。",
      ...[...groups].flatMap(([group, features]) => [
        "", `## ${group}`, "",
        "| 功能 | 标识 | 桌面 | 网页 | AI/自动 | 首次使用 | 用户最近 | AI/自动最近 | 备注 |",
        "|---|---|---|---|---|---|---|---|---|",
        ...features.map(row),
      ]),
      "",
    ].join("\n");
  }
}
