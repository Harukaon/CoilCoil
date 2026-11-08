import { constants } from "node:fs";
import { open, readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, parse, resolve, sep } from "node:path";

export interface SshConfigHost { alias: string }

export interface SshConfigOptions {
  homeDir?: string;
  systemConfigPath?: string;
}

const MAX_FILES = 256;
const MAX_DEPTH = 16;
const MAX_FILE_BYTES = 256 * 1024;
const MAX_TOTAL_BYTES = 2 * 1024 * 1024;
const MAX_HOSTS = 1_024;
const MAX_DIRECTORY_ENTRIES = 16_384;

/** This is an SSH argv destination, never shell source or an option. */
export function validateSshHostAlias(value: string): string {
  if (!value || value.length > 255 || value.startsWith("-") || !/^[A-Za-z0-9_.:@-]+$/.test(value)) {
    throw new Error("SSH 主机别名无效：请使用 SSH 配置别名或 user@host，不能包含空格、控制字符或命令选项。");
  }
  return value;
}

function words(source: string, location: string): string[] {
  const result: string[] = [];
  let word = "", quoted = false, started = false;
  for (let index = 0; index < source.length; index++) {
    const char = source[index]!;
    if (char === "\\" && index + 1 < source.length) {
      word += source[++index]; started = true;
    } else if (char === '"') {
      quoted = !quoted; started = true;
    } else if (char === "#" && !quoted) {
      break;
    } else if (/\s/.test(char) && !quoted) {
      if (started) result.push(word);
      word = ""; started = false;
    } else { word += char; started = true; }
  }
  if (quoted) throw new Error(`SSH 配置中的引号未闭合：${location}`);
  if (started) result.push(word);
  return result;
}

/** OpenSSH Include uses glob(3), not recursive ** or shell brace expansion. */
function globPattern(segment: string): RegExp {
  let pattern = "^";
  for (let index = 0; index < segment.length; index++) {
    const char = segment[index]!;
    if (char === "*") pattern += ".*";
    else if (char === "?") pattern += ".";
    else if (char === "[") {
      const end = segment.indexOf("]", index + 1);
      if (end < 0) pattern += "\\[";
      else {
        const body = segment.slice(index + 1, end);
        pattern += `[${body.startsWith("!") ? "^" + body.slice(1) : body.replace(/^\^/, "\\^")}]`;
        index = end;
      }
    } else pattern += char.replace(/[\\^$+?.()|{}\]]/g, "\\$&");
  }
  return new RegExp(pattern + "$");
}

function absent(error: unknown): boolean {
  return ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "");
}

/**
 * Discover selectable aliases without resolving or connecting to their hosts.
 * OpenSSH remains responsible for HostName, ProxyJump, identities and Match.
 * In particular, discovery never executes a Match command or opens an IdentityFile.
 */
export async function listSshConfigHosts(options: SshConfigOptions = {}): Promise<SshConfigHost[]> {
  const home = resolve(options.homeDir ?? homedir());
  const userBase = join(home, ".ssh");
  const systemConfig = resolve(options.systemConfigPath ?? "/etc/ssh/ssh_config");
  const visited = new Set<string>();
  const aliases = new Set<string>();
  let totalBytes = 0, directoryEntries = 0;

  const expand = async (pattern: string): Promise<string[]> => {
    const root = parse(pattern).root;
    const segments = pattern.slice(root.length).split(sep).filter(Boolean);
    let paths = [root];
    for (const segment of segments) {
      if (!/[*?\[]/.test(segment)) { paths = paths.map(base => join(base, segment)); continue; }
      const matcher = globPattern(segment);
      const next: string[] = [];
      for (const base of paths) {
        let entries: string[];
        try { entries = await readdir(base); }
        catch (error) { if (absent(error)) continue; throw error; }
        directoryEntries += entries.length;
        if (directoryEntries > MAX_DIRECTORY_ENTRIES) throw new Error("SSH Include 扫描目录过多。");
        for (const name of entries) {
          if (name.startsWith(".") && !segment.startsWith(".")) continue;
          if (matcher.test(name)) next.push(join(base, name));
        }
      }
      paths = next;
    }
    return paths.sort();
  };

  const visit = async (file: string, base: string, depth: number): Promise<void> => {
    let canonical: string;
    try { canonical = await realpath(file); }
    catch (error) { if (absent(error)) return; throw error; }
    const key = `${base}\0${canonical}`;
    if (visited.has(key)) return;
    if (depth > MAX_DEPTH) throw new Error("SSH Include 嵌套层数过多。");
    if (visited.size >= MAX_FILES) throw new Error("SSH Include 配置文件过多。");
    visited.add(key);
    // Never block on a named pipe or device accidentally matched by Include.
    const handle = await open(canonical, constants.O_RDONLY | constants.O_NONBLOCK);
    let source: string;
    try {
      const info = await handle.stat();
      if (!info.isFile()) return;
      if (info.size > MAX_FILE_BYTES || totalBytes + info.size > MAX_TOTAL_BYTES) throw new Error("SSH 配置文件超过读取大小限制。");
      const buffer = Buffer.alloc(MAX_FILE_BYTES + 1);
      let bytesRead = 0;
      while (bytesRead < buffer.length) {
        const read = await handle.read(buffer, bytesRead, buffer.length - bytesRead, bytesRead);
        if (!read.bytesRead) break;
        bytesRead += read.bytesRead;
      }
      if (bytesRead > MAX_FILE_BYTES || totalBytes + bytesRead > MAX_TOTAL_BYTES) throw new Error("SSH 配置文件超过读取大小限制。");
      totalBytes += bytesRead;
      source = buffer.toString("utf8", 0, bytesRead);
    } finally { await handle.close(); }
    for (const [index, line] of source.split(/\r?\n/).entries()) {
      const directive = line.match(/^\s*(Host|Include)(?:\s*=\s*|\s+)(.*)$/i);
      if (!directive) continue;
      const args = words(directive[2]!, `${canonical}:${index + 1}`);
      if (directive[1]!.toLowerCase() === "host") {
        for (const alias of args) {
          if (alias.length > 255 || /[!*?\[\]]/.test(alias) || !/^[A-Za-z0-9_.:@-]+$/.test(alias) || alias.startsWith("-")) continue;
          validateSshHostAlias(alias);
          aliases.add(alias);
          if (aliases.size > MAX_HOSTS) throw new Error("SSH 配置中的主机别名过多。");
        }
      } else {
        for (const included of args) {
          // Only the current user's home can be expanded without a user lookup.
          if (included.startsWith("~") && included !== "~" && !included.startsWith("~/")) continue;
          const expanded = included === "~" ? home : included.startsWith("~/") ? join(home, included.slice(2)) : included;
          const pattern = isAbsolute(expanded) ? expanded : resolve(base, expanded);
          for (const match of await expand(pattern)) await visit(match, base, depth + 1);
        }
      }
    }
  };

  await visit(join(userBase, "config"), userBase, 0);
  await visit(systemConfig, dirname(systemConfig), 0);
  return [...aliases].map(alias => ({ alias }));
}
