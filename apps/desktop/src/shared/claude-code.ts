import type { SessionSummary, TokenUsage } from "@coilcoil/runtime-protocol";

export const CLAUDE_CODE_CHANNELS = {
  availability: "claude-code:availability",
  sshHosts: "claude-code:ssh-hosts",
  sshInspect: "claude-code:ssh-inspect",
  list: "claude-code:list",
  open: "claude-code:open",
  deactivate: "claude-code:deactivate",
  get: "claude-code:get",
  write: "claude-code:write",
  resize: "claude-code:resize",
  close: "claude-code:close",
  delete: "claude-code:delete",
  attachments: "claude-code:attachments",
  clipboardImage: "claude-code:clipboard-image",
  sessions: "claude-code:sessions",
  state: "claude-code:state",
  data: "claude-code:data",
} as const;

export type ClaudeCodeActivity = "starting" | "running" | "waiting" | "idle" | "closed" | "error";

export interface ClaudeCodeAvailability {
  available: boolean;
  executable?: string;
  version?: string;
  reason?: string;
}

export interface ClaudeCodeSshTarget {
  hostAlias: string;
  remoteCwd: string;
}

export interface ClaudeCodeSshAvailability extends ClaudeCodeAvailability {
  remoteCwd?: string;
  configDirectory?: string;
}

export interface ClaudeCodeSession extends SessionSummary {
  engine: "claude-code";
  /** Cumulative provider-reported tokens, deduplicated by assistant message ID. */
  tokenUsage?: TokenUsage;
  requestCount?: number;
  /** Actual CLI process presence, independent of task activity. Never persisted. */
  processStatus: "running" | "stopped";
  activity: ClaudeCodeActivity;
  ssh?: ClaudeCodeSshTarget;
  /** Official UUID on the remote host; id is the host-scoped UI identity. */
  nativeSessionId?: string;
}

export interface ClaudeCodeTerminalSnapshot {
  session: ClaudeCodeSession;
  generation: string;
  output: string;
  /** The PTY size `output` was drawn at; a viewer replays at exactly this size, then fits. */
  cols: number;
  rows: number;
  sequence: number;
  status: "running" | "exited";
  exitCode?: number;
  error?: string;
}

export interface ClaudeCodeDataEvent {
  sessionId: string;
  generation: string;
  sequence: number;
  data: string;
}

export interface ClaudeCodeSessionsUpdate {
  cwd: string;
  sessions: ClaudeCodeSession[];
}

export const MAX_CLAUDE_CODE_ATTACHMENT_BYTES = 20 * 1024 * 1024;
export const MAX_CLAUDE_CODE_ATTACHMENT_BATCH_BYTES = 50 * 1024 * 1024;
export type ClaudeCodeAttachmentInput = { kind: "path"; path: string }
  | { kind: "data"; name: string; mimeType?: string; dataBase64: string };
export interface ClaudeCodeAttachmentResult { sessionId: string; generation: string; paths: string[] }

export interface ClaudeCodeDesktopAPI {
  getClaudeCodeAvailability(): Promise<ClaudeCodeAvailability>;
  getClaudeCodeSshHosts(): Promise<Array<{ alias: string }>>;
  inspectClaudeCodeSsh(target: ClaudeCodeSshTarget): Promise<ClaudeCodeSshAvailability>;
  listClaudeCodeSessions(cwd: string): Promise<ClaudeCodeSession[]>;
  openClaudeCodeSession(cwd: string, sessionId?: string, ssh?: ClaudeCodeSshTarget): Promise<ClaudeCodeTerminalSnapshot>;
  deactivateClaudeCodeSession(): Promise<void>;
  getClaudeCodeTerminal(sessionId: string): Promise<ClaudeCodeTerminalSnapshot | undefined>;
  writeClaudeCodeTerminal(sessionId: string, data: string): Promise<void>;
  resizeClaudeCodeTerminal(sessionId: string, cols: number, rows: number): Promise<void>;
  closeClaudeCodeSession(sessionId: string): Promise<void>;
  deleteClaudeCodeSession(cwd: string, sessionId: string): Promise<void>;
  prepareClaudeCodeAttachments(sessionId: string, generation: string, inputs: ClaudeCodeAttachmentInput[]): Promise<ClaudeCodeAttachmentResult>;
  /** Desktop-only fallback for an OS screenshot not exposed as a browser File. */
  prepareClaudeCodeClipboardImage(sessionId: string, generation: string): Promise<ClaudeCodeAttachmentResult | undefined>;
  onClaudeCodeSessionsUpdated(listener: (event: ClaudeCodeSessionsUpdate) => void): () => void;
  onClaudeCodeTerminalState(listener: (event: ClaudeCodeTerminalSnapshot) => void): () => void;
  onClaudeCodeTerminalData(listener: (event: ClaudeCodeDataEvent) => void): () => void;
}
