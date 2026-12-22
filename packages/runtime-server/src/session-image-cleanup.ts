import { randomUUID } from "node:crypto";
import { createReadStream, createWriteStream, renameSync, statSync, utimesSync } from "node:fs";
import { readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { once } from "node:events";
import { finished } from "node:stream/promises";
import { isDeepStrictEqual } from "node:util";
import { shrinkSessionImage } from "@coilcoil/runtime-core";
import type { SessionStorageStatus } from "@coilcoil/runtime-protocol";

export const SESSION_IMAGE_MIN_AGE_DAYS = 30;
/** 与 COILCOIL_IMAGE_RESIZE 的 500KB 上限一致：没超过的图不用再解码。 */
const LARGE_IMAGE_CHARS = 500 * 1024;
const NEWLINE = 0x0a;

interface ImageBlock { type: "image"; data: string; mimeType: string }
export type ShrinkImage = (image: { data: string; mimeType: string }) => Promise<{ data: string; mimeType: string } | undefined>;

function isLargeImage(block: unknown): block is ImageBlock {
  const image = block as Partial<ImageBlock> | null;
  return typeof image === "object" && image !== null && image.type === "image"
    && typeof image.data === "string" && typeof image.mimeType === "string"
    && image.data.length > LARGE_IMAGE_CHARS;
}

/** 只看消息正文里的图。工具 details 里存的是生成的成品图，不能压。 */
function messageImages(entry: unknown): ImageBlock[] {
  const content = (entry as { message?: { content?: unknown } } | null)?.message?.content;
  return Array.isArray(content) ? content.filter(isLargeImage) : [];
}

async function rewriteLine(line: Buffer, shrink: ShrinkImage): Promise<{ line: Buffer; images: number }> {
  if (line.length <= LARGE_IMAGE_CHARS || !line.includes('"image"')) return { line, images: 0 };
  let entry: unknown;
  let original: unknown;
  try {
    const text = line.toString("utf8");
    entry = JSON.parse(text);
    original = JSON.parse(text);
  } catch {
    return { line, images: 0 };
  }
  const blocks = messageImages(entry);
  const before = messageImages(original);
  let images = 0;
  for (const [index, block] of blocks.entries()) {
    const smaller = await shrink({ data: block.data, mimeType: block.mimeType });
    const source = before[index]!;
    if (!smaller || smaller.data.length >= block.data.length) continue;
    block.data = smaller.data;
    block.mimeType = smaller.mimeType;
    // 对照副本换成同一张图后必须完全相等，保证除了图片什么都没变。
    source.data = smaller.data;
    source.mimeType = smaller.mimeType;
    images += 1;
  }
  if (images === 0) return { line, images };
  const next = JSON.stringify(entry);
  if (!isDeepStrictEqual(JSON.parse(next), original)) return { line, images: 0 };
  return { line: Buffer.from(next, "utf8"), images };
}

/** 按 0x0A 切行。readline 还会在 U+2028 处断行，而 JSON 字符串里允许出现它。 */
async function* fileLines(path: string): AsyncGenerator<{ line: Buffer; terminated: boolean }> {
  let pending: Buffer[] = [];
  for await (const chunk of createReadStream(path, { highWaterMark: 1024 * 1024 }) as AsyncIterable<Buffer>) {
    let start = 0;
    for (let end = chunk.indexOf(NEWLINE); end >= 0; end = chunk.indexOf(NEWLINE, start)) {
      pending.push(chunk.subarray(start, end));
      yield { line: Buffer.concat(pending), terminated: true };
      pending = [];
      start = end + 1;
    }
    if (start < chunk.length) pending.push(chunk.subarray(start));
  }
  if (pending.length > 0) yield { line: Buffer.concat(pending), terminated: false };
}

/**
 * 压缩一个会话文件里的大图。没改到的行逐字节原样写回；写到旁边的临时文件，
 * 核对大小后再原子替换。期间原文件有任何变化（比如会话被重新打开）就放弃。
 */
export async function shrinkSessionFile(
  path: string,
  shrink: ShrinkImage,
  canReplace: () => boolean = () => true,
): Promise<{ images: number; savedBytes: number }> {
  const before = await stat(path);
  const temporary = `${path}.${randomUUID()}.tmp`;
  const output = createWriteStream(temporary, { mode: before.mode, flags: "wx" });
  let images = 0;
  let expected = 0;
  try {
    const failed = new Promise<never>((_resolve, reject) => output.once("error", reject));
    failed.catch(() => undefined);
    for await (const { line, terminated } of fileLines(path)) {
      const next = await rewriteLine(line, shrink);
      images += next.images;
      const bytes = terminated ? Buffer.concat([next.line, Buffer.from([NEWLINE])]) : next.line;
      expected += bytes.length;
      if (!output.write(bytes)) await Promise.race([once(output, "drain"), failed]);
    }
    output.end();
    await finished(output);
    if (images === 0) return { images: 0, savedBytes: 0 };
    // 从这里到替换完成都是同步的，运行时不可能在中间追加内容。
    const current = statSync(path);
    if (!canReplace() || current.size !== before.size || current.mtimeMs !== before.mtimeMs || current.ino !== before.ino) {
      return { images: 0, savedBytes: 0 };
    }
    if (statSync(temporary).size !== expected) throw new Error("压缩后的会话文件大小不符，已保留原文件。");
    // 保留修改时间：会话排序和「30 天前」的判断都靠它。
    utimesSync(temporary, before.atime, before.mtime);
    renameSync(temporary, path);
    return { images, savedBytes: before.size - expected };
  } finally {
    output.destroy();
    await rm(temporary, { force: true });
  }
}

export class SessionImageCleanup {
  private running = false;
  private progress: Omit<SessionStorageStatus, "sessionBytes" | "running"> = {
    processedFiles: 0, totalFiles: 0, images: 0, savedBytes: 0, failedFiles: 0,
  };

  constructor(
    private readonly directory: string,
    private readonly isOpen: (path: string) => boolean,
    private readonly onError: (path: string, error: unknown) => void,
    private readonly shrink: ShrinkImage = shrinkSessionImage,
  ) {}

  private async files(): Promise<Array<{ path: string; size: number; mtimeMs: number }>> {
    const names = await readdir(this.directory).catch(() => [] as string[]);
    const found = await Promise.all(names.filter((name) => name.endsWith(".jsonl")).map(async (name) => {
      const path = join(this.directory, name);
      const info = await stat(path).catch(() => undefined);
      return info?.isFile() ? { path, size: info.size, mtimeMs: info.mtimeMs } : undefined;
    }));
    return found.filter((file) => file !== undefined);
  }

  async status(): Promise<SessionStorageStatus> {
    const files = await this.files();
    return { sessionBytes: files.reduce((total, file) => total + file.size, 0), running: this.running, ...this.progress };
  }

  /** 立即返回；进度由 status() 查询。 */
  async start(): Promise<SessionStorageStatus> {
    if (!this.running) {
      this.running = true;
      this.progress = { processedFiles: 0, totalFiles: 0, images: 0, savedBytes: 0, failedFiles: 0 };
      void this.run()
        .catch((error: unknown) => this.onError(this.directory, error))
        .finally(() => { this.running = false; });
    }
    return this.status();
  }

  private async run(): Promise<void> {
    const cutoff = Date.now() - SESSION_IMAGE_MIN_AGE_DAYS * 86_400_000;
    const files = (await this.files()).filter((file) => file.mtimeMs < cutoff && file.size > LARGE_IMAGE_CHARS);
    this.progress.totalFiles = files.length;
    for (const { path } of files) {
      try {
        if (!this.isOpen(path)) {
          const result = await shrinkSessionFile(path, this.shrink, () => !this.isOpen(path));
          this.progress.images += result.images;
          this.progress.savedBytes += result.savedBytes;
        }
      } catch (error) {
        this.progress.failedFiles += 1;
        this.onError(path, error);
      }
      this.progress.processedFiles += 1;
    }
  }
}
