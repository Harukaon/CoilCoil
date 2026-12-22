import type { Dirent, Stats } from "node:fs";
import { join } from "node:path";

interface DirectoryReader {
  readdir(path: string, options: { withFileTypes: true }): Promise<Dirent[]>;
  stat(path: string): Promise<Stats>;
}

/** 目录里所有文件的总字节数。目录不存在、文件中途被删都按 0 算；不跟随符号链接。 */
export async function directoryBytes(path: string, fs: DirectoryReader): Promise<number> {
  const entries = await fs.readdir(path, { withFileTypes: true }).catch(() => [] as Dirent[]);
  let total = 0;
  for (const entry of entries) {
    const child = join(path, entry.name);
    if (entry.isDirectory()) total += await directoryBytes(child, fs);
    else if (entry.isFile()) total += (await fs.stat(child).catch(() => undefined))?.size ?? 0;
  }
  return total;
}
