import * as ContextMenu from "@radix-ui/react-context-menu";
import { ChevronDown, ChevronRight, Download, File, FileSymlink, Folder, FolderSymlink, LoaderCircle, RefreshCw, Upload } from "lucide-react";
import type { SshFileEntry, SshUploadPick } from "../../../../shared/ssh-files";
import { entryTooltip, formatBytes } from "./remoteFileFormat";
import type { DirectoryState } from "./useRemoteFileTree";

export interface RemoteFileTreeActions {
  toggle(path: string): void;
  refresh(path: string): void;
  upload(directory: string, kind: SshUploadPick): void;
  download(entry: SshFileEntry): void;
  copy(text: string): void;
}

interface TreeProps {
  dirs: Record<string, DirectoryState>;
  expanded: ReadonlySet<string>;
  dropDirectory?: string;
  actions: RemoteFileTreeActions;
}

const indent = (depth: number): React.CSSProperties => ({ paddingLeft: 6 + depth * 13 });

function RemoteFileRow({ entry, depth, open, loading, dropTarget, actions }: {
  entry: SshFileEntry;
  depth: number;
  open: boolean;
  loading: boolean;
  dropTarget: boolean;
  actions: RemoteFileTreeActions;
}): React.JSX.Element {
  const directory = entry.kind === "directory";
  const downloadable = entry.kind !== "other";
  const parent = entry.path.slice(0, Math.max(1, entry.path.lastIndexOf("/")));
  const Icon = directory ? (entry.symlink ? FolderSymlink : Folder) : entry.symlink ? FileSymlink : File;
  return (
    <ContextMenu.Root>
      <ContextMenu.Trigger asChild>
        <div
          className={`remote-file-row ${dropTarget ? "drop-target" : ""} ${entry.name.startsWith(".") ? "dotfile" : ""} ${entry.broken ? "broken" : ""}`}
          role="treeitem"
          aria-expanded={directory ? open : undefined}
          data-drop-dir={directory ? entry.path : parent}
          style={indent(depth)}
          title={entryTooltip(entry)}
        >
          <button
            className="remote-file-main"
            type="button"
            onClick={directory ? () => actions.toggle(entry.path) : undefined}
            onDoubleClick={!directory && downloadable ? () => actions.download(entry) : undefined}
          >
            <span className="remote-file-twisty">
              {directory ? loading ? <LoaderCircle className="spin" size={12} /> : open ? <ChevronDown size={13} /> : <ChevronRight size={13} /> : null}
            </span>
            <Icon size={directory ? 14 : 13} />
            <span className="remote-file-name">{entry.name}</span>
            {entry.kind === "file" ? <small className="remote-file-size">{formatBytes(entry.size)}</small> : null}
          </button>
          <span className="remote-file-actions">
            {directory ? <button type="button" title="刷新此文件夹" aria-label={`刷新 ${entry.name}`} onClick={() => actions.refresh(entry.path)}><RefreshCw size={12} /></button> : null}
            {directory ? <button type="button" title="上传文件到此文件夹" aria-label={`上传到 ${entry.name}`} onClick={() => actions.upload(entry.path, "files")}><Upload size={12} /></button> : null}
            {downloadable ? <button type="button" title="下载" aria-label={`下载 ${entry.name}`} onClick={() => actions.download(entry)}><Download size={12} /></button> : null}
          </span>
        </div>
      </ContextMenu.Trigger>
      <ContextMenu.Portal>
        <ContextMenu.Content className="conversation-context-menu" collisionPadding={8}>
          {directory ? <ContextMenu.Item className="conversation-context-item" onSelect={() => actions.refresh(entry.path)}>刷新</ContextMenu.Item> : null}
          {directory ? <ContextMenu.Item className="conversation-context-item" onSelect={() => actions.upload(entry.path, "files")}>上传文件到此处…</ContextMenu.Item> : null}
          {directory ? <ContextMenu.Item className="conversation-context-item" onSelect={() => actions.upload(entry.path, "folder")}>上传文件夹到此处…</ContextMenu.Item> : null}
          {downloadable ? <ContextMenu.Item className="conversation-context-item" onSelect={() => actions.download(entry)}>下载{directory ? "整个文件夹" : ""}…</ContextMenu.Item> : null}
          <ContextMenu.Separator className="file-context-separator" />
          <ContextMenu.Item className="conversation-context-item" onSelect={() => actions.copy(entry.path)}>复制路径</ContextMenu.Item>
          <ContextMenu.Item className="conversation-context-item" onSelect={() => actions.copy(entry.name)}>复制名称</ContextMenu.Item>
        </ContextMenu.Content>
      </ContextMenu.Portal>
    </ContextMenu.Root>
  );
}

/** One directory's children; folders below render only when expanded, so nothing is read until it is opened. */
export function RemoteDirectory({ path, depth, dirs, expanded, dropDirectory, actions }: TreeProps & { path: string; depth: number }): React.JSX.Element | null {
  const state = dirs[path];
  if (!state) return null;
  if (!state.entries) {
    return state.status === "error"
      ? <p className="remote-file-note error" style={indent(depth + 1)}>无法读取：{state.error}<button type="button" onClick={() => actions.refresh(path)}>重试</button></p>
      : depth < 0 ? <p className="remote-file-note" style={indent(depth + 1)}><LoaderCircle className="spin" size={12} />正在读取…</p> : null;
  }
  return (
    <>
      {state.entries.map((entry) => {
        const open = entry.kind === "directory" && expanded.has(entry.path);
        return (
          <div className="remote-file-node" key={entry.path} role="none">
            <RemoteFileRow
              entry={entry}
              depth={depth + 1}
              open={open}
              loading={dirs[entry.path]?.status === "loading"}
              dropTarget={entry.kind === "directory" && dropDirectory === entry.path}
              actions={actions}
            />
            {open ? <div role="group"><RemoteDirectory path={entry.path} depth={depth + 1} dirs={dirs} expanded={expanded} dropDirectory={dropDirectory} actions={actions} /></div> : null}
          </div>
        );
      })}
      {!state.entries.length ? <p className="remote-file-note" style={indent(depth + 1)}>空文件夹</p> : null}
      {state.truncated ? <p className="remote-file-note" style={indent(depth + 1)}>只显示前 {state.entries.length} 项（共 {state.total} 项）</p> : null}
      {state.status === "error" ? <p className="remote-file-note error" style={indent(depth + 1)}>刷新失败：{state.error}<button type="button" onClick={() => actions.refresh(path)}>重试</button></p> : null}
    </>
  );
}
