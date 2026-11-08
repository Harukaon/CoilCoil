import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, open, readdir, readFile, realpath, rename, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { once } from "node:events";
import { promisify } from "node:util";
import type { UsageDailyStats, UsageGroupStats, UsageRequest, UsageScanRoot, UsageScanWarning, UsageSource, UsageStatisticsQuery, UsageStatisticsResult, UsageSummary } from "../shared/usage-statistics";
import { chooseUsageSnapshot, initialUsageParserState, normalizeIndexedUsage, parseUsageRecord, usageLocalDate, usageObject, validUsageRequest, type IndexedUsageRequest, type UsageParserState } from "./usage-statistics-parser";
import { estimateUsageCost } from "./usage-pricing";
import { scanExternalUsageSources } from "./usage-external-sources";
import { claudeUsageRunMatches, readClaudeUsageRunWindows, type ClaudeUsageRunWindow } from "./usage-claude-accounting";

export interface UsageRootOption { path: string; source?: UsageSource | "auto" }
export interface UsageStatisticsOptions {
  dataDir: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  timezone?: string;
  roots?: UsageRootOption[];
  disableDefaultRoots?: boolean;
  /** Disable login-shell environment discovery in isolated tests. */
  loginShell?: boolean;
}
interface FileCache {
  path: string; source: UsageSource | "auto"; size: number; mtimeMs: number; ctimeMs: number; ino: number; dev: number;
  head: string; edge: string; state: UsageParserState; pending: Buffer; dropping: boolean;
  records: Map<string, IndexedUsageRequest>;
  issues?: string[];
}
const MAX_LINE = 8 * 1024 * 1024;
const SOURCES = new Set<UsageSource>(["coil", "pi", "claude-code", "codex", "gemini", "opencode"]);
const LOCAL_SOURCES = new Set(["coil", "pi", "claude-code", "auto"]);
const IGNORED = new Set(["node_modules", ".git", "Cache", "Code Cache", "GPUCache", "Partitions", "Service Worker", "usage-statistics"]);
const absent = (error: unknown) => ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "");
const rootId = (root: UsageRootOption) => createHash("sha256").update(`${root.source ?? "auto"}:${resolve(root.path)}`).digest("hex").slice(0, 20);
const empty = (): UsageSummary => ({ requests: 0, sessions: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0,
  costUSD: 0, reportedCostUSD: 0, estimatedCostUSD: 0, unknownCostRequests: 0, cacheHitRate: 0 });
const tokenFields = ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "totalTokens"] as const;

function summarize(records: readonly UsageRequest[]): UsageSummary {
  const value = empty();
  const sessions = new Set<string>();
  let speedTokens = 0, speedSeconds = 0;
  for (const record of records) {
    value.requests += 1;
    sessions.add(`${record.source}:${record.sessionId}`);
    for (const key of tokenFields) value[key] += record[key];
    if (record.costUSD === undefined) value.unknownCostRequests += 1;
    else {
      value.costUSD += record.costUSD;
      if (record.costKind === "reported") value.reportedCostUSD += record.costUSD;
      else value.estimatedCostUSD += record.costUSD;
    }
    if (record.tokensPerSecond !== undefined && record.tokensPerSecond > 0) {
      speedTokens += record.outputTokens;
      speedSeconds += record.outputTokens / record.tokensPerSecond;
    }
  }
  value.sessions = sessions.size;
  const prompt = value.inputTokens + value.cacheReadTokens + value.cacheWriteTokens;
  value.cacheHitRate = prompt ? value.cacheReadTokens / prompt : 0;
  if (speedSeconds > 0) value.averageTokensPerSecond = speedTokens / speedSeconds;
  return value;
}
function grouped(records: UsageRequest[], key: (record: UsageRequest) => string): UsageGroupStats[] {
  const groups = new Map<string, UsageRequest[]>();
  for (const record of records) { const name = key(record); const group = groups.get(name) ?? []; group.push(record); groups.set(name, group); }
  return [...groups].map(([name, entries]) => ({ name, ...summarize(entries) })).sort((left, right) => right.totalTokens - left.totalTokens || left.name.localeCompare(right.name));
}

/** Stream records with a hard line bound, even for a corrupt transcript without a newline. */
async function consumeLines(path: string, start: number, end: number | undefined, pending: Buffer, dropping: boolean,
  onLine: (line: Buffer) => void, onLong: () => void, signal: AbortSignal): Promise<{ pending: Buffer; dropping: boolean }> {
  if (end !== undefined && end < start) return { pending, dropping };
  for await (const chunk of createReadStream(path, { start, ...(end !== undefined ? { end } : {}), highWaterMark: 128 * 1024 }) as AsyncIterable<Buffer>) {
    if (signal.aborted) break;
    let offset = 0;
    while (offset < chunk.length) {
      const newline = chunk.indexOf(10, offset), stop = newline < 0 ? chunk.length : newline;
      if (!dropping) {
        const segment = chunk.subarray(offset, stop);
        if (pending.length + segment.length > MAX_LINE) { pending = Buffer.alloc(0); dropping = true; onLong(); }
        else pending = pending.length ? Buffer.concat([pending, segment]) : Buffer.from(segment);
      }
      if (newline < 0) break;
      if (!dropping) onLine(pending);
      pending = Buffer.alloc(0); dropping = false; offset = newline + 1;
    }
  }
  return { pending, dropping };
}
async function fingerprint(path: string, position: number, length: number): Promise<string> {
  if (!length) return "";
  const file = await open(path, "r");
  try { const buffer = Buffer.alloc(length); const result = await file.read(buffer, 0, length, position); return createHash("sha256").update(buffer.subarray(0, result.bytesRead)).digest("hex"); }
  finally { await file.close(); }
}

export class UsageStatisticsService {
  private readonly dataDir: string;
  private readonly home: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly cache = new Map<string, FileCache>();
  private records: UsageRequest[] = [];
  private localRecords: IndexedUsageRequest[] = [];
  private externalRecords: UsageRequest[] = [];
  private readonly durableCoil = new Map<string, IndexedUsageRequest>();
  private readonly durableSaved = new Map<string, string>();
  private windows: ClaudeUsageRunWindow[] = [];
  private customRoots: UsageRootOption[] = [];
  private roots: UsageScanRoot[] = [];
  private warnings: UsageScanWarning[] = [];
  private init?: Promise<void>;
  private scanning?: Promise<void>;
  private generatedAt = new Date(0).toISOString();
  private hasSnapshot = false;
  private disposed = false;
  private readonly abort = new AbortController();
  private progress = { filesScanned: 0, totalFiles: 0 };
  constructor(private readonly options: UsageStatisticsOptions) {
    this.dataDir = resolve(options.dataDir); this.home = options.homeDir ?? homedir(); this.env = options.env ?? process.env;
  }

  private initialize(): Promise<void> {
    return this.init ??= (async () => {
      try {
        const parsed: unknown = JSON.parse(await readFile(join(this.dataDir, "usage-roots.json"), "utf8"));
        if (Array.isArray(parsed)) this.customRoots = parsed.filter((root): root is UsageRootOption => usageObject(root) && typeof root.path === "string" && isAbsolute(root.path)
          && (root.source === undefined || root.source === "auto" || SOURCES.has(root.source as UsageSource)));
      } catch (error) { if (!absent(error)) this.warn(join(this.dataDir, "usage-roots.json"), "index", error); }
      let snapshot: UsageRequest[] | undefined;
      let legacyCacheTime: number | undefined;
      try {
        let current: FileCache | undefined;
        await consumeLines(this.indexPath(), 0, undefined, Buffer.alloc(0), false, (line) => {
          if (!line.length) return;
          const value: unknown = JSON.parse(line.toString());
          if (!usageObject(value)) return;
          if (value.type === "snapshot" && typeof value.generatedAt === "string" && Number.isFinite(Date.parse(value.generatedAt))) {
            this.generatedAt = value.generatedAt;
            snapshot = [];
            this.roots = Array.isArray(value.roots) ? value.roots.filter((root): root is UsageScanRoot => usageObject(root) && typeof root.path === "string"
              && (root.source === "auto" || SOURCES.has(root.source as UsageSource)) && typeof root.exists === "boolean" && Number.isSafeInteger(root.files) && Number(root.files) >= 0) : [];
            this.warnings.push(...(Array.isArray(value.warnings) ? value.warnings.filter((warning): warning is UsageScanWarning => usageObject(warning) && typeof warning.path === "string"
              && typeof warning.message === "string" && (warning.source === "index" || SOURCES.has(warning.source as UsageSource))).slice(0, 500) : []));
          } else if (value.type === "snapshot-request" && snapshot && validUsageRequest(value.record)) {
            snapshot.push(normalizeIndexedUsage(value.record, this.options.timezone));
          }
          if (value.type === "file") current = undefined;
          if (value.type === "file" && usageObject(value.state) && typeof value.path === "string" && typeof value.size === "number"
            && Number.isSafeInteger(value.size) && value.size >= 0 && typeof value.source === "string" && LOCAL_SOURCES.has(value.source)
            && !value.pending) {
            current = { ...value, pending: Buffer.alloc(0), records: new Map() } as unknown as FileCache;
            this.cache.set(current.path, current);
          } else if (value.type === "request" && current && validUsageRequest(value.record)) {
            const record = normalizeIndexedUsage(value.record, this.options.timezone);
            current.records.set(record.dedupKey, record);
          }
        }, () => { throw new Error("统计索引包含过长记录，请手动刷新。"); }, this.abort.signal);
        legacyCacheTime = (await stat(this.indexPath())).mtimeMs;
      } catch (error) { if (!absent(error)) { this.cache.clear(); snapshot = undefined; this.warn(this.indexPath(), "index", error); } }
      try {
        await consumeLines(this.durablePath(), 0, undefined, Buffer.alloc(0), false, (line) => {
          try {
            const value: unknown = JSON.parse(line.toString());
            if (!validUsageRequest(value) || value.origin !== "coil") return;
            const record = normalizeIndexedUsage(value, this.options.timezone);
            this.durableCoil.set(record.dedupKey, chooseUsageSnapshot(this.durableCoil.get(record.dedupKey), record));
            this.durableSaved.set(record.dedupKey, JSON.stringify(record));
          } catch { /* interrupted append: prior accounting remains valid */ }
        }, () => this.warn(this.durablePath(), "index", "统计记账文件含异常长记录。"), this.abort.signal);
        legacyCacheTime ??= (await stat(this.durablePath())).mtimeMs;
      } catch (error) { if (!absent(error)) this.warn(this.durablePath(), "index", error); }
      if (snapshot) {
        // Restore the completed result, including external logs and valid
        // records whose source file ended with an unfinished line. No original
        // transcript, ledger, run window, or discovery root is read here.
        this.records = snapshot;
        this.hasSnapshot = true;
      } else if (legacyCacheTime !== undefined) {
        this.rebuildLocal(); this.publishRecords();
        this.generatedAt = new Date(legacyCacheTime).toISOString();
        this.hasSnapshot = true;
      }
    })();
  }

  async get(query: UsageStatisticsQuery = {}): Promise<UsageStatisticsResult> {
    if (query.refresh !== undefined && typeof query.refresh !== "boolean") throw new Error("无效的统计刷新条件。");
    for (const key of ["from", "to", "source", "provider", "model", "project", "scope", "search", "sort", "order"] as const) {
      if (query[key] !== undefined && (typeof query[key] !== "string" || query[key]!.length > 32_768)) throw new Error("无效的统计筛选条件。");
    }
    for (const date of [query.from, query.to]) if (date) {
      const at = /^\d{4}-\d{2}-\d{2}$/.test(date) ? new Date(`${date}T12:00:00Z`) : undefined;
      if (!at || !Number.isFinite(at.getTime()) || at.toISOString().slice(0, 10) !== date) throw new Error("无效的统计日期。");
    }
    if (query.source && !SOURCES.has(query.source) || query.scope && !["machine", "coil"].includes(query.scope)
      || query.sort && !["timestamp", "tokens", "cost", "speed"].includes(query.sort) || query.order && !["asc", "desc"].includes(query.order)
      || query.from && query.to && query.from > query.to) throw new Error("无效的统计筛选条件。");
    await this.initialize();
    if (query.refresh === true && !this.disposed) await this.refresh();
    return this.result(query);
  }
  refresh(): Promise<void> {
    if (this.scanning) return this.scanning;
    if (this.disposed) return Promise.resolve();
    const pending = this.scan().catch((error) => { this.warn(this.dataDir, "index", error); }).finally(() => {
      if (this.scanning === pending) this.scanning = undefined;
    });
    this.scanning = pending;
    return pending;
  }
  async addRoot(path: string, source: UsageSource | "auto" = "auto"): Promise<UsageScanRoot> {
    await this.initialize();
    if (!path.trim() || path.includes("\0") || source !== "auto" && !SOURCES.has(source)) throw new Error("无效的统计日志目录。");
    const location = resolve(path.replace(/^~(?=[/\\]|$)/, this.home));
    const info = await stat(location);
    if (!info.isDirectory() && !info.isFile()) throw new Error("请选择日志文件或目录。");
    const root = { path: location, source };
    if (!this.customRoots.some((entry) => rootId(entry) === rootId(root))) {
      this.customRoots.push(root); await this.saveRoots();
    }
    return { ...root, id: rootId(root), custom: true, exists: true, files: 0 };
  }
  async removeRoot(idOrPath: string, source?: UsageSource): Promise<void> {
    await this.initialize();
    this.customRoots = this.customRoots.filter((root) => !(rootId(root) === idOrPath || root.path === idOrPath && (!source || root.source === source)));
    await this.saveRoots();
  }
  dispose(): void { this.disposed = true; this.abort.abort(); }
  private indexPath(): string { return join(this.dataDir, "usage-statistics", "index.jsonl"); }
  private durablePath(): string { return join(this.dataDir, "usage-statistics", "coil-records.jsonl"); }
  private async saveRoots(): Promise<void> {
    await mkdir(this.dataDir, { recursive: true });
    const path = join(this.dataDir, "usage-roots.json");
    await writeFile(`${path}.tmp`, JSON.stringify(this.customRoots), { mode: 0o600 }); await rename(`${path}.tmp`, path);
  }
  private warn(path: string, source: UsageSource | "index", error: unknown): void {
    if (this.warnings.length < 500) this.warnings.push({ path, source, message: error instanceof Error ? error.message : String(error) });
  }

  private async discoverRoots(): Promise<UsageRootOption[]> {
    const roots: UsageRootOption[] = [...this.options.roots ?? []];
    let overrides: unknown;
    try { if (this.env.COILCOIL_USAGE_ROOTS) overrides = JSON.parse(this.env.COILCOIL_USAGE_ROOTS); }
    catch (error) { this.warn("COILCOIL_USAGE_ROOTS", "index", error); }
    if (Array.isArray(overrides)) for (const root of overrides) {
      if (typeof root === "string") roots.push({ path: root, source: "auto" });
      else if (usageObject(root) && typeof root.path === "string" && (root.source === undefined || root.source === "auto" || SOURCES.has(root.source as UsageSource))) roots.push(root as unknown as UsageRootOption);
    }
    const disabled = this.options.disableDefaultRoots || this.env.COILCOIL_USAGE_DISABLE_DEFAULT_ROOTS === "1";
    if (!disabled) {
      const configs = new Set<string>([join(this.home, ".claude")]);
      if (this.env.CLAUDE_CONFIG_DIR) configs.add(resolve(this.env.CLAUDE_CONFIG_DIR));
      try { for (const entry of await readdir(this.home, { withFileTypes: true })) if (entry.name.startsWith(".claude") && (entry.isDirectory() || entry.isSymbolicLink())) configs.add(join(this.home, entry.name)); }
      catch (error) { this.warn(this.home, "claude-code", error); }
      if (this.options.loginShell !== false && process.platform !== "win32" && isAbsolute(this.env.SHELL ?? "/bin/zsh")) {
        try {
          const { stdout } = await promisify(execFile)(this.env.SHELL ?? "/bin/zsh", ["-ilc", "printf '\\0COIL_USAGE_CONFIG\\0%s\\0' \"${CLAUDE_CONFIG_DIR-}\""],
            { cwd: this.home, env: this.env, timeout: 2_000, maxBuffer: 64 * 1024, encoding: "utf8", killSignal: "SIGKILL" });
          const marker = "\0COIL_USAGE_CONFIG\0", at = stdout.lastIndexOf(marker);
          const config = at >= 0 ? stdout.slice(at + marker.length).split("\0")[0] : undefined;
          if (config && isAbsolute(config)) configs.add(config);
        } catch (error) { this.warn("login-shell/CLAUDE_CONFIG_DIR", "claude-code", error); }
      }
      for (const config of configs) roots.push({ path: join(config, "projects"), source: "claude-code" });
      const appData = process.platform === "darwin" ? join(this.home, "Library", "Application Support") : this.env.APPDATA ?? join(this.home, ".config");
      for (const path of [this.dataDir, join(appData, "@coilcoil", "desktop"), join(appData, "@suocode", "desktop"), join(appData, "CoilCoil"), join(appData, "SuoCode")]) roots.push({ path, source: "coil" });
      roots.push({ path: join(this.home, ".pi", "agent", "sessions"), source: "pi" });
      if (this.env.PI_CODING_AGENT_DIR) roots.push({ path: join(this.env.PI_CODING_AGENT_DIR, "sessions"), source: "pi" });
      if (this.env.COILCOIL_SESSION_DIR) roots.push({ path: this.env.COILCOIL_SESSION_DIR, source: "coil" });
    }
    roots.push(...this.customRoots);
    return [...new Map(roots.map((root) => { const normalized = { ...root, source: root.source ?? "auto", path: resolve(root.path) }; return [rootId(normalized), normalized]; })).values()];
  }

  private async scan(): Promise<void> {
    await this.initialize();
    if (this.disposed) return;
    this.warnings = [];
    const selected = await this.discoverRoots();
    // Accounting ledgers are always scanned, including when tests or users
    // override discovery roots. They hold requests independently of history.
    for (const name of ["usage-ledger.jsonl", "usage-claude-requests.jsonl"]) selected.unshift({ path: join(this.dataDir, name), source: "coil" });
    try { this.windows = await readClaudeUsageRunWindows(this.dataDir); }
    catch (error) { this.warn(join(this.dataDir, "usage-claude-runs.jsonl"), "claude-code", error); }
    const files = new Map<string, { source: UsageSource | "auto"; root: UsageScanRoot }>();
    this.roots = [];
    for (const option of selected.filter((root) => LOCAL_SOURCES.has(root.source ?? "auto"))) {
      const root: UsageScanRoot = { path: option.path, source: option.source ?? "auto", id: rootId(option), custom: this.customRoots.some((entry) => rootId(entry) === rootId(option)), exists: false, files: 0, status: "scanning" };
      this.roots.push(root);
      const directories = new Set<string>();
      const walk = async (path: string): Promise<void> => {
        if (this.disposed) return;
        try {
          const canonical = await realpath(path), info = await stat(canonical);
          if (info.isDirectory()) {
            if (directories.has(canonical)) return;
            directories.add(canonical);
            for (const entry of await readdir(canonical, { withFileTypes: true })) if (!IGNORED.has(entry.name)) await walk(join(canonical, entry.name));
          } else if (info.isFile() && canonical.endsWith(".jsonl") && canonical !== this.indexPath()) {
            root.files += 1;
            if (!files.has(canonical)) files.set(canonical, { source: option.source ?? "auto", root });
          }
        } catch (error) { if (!absent(error)) { root.status = "partial"; this.warn(path, option.source === "auto" || !option.source ? "index" : option.source, error); } }
      };
      try { await stat(option.path); root.exists = true; await walk(option.path); if (root.status !== "partial") root.status = "ready"; }
      catch (error) { root.status = absent(error) ? "missing" : "partial"; if (!absent(error) || root.custom) this.warn(option.path, option.source === "auto" || !option.source ? "index" : option.source, error); }
    }
    this.progress = { filesScanned: 0, totalFiles: files.size };
    const seen = new Set<string>();
    for (const [path, file] of files) {
      if (this.disposed) return;
      seen.add(path);
      try { await this.readLog(path, file.source); if (this.cache.get(path)?.issues?.length) file.root.status = "partial"; }
      catch (error) { file.root.status = "partial"; this.warn(path, file.source === "auto" ? "index" : file.source, error); }
      this.progress.filesScanned += 1;
      if (this.progress.filesScanned % 20 === 0) await new Promise<void>((done) => setImmediate(done));
    }
    for (const path of this.cache.keys()) if (!seen.has(path)) this.cache.delete(path);
    if (this.disposed) return;
    const external = await scanExternalUsageSources({ homeDir: this.home, env: this.env, timezone: this.options.timezone,
      roots: selected.filter((root) => !LOCAL_SOURCES.has(root.source ?? "auto") || root.source === "auto").map((root) => ({ path: root.path, ...(root.source && root.source !== "auto" ? { source: root.source } : {}) })),
      disableDefaultRoots: this.options.disableDefaultRoots || this.env.COILCOIL_USAGE_DISABLE_DEFAULT_ROOTS === "1", signal: this.abort.signal,
      onProgress: (filesScanned: number, totalFiles: number) => { this.progress = { filesScanned: files.size + filesScanned, totalFiles: files.size + totalFiles }; } });
    if (this.disposed) return;
    this.externalRecords = external.records;
    this.roots.push(...external.roots.map((root) => ({ ...root, id: root.id ?? rootId(root), custom: this.customRoots.some((entry) => resolve(entry.path) === root.path) })));
    this.warnings.push(...external.warnings.slice(0, Math.max(0, 500 - this.warnings.length)));
    this.rebuildLocal();
    this.publishRecords();
    this.generatedAt = new Date().toISOString();
    this.hasSnapshot = true;
    await this.persistDurable();
    await this.persistIndex();
  }

  private async readLog(path: string, source: UsageSource | "auto"): Promise<void> {
    const info = await stat(path);
    const previous = this.cache.get(path);
    if (previous && previous.source === source && previous.size === info.size && previous.mtimeMs === info.mtimeMs && previous.ctimeMs === info.ctimeMs && previous.ino === info.ino && previous.dev === info.dev) {
      for (const issue of previous.issues ?? []) this.warn(path, source === "auto" ? "index" : source, issue);
      return;
    }
    const canAppend = previous && previous.source === source && previous.ino === info.ino && previous.dev === info.dev && info.size > previous.size
      && previous.head === await fingerprint(path, 0, Math.min(128, previous.size))
      && previous.edge === await fingerprint(path, Math.max(0, previous.size - 128), Math.min(128, previous.size));
    const cache: FileCache = canAppend ? previous : { path, source, size: 0, mtimeMs: 0, ctimeMs: 0, ino: info.ino, dev: info.dev, head: "", edge: "",
      state: initialUsageParserState(path, source), pending: Buffer.alloc(0), dropping: false, records: new Map() };
    let malformed = 0, tooLong = false;
    const parse = (line: Buffer) => {
      if (!line.length) return;
      try { parseUsageRecord(JSON.parse(line.toString()), cache.state, path, cache.records, this.options.timezone); }
      catch (error) { if (error instanceof SyntaxError) malformed += 1; else throw error; }
    };
    const tail = await consumeLines(path, cache.size, info.size - 1, cache.pending, cache.dropping, parse, () => { tooLong = true; }, this.abort.signal);
    if (this.disposed) return;
    Object.assign(cache, { size: info.size, mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs, ino: info.ino, dev: info.dev, pending: tail.pending, dropping: tail.dropping,
      head: await fingerprint(path, 0, Math.min(128, info.size)), edge: await fingerprint(path, Math.max(0, info.size - 128), Math.min(128, info.size)) });
    // A valid final record without a newline is visible now, while its bytes
    // remain pending so a later append can complete/rewrite that same record.
    if (tail.pending.length) { try { parseUsageRecord(JSON.parse(tail.pending.toString()), cache.state, path, cache.records, this.options.timezone); } catch { /* incomplete tail is normal during a write */ } }
    this.cache.set(path, cache);
    cache.issues = malformed || tooLong ? [`${malformed ? `${malformed} 条无效 JSON 记录已跳过。` : ""}${tooLong ? "超过 8 MiB 的日志行已跳过，统计可能不完整。" : ""}`] : [];
    for (const issue of cache.issues) this.warn(path, source === "auto" ? "index" : source, issue);
  }
  private rebuildLocal(): void {
    const records = new Map<string, IndexedUsageRequest>();
    for (const cache of this.cache.values()) for (const original of cache.records.values()) {
      const record = original.source === "claude-code" && original.origin !== "coil" && this.windows.some((window) => claudeUsageRunMatches(window, original))
        ? { ...original, origin: "coil" as const } : original;
      records.set(record.dedupKey, chooseUsageSnapshot(records.get(record.dedupKey), record));
    }
    this.localRecords = [...records.values()];
  }
  private publishRecords(): void {
    const merged = new Map(this.durableCoil);
    for (const original of [...this.localRecords, ...this.externalRecords]) {
      if (!validUsageRequest(original)) continue;
      const record = normalizeIndexedUsage(original, this.options.timezone);
      merged.set(record.dedupKey, chooseUsageSnapshot(merged.get(record.dedupKey), record));
    }
    for (const record of merged.values()) if (record.origin === "coil") this.durableCoil.set(record.dedupKey, record);
    this.records = [...merged.values()].map((record) => {
      if (record.costUSD !== undefined) return record;
      const costUSD = estimateUsageCost(record);
      return costUSD === undefined ? record : { ...record, costUSD, costKind: "estimated" as const };
    });
  }
  private async persistDurable(): Promise<void> {
    const changed = [...this.durableCoil.values()].filter((record) => this.durableSaved.get(record.dedupKey) !== JSON.stringify(record));
    if (!changed.length || this.disposed) return;
    await mkdir(dirname(this.durablePath()), { recursive: true, mode: 0o700 });
    const stream = createWriteStream(this.durablePath(), { flags: "a", mode: 0o600 });
    try {
      for (const record of changed) if (!stream.write(`${JSON.stringify(record)}\n`)) await once(stream, "drain");
      stream.end(); await once(stream, "finish");
      for (const record of changed) this.durableSaved.set(record.dedupKey, JSON.stringify(record));
    } catch (error) { stream.destroy(); throw error; }
  }
  private async persistIndex(): Promise<void> {
    await mkdir(dirname(this.indexPath()), { recursive: true, mode: 0o700 });
    const temporary = `${this.indexPath()}.tmp`, stream = createWriteStream(temporary, { mode: 0o600 });
    let failure: Error | undefined;
    stream.on("error", (error) => { failure = error; });
    const write = async (value: unknown) => { if (failure) throw failure; if (!stream.write(`${JSON.stringify(value)}\n`)) await once(stream, "drain"); };
    try {
      await write({ type: "snapshot", generatedAt: this.generatedAt, roots: this.roots, warnings: this.warnings });
      for (const record of this.records) await write({ type: "snapshot-request", record });
      for (const cache of this.cache.values()) {
        if (this.disposed) break;
        // A pending transcript fragment can contain prompts/tool output.
        // Keep their usage in the snapshot above; only a manual refresh may
        // rescan the source after restart, without persisting any raw text.
        if (cache.pending.length || cache.dropping) continue;
        const { records, pending, ...header } = cache;
        await write({ type: "file", ...header });
        for (const record of records.values()) await write({ type: "request", record });
      }
      stream.end(); await once(stream, "finish"); if (failure) throw failure;
      if (!this.disposed) await rename(temporary, this.indexPath());
    } catch (error) { stream.destroy(); throw error; }
  }

  private result(query: UsageStatisticsQuery): UsageStatisticsResult {
    const search = query.search?.trim().toLocaleLowerCase();
    const scoped = this.records.filter((record) => query.scope !== "coil" || record.origin === "coil");
    const matches = scoped.filter((record) => (!query.source || record.source === query.source) && (!query.provider || record.provider === query.provider)
      && (!query.model || record.model === query.model) && (!query.project || record.project === query.project)
      && (!search || [record.model, record.provider, record.project, record.sessionId, record.messageId, record.source].some((value) => value.toLocaleLowerCase().includes(search))));
    const filtered = matches.filter((record) => (!query.from || record.date >= query.from) && (!query.to || record.date <= query.to));
    const days = (values: UsageRequest[]): UsageDailyStats[] => grouped(values, (record) => record.date).map(({ name, ...value }) => ({ date: name, ...value })).sort((left, right) => left.date.localeCompare(right.date));
    const sorted = [...filtered].sort((left, right) => {
      const field = query.sort === "tokens" ? "totalTokens" : query.sort === "cost" ? "costUSD" : query.sort === "speed" ? "tokensPerSecond" : "timestamp";
      const a = left[field], b = right[field];
      if (a === undefined || b === undefined) return a === b ? left.id.localeCompare(right.id) : a === undefined ? 1 : -1;
      const order = query.order === "asc" ? 1 : -1;
      return order * (typeof a === "string" && typeof b === "string" ? a.localeCompare(b) : Number(a) - Number(b)) || left.id.localeCompare(right.id);
    });
    const pageSize = Math.max(1, Math.min(200, Math.floor(Number.isFinite(query.pageSize) ? query.pageSize! : 30)));
    const page = Math.max(1, Math.min(Math.max(1, Math.ceil(sorted.length / pageSize)), Math.floor(Number.isFinite(query.page) ? query.page! : 1)));
    const distinct = (field: "source" | "provider" | "model" | "project") => [...new Set(scoped.map((record) => record[field]))].sort();
    const year = Number.isSafeInteger(query.year) && query.year! >= 1970 && query.year! <= 9999 ? query.year! : Number(usageLocalDate(Date.now(), this.options.timezone).slice(0, 4));
    const availableYears = [...new Set([Number(usageLocalDate(Date.now(), this.options.timezone).slice(0, 4)), ...matches.map((record) => Number(record.date.slice(0, 4)))])].sort((a, b) => b - a);
    return { generatedAt: this.generatedAt, hasSnapshot: this.hasSnapshot, lastRefreshedAt: this.hasSnapshot ? this.generatedAt : undefined,
      refreshing: Boolean(this.scanning), progress: { ...this.progress }, summary: summarize(filtered), daily: days(filtered), heatmap: days(matches.filter((record) => Number(record.date.slice(0, 4)) === year)), availableYears,
      models: grouped(filtered, (record) => record.model), providers: grouped(filtered, (record) => record.provider), sources: grouped(filtered, (record) => record.source), projects: grouped(filtered, (record) => record.project),
      filters: { sources: distinct("source") as UsageSource[], providers: distinct("provider"), models: distinct("model"), projects: distinct("project") },
      requests: { items: sorted.slice((page - 1) * pageSize, page * pageSize), total: sorted.length, page, pageSize }, warnings: [...this.warnings], roots: this.roots.map((root) => ({ ...root })) };
  }
}
