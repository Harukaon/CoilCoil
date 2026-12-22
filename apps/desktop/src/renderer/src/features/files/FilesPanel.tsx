import { Files } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { FileNode, ProjectSnapshot } from "@coilcoil/runtime-protocol";
import type { FilePreviewDocument } from "../../../../shared/desktop-api";
import { toastError } from "../../ui/toast";
import { FilePreviewPane } from "./FilePreviewPane";
import { FileTree } from "./FileTree";
import type { FileTabOptions } from "../inspector/useWorkspaceInspector";
import type { FileEditor } from "./fileEditing";
import { previewFileNode, removeTreeNode, replaceDirectoryChildren } from "./filePaths";
import { useFilePanelSplit } from "./useFilePanelSplit";
import { countFeature } from "../../featureUse";

interface PreviewSelection {
  node: FileNode;
  document?: FilePreviewDocument;
  loading: boolean;
  error?: string;
}

function findFileNode(nodes: FileNode[], path: string): FileNode | undefined {
  for (const node of nodes) {
    if (node.path === path && node.kind === "file") return node;
    if (node.children) {
      const found = findFileNode(node.children, path);
      if (found) return found;
    }
  }
  return undefined;
}

export function FilesPanel({ project, runtimeId, activeFilePath, editor, forceText = false, onOpenFile, onCloseFile, onRemovePath }: {
  project: ProjectSnapshot;
  runtimeId?: string;
  activeFilePath?: string;
  editor?: FileEditor;
  forceText?: boolean;
  onOpenFile: (node: FileNode, options?: FileTabOptions) => void;
  onCloseFile: (path: string) => void;
  onRemovePath?: (path: string) => void;
}): React.JSX.Element {
  const [tree, setTree] = useState<FileNode[]>(project.files);
  const [opened, setSelection] = useState<PreviewSelection>();
  const selection = opened?.node.path === activeFilePath ? opened : undefined;
  const previewIdRef = useRef<string | undefined>(undefined);
  const requestIdRef = useRef(0);
  const selectedNodeRef = useRef<FileNode | undefined>(undefined);
  const forceTextRef = useRef(false);
  const { previewShare, beginResize, handleResizeKeyDown } = useFilePanelSplit();

  const releasePreview = useCallback((id?: string): void => {
    if (!id) return;
    void window.coilcoil.closeFilePreview(id).catch(() => undefined);
  }, []);

  const closePreview = useCallback((): void => {
    requestIdRef.current += 1;
    selectedNodeRef.current = undefined;
    const id = previewIdRef.current;
    previewIdRef.current = undefined;
    setSelection(undefined);
    releasePreview(id);
  }, [releasePreview]);

  useEffect(() => {
    setTree(project.files);
    if (!project.cwd || project.files.length) return;
    void window.coilcoil.listProjectDirectory(project.cwd).then(setTree).catch((caught) => {
      toastError(caught instanceof Error ? caught.message : String(caught));
    });
  }, [project.cwd, project.files]);

  useEffect(() => {
    closePreview();
  }, [project.cwd, closePreview]);

  useEffect(() => window.coilcoil.onFilePreviewUpdated((document) => {
    const selectedNode = selectedNodeRef.current;
    // A late watcher event from another tab (even a file with the same
    // basename) must never replace the document associated with this draft.
    if (!selectedNode || document.id !== previewIdRef.current) return;
    setSelection((current) => current && current.node.path === selectedNode.path
      ? { node: current.node, document, loading: false }
      : current);
  }), []);

  useEffect(() => () => {
    requestIdRef.current += 1;
    releasePreview(previewIdRef.current);
  }, [releasePreview]);

  const loadDirectory = async (path: string): Promise<void> => {
    try {
      const children = runtimeId
        ? await window.coilcoil.request<FileNode[]>({ type: "list_directory", path }, runtimeId)
        : await window.coilcoil.listProjectDirectory(project.cwd, path);
      setTree((current) => replaceDirectoryChildren(current, path, children));
    } catch (caught) {
      toastError(caught instanceof Error ? caught.message : String(caught));
    }
  };

  const openPreview = useCallback(async (node: FileNode, forceText: boolean): Promise<void> => {
    if (!project.cwd || node.kind !== "file") return;
    const requestId = ++requestIdRef.current;
    selectedNodeRef.current = node;
    forceTextRef.current = forceText;
    const previousId = previewIdRef.current;
    previewIdRef.current = undefined;
    releasePreview(previousId);
    setSelection({ node, loading: true });
    try {
      const result = await window.coilcoil.openFilePreview({ root: project.cwd, path: node.path, forceText });
      if (requestId !== requestIdRef.current) {
        releasePreview(result.document?.id);
        return;
      }
      if (result.document) {
        previewIdRef.current = result.document.id;
        setSelection({ node, document: result.document, loading: false });
        return;
      }
      setSelection({ node, loading: false, error: "此文件类型暂不支持直接预览，可从右键菜单选择其他打开方式。" });
    } catch (caught) {
      if (requestId !== requestIdRef.current) return;
      setSelection({ node, loading: false, error: caught instanceof Error ? caught.message : String(caught) });
    }
  }, [project.cwd, releasePreview]);

  useEffect(() => {
    if (!activeFilePath) {
      if (selectedNodeRef.current) closePreview();
      return;
    }
    if (selectedNodeRef.current?.path === activeFilePath && forceTextRef.current === forceText) return;
    const node = findFileNode(tree, activeFilePath) ?? previewFileNode(activeFilePath);
    void openPreview(node, forceText);
  }, [activeFilePath, closePreview, forceText, openPreview, tree]);

  const removeNode = (path: string): void => {
    setTree((current) => removeTreeNode(current, path));
    onRemovePath?.(path);
  };

  if (!project.cwd) {
    return <div className="inspector-empty"><span className="inspector-empty-icon"><Files size={16} strokeWidth={1.7} /></span><strong>未打开项目</strong><p>打开项目后即可查看文件。</p></div>;
  }

  return (
    <div
      className={`files-workspace ${selection ? "has-preview" : ""}`}
      style={selection ? { gridTemplateColumns: `minmax(0, ${previewShare}fr) 7px minmax(0, ${1 - previewShare}fr)` } : undefined}
    >
      {selection ? (
        <FilePreviewPane
          key={selection.node.path}
          preview={selection.document}
          root={project.cwd}
          loading={selection.loading}
          error={selection.error}
          editor={editor}
          onEdit={(buffer) => onOpenFile(selection.node, { editor: buffer })}
          onClose={() => onCloseFile(selection.node.path)}
        />
      ) : null}
      {selection ? (
        <div
          className="files-split-resizer"
          role="separator"
          tabIndex={0}
          aria-label="调整文件预览与目录宽度"
          aria-orientation="vertical"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(previewShare * 100)}
          onPointerDown={beginResize}
          onKeyDown={handleResizeKeyDown}
        />
      ) : null}
      <aside className="files-tree-region" aria-label="项目文件目录">
        <FileTree
          nodes={tree}
          root={project.cwd}
          selectedPath={selection?.node.path}
          onLoad={loadDirectory}
          onOpen={(node, newTab) => { countFeature("files.preview"); onOpenFile(node, { newTab }); }}
          onOpenAsText={(node) => { countFeature("files.preview"); onOpenFile(node, { forceText: true }); }}
          onTrashed={removeNode}
        />
      </aside>
    </div>
  );
}
