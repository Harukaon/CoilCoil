/** Global, read-only usage analysis. It never grants Coil session ownership. */
export type UsageSource = "claude-code" | "coil" | "pi" | "codex" | "gemini" | "opencode";

export interface UsageStatisticsQuery {
  scope?: "machine" | "coil";
  /** Inclusive local calendar dates, YYYY-MM-DD. Omit for all history. */
  from?: string;
  to?: string;
  source?: UsageSource;
  provider?: string;
  model?: string;
  project?: string;
  /** One-based page, default 1. */
  page?: number;
  pageSize?: number;
  /** Explicitly scan sources and await the completed snapshot. Omit to read cached statistics only. */
  refresh?: boolean;
  search?: string;
  sort?: "timestamp" | "tokens" | "cost" | "speed";
  order?: "asc" | "desc";
  /** Heatmap year; defaults to the current local year. Date filters do not narrow the heatmap. */
  year?: number;
}

export interface UsageRequest {
  origin?: "coil" | "external";
  id: string;
  source: UsageSource;
  sessionId: string;
  messageId: string;
  timestamp: string;
  date: string;
  project: string;
  provider: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  costUSD?: number;
  costKind: "reported" | "estimated" | "unknown";
  durationMs?: number;
  firstTokenMs?: number;
  tokensPerSecond?: number;
  filePath: string;
  subagent: boolean;
}

export interface UsageSummary {
  requests: number;
  sessions: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  /** Sum of available prices; unknown prices are exposed separately. */
  costUSD: number;
  reportedCostUSD: number;
  estimatedCostUSD: number;
  unknownCostRequests: number;
  cacheHitRate: number;
  averageTokensPerSecond?: number;
}

export interface UsageDailyStats extends UsageSummary { date: string }
export interface UsageGroupStats extends UsageSummary { name: string }
export interface UsageScanWarning { path: string; source: UsageSource | "index"; message: string }
export interface UsageScanRoot {
  path: string;
  source: UsageSource | "auto";
  exists: boolean;
  files: number;
  id?: string;
  custom?: boolean;
  status?: "ready" | "missing" | "partial" | "scanning";
}

export interface UsageStatisticsResult {
  /** False until an explicit refresh or a previously saved snapshot is loaded. */
  hasSnapshot?: boolean;
  /** Time the cached snapshot was last refreshed; reading or filtering it does not change this. */
  lastRefreshedAt?: string;
  generatedAt: string;
  refreshing: boolean;
  progress?: { filesScanned: number; totalFiles: number };
  summary: UsageSummary;
  daily: UsageDailyStats[];
  heatmap: UsageDailyStats[];
  availableYears?: number[];
  models: UsageGroupStats[];
  providers: UsageGroupStats[];
  sources: UsageGroupStats[];
  projects: UsageGroupStats[];
  /** Available values are global, so selecting one filter does not hide other options. */
  filters: { sources: UsageSource[]; providers: string[]; models: string[]; projects: string[] };
  requests: { items: UsageRequest[]; total: number; page: number; pageSize: number };
  warnings: UsageScanWarning[];
  roots: UsageScanRoot[];
}
