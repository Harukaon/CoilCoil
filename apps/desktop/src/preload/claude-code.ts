import { ipcRenderer } from "electron";
import { CLAUDE_CODE_CHANNELS as channels, type ClaudeCodeDesktopAPI } from "../shared/claude-code";

function subscribe<T>(channel: string, listener: (value: T) => void): () => void {
  const handler = (_event: Electron.IpcRendererEvent, value: T): void => listener(value);
  ipcRenderer.on(channel, handler);
  return () => { ipcRenderer.off(channel, handler); };
}

export const claudeCodeAPI: ClaudeCodeDesktopAPI = {
  getClaudeCodeAvailability: () => ipcRenderer.invoke(channels.availability),
  getClaudeCodeSshHosts: () => ipcRenderer.invoke(channels.sshHosts),
  inspectClaudeCodeSsh: (target) => ipcRenderer.invoke(channels.sshInspect, target),
  listClaudeCodeSessions: (cwd) => ipcRenderer.invoke(channels.list, cwd),
  openClaudeCodeSession: (cwd, sessionId, ssh) => ipcRenderer.invoke(channels.open, cwd, sessionId, ssh),
  deactivateClaudeCodeSession: () => ipcRenderer.invoke(channels.deactivate),
  getClaudeCodeTerminal: (sessionId) => ipcRenderer.invoke(channels.get, sessionId),
  writeClaudeCodeTerminal: (sessionId, data) => ipcRenderer.invoke(channels.write, sessionId, data),
  resizeClaudeCodeTerminal: (sessionId, cols, rows) => ipcRenderer.invoke(channels.resize, sessionId, cols, rows),
  closeClaudeCodeSession: (sessionId) => ipcRenderer.invoke(channels.close, sessionId),
  deleteClaudeCodeSession: (cwd, sessionId) => ipcRenderer.invoke(channels.delete, cwd, sessionId),
  prepareClaudeCodeAttachments: (sessionId, generation, inputs) => ipcRenderer.invoke(channels.attachments, sessionId, generation, inputs),
  prepareClaudeCodeClipboardImage: (sessionId, generation) => ipcRenderer.invoke(channels.clipboardImage, sessionId, generation),
  onClaudeCodeSessionsUpdated: (listener) => subscribe(channels.sessions, listener),
  onClaudeCodeTerminalState: (listener) => subscribe(channels.state, listener),
  onClaudeCodeTerminalData: (listener) => subscribe(channels.data, listener),
};
