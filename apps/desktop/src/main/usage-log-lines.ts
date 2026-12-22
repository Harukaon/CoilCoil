import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";

const MAX_LINE = 8 * 1024 * 1024;

/** Stream records with a hard line bound, even for a corrupt transcript without a newline. */
export async function consumeLines(path: string, start: number, end: number | undefined, pending: Buffer, dropping: boolean,
  onLine: (line: Buffer) => void, onLong: () => void, signal?: AbortSignal, file?: FileHandle): Promise<{ pending: Buffer; dropping: boolean }> {
  if (end !== undefined && end < start) return { pending, dropping };
  // A single JSON line may span dozens of chunks. Join its parts only once.
  let parts: Buffer[] = pending.length ? [pending] : [];
  let length = pending.length;
  const stream = createReadStream(path, {
    start, ...(end !== undefined ? { end } : {}), highWaterMark: 128 * 1024,
    ...(file ? { fd: file, autoClose: false } : {}),
  });
  for await (const chunk of stream as AsyncIterable<Buffer>) {
    if (signal?.aborted) break;
    let offset = 0;
    while (offset < chunk.length) {
      const newline = chunk.indexOf(10, offset), stop = newline < 0 ? chunk.length : newline;
      if (!dropping) {
        const segment = chunk.subarray(offset, stop);
        if (length + segment.length > MAX_LINE) { parts = []; length = 0; dropping = true; onLong(); }
        else if (segment.length) { parts.push(segment); length += segment.length; }
      }
      if (newline < 0) break;
      if (!dropping) onLine(parts.length === 1 ? parts[0]! : Buffer.concat(parts, length));
      parts = []; length = 0; dropping = false; offset = newline + 1;
    }
  }
  return { pending: Buffer.concat(parts, length), dropping };
}

export async function fingerprint(source: string | FileHandle, position: number, length: number): Promise<string> {
  if (!length) return "";
  const file = typeof source === "string" ? await open(source, "r") : source;
  try {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await file.read(buffer, 0, length, position);
    return createHash("sha256").update(buffer.subarray(0, bytesRead)).digest("hex");
  } finally {
    if (typeof source === "string") await file.close();
  }
}
