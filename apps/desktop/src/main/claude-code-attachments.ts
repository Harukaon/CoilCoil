import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, realpath, stat, writeFile } from "node:fs/promises";
import { basename, extname, isAbsolute, join } from "node:path";
import { tmpdir } from "node:os";
import { MAX_CLAUDE_CODE_ATTACHMENT_BATCH_BYTES, MAX_CLAUDE_CODE_ATTACHMENT_BYTES, type ClaudeCodeAttachmentInput } from "../shared/claude-code";

export interface PreparedClaudeAttachment { name: string; size: number; path?: string; data?: Buffer }
/** A random, user-private system temporary directory, never a shared fixed path. */
export async function createClaudeAttachmentDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "coilcoil-claude-attachments-"));
  await chmod(directory, 0o700);
  return realpath(directory);
}
const controls = /[\x00-\x1f\x7f]/;
const shortenName = (name: string, maxBytes: number): string => {
  let result = "", bytes = 0;
  for (const char of name) { const size = Buffer.byteLength(char); if (bytes + size > maxBytes) break; result += char; bytes += size; }
  return result;
};
const nameFor = (name: string): string => {
  // UUID + filename + .part must fit Unix's 255-byte filename limit.
  const safe = Buffer.from(basename(name).replace(/[\x00-\x1f\x7f/\\]/g, "_")).toString("utf8");
  const extension = extname(safe), suffix = Buffer.byteLength(extension) <= 24 ? extension : "";
  return `${shortenName(suffix ? safe.slice(0, -suffix.length) : safe, 180 - Buffer.byteLength(suffix))}${suffix}` || "attachment";
};

export async function validateClaudeAttachments(inputs: readonly ClaudeCodeAttachmentInput[], allowPaths: boolean): Promise<PreparedClaudeAttachment[]> {
  if (!Array.isArray(inputs) || !inputs.length || inputs.length > 10) throw new Error("一次可添加 1–10 个文件。");
  const prepared: PreparedClaudeAttachment[] = [];
  let total = 0;
  for (const input of inputs) {
    let value: PreparedClaudeAttachment;
    if (!input || typeof input !== "object") throw new Error("附件数据无效。");
    if (input.kind === "path") {
      if (!allowPaths) throw new Error("浏览器只能添加本设备选中的文件，不能读取桌面主机路径。");
      if (typeof input.path !== "string" || !isAbsolute(input.path) || controls.test(input.path)) throw new Error("附件路径无效。");
      const path = await realpath(input.path), info = await stat(path);
      if (!info.isFile()) throw new Error("请拖入文件；暂不支持上传文件夹。");
      value = { name: nameFor(path), size: info.size, path };
    } else if (input.kind === "data") {
      if (typeof input.name !== "string" || controls.test(input.name) || typeof input.dataBase64 !== "string" || input.dataBase64.length > Math.ceil(MAX_CLAUDE_CODE_ATTACHMENT_BYTES / 3) * 4
        || input.dataBase64.length % 4 !== 0 || /[^A-Za-z0-9+/=]/.test(input.dataBase64)) throw new Error("附件内容无效或超过 20 MiB。");
      const data = Buffer.from(input.dataBase64, "base64");
      if (data.toString("base64") !== input.dataBase64) throw new Error("附件内容编码无效。");
      value = { name: nameFor(input.name), size: data.length, data };
    } else throw new Error("不支持的附件类型。");
    if (!Number.isSafeInteger(value.size) || value.size < 0 || value.size > MAX_CLAUDE_CODE_ATTACHMENT_BYTES) throw new Error(`文件「${value.name}」超过 20 MiB。`);
    total += value.size;
    if (total > MAX_CLAUDE_CODE_ATTACHMENT_BATCH_BYTES) throw new Error("一次添加的文件总量不能超过 50 MiB。");
    prepared.push(value);
  }
  return prepared;
}

export async function saveClaudeAttachment(directory: string, attachment: PreparedClaudeAttachment): Promise<string> {
  if (attachment.path) return attachment.path;
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const info = await lstat(directory);
  if (info.isSymbolicLink() || !info.isDirectory() || (process.platform !== "win32"
    && (info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0))) throw new Error("附件临时目录的权限或归属无效。");
  const path = join(directory, `${randomUUID()}-${attachment.name}`);
  await writeFile(path, attachment.data ?? Buffer.alloc(0), { mode: 0o600, flag: "wx" });
  return path;
}

export async function* claudeAttachmentChunks(attachment: PreparedClaudeAttachment): AsyncGenerator<Buffer> {
  if (attachment.path) {
    for await (const chunk of createReadStream(attachment.path, { highWaterMark: 48 * 1024 })) yield chunk as Buffer;
  } else {
    const data = attachment.data ?? Buffer.alloc(0);
    for (let offset = 0; offset < data.length; offset += 48 * 1024) yield data.subarray(offset, offset + 48 * 1024);
  }
}
