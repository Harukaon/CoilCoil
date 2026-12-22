import { constants, type ReadStream, type Stats } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { Readable } from "node:stream";

export const VIDEO_SCHEME = "coilcoil-preview";
export const DESKTOP_VIDEO_PREFIX = `${VIDEO_SCHEME}://video/`;
export const REMOTE_VIDEO_PREFIX = "/__remote/video/";

export interface PreviewVideo {
  stats: Stats;
  source: AbortController;
}

export interface VideoReply {
  status: number;
  headers: Record<string, string>;
  body?: ReadStream;
}

const headers = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
};

function sameFile(left: Stats, right: Stats): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.size === right.size && left.mtimeMs === right.mtimeMs;
}

/** The resolver handed us the canonical file. A watcher must not follow a replacement symlink. */
export async function inspectVideo(path: string, previous?: PreviewVideo): Promise<PreviewVideo> {
  const stats = await lstat(path);
  if (!stats.isFile() || await realpath(path) !== path) throw new Error("视频文件已被移动或替换，请重新打开。");
  if (previous && sameFile(previous.stats, stats)) return previous;
  return { stats, source: new AbortController() };
}

function byteRange(range: string | undefined, size: number) {
  if (range === undefined) return { start: 0, end: size - 1 };
  const match = /^bytes=(\d*)-(\d*)$/i.exec(range.trim());
  if (!match || !size || (!match[1] && !match[2])) return;
  const first = Number(match[1]);
  const last = Number(match[2]);
  if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last)) return;
  const start = match[1] ? first : Math.max(0, size - last);
  const end = match[1] && match[2] ? Math.min(last, size - 1) : size - 1;
  if (start > end) return;
  return { start, end };
}

export function missingVideo(): VideoReply {
  return { status: 404, headers };
}

/** Each request owns one descriptor, closed on EOF, seek, cancellation or preview disposal. */
export async function streamVideo(
  path: string, video: PreviewVideo, method: string, range?: string, signal?: AbortSignal,
): Promise<VideoReply> {
  if (method !== "GET" && method !== "HEAD") return { status: 405, headers: { ...headers, Allow: "GET, HEAD" } };
  const { size } = video.stats;
  const segment = byteRange(range, size);
  const common = { ...headers, "Accept-Ranges": "bytes", "Content-Type": "video/mp4" };
  if (!segment) return { status: 416, headers: { ...common, "Content-Range": `bytes */${size}` } };
  const { start, end } = segment;
  const reply: VideoReply = {
    status: range ? 206 : 200,
    headers: { ...common, "Content-Length": String(end - start + 1) },
  };
  if (range) reply.headers["Content-Range"] = `bytes ${start}-${end}/${size}`;
  const lifetime = signal ? AbortSignal.any([signal, video.source.signal]) : video.source.signal;
  if (lifetime.aborted) return missingVideo();
  // Pin and check the opened object, not a path that can be swapped between stat and read.
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => undefined);
  if (!file) return missingVideo();
  try {
    const stats = await file.stat();
    if (!stats.isFile() || !sameFile(video.stats, stats) || lifetime.aborted) return missingVideo();
    if (method !== "HEAD" && size) {
      reply.body = file.createReadStream({ start, end, signal: lifetime, autoClose: true });
    }
    return reply;
  } catch {
    return missingVideo();
  } finally {
    if (!reply.body) await file.close();
  }
}

export function videoResponse({ status, headers, body }: VideoReply): Response {
  // The default web stream strategy counts chunks, not bytes. Keep at most
  // one file chunk queued even for a multi-gigabyte, open-ended byte range.
  const stream = body ? Readable.toWeb(body, { strategy: { highWaterMark: 1 } }) : null;
  // Node and the DOM declare slightly different TypeScript stream interfaces.
  return new Response(stream as ReadableStream<Uint8Array> | null, { status, headers });
}
