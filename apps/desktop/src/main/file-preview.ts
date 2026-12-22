import { randomUUID } from "node:crypto";
import { watch, type FSWatcher } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { basename, dirname, extname } from "node:path";
import { promisify } from "node:util";
import { gunzip } from "node:zlib";
import type { FilePreviewDocument, OpenFilePreviewInput, OpenFilePreviewResult } from "../shared/desktop-api";
import { editableState } from "./file-edit";
import { DESKTOP_VIDEO_PREFIX, REMOTE_VIDEO_PREFIX, inspectVideo, missingVideo, streamVideo, type PreviewVideo, type VideoReply } from "./video-preview";

const TEXT_EXTENSIONS = new Set([
  "", ".txt", ".log", ".md", ".mdx", ".markdown", ".json", ".jsonc", ".jsonl", ".ndjson", ".yaml", ".yml", ".toml", ".xml", ".csv", ".tsv",
  ".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".vue", ".svelte", ".css", ".scss", ".sass", ".less",
  ".py", ".pyi", ".rb", ".php", ".java", ".kt", ".kts", ".go", ".rs", ".swift", ".c", ".h", ".cc", ".cpp", ".hpp",
  ".sh", ".bash", ".zsh", ".fish", ".bat", ".cmd", ".ps1", ".sql", ".graphql", ".gql", ".env", ".ini", ".cfg", ".conf", ".properties",
  ".dockerfile", ".gitignore", ".gitattributes", ".editorconfig", ".html", ".htm", ".svg",
]);

const IMAGE_MIME_TYPES: Record<string, string> = {
  ".apng": "image/apng",
  ".avif": "image/avif",
  ".bmp": "image/bmp",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".tif": "image/tiff",
  ".tiff": "image/tiff",
  ".webp": "image/webp",
};

const TEXT_PREVIEW_LIMIT = 2 * 1024 * 1024;
const EMBEDDED_PREVIEW_LIMIT = 20 * 1024 * 1024;
const decompressLog = promisify(gunzip);
const isCompressedLog = (path: string): boolean => /\.(?:jsonl|ndjson|log)(?:\.1)?\.gz$/i.test(path);

/**
 * 谁在看这份预览，以及文件变了要把新内容送到哪里去。
 *
 * 桌面窗口是一份 WebContents，手机远程端不是——它在这台机器上没有自己的
 * WebContents，更新得沿着发起预览的远程连接送回去。
 */
export interface PreviewOwner {
  /** 关预览时用来认人：只有开这份预览的人能关它。 */
  id: number | string;
  alive(): boolean;
  send(document: FilePreviewDocument): void;
  /**
   * 这个人不在了（窗口关掉）时把预览一起收掉。
   *
   * 返回一个退订函数：预览自己先关掉的时候要把监听摘干净。以前不摘，于是同一个
   * 窗口每开一份预览就往 WebContents 上多挂一个 destroyed 监听，开到第 11 份
   * Electron 就开始报 "Possible EventEmitter memory leak detected"——日志里那条
   * 告警就是这么来的。
   */
  onGone(handler: () => void): () => void;
}

/** 桌面窗口的那一份。 */
export function windowPreviewOwner(contents: Electron.WebContents): PreviewOwner {
  return {
    id: contents.id,
    alive: () => !contents.isDestroyed(),
    send: (document) => contents.send(PREVIEW_UPDATED_CHANNEL, document),
    onGone: (handler) => {
      contents.once("destroyed", handler);
      return () => {
        if (contents.isDestroyed()) return;
        contents.removeListener("destroyed", handler);
      };
    },
  };
}

export const PREVIEW_UPDATED_CHANNEL = "preview:updated";

interface PreviewRecord {
  id: string;
  path: string;
  forceText: boolean;
  owner: PreviewOwner;
  /** 摘掉 owner 上那个 destroyed 监听；预览关掉时必须调用。 */
  releaseOwner?: () => void;
  watcher?: FSWatcher;
  document?: FilePreviewDocument;
  video?: PreviewVideo;
}

export interface SafePreviewPath {
  root: string;
  path: string;
}

export type PreviewPathResolver = (input: OpenFilePreviewInput) => Promise<SafePreviewPath>;

const previews = new Map<string, PreviewRecord>();

export function imageMimeType(path: string): string | undefined {
  return IMAGE_MIME_TYPES[extname(path).toLowerCase()];
}

export function previewKind(path: string, forceText: boolean): FilePreviewDocument["kind"] | undefined {
  const extension = extname(path).toLowerCase();
  if (isCompressedLog(path)) return "text";
  if (!forceText && extension === ".pdf") return "pdf";
  if (!forceText && extension === ".mp4") return "video";
  if (!forceText && imageMimeType(path)) return "image";
  if (!forceText && [".md", ".mdx", ".markdown"].includes(extension)) return "markdown";
  if (!forceText && [".html", ".htm"].includes(extension)) return "html";
  if (forceText || TEXT_EXTENSIONS.has(extension) || ["dockerfile", "makefile", "license", "readme"].includes(basename(path).toLowerCase())) return "text";
  return undefined;
}

async function readVideo(record: PreviewRecord): Promise<FilePreviewDocument> {
  const video = await inspectVideo(record.path, record.video);
  if (previews.get(record.id) !== record) throw new Error("预览已关闭。");
  if (video === record.video && record.document) return record.document;
  record.video?.source.abort();
  record.video = video;
  const prefix = typeof record.owner.id === "string" ? REMOTE_VIDEO_PREFIX : DESKTOP_VIDEO_PREFIX;
  const document: FilePreviewDocument = {
    id: record.id, path: record.path, name: basename(record.path), kind: "video",
    content: `${prefix}${record.id}/${randomUUID()}.mp4`,
    truncated: false, updatedAt: Date.now(), mtimeMs: video.stats.mtimeMs, editable: false,
  };
  if (!record.forceText) return document;
  // The file tree also offers an explicit text view. Never read the entire MP4 there either.
  const { body, status } = await streamVideo(record.path, video, "GET", video.stats.size ? `bytes=0-${TEXT_PREVIEW_LIMIT - 1}` : undefined);
  if (status >= 400) throw new Error("无法读取视频文件。");
  let content = "";
  if (body) for await (const chunk of body.setEncoding("utf8")) content += chunk;
  return { ...document, kind: "text", content, truncated: video.stats.size > TEXT_PREVIEW_LIMIT, readOnlyReason: "视频文件只能查看。" };
}

async function readPreview(record: PreviewRecord): Promise<FilePreviewDocument> {
  const kind = previewKind(record.path, record.forceText);
  if (!kind) throw new Error("此文件类型暂不支持预览。");
  if (extname(record.path).toLowerCase() === ".mp4") return readVideo(record);
  const [stored, stats] = await Promise.all([readFile(record.path), stat(record.path)]);
  const compressed = isCompressedLog(record.path);
  if (compressed && stored.byteLength > EMBEDDED_PREVIEW_LIMIT) throw new Error("压缩日志超过 20 MB，暂不支持预览。");
  const buffer = compressed ? await decompressLog(stored, { maxOutputLength: 32 * 1024 * 1024 }) : stored;
  const limit = kind === "text" || kind === "markdown" || kind === "html" ? TEXT_PREVIEW_LIMIT : EMBEDDED_PREVIEW_LIMIT;
  if (kind === "image" && buffer.byteLength > limit) {
    throw new Error("图片超过 20 MB，暂不支持预览。");
  }
  const mimeType = kind === "image" ? imageMimeType(record.path) : undefined;
  if (kind === "image" && !mimeType) throw new Error("无法识别图片格式。");
  const truncated = buffer.byteLength > limit;
  const content = kind === "pdf"
    ? `data:application/pdf;base64,${buffer.subarray(0, limit).toString("base64")}`
    : kind === "image"
      ? `data:${mimeType};base64,${buffer.toString("base64")}`
      : buffer.subarray(0, limit).toString("utf8");
  return {
    id: record.id,
    path: record.path,
    name: basename(record.path),
    kind,
    content,
    truncated,
    updatedAt: Date.now(),
    mtimeMs: stats.mtimeMs,
    ...(compressed ? { editable: false, readOnlyReason: "压缩日志只能查看；原始归档保留为 gzip 文件。" } : editableState(kind, buffer, truncated)),
  };
}

function closePreviewRecord(id: string): void {
  const record = previews.get(id);
  if (!record) return;
  record.video?.source.abort();
  record.watcher?.close();
  record.releaseOwner?.();
  record.releaseOwner = undefined;
  previews.delete(id);
}

async function updatePreview(record: PreviewRecord): Promise<void> {
  try {
    const next = await readPreview(record);
    if (previews.get(record.id) !== record || next === record.document) return;
    record.document = next;
    if (!record.owner.alive()) {
      closePreviewRecord(record.id);
      return;
    }
    record.owner.send(record.document);
  } catch {
    // The file may be in the middle of an atomic replace; the next watch event retries it.
  }
}

async function createPreviewRecord(owner: PreviewOwner, input: OpenFilePreviewInput, target: SafePreviewPath): Promise<FilePreviewDocument> {
  const id = randomUUID();
  const record: PreviewRecord = {
    id,
    path: target.path,
    forceText: Boolean(input.forceText),
    owner,
  };
  previews.set(id, record);
  try {
    record.document = await readPreview(record);
    if (!owner.alive() || previews.get(id) !== record) throw new Error("预览已关闭。");
    record.watcher = watch(dirname(record.path), { persistent: false }, (_event, filename) => {
      if (!filename || filename.toString() === basename(record.path)) void updatePreview(record);
    });
    record.releaseOwner = owner.onGone(() => closePreviewRecord(id));
    return record.document;
  } catch (error) {
    closePreviewRecord(id);
    throw error;
  }
}

export async function openFilePreview(
  owner: PreviewOwner,
  input: OpenFilePreviewInput,
  resolvePath: PreviewPathResolver,
): Promise<OpenFilePreviewResult> {
  const target = await resolvePath(input);
  if (previewKind(target.path, Boolean(input.forceText))) {
    return { opened: true, document: await createPreviewRecord(owner, input, target) };
  }
  return { opened: false, actions: ["reveal", "force-text", "trash"] };
}

export function closeFilePreview(ownerId: PreviewOwner["id"], id: string): void {
  const record = previews.get(id);
  if (!record || record.owner.id !== ownerId) return;
  closePreviewRecord(id);
}

export function closeOwnerFilePreviews(ownerId: PreviewOwner["id"]): void {
  for (const record of previews.values()) {
    if (record.owner.id === ownerId) closePreviewRecord(record.id);
  }
}

/** Resolve only active preview capabilities. A URL never supplies a filesystem path. */
export async function previewVideoRequest(
  channel: "desktop" | "remote", url: string, method: string, range?: string, signal?: AbortSignal,
): Promise<VideoReply> {
  const prefix = channel === "desktop" ? DESKTOP_VIDEO_PREFIX : REMOTE_VIDEO_PREFIX;
  if (!url.startsWith(prefix)) return missingVideo();
  const record = previews.get(url.slice(prefix.length, url.indexOf("/", prefix.length)));
  if (!record?.video || record.document?.kind !== "video" || record.document.content !== url
    || (typeof record.owner.id === "string") !== (channel === "remote") || !record.owner.alive()) return missingVideo();
  return streamVideo(record.path, record.video, method, range, signal);
}

export function closeAllFilePreviews(): void {
  for (const id of [...previews.keys()]) closePreviewRecord(id);
}
