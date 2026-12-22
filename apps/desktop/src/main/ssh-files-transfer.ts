import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { chmod, mkdir, open, readdir, realpath, rename, rm, stat, type FileHandle } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, posix, resolve, sep } from "node:path";
import type { Writable } from "node:stream";
import type { WebContents } from "electron";
import { SSH_FILES_CHANNELS, type SshFileTransfer, type SshTransferStatus, type SshUploadInput, type SshUploadResult } from "../shared/ssh-files";
import type { SshFileService } from "./ssh-files-service";
import { ChannelClosedError, helperError, spawnSshFilesHelper, sshFailure, StreamReader, withTimeout, writeAll, type HelperFrame, type SshFilesProcess } from "./ssh-files-stream";

const HANDSHAKE_MS = 35_000;
const PROGRESS_MS = 150;
const CHUNK = 1024 * 1024;
const ZEROS = Buffer.alloc(CHUNK);
/** Finder metadata that a folder upload should not spread onto servers. */
const IGNORED_NAMES = new Set([".DS_Store"]);
/** The remote helper may lag the sender by a few MB of buffered files, so the last folders written to are swept. */
const CLEANUP_DIRS = 256;
const CLEANUP_MS = 10_000;

class CancelledError extends Error {}

interface UploadItem { kind: "dir" | "file"; local: string; remote: string; size: number; executable: boolean }
interface UploadPlan { entries: UploadItem[]; names: string[]; total: number; files: number; skipped: string[] }
type TransferInit = Pick<SshFileTransfer, "direction" | "hostAlias" | "name" | "remotePath" | "localPath" | "total" | "files">;

const validName = (name: string): boolean => Boolean(name) && name !== "." && name !== ".." && !name.includes("/") && !name.includes("\0");
const count = (value: unknown): number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
const message = (error: unknown): string => error instanceof Error ? error.message : String(error);

class Transfer {
  readonly state: SshFileTransfer;
  helper?: SshFilesProcess;
  cancelled = false;
  private lastPublished = 0;
  private timer?: ReturnType<typeof setTimeout>;

  constructor(private readonly sender: WebContents, init: TransferInit) {
    this.state = { ...init, id: randomUUID(), revision: 0, status: "connecting", transferred: 0, startedAt: Date.now(), skipped: [], skippedCount: 0 };
  }

  snapshot(): SshFileTransfer { return { ...this.state, skipped: [...this.state.skipped] }; }

  update(patch: Partial<SshFileTransfer>): void {
    Object.assign(this.state, patch);
    this.publish();
  }

  progress(bytes: number): void {
    this.state.transferred += bytes;
    if (Date.now() - this.lastPublished >= PROGRESS_MS) this.publish();
    else this.timer ??= setTimeout(() => this.publish(), PROGRESS_MS);
  }

  skip(path: string): void {
    this.state.skippedCount += 1;
    if (this.state.skipped.length < 200) this.state.skipped.push(path);
  }

  finish(status: SshTransferStatus, error?: string): void {
    this.update({ status, finishedAt: Date.now(), ...(error ? { error } : {}) });
  }

  private publish(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.lastPublished = Date.now();
    this.state.revision += 1;
    if (!this.sender.isDestroyed()) this.sender.send(SSH_FILES_CHANNELS.transfer, this.snapshot());
  }
}

function remotePathOf(value: unknown): string {
  if (typeof value !== "string" || !posix.isAbsolute(value) || value.includes("\0") || value.length > 32_768) throw new Error("无效的远程路径。");
  return posix.normalize(value);
}

async function planUpload(paths: unknown): Promise<UploadPlan> {
  if (!Array.isArray(paths) || !paths.length) throw new Error("没有选择要上传的文件。");
  const plan: UploadPlan = { entries: [], names: [], total: 0, files: 0, skipped: [] };
  const visit = async (local: string, remote: string, ancestors: ReadonlySet<string>): Promise<void> => {
    let info;
    try { info = await stat(local); } catch { plan.skipped.push(remote); return; }
    if (info.isFile()) {
      plan.entries.push({ kind: "file", local, remote, size: info.size, executable: process.platform !== "win32" && (info.mode & 0o111) !== 0 });
      plan.total += info.size;
      plan.files += 1;
      return;
    }
    if (!info.isDirectory()) { plan.skipped.push(remote); return; }
    let real: string, children: string[];
    try { real = await realpath(local); children = (await readdir(local)).sort(); } catch { plan.skipped.push(remote); return; }
    // A symlink back to an ancestor would otherwise recurse forever.
    if (ancestors.has(real)) { plan.skipped.push(remote); return; }
    plan.entries.push({ kind: "dir", local, remote, size: 0, executable: false });
    const next = new Set(ancestors).add(real);
    for (const child of children) {
      if (IGNORED_NAMES.has(child)) continue;
      if (!validName(child)) { plan.skipped.push(`${remote}/${child}`); continue; }
      await visit(join(local, child), `${remote}/${child}`, next);
    }
  };
  for (const value of paths) {
    if (typeof value !== "string" || !isAbsolute(value) || value.includes("\0")) throw new Error("无效的本地路径。");
    const name = basename(value);
    if (!validName(name)) throw new Error(`无法上传「${value}」。`);
    if (plan.names.includes(name)) throw new Error(`选中的项目里有两个都叫「${name}」，请分开上传。`);
    try { await stat(value); } catch { throw new Error(`无法读取本地文件：${value}`); }
    plan.names.push(name);
    await visit(value, name, new Set());
  }
  return plan;
}

/** `touched` collects, newest last, the remote folders that may hold a temp file if the upload stops. */
async function sendUpload(transfer: Transfer, stdin: Writable, plan: UploadPlan, remoteDir: string, touched: Set<string>): Promise<void> {
  const line = (value: Record<string, unknown>): Promise<void> => writeAll(stdin, `${JSON.stringify(value)}\n`);
  for (const item of plan.entries) {
    if (transfer.cancelled) throw new CancelledError();
    if (item.kind === "dir") { await line({ type: "dir", path: item.remote }); continue; }
    const folder = posix.dirname(posix.join(remoteDir, item.remote));
    touched.delete(folder);
    touched.add(folder);
    if (touched.size > CLEANUP_DIRS) touched.delete(touched.values().next().value!);
    await line({ type: "file", path: item.remote, size: item.size, executable: item.executable });
    let sent = 0;
    let complete = true;
    const source = createReadStream(item.local, { highWaterMark: CHUNK });
    try {
      for await (const chunk of source as AsyncIterable<Buffer>) {
        const part = chunk.length > item.size - sent ? chunk.subarray(0, item.size - sent) : chunk;
        if (part.length) {
          await writeAll(stdin, part);
          sent += part.length;
          transfer.progress(part.length);
        }
        if (sent >= item.size) break;
      }
    } catch (error) {
      if (error instanceof ChannelClosedError) throw error;
      complete = false;
    } finally {
      source.destroy();
    }
    // The header promised `size` bytes. A file that shrank or failed to read is
    // padded so the stream stays in step, and the remote side throws it away.
    if (sent < item.size) complete = false;
    while (sent < item.size) {
      const size = Math.min(CHUNK, item.size - sent);
      await writeAll(stdin, ZEROS.subarray(0, size));
      sent += size;
      transfer.progress(size);
    }
    await line({ type: "filedone", ok: complete });
    if (!complete) transfer.skip(item.remote);
  }
  await line({ type: "end" });
  stdin.end();
}

/** Resolves a remote relative path under the download folder; undefined when this OS cannot store the name. */
function localTarget(root: string, value: unknown): string | undefined {
  if (typeof value !== "string" || !value || value.includes("\0")) throw new Error("远程下载数据流无效。");
  const parts = value.split("/");
  if (parts.some((part) => !part || part === "." || part === "..")) throw new Error("远程下载数据流无效。");
  if (process.platform === "win32" && parts.some((part) => /[\\:*?"<>|]/.test(part) || /[. ]$/.test(part))) return undefined;
  const base = resolve(root);
  const target = resolve(base, ...parts);
  if (!target.startsWith(base + sep)) throw new Error("远程下载数据流无效。");
  return target;
}

async function writeFully(handle: FileHandle, chunk: Buffer): Promise<void> {
  let offset = 0;
  while (offset < chunk.length) {
    const { bytesWritten } = await handle.write(chunk, offset, chunk.length - offset);
    if (bytesWritten <= 0) throw new Error("写入本地文件失败。");
    offset += bytesWritten;
  }
}

async function handshake(transfer: Transfer, helper: SshFilesProcess, reader: StreamReader): Promise<void> {
  const hello = await withTimeout(reader.frame(true), HANDSHAKE_MS, "SSH 连接超时。", () => helper.child.kill("SIGTERM"));
  if (!hello) {
    await helper.exited;
    if (transfer.cancelled) throw new CancelledError();
    throw sshFailure(helper.stderr(), "SSH 连接失败。");
  }
  if (hello.type === "error") throw helperError(hello);
  if (hello.type !== "ready") throw new Error("远程文件服务握手无效。");
}

export class SshTransferManager {
  private readonly active = new Map<string, Transfer>();

  constructor(private readonly service: SshFileService) {}

  async upload(sender: WebContents, input: SshUploadInput): Promise<SshUploadResult> {
    const remoteDir = remotePathOf(input.remoteDir);
    const plan = await planUpload(input.localPaths);
    if (input.overwrite !== true) {
      const names = await this.service.existing(input.hostAlias, remoteDir, plan.names);
      if (names.length) return { status: "conflict", names };
    }
    const transfer = new Transfer(sender, {
      direction: "upload", hostAlias: input.hostAlias, remotePath: remoteDir, total: plan.total, files: plan.files,
      name: plan.names.length === 1 ? plan.names[0]! : `${plan.names[0]} 等 ${plan.names.length} 项`,
    });
    for (const path of plan.skipped) transfer.skip(path);
    this.start(transfer, () => this.runUpload(transfer, plan, remoteDir, input.overwrite === true));
    return { status: "started", transfer: transfer.snapshot() };
  }

  download(sender: WebContents, hostAlias: string, remotePath: string, destination: string): SshFileTransfer {
    const source = remotePathOf(remotePath);
    const transfer = new Transfer(sender, {
      direction: "download", hostAlias, remotePath: source, localPath: destination, total: 0, files: 0,
      name: posix.basename(source) || source,
    });
    this.start(transfer, () => this.runDownload(transfer, destination));
    return transfer.snapshot();
  }

  cancel(id: string): void {
    const transfer = this.active.get(id);
    if (!transfer) return;
    transfer.cancelled = true;
    transfer.helper?.child.stdin.destroy();
    transfer.helper?.child.kill("SIGTERM");
  }

  dispose(): void {
    for (const id of [...this.active.keys()]) this.cancel(id);
  }

  private start(transfer: Transfer, run: () => Promise<void>): void {
    this.active.set(transfer.state.id, transfer);
    void run().then(
      () => transfer.finish("done"),
      (error: unknown) => transfer.cancelled ? transfer.finish("cancelled") : transfer.finish("error", message(error)),
    ).finally(() => {
      this.active.delete(transfer.state.id);
      const child = transfer.helper?.child;
      if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    });
  }

  private async runUpload(transfer: Transfer, plan: UploadPlan, remoteDir: string, overwrite: boolean): Promise<void> {
    const token = randomUUID().replaceAll("-", "").slice(0, 16);
    const touched = new Set<string>();
    try {
      await this.streamUpload(transfer, plan, remoteDir, overwrite, token, touched);
    } catch (error) {
      // The remote helper deletes its temp file when it sees the stream end, but a
      // server that kills it on disconnect leaves the file behind; sweep it before
      // the transfer reports back, so the refreshed folder is clean.
      if (touched.size) {
        await withTimeout(this.service.cleanup(transfer.state.hostAlias, token, [...touched].reverse()), CLEANUP_MS, "清理超时。", () => undefined)
          .catch(() => undefined);
      }
      throw error;
    }
  }

  private async streamUpload(transfer: Transfer, plan: UploadPlan, remoteDir: string, overwrite: boolean, token: string, touched: Set<string>): Promise<void> {
    const helper = spawnSshFilesHelper(transfer.state.hostAlias, { mode: "upload", path: remoteDir, overwrite, token });
    transfer.helper = helper;
    const reader = new StreamReader(helper.child.stdout);
    await handshake(transfer, helper, reader);
    transfer.update({ status: "running" });
    const outcome = (async (): Promise<HelperFrame | undefined> => {
      for (;;) {
        const frame = await reader.frame();
        if (!frame || frame.type === "done" || frame.type === "error") return frame;
      }
    })().catch(() => undefined);
    let sendError: unknown;
    try { await sendUpload(transfer, helper.child.stdin, plan, remoteDir, touched); } catch (error) { sendError = error; }
    // A closed pipe usually means the helper stopped with a reason; give its last frame a moment to arrive.
    const frame = sendError
      ? await Promise.race([outcome, new Promise<undefined>((done) => { setTimeout(() => done(undefined), 5_000).unref?.(); })])
      : await outcome;
    if (sendError) helper.child.kill("SIGTERM");
    await helper.exited;
    if (transfer.cancelled) throw new CancelledError();
    if (frame?.type === "error") throw helperError(frame);
    if (sendError) throw sendError;
    if (frame?.type !== "done") throw sshFailure(helper.stderr(), "上传未完成：SSH 连接已断开。");
    transfer.state.transferred = transfer.state.total;
  }

  private async runDownload(transfer: Transfer, destination: string): Promise<void> {
    const helper = spawnSshFilesHelper(transfer.state.hostAlias, { mode: "download", path: transfer.state.remotePath });
    transfer.helper = helper;
    const reader = new StreamReader(helper.child.stdout);
    await handshake(transfer, helper, reader);
    transfer.update({ status: "preparing" });
    let kind: "file" | "directory" | undefined;
    let temp: string | undefined;
    let handle: FileHandle | undefined;
    try {
      for (;;) {
        const frame = await reader.frame();
        if (!frame) {
          await helper.exited;
          if (transfer.cancelled) throw new CancelledError();
          throw sshFailure(helper.stderr(), "下载未完成：SSH 连接已断开。");
        }
        if (frame.type === "error") throw helperError(frame);
        if (frame.type === "begin") {
          kind = frame.kind === "directory" ? "directory" : "file";
          transfer.update({ status: "running", total: count(frame.total), files: count(frame.files) });
          if (kind === "directory") await mkdir(destination, { recursive: true });
          continue;
        }
        if (!kind) throw new Error("远程下载数据流无效。");
        if (frame.type === "end") {
          const skipped = Array.isArray(frame.skipped) ? frame.skipped.filter((item): item is string => typeof item === "string") : [];
          for (const item of skipped) transfer.skip(item);
          // The helper only lists the first 200 names; keep the real count.
          transfer.state.skippedCount += Math.max(0, count(frame.skippedCount) - skipped.length);
          break;
        }
        if (frame.type === "dir") {
          const target = localTarget(destination, frame.path);
          if (target) await mkdir(target, { recursive: true });
          else transfer.skip(String(frame.path));
          continue;
        }
        if (frame.type !== "file" || !Number.isSafeInteger(frame.size) || (frame.size as number) < 0) throw new Error("远程下载数据流无效。");
        const size = frame.size as number;
        const label = kind === "file" ? transfer.state.name : String(frame.path);
        const target = kind === "file" ? destination : localTarget(destination, frame.path);
        if (!target) {
          // This OS cannot hold the name: drain the bytes so the stream stays in step.
          await reader.exact(size, async (chunk) => { transfer.progress(chunk.length); });
          if ((await reader.frame())?.type !== "filedone") throw new Error("远程下载数据流无效。");
          transfer.skip(label);
          continue;
        }
        await mkdir(dirname(target), { recursive: true });
        temp = join(dirname(target), `.${randomUUID().slice(0, 8)}.coilcoil-download`);
        handle = await open(temp, "w");
        const file = handle;
        await reader.exact(size, async (chunk) => {
          await writeFully(file, chunk);
          transfer.progress(chunk.length);
        });
        await handle.close();
        handle = undefined;
        const trailer = await reader.frame();
        if (trailer?.type !== "filedone") throw new Error("远程下载数据流无效。");
        if (trailer.ok === true) {
          if (frame.executable === true && process.platform !== "win32") await chmod(temp, 0o755).catch(() => undefined);
          // Replaces an existing file only now, once the new copy is complete.
          await rename(temp, target);
        } else {
          await rm(temp, { force: true });
          transfer.skip(label);
        }
        temp = undefined;
      }
      await helper.exited;
    } finally {
      await handle?.close().catch(() => undefined);
      if (temp) await rm(temp, { force: true }).catch(() => undefined);
    }
  }
}
