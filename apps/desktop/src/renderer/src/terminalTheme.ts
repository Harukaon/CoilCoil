import type { ITheme, Terminal } from "@xterm/xterm";

export type TerminalThemeId = "auto" | "light" | "paper" | "dark" | "midnight";
type PaletteId = Exclude<TerminalThemeId, "auto">;

interface TerminalPalette {
  theme: ITheme & { background: string; foreground: string; green: string; blue: string; yellow: string };
}

export const TERMINAL_THEME_STORAGE_KEY = "coilcoil.terminal-theme";
export const TERMINAL_THEME_OPTIONS: ReadonlyArray<{ id: TerminalThemeId; name: string; description: string }> = [
  { id: "auto", name: "跟随界面", description: "随界面明暗自动切换。" },
  { id: "light", name: "浅色", description: "明亮白底，清晰的深色文字。" },
  { id: "paper", name: "暖纸", description: "米白底色，柔和的暖色文字。" },
  { id: "dark", name: "深色", description: "暖灰底色，低亮度显示。" },
  { id: "midnight", name: "深蓝", description: "蓝灰底色，冷色高亮。" },
];

const PALETTES: Record<PaletteId, TerminalPalette> = {
  light: { theme: {
    background: "#ffffff", foreground: "#24292f", cursor: "#24292f", cursorAccent: "#ffffff",
    selectionBackground: "#c8ddf4", selectionInactiveBackground: "#e0e7ee",
    black: "#24292f", red: "#b42324", green: "#1a7431", yellow: "#8a6400",
    blue: "#075fc3", magenta: "#8250b4", cyan: "#076b75", white: "#656d76",
    brightBlack: "#57606a", brightRed: "#cf222e", brightGreen: "#116329", brightYellow: "#795500",
    brightBlue: "#0969da", brightMagenta: "#9538a8", brightCyan: "#055d68", brightWhite: "#24292f",
  } },
  paper: { theme: {
    background: "#f5f0e6", foreground: "#40382e", cursor: "#8b512f", cursorAccent: "#f5f0e6",
    selectionBackground: "#dfd0b8", selectionInactiveBackground: "#e8dfd0",
    black: "#40382e", red: "#a83832", green: "#45672d", yellow: "#866000",
    blue: "#315e96", magenta: "#885180", cyan: "#276d6b", white: "#766b5b",
    brightBlack: "#756956", brightRed: "#b6382f", brightGreen: "#3b6425", brightYellow: "#795400",
    brightBlue: "#285d9e", brightMagenta: "#8b4480", brightCyan: "#1d6665", brightWhite: "#302a23",
  } },
  dark: { theme: {
    background: "#21211f", foreground: "#e3e0d9", cursor: "#dba58c", cursorAccent: "#21211f",
    selectionBackground: "#56564c", selectionInactiveBackground: "#41413a",
    black: "#444440", red: "#e78279", green: "#a3c98c", yellow: "#d8b96e",
    blue: "#8eafd5", magenta: "#c5a0d0", cyan: "#8fc5bc", white: "#e3e0d9",
    brightBlack: "#9f9c94", brightRed: "#f29b93", brightGreen: "#b9dda3", brightYellow: "#edcf88",
    brightBlue: "#abc9e9", brightMagenta: "#ddbae5", brightCyan: "#a9dfd4", brightWhite: "#f6f2e9",
  } },
  midnight: { theme: {
    background: "#1d2333", foreground: "#c8d2ed", cursor: "#a7bbef", cursorAccent: "#1d2333",
    selectionBackground: "#3b476a", selectionInactiveBackground: "#303a56",
    black: "#414b68", red: "#ed8291", green: "#a7c98a", yellow: "#dfbd7d",
    blue: "#8aaef4", magenta: "#b5a0eb", cyan: "#85cddd", white: "#c8d2ed",
    brightBlack: "#8c9aba", brightRed: "#ffa2af", brightGreen: "#bedfa1", brightYellow: "#f2d49a",
    brightBlue: "#a9c6ff", brightMagenta: "#d1bbff", brightCyan: "#a2e4ee", brightWhite: "#e5ebff",
  } },
};

export function storedTerminalTheme(): TerminalThemeId {
  let value: string | null = null;
  try { value = window.localStorage.getItem(TERMINAL_THEME_STORAGE_KEY); } catch { /* Storage may be disabled. */ }
  return TERMINAL_THEME_OPTIONS.find(option => option.id === value)?.id ?? "auto";
}

export function terminalPalette(id: TerminalThemeId, dark: boolean): TerminalPalette {
  return PALETTES[id === "auto" ? dark ? "dark" : "light" : id];
}

export function currentTerminalPalette(): TerminalPalette {
  return terminalPalette(storedTerminalTheme(), document.documentElement.dataset.theme === "dark");
}

/** CSS chrome and xterm always read the same palette. */
export function paintTerminalTheme(id = storedTerminalTheme()): void {
  const root = document.documentElement;
  const resolved = id === "auto" ? root.dataset.theme === "dark" ? "dark" : "light" : id;
  const { theme } = PALETTES[resolved];
  root.style.setProperty("--terminal-background", theme.background);
  root.style.setProperty("--terminal-foreground", theme.foreground);
  if (root.dataset.terminalTheme !== resolved) root.dataset.terminalTheme = resolved;
}

export function applyTerminalTheme(id: TerminalThemeId): void {
  try { window.localStorage.setItem(TERMINAL_THEME_STORAGE_KEY, id); } catch { /* Apply even if persistence is unavailable. */ }
  paintTerminalTheme(id);
}

/** Change only paint options: keep the process, buffer, input and scroll position. */
export function bindTerminalTheme(terminal: Pick<Terminal, "options">): () => void {
  const update = () => {
    const id = document.documentElement.dataset.terminalTheme as PaletteId;
    terminal.options.theme = { ...PALETTES[id].theme };
  };
  update();
  const observer = new MutationObserver(update);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-terminal-theme"] });
  return () => observer.disconnect();
}
