interface TerminalKey {
  type: string;
  key: string;
  shiftKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  metaKey: boolean;
  isComposing?: boolean;
  keyCode?: number;
  preventDefault(): void;
  stopPropagation(): void;
}

interface TerminalInput {
  isMac: boolean;
  selection(): string;
  copy(text: string): void;
  write(data: string): void;
}

/** Return false for host shortcuts, so xterm never sends their fallback bytes. */
export function claudeCodeTerminalKeyHandler(input: TerminalInput): (event: TerminalKey) => boolean {
  return (event) => {
    if (event.isComposing || event.keyCode === 229) return true;
    const paste = !event.altKey && (event.key.toLowerCase() === "v" && (input.isMac
      ? event.metaKey && !event.ctrlKey
      : event.ctrlKey && !event.metaKey)
      || event.key === "Insert" && event.shiftKey && !event.ctrlKey && !event.metaKey);
    // Let the browser's native paste event carry text/image data. In particular,
    // xterm would otherwise encode Ctrl+V as SYN and consume the default action.
    if (paste) return false;
    const newline = event.key === "Enter" && event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey;
    const selected = input.selection();
    const copy = event.key.toLowerCase() === "c" && !event.altKey && (input.isMac
      ? event.metaKey && !event.ctrlKey
      : event.ctrlKey && !event.metaKey && (event.shiftKey || Boolean(selected)));
    if (!newline && !copy) return true;
    event.preventDefault();
    event.stopPropagation();
    if (event.type === "keydown") {
      // LF is Claude's universal Ctrl+J newline; plain Enter remains CR/submit.
      if (newline) input.write("\n");
      else if (selected) input.copy(selected);
    }
    return false;
  };
}

/**
 * Cancel partial VT commands, then queue RIS beside xterm's asynchronous writes.
 * A reset for a replay first takes the size the replay was drawn at.
 */
export function claudeCodeTerminalTarget(
  terminal: { write(data: string): void; resize?(cols: number, rows: number): void },
  clipboard?: { write(data: string, replay?: boolean): void; reset(): void },
): { write(data: string, replay?: boolean): void; reset(cols?: number, rows?: number): void } {
  return {
    write: (data, replay) => { clipboard?.write(data, replay); terminal.write(data); },
    reset: (cols, rows) => {
      clipboard?.reset();
      if (cols && rows) terminal.resize?.(cols, rows);
      terminal.write("\x18\x1bc");
    },
  };
}
