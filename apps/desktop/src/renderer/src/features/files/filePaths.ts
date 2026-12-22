import type { FileNode } from "@coilcoil/runtime-protocol";
import { rendererPlatform } from "../../platform";

export function filePreviewHint(path: string): string {
  const key = rendererPlatform() === "darwin" ? "⌘" : "Ctrl";
  return `${path}\n单击替换临时预览，${key} + 单击在独立标签页打开`;
}

export function wantsNewFileTab(event: Pick<MouseEvent, "ctrlKey" | "metaKey">): boolean {
  return event.ctrlKey || event.metaKey;
}

/** Match absolute transcript links to the tree's project-relative paths. */
export function fileTabPath(root: string | undefined, value: string): string {
  if (!root) return value;
  const path = relativeProjectPath(root, value).replace(/^(?:\.[\\/])+/, "");
  return root.includes("\\") ? path.replaceAll("/", "\\") : path;
}

export function absoluteProjectPath(root: string, value: string): string {
  if (/^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(value)) return value;
  const separator = root.includes("\\") ? "\\" : "/";
  return `${root.replace(/[\\/]+$/, "")}${separator}${value.replace(/^[\\/]+/, "")}`;
}

export function relativeProjectPath(root: string, value: string): string {
  const normalizedRoot = root.replaceAll("\\", "/").replace(/\/$/, "");
  const normalizedValue = value.replaceAll("\\", "/");
  if (normalizedValue === normalizedRoot) return ".";
  return normalizedValue.startsWith(`${normalizedRoot}/`)
    ? normalizedValue.slice(normalizedRoot.length + 1)
    : value;
}

/**
 * Whether an absolute path sits inside the workspace root. Reads are allowed to
 * reach outside it, writes are not, so this is what decides where a file can be
 * edited rather than only viewed.
 */
export function insideProject(root: string, path: string): boolean {
  const normalizedRoot = root.replaceAll("\\", "/").replace(/\/+$/, "");
  const normalizedPath = path.replaceAll("\\", "/");
  if (!normalizedRoot) return false;
  return normalizedPath.startsWith(`${normalizedRoot}/`) && !normalizedPath.split("/").includes("..");
}

export function previewFileNode(path: string): FileNode {
  const name = path.replaceAll("\\", "/").split("/").filter(Boolean).at(-1) ?? path;
  return { name, path, kind: "file" };
}

export function replaceDirectoryChildren(nodes: FileNode[], path: string, children: FileNode[]): FileNode[] {
  return nodes.map((node) => {
    if (node.path === path && node.kind === "directory") return { ...node, children };
    if (!node.children) return node;
    return { ...node, children: replaceDirectoryChildren(node.children, path, children) };
  });
}

export function removeTreeNode(nodes: FileNode[], path: string): FileNode[] {
  return nodes
    .filter((node) => node.path !== path)
    .map((node) => node.children ? { ...node, children: removeTreeNode(node.children, path) } : node);
}
