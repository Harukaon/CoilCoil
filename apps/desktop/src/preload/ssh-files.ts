import { ipcRenderer } from "electron";
import { SSH_FILES_CHANNELS as channels, type SshFileTransfer, type SshFilesDesktopAPI } from "../shared/ssh-files";

export const sshFilesAPI: SshFilesDesktopAPI = {
  listSshDirectory: (hostAlias, path) => ipcRenderer.invoke(channels.list, hostAlias, path),
  pickSshUploadPaths: (kind) => ipcRenderer.invoke(channels.pickUpload, kind),
  uploadSshPaths: (input) => ipcRenderer.invoke(channels.upload, input),
  downloadSshPath: (hostAlias, remotePath) => ipcRenderer.invoke(channels.download, hostAlias, remotePath),
  cancelSshTransfer: (id) => ipcRenderer.invoke(channels.cancel, id),
  onSshTransferUpdated: (listener) => {
    const handler = (_event: Electron.IpcRendererEvent, transfer: SshFileTransfer): void => listener(transfer);
    ipcRenderer.on(channels.transfer, handler);
    return () => { ipcRenderer.off(channels.transfer, handler); };
  },
};
