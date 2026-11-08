const MAX_OSC_CHARACTERS = 4 * 1024 * 1024;

/** Write on this device. A browser client must never fall back to the host's clipboard. */
export async function writeClaudeCodeClipboard(
  text: string,
  desktop: { isRemote?: boolean; copyText(text: string): Promise<void> },
  browser?: Pick<Clipboard, "writeText">,
): Promise<void> {
  if (!desktop.isRemote) return desktop.copyText(text);
  if (!browser) throw new Error("浏览器不允许访问本机剪贴板，请允许剪贴板权限后重试。");
  await browser.writeText(text);
}

/**
 * Observe ordered PTY bytes before xterm's asynchronous render queue. OSC 52 is
 * write-only here: queries never read or send the user's clipboard to the PTY.
 * Remember where an escape began so a replay's partial OSC cannot copy later.
 */
export class ClaudeCodeTerminalClipboard {
  private state: "ground" | "escape" | "osc" | "oscEscape" | "csi" | "string" | "stringEscape" = "ground";
  private live = false;
  private escapeLive = false;
  private payload = "";
  private overflow = false;

  constructor(private readonly copy: (text: string) => void) {}

  reset(): void {
    this.state = "ground";
    this.live = false;
    this.escapeLive = false;
    this.payload = "";
    this.overflow = false;
  }

  write(data: string, replay = false): void {
    for (const character of data) {
      const code = character.charCodeAt(0);
      if (code === 0x18 || code === 0x1a) { this.reset(); continue; }
      // DCS, SOS, PM and APC carry opaque data, not nested clipboard commands.
      // Do not unwrap tmux/file/graphics protocols or scan their payload as VT.
      if (this.state === "string" || this.state === "stringEscape") {
        if (code === 0x9c || this.state === "stringEscape" && character === "\\") this.reset();
        else this.state = code === 0x1b ? "stringEscape" : "string";
        continue;
      }
      if (code === 0x9d) { this.start(!replay); continue; }
      if (code === 0x90 || code === 0x98 || code === 0x9e || code === 0x9f) { this.reset(); this.state = "string"; continue; }
      if (code === 0x9b) { this.reset(); this.state = "csi"; continue; }
      if (this.state === "osc") {
        if (replay) this.live = false;
        if (code === 7 || code === 0x9c) { this.finish(); this.state = "ground"; }
        else if (code === 0x1b) { this.state = "oscEscape"; this.escapeLive = !replay; }
        else if (code >= 0x20 && (code <= 0x7f || code >= 0xa0)) {
          if (this.live && !this.overflow) {
            if (this.payload.length + character.length <= MAX_OSC_CHARACTERS) this.payload += character;
            else { this.payload = ""; this.overflow = true; }
          }
        } else if (code >= 0x80 && code < 0xa0) this.reset();
        continue;
      }
      if (this.state === "oscEscape") {
        if (replay) this.live = false;
        if (character === "\\") { this.finish(); this.state = "ground"; continue; }
        // An unrelated ESC cancels this clipboard command, rather than copying
        // an unterminated payload. It can also introduce a new VT command.
        this.payload = "";
        this.state = "escape";
        // This ESC may belong to a new live command even when the abandoned
        // OSC began in a replay; keep its provenance separate from the old OSC.
      }
      if (code === 0x1b) { this.state = "escape"; this.escapeLive = !replay; }
      else if (this.state === "escape") {
        if (character === "]") this.start(this.escapeLive && !replay);
        else if (character === "P" || character === "X" || character === "^" || character === "_") { this.reset(); this.state = "string"; }
        else if (character === "[") { this.reset(); this.state = "csi"; }
        else if (code === 0x7f) continue;
        else if (code >= 0x20 || code === 0x9c) this.reset();
      } else if (this.state === "csi") {
        if (code >= 0x40 && code <= 0x7e || code === 0x9c) this.reset();
      }
    }
  }

  private start(live: boolean): void {
    this.state = "osc";
    this.live = live;
    this.payload = "";
    this.overflow = false;
  }

  private finish(): void {
    const payload = this.payload;
    this.payload = "";
    if (!this.live || this.overflow) return;
    const match = /^0*52;([cpsq0-7]*);([A-Za-z0-9+/]*={0,2})$/.exec(payload);
    // '?' and malformed data are intentionally ignored, never read or cleared.
    if (!match || match[2]!.length % 4 === 1) return;
    // This host bridge has clipboard/primary/select support. A secondary-only
    // or cut-buffer-only command must not overwrite an unrelated clipboard.
    if (match[1] && !/[cps]/.test(match[1])) return;
    try {
      const bytes = Uint8Array.from(atob(match[2]!), (character) => character.charCodeAt(0));
      const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
      this.copy(text);
    } catch { /* Invalid base64 / UTF-8 must not destroy a previous clipboard. */ }
  }
}
