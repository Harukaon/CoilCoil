/**
 * Remote file browsing for SSH Claude Code sessions.
 *
 * Listing goes through one long-lived SSH channel per host and reads exactly one
 * directory level per request. Uploads and downloads each run on their own SSH
 * process and stream raw bytes, so a large transfer never blocks browsing and has
 * no size limit.
 */
export const SSH_FILES_CHANNELS = {
  list: "ssh-files:list",
  pickUpload: "ssh-files:pick-upload",
  upload: "ssh-files:upload",
  download: "ssh-files:download",
  cancel: "ssh-files:cancel",
  transfer: "ssh-files:transfer",
} as const;

export type SshFileKind = "file" | "directory" | "other";

export interface SshFileEntry {
  name: string;
  /** Absolute POSIX path on the remote host. */
  path: string;
  kind: SshFileKind;
  /** Bytes; 0 for anything that is not a regular file. */
  size: number;
  /** Milliseconds since the epoch, remote clock. */
  modifiedAt: number;
  /** Permission bits, when the remote host could stat the entry. */
  mode?: number;
  symlink: boolean;
  /** A symlink whose target cannot be resolved. */
  broken: boolean;
}

export interface SshDirectoryListing {
  /** The directory that was read, as an absolute remote path (`~` resolved). */
  path: string;
  entries: SshFileEntry[];
  /** Number of entries in the directory, including those past the listing limit. */
  total: number;
  truncated: boolean;
}

export type SshUploadPick = "files" | "folder";

export interface SshUploadInput {
  hostAlias: string;
  /** Absolute remote directory the local items are copied into. */
  remoteDir: string;
  localPaths: string[];
  /** Replace same-named files and merge into same-named folders. */
  overwrite?: boolean;
}

export type SshTransferStatus = "connecting" | "preparing" | "running" | "done" | "error" | "cancelled";

export interface SshFileTransfer {
  id: string;
  /** Increases with every update; the renderer keeps the newest copy. */
  revision: number;
  direction: "upload" | "download";
  hostAlias: string;
  /** What the user sees: a file name, or a summary of several items. */
  name: string;
  /** Upload: the destination directory. Download: the source path. */
  remotePath: string;
  /** Download destination on this computer. */
  localPath?: string;
  status: SshTransferStatus;
  transferred: number;
  total: number;
  files: number;
  startedAt: number;
  finishedAt?: number;
  /** Items left out because they could not be read (up to 200 names). */
  skipped: string[];
  skippedCount: number;
  error?: string;
}

export type SshUploadResult =
  | { status: "started"; transfer: SshFileTransfer }
  | { status: "conflict"; names: string[] };

export interface SshFilesDesktopAPI {
  listSshDirectory(hostAlias: string, path: string): Promise<SshDirectoryListing>;
  /** Native picker; returns an empty list when cancelled. */
  pickSshUploadPaths(kind: SshUploadPick): Promise<string[]>;
  uploadSshPaths(input: SshUploadInput): Promise<SshUploadResult>;
  /** Asks where to save, then starts the transfer; undefined when the dialog is cancelled. */
  downloadSshPath(hostAlias: string, remotePath: string): Promise<SshFileTransfer | undefined>;
  cancelSshTransfer(id: string): Promise<void>;
  onSshTransferUpdated(listener: (transfer: SshFileTransfer) => void): () => void;
}
