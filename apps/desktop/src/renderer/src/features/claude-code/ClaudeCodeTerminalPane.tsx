import { useEffect, useRef, useState } from "react";
import { Asterisk, Copy, LoaderCircle, RotateCcw } from "lucide-react";
import * as ContextMenu from "@radix-ui/react-context-menu";
import { Terminal, type IDisposable } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebglAddon } from "@xterm/addon-webgl";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import "@xterm/xterm/css/xterm.css";
import type { ClaudeCodeTerminalSnapshot } from "../../../../shared/claude-code";
import { storedMonoFontStack } from "../../theme";
import { bindTerminalTheme, currentTerminalPalette } from "../../terminalTheme";
import { WindowDragBar } from "../../ui/WindowDragBar";
import { ClaudeCodeStream } from "./claudeCodeStream";
import { claudeCodeTerminalKeyHandler, claudeCodeTerminalTarget } from "./claudeCodeTerminalInput";
import { ClaudeCodeTerminalClipboard, writeClaudeCodeClipboard } from "./claudeCodeTerminalClipboard";
import { bindClaudeCodeTerminalAttachments } from "./claudeCodeTerminalAttachments";
import type { ClaudeCodeSelection } from "./useClaudeCodeSessions";
import "./claude-code.css";

function NativeTerminal({ sessionId, onResume }: { sessionId: string; onResume(): void }): React.JSX.Element {
  const container = useRef<HTMLDivElement>(null);
  const [snapshot, setSnapshot] = useState<ClaudeCodeTerminalSnapshot>();
  const [error, setError] = useState<string>();
  const [hasSelection, setHasSelection] = useState(false);
  const [attachmentStatus, setAttachmentStatus] = useState<string>();
  const copySelection = useRef<() => void>(() => {});
  useEffect(() => {
    if (!container.current) return;
    let active = true;
    let stateRevision = 0;
    let fetching = false;
    let terminalGeneration: string | undefined;
    const terminal = new Terminal({
      // Native TUIs draw with adjoining cells; prose-style leading splits block art.
      fontFamily: storedMonoFontStack(), fontSize: 13, lineHeight: 1, scrollback: 10_000,
      cursorBlink: true, theme: { ...currentTerminalPalette().theme },
      allowProposedApi: true, rescaleOverlappingGlyphs: true,
      macOptionClickForcesSelection: true,
    });
    // Match VS Code's modern character widths instead of xterm's Unicode 6 default.
    terminal.loadAddon(new Unicode11Addon());
    terminal.unicode.activeVersion = "11";
    const fit = new FitAddon();
    terminal.loadAddon(fit);
    terminal.open(container.current);
    const unbindTheme = bindTerminalTheme(terminal);
    // Draw terminal blocks as full cells, independent of font glyph bearings.
    let webgl: WebglAddon | undefined;
    let contextLoss: IDisposable | undefined;
    const disposeWebgl = () => {
      contextLoss?.dispose();
      contextLoss = undefined;
      webgl?.dispose();
      webgl = undefined;
    };
    try {
      webgl = new WebglAddon({ customGlyphs: true });
      contextLoss = webgl.onContextLoss(() => {
        disposeWebgl();
        requestAnimationFrame(() => { if (active) resize(); });
        terminal.refresh(0, terminal.rows - 1);
        console.warn("Claude Code terminal: WebGL context lost; using the DOM renderer.");
      });
      terminal.loadAddon(webgl);
    } catch (caught) {
      disposeWebgl();
      console.warn("Claude Code terminal: WebGL unavailable; using the DOM renderer.", caught);
    }
    const report = (caught: unknown) => { if (active) setError(caught instanceof Error ? caught.message : String(caught)); };
    const copy = (text: string) => {
      void writeClaudeCodeClipboard(text, window.coilcoil, navigator.clipboard).catch(report);
    };
    const clipboard = new ClaudeCodeTerminalClipboard(copy);
    // Consume queries without exposing this device's clipboard to Claude/SSH.
    const clipboardHandler = terminal.parser.registerOscHandler(52, () => true);
    copySelection.current = () => { const selected = terminal.getSelection(); if (selected) copy(selected); };
    terminal.attachCustomKeyEventHandler(claudeCodeTerminalKeyHandler({
      isMac: window.coilcoil.isRemote ? /Mac|iPhone|iPad|iPod/.test(navigator.platform) : window.coilcoil.platform === "darwin",
      selection: () => terminal.getSelection(), copy,
      write: (data) => { void window.coilcoil.writeClaudeCodeTerminal(sessionId, data).catch(report); },
    }));
    const selectionChange = terminal.onSelectionChange(() => { if (active) setHasSelection(terminal.hasSelection()); });
    const refresh = () => {
      if (fetching || !active) return;
      fetching = true;
      const revision = stateRevision;
      void window.coilcoil.getClaudeCodeTerminal(sessionId).then((current) => {
        if (!active || revision !== stateRevision) return;
        if (!current) { setError("终端已关闭，可继续此会话。"); return; }
        terminalGeneration = current.generation;
        applySnapshot(current);
        setSnapshot(current);
      }).catch(report).finally(() => { fetching = false; });
    };
    const stream = new ClaudeCodeStream(claudeCodeTerminalTarget(terminal, clipboard), refresh);
    /**
     * Replay at the PTY's own size and fit only after xterm has parsed it.
     *
     * A remounted pane starts at xterm's default 80x24, and the snapshot request
     * raced the first fit. When the snapshot won, Claude's frames were replayed
     * narrower than they were drawn, its full-width input-box rules wrapped, and
     * its relative cursor moves erased the wrong rows: one rule or both went
     * missing until the next remount. VS Code replays the same way
     * (basePty.handleReplay forces the recorded size, then lets layout refit).
     */
    let replaying = false;
    const applySnapshot = (current: ClaudeCodeTerminalSnapshot) => {
      replaying = true;
      stream.snapshot(current);
      // The PTY already has this size; fitting only resizes it if the pane differs.
      size = `${current.cols}:${current.rows}`;
      terminal.write("", () => {
        replaying = false;
        if (active) resize();
      });
    };
    const unsubscribeState = window.coilcoil.onClaudeCodeTerminalState((current) => {
      if (!active || current.session.id !== sessionId) return;
      stateRevision += 1;
      terminalGeneration = current.generation;
      applySnapshot(current);
      setSnapshot(current);
    });
    const unsubscribeData = window.coilcoil.onClaudeCodeTerminalData((event) => {
      if (active && event.sessionId === sessionId) stream.data(event);
    });
    // Subscribe first; sequence numbers discard chunks already covered by this snapshot.
    refresh();
    const disposeAttachments = bindClaudeCodeTerminalAttachments({ element: container.current, terminal, sessionId,
      getGeneration: () => terminalGeneration, report, onStatus: setAttachmentStatus });
    const input = terminal.onData((data) => { void window.coilcoil.writeClaudeCodeTerminal(sessionId, data).catch(report); });
    let size = "";
    let frame: number | undefined;
    const resize = () => {
      if (frame !== undefined) cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        frame = undefined;
        // A replay still being parsed must keep its own size; its write callback fits afterwards.
        if (replaying || !active || !container.current || container.current.clientWidth < 20 || container.current.clientHeight < 20) return;
        fit.fit();
        const next = `${terminal.cols}:${terminal.rows}`;
        if (next !== size) {
          size = next;
          void window.coilcoil.resizeClaudeCodeTerminal(sessionId, terminal.cols, terminal.rows).catch(report);
        }
      });
    };
    const observer = new ResizeObserver(resize);
    observer.observe(container.current);
    const refreshFonts = () => {
      if (!active) return;
      terminal.clearTextureAtlas();
      resize();
      terminal.refresh(0, terminal.rows - 1);
    };
    // A late-loaded font changes both glyph textures and FitAddon's cell size.
    void document.fonts.ready.then(refreshFonts);
    document.fonts.addEventListener("loadingdone", refreshFonts);
    resize();
    terminal.focus();
    return () => {
      active = false;
      if (frame !== undefined) cancelAnimationFrame(frame);
      observer.disconnect();
      document.fonts.removeEventListener("loadingdone", refreshFonts);
      copySelection.current = () => {};
      disposeAttachments();
      selectionChange.dispose();
      clipboardHandler.dispose();
      input.dispose();
      unsubscribeState();
      unsubscribeData();
      unbindTheme();
      disposeWebgl();
      terminal.dispose();
    };
  }, [sessionId]);

  return <>
    <ContextMenu.Root>
      <ContextMenu.Trigger asChild>
        <div className="claude-code-terminal" ref={container} aria-label="Claude Code 原生终端" />
      </ContextMenu.Trigger>
      <ContextMenu.Portal><ContextMenu.Content className="conversation-context-menu" collisionPadding={8}>
        <ContextMenu.Item className="conversation-context-item" disabled={!hasSelection} onSelect={() => copySelection.current()}>
          <Copy size={13} /><span>复制终端选中文本</span>
        </ContextMenu.Item>
      </ContextMenu.Content></ContextMenu.Portal>
    </ContextMenu.Root>
    {attachmentStatus ? <div className="claude-code-attachment-status" role="status"><LoaderCircle className="spin" size={13} />{attachmentStatus}</div> : null}
    {error || snapshot?.error || snapshot?.status === "exited" ? <div className="claude-code-terminal-status" role="status">
      <span>{error ?? snapshot?.error ?? `Claude Code 已退出${snapshot?.exitCode === undefined ? "" : `（${snapshot.exitCode}）`}`}</span>
      <button type="button" onClick={onResume}><RotateCcw size={13} />继续会话</button>
    </div> : null}
  </>;
}

export function ClaudeCodeTerminalPane({ selection, onResume, headerActions }: {
  selection: ClaudeCodeSelection;
  onResume(): void;
  /** Controls pinned to the right end of the header, e.g. the SSH remote-files toggle. */
  headerActions?: React.ReactNode;
}): React.JSX.Element {
  return <section className="shell-surface claude-code-pane" aria-label="Claude Code 会话">
    {selection.error ? <div className="claude-code-empty" role="alert"><p>{selection.error}</p><button type="button" onClick={onResume}>重试</button></div>
      : selection.loading || !selection.session ? <div className="claude-code-empty"><LoaderCircle className="spin" size={20} /><span>正在打开 Claude Code…</span></div>
      : <NativeTerminal key={selection.session.id} sessionId={selection.session.id} onResume={onResume} />}
    <header className="claude-code-header window-drag-bar">
      <WindowDragBar />
      <Asterisk className="claude-code-brand-icon" size={20} />
      <span className="claude-code-title"><strong>{selection.session?.title ?? "Claude Code"}</strong><small title={selection.ssh?.remoteCwd}>{selection.ssh ? `SSH · ${selection.ssh.hostAlias} · ${selection.ssh.remoteCwd}` : "Claude Code · 原生终端"}</small></span>
      {selection.loading ? <LoaderCircle className="spin" size={16} /> : null}
      {headerActions}
    </header>
  </section>;
}
