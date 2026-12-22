import { CircleAlert, CircleCheck, Download, FileUp, FolderUp, LoaderCircle, PanelRightClose, RefreshCw, Server, Upload, X } from "lucide-react";
import { useCallback, useMemo, useState } from "react";
import type { DragEvent as ReactDragEvent } from "react";
import type { ClaudeCodeSshTarget } from "../../../../shared/claude-code";
import type { SshFileEntry, SshFileTransfer, SshUploadPick } from "../../../../shared/ssh-files";
import { ActionMenu } from "../../ui/ActionMenu";
import { ConfirmDialog } from "../../ui/dialog";
import { toastError } from "../../ui/toast";
import { WindowDragBar } from "../../ui/WindowDragBar";
import { isTransferActive, transferRatio, transferSummary } from "./remoteFileFormat";
import { RemoteDirectory, type RemoteFileTreeActions } from "./RemoteFileTree";
import { clearFinishedTransfers, dismissTransfer, recordTransfer, useRemoteTransfers, useTransferFinished } from "./remoteTransfers";
import { useRemoteFileTree } from "./useRemoteFileTree";
import "./remote-files.css";
import { countFeature } from "../../featureUse";

interface PendingUpload { remoteDir: string; localPaths: string[]; names: string[] }

const report = (error: unknown): void => { toastError(error instanceof Error ? error.message : String(error)); };

function TransferRow({ transfer }: { transfer: SshFileTransfer }): React.JSX.Element {
  const active = isTransferActive(transfer);
  const Icon = transfer.status === "done" ? CircleCheck : transfer.status === "error" ? CircleAlert
    : active ? transfer.direction === "upload" ? Upload : Download : X;
  const where = transfer.direction === "upload" ? `上传到 ${transfer.remotePath}` : `下载到 ${transfer.localPath ?? ""}`;
  return (
    <li className={`remote-transfer ${transfer.status}`} title={`${transfer.name}\n${where}${transfer.skipped.length ? `\n跳过：${transfer.skipped.slice(0, 20).join("、")}` : ""}`}>
      <Icon className="remote-transfer-icon" size={13} />
      <span className="remote-transfer-name">{transfer.name}</span>
      <span className="remote-transfer-actions">
        {transfer.status === "done" && transfer.direction === "download" && transfer.localPath
          ? <button type="button" onClick={() => { void window.coilcoil.revealPath(transfer.localPath!).catch(report); }}>显示</button> : null}
        {active
          ? <button type="button" title="取消传输" aria-label={`取消 ${transfer.name}`} onClick={() => { void window.coilcoil.cancelSshTransfer(transfer.id).catch(report); }}><X size={12} /></button>
          : <button type="button" title="移除记录" aria-label={`移除 ${transfer.name}`} onClick={() => dismissTransfer(transfer.id)}><X size={12} /></button>}
      </span>
      {active ? <span className="remote-transfer-bar"><span style={{ width: `${Math.round(transferRatio(transfer) * 100)}%` }} /></span> : null}
      <span className="remote-transfer-meta">{transferSummary(transfer)}</span>
    </li>
  );
}

export function RemoteFilesPanel({ target, open, onClose }: { target: ClaudeCodeSshTarget; open: boolean; onClose(): void }): React.JSX.Element {
  const tree = useRemoteFileTree(target, open);
  const transfers = useRemoteTransfers(target.hostAlias);
  const [conflict, setConflict] = useState<PendingUpload>();
  const [dropDirectory, setDropDirectory] = useState<string>();
  const [refreshing, setRefreshing] = useState(false);
  const { root, refreshIfLoaded } = tree;

  useTransferFinished(useCallback((transfer: SshFileTransfer) => {
    // A failed or cancelled upload may still have written some files.
    if (transfer.direction === "upload" && transfer.hostAlias === target.hostAlias) refreshIfLoaded(transfer.remotePath);
  }, [refreshIfLoaded, target.hostAlias]));

  const upload = useCallback(async (remoteDir: string, localPaths: string[], overwrite = false): Promise<void> => {
    if (!localPaths.length) return;
    try {
      const result = await window.coilcoil.uploadSshPaths({ hostAlias: target.hostAlias, remoteDir, localPaths, overwrite });
      if (result.status === "conflict") setConflict({ remoteDir, localPaths, names: result.names });
      else {
        countFeature("sshfiles.upload");
        recordTransfer(result.transfer);
      }
    } catch (error) { report(error); }
  }, [target.hostAlias]);

  const actions = useMemo<RemoteFileTreeActions>(() => ({
    toggle: tree.toggle,
    refresh: (path) => { void tree.refresh(path); },
    upload: (directory: string, kind: SshUploadPick) => {
      void window.coilcoil.pickSshUploadPaths(kind).then((paths) => upload(directory, paths)).catch(report);
    },
    download: (entry: SshFileEntry) => {
      void window.coilcoil.downloadSshPath(target.hostAlias, entry.path).then((transfer) => { if (!transfer) return; countFeature("sshfiles.download"); recordTransfer(transfer); }).catch(report);
    },
    copy: (text: string) => { void window.coilcoil.copyText(text).catch(report); },
  }), [target.hostAlias, tree.refresh, tree.toggle, upload]);

  const refreshVisible = (): void => {
    setRefreshing(true);
    void tree.refreshVisible().finally(() => setRefreshing(false));
  };

  const dropTargetOf = (event: ReactDragEvent<HTMLElement>): string | undefined =>
    (event.target as HTMLElement).closest<HTMLElement>("[data-drop-dir]")?.dataset.dropDir ?? root;
  const carriesFiles = (event: ReactDragEvent<HTMLElement>): boolean => Array.from(event.dataTransfer.types).includes("Files");

  const running = transfers.some(isTransferActive);
  const finished = transfers.some((item) => !isTransferActive(item));
  const conflictList = conflict ? conflict.names.slice(0, 5).map((name) => `「${name}」`).join("、") + (conflict.names.length > 5 ? ` 等 ${conflict.names.length} 项` : "") : "";

  return (
    <aside className="inspector-pane remote-files-pane" aria-label="远程文件">
      <section
        className={`remote-files-content ${root && dropDirectory === root ? "drop-root" : ""}`}
        onDragOver={(event) => {
          if (!root || !carriesFiles(event)) return;
          event.preventDefault();
          event.dataTransfer.dropEffect = "copy";
          const next = dropTargetOf(event);
          if (next !== dropDirectory) setDropDirectory(next);
        }}
        onDragLeave={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropDirectory(undefined); }}
        onDrop={(event) => {
          if (!root || !carriesFiles(event)) return;
          event.preventDefault();
          const directory = dropTargetOf(event);
          setDropDirectory(undefined);
          const paths = Array.from(event.dataTransfer.files).map((file) => window.coilcoil.filePath(file)).filter(Boolean);
          if (directory) void upload(directory, paths);
        }}
      >
        <div className="remote-file-tree" role="tree" aria-label="远程目录">
          {root ? <RemoteDirectory path={root} depth={-1} dirs={tree.dirs} expanded={tree.expanded} dropDirectory={dropDirectory} actions={actions} />
            : tree.rootError ? (
              <div className="remote-files-state" role="alert">
                <CircleAlert size={18} />
                <p>{tree.rootError}</p>
                <button type="button" onClick={() => { void tree.retryRoot(); }}>重试</button>
              </div>
            ) : <div className="remote-files-state"><LoaderCircle className="spin" size={18} /><p>正在连接 {target.hostAlias}…</p></div>}
        </div>
        {transfers.length ? (
          <div className="remote-transfers" aria-label="传输">
            <div className="remote-transfers-head">
              <span>{running ? "正在传输" : "传输记录"}</span>
              {finished ? <button type="button" onClick={() => clearFinishedTransfers(target.hostAlias)}>清除已结束</button> : null}
            </div>
            <ul>{transfers.map((transfer) => <TransferRow key={transfer.id} transfer={transfer} />)}</ul>
          </div>
        ) : null}
      </section>
      {/* 标题栏排在内容后面、由 grid-row 摆回顶上（见 ui/WindowDragBar.tsx 约定第 2 条）。 */}
      <header className="remote-files-header window-drag-bar">
        <WindowDragBar />
        <Server className="remote-files-icon" size={16} />
        <span className="remote-files-title">
          <strong>远程文件</strong>
          <small title={root ?? target.remoteCwd}>{target.hostAlias} · {root ?? target.remoteCwd}</small>
        </span>
        <span className="remote-files-actions">
          <ActionMenu
            trigger={<button className="icon-button no-drag" type="button" title="上传到当前目录" aria-label="上传到当前目录" disabled={!root}><Upload size={15} /></button>}
            items={[
              { id: "files", label: "上传文件…", icon: <FileUp size={13} />, onSelect: () => { if (root) actions.upload(root, "files"); } },
              { id: "folder", label: "上传文件夹…", icon: <FolderUp size={13} />, onSelect: () => { if (root) actions.upload(root, "folder"); } },
            ]}
            footer="也可以把文件拖到目录树里的文件夹上。"
          />
          <button className="icon-button no-drag" type="button" title="刷新已展开的目录" aria-label="刷新已展开的目录" disabled={refreshing} onClick={refreshVisible}>
            <RefreshCw className={refreshing ? "spin" : undefined} size={15} />
          </button>
          <button className="icon-button no-drag" type="button" title="收起远程文件" aria-label="收起远程文件" onClick={onClose}><PanelRightClose size={15} /></button>
        </span>
      </header>
      {conflict ? (
        <ConfirmDialog
          open
          title="远端已有同名项目"
          description={`${conflictList} 已存在于 ${conflict.remoteDir}。覆盖会替换同名文件，同名文件夹会合并。`}
          onClose={() => setConflict(undefined)}
          actions={[
            { label: "取消", onClick: () => setConflict(undefined) },
            { label: "覆盖", variant: "danger", autoFocus: true, onClick: () => {
              const pending = conflict;
              setConflict(undefined);
              void upload(pending.remoteDir, pending.localPaths, true);
            } },
          ]}
        />
      ) : null}
    </aside>
  );
}
