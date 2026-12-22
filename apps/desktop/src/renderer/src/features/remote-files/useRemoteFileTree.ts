import { useCallback, useEffect, useRef, useState } from "react";
import type { ClaudeCodeSshTarget } from "../../../../shared/claude-code";
import type { SshFileEntry } from "../../../../shared/ssh-files";

export interface DirectoryState {
  status: "loading" | "ready" | "error";
  entries?: SshFileEntry[];
  total?: number;
  truncated?: boolean;
  error?: string;
  loadedAt?: number;
}

/**
 * Refresh policy, chosen so a click never reads more than one directory:
 * - opening the panel reads only the root; reopening it re-reads the root;
 * - expanding a folder reads that folder once and caches it;
 * - re-expanding shows the cache at once and re-reads in the background when it is older than this;
 * - each folder refreshes on its own, and the header refreshes only what is on screen;
 * - an upload re-reads the folder it landed in.
 * There is no polling.
 */
const STALE_MS = 30_000;

const message = (error: unknown): string => error instanceof Error ? error.message : String(error);
const childPrefix = (path: string): string => path === "/" ? "/" : `${path}/`;

/** The child of `path` that `key` lives under, or undefined when `key` is not below `path`. */
function childOf(path: string, key: string): string | undefined {
  const prefix = childPrefix(path);
  if (!key.startsWith(prefix) || key === path) return undefined;
  const end = key.indexOf("/", prefix.length);
  return end < 0 ? key : key.slice(0, end);
}

/** Drop cached state for folders a refresh no longer lists, so a folder that comes back starts clean. */
function pruneDirs(current: Record<string, DirectoryState>, path: string, folders: Set<string>): Record<string, DirectoryState> {
  const next: Record<string, DirectoryState> = {};
  for (const [key, value] of Object.entries(current)) {
    const child = childOf(path, key);
    if (child === undefined || folders.has(child)) next[key] = value;
  }
  return next;
}

function pruneExpanded(current: ReadonlySet<string>, path: string, folders: Set<string>): ReadonlySet<string> {
  const kept = [...current].filter((key) => { const child = childOf(path, key); return child === undefined || folders.has(child); });
  return kept.length === current.size ? current : new Set(kept);
}

/** A folder is on screen when it and every folder between it and the root are expanded. */
function onScreen(root: string, path: string, expanded: ReadonlySet<string>): boolean {
  if (!path.startsWith(childPrefix(root))) return false;
  let current = path;
  while (current !== root) {
    if (!expanded.has(current)) return false;
    const index = current.lastIndexOf("/");
    current = index <= 0 ? "/" : current.slice(0, index);
  }
  return true;
}

export function useRemoteFileTree(target: ClaudeCodeSshTarget, enabled: boolean) {
  const { hostAlias, remoteCwd } = target;
  const [root, setRoot] = useState<string>();
  const [rootError, setRootError] = useState<string>();
  const [dirs, setDirs] = useState<Record<string, DirectoryState>>({});
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const dirsRef = useRef(dirs);
  dirsRef.current = dirs;
  const expandedRef = useRef(expanded);
  expandedRef.current = expanded;
  const rootRef = useRef(root);
  rootRef.current = root;
  const tokens = useRef(new Map<string, number>());
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const accept = useCallback((path: string, entries: SshFileEntry[], total: number, truncated: boolean): void => {
    const folders = new Set(entries.filter((entry) => entry.kind === "directory").map((entry) => entry.path));
    setDirs((current) => ({ ...pruneDirs(current, path, folders), [path]: { status: "ready", entries, total, truncated, loadedAt: Date.now() } }));
    setExpanded((current) => pruneExpanded(current, path, folders));
  }, []);

  /** Reads one directory. Older entries stay on screen while it loads; a slower earlier read never overwrites a newer one. */
  const load = useCallback(async (path: string): Promise<void> => {
    const token = (tokens.current.get(path) ?? 0) + 1;
    tokens.current.set(path, token);
    setDirs((current) => ({ ...current, [path]: { ...current[path], status: "loading", error: undefined } }));
    try {
      const listing = await window.coilcoil.listSshDirectory(hostAlias, path);
      if (mounted.current && tokens.current.get(path) === token) accept(path, listing.entries, listing.total, listing.truncated);
    } catch (error) {
      if (!mounted.current || tokens.current.get(path) !== token) return;
      setDirs((current) => ({ ...current, [path]: { ...current[path], status: "error", error: message(error) } }));
    }
  }, [accept, hostAlias]);

  /** The first read resolves `~` and relative paths into the absolute root the tree is keyed by. */
  const loadRoot = useCallback(async (): Promise<void> => {
    const known = rootRef.current;
    if (known) return load(known);
    setRootError(undefined);
    try {
      const listing = await window.coilcoil.listSshDirectory(hostAlias, remoteCwd);
      if (!mounted.current) return;
      rootRef.current = listing.path;
      setRoot(listing.path);
      accept(listing.path, listing.entries, listing.total, listing.truncated);
    } catch (error) {
      if (mounted.current) setRootError(message(error));
    }
  }, [accept, hostAlias, load, remoteCwd]);

  const wasEnabled = useRef(false);
  useEffect(() => {
    const opened = enabled && !wasEnabled.current;
    wasEnabled.current = enabled;
    if (opened) void loadRoot();
  }, [enabled, loadRoot]);

  const toggle = useCallback((path: string): void => {
    const open = expandedRef.current.has(path);
    setExpanded((current) => {
      const next = new Set(current);
      if (open) next.delete(path); else next.add(path);
      return next;
    });
    if (open) return;
    const state = dirsRef.current[path];
    if (!state || (state.status === "error" && !state.entries)) void load(path);
    else if (state.status === "ready" && Date.now() - (state.loadedAt ?? 0) > STALE_MS) void load(path);
  }, [load]);

  const refreshVisible = useCallback(async (): Promise<void> => {
    const top = rootRef.current;
    if (!top) return loadRoot();
    const shown = [...expandedRef.current].filter((path) => path !== top && dirsRef.current[path] && onScreen(top, path, expandedRef.current));
    await Promise.all([top, ...shown].map(load));
  }, [load, loadRoot]);

  const refreshIfLoaded = useCallback((path: string): void => {
    if (dirsRef.current[path]) void load(path);
  }, [load]);

  return { root, rootError, dirs, expanded, toggle, refresh: load, refreshVisible, refreshIfLoaded, retryRoot: loadRoot };
}
