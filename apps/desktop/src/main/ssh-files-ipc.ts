import { app, BrowserWindow, dialog, ipcMain, type OpenDialogOptions } from "electron";
import { join, posix } from "node:path";
import { SSH_FILES_CHANNELS as channels, type SshUploadInput, type SshUploadPick } from "../shared/ssh-files";
import { validateSshHostAlias } from "./ssh-config";
import { SshFileService } from "./ssh-files-service";
import { SshTransferManager } from "./ssh-files-transfer";

function text(value: unknown, name: string): string {
  if (typeof value !== "string" || !value || value.includes("\0") || value.length > 32_768) throw new Error(`无效的${name}。`);
  return value;
}

/** A remote name this OS cannot use as a file name still needs a sensible default in the save dialog. */
function localName(remotePath: string): string {
  const name = posix.basename(remotePath) || "download";
  return process.platform === "win32" ? name.replace(/[\\/:*?"<>|]/g, "_").replace(/[. ]+$/, "") || "download" : name;
}

export function registerSshFilesIPC(): { dispose(): void } {
  const service = new SshFileService();
  const transfers = new SshTransferManager(service);

  ipcMain.handle(channels.list, (_event, hostAlias: unknown, path: unknown) =>
    service.list(validateSshHostAlias(text(hostAlias, " SSH 主机")), text(path, "远程路径")));

  ipcMain.handle(channels.pickUpload, async (event, kind: unknown): Promise<string[]> => {
    const pick: SshUploadPick = kind === "folder" ? "folder" : "files";
    const options: OpenDialogOptions = {
      title: pick === "folder" ? "选择要上传的文件夹" : "选择要上传的文件",
      buttonLabel: "上传",
      properties: pick === "folder" ? ["openDirectory", "multiSelections"] : ["openFile", "multiSelections"],
    };
    const window = BrowserWindow.fromWebContents(event.sender);
    const result = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options);
    return result.canceled ? [] : result.filePaths;
  });

  ipcMain.handle(channels.upload, (event, input: unknown) => {
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("无效的上传请求。");
    const value = input as Partial<SshUploadInput>;
    return transfers.upload(event.sender, {
      hostAlias: validateSshHostAlias(text(value.hostAlias, " SSH 主机")),
      remoteDir: text(value.remoteDir, "远程目录"),
      localPaths: Array.isArray(value.localPaths) ? value.localPaths : [],
      overwrite: value.overwrite === true,
    });
  });

  ipcMain.handle(channels.download, async (event, hostAlias: unknown, remotePath: unknown) => {
    const host = validateSshHostAlias(text(hostAlias, " SSH 主机"));
    const source = text(remotePath, "远程路径");
    const window = BrowserWindow.fromWebContents(event.sender);
    const options = { title: "下载到本机", buttonLabel: "下载", defaultPath: join(app.getPath("downloads"), localName(source)) };
    const result = window ? await dialog.showSaveDialog(window, options) : await dialog.showSaveDialog(options);
    if (result.canceled || !result.filePath) return undefined;
    return transfers.download(event.sender, host, source, result.filePath);
  });

  ipcMain.handle(channels.cancel, (_event, id: unknown) => transfers.cancel(text(id, "传输 ID")));

  return {
    dispose: () => {
      transfers.dispose();
      service.dispose();
    },
  };
}
