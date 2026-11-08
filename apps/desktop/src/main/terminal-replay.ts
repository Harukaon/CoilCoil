/** A bounded raw PTY replay that never starts inside a VT control sequence. */
export const TERMINAL_REPLAY_LIMIT = 500_000;
const LINE_START_SEARCH = 8_192;

type ParseState = "ground" | "escape" | "csi" | "osc" | "osc-escape" | "string" | "string-escape";

/** Track framing only; xterm remains responsible for interpreting VT commands. */
function nextState(state: ParseState, code: number): ParseState {
  if (code === 0x18 || code === 0x1a || code === 0x9c) return "ground"; // CAN, SUB, ST
  if (state === "osc" || state === "osc-escape") {
    if (code === 7 || (state === "osc-escape" && code === 0x5c)) return "ground";
    return code === 0x1b ? "osc-escape" : "osc";
  }
  if (state === "string" || state === "string-escape") {
    if (state === "string-escape" && code === 0x5c) return "ground";
    return code === 0x1b ? "string-escape" : "string";
  }
  if (code === 0x1b) return "escape";
  if (code === 0x9b) return "csi";
  if (code === 0x9d) return "osc";
  if (code === 0x90 || code === 0x98 || code === 0x9e || code === 0x9f) return "string";
  if (state === "escape") {
    if (code === 0x5b) return "csi";
    if (code === 0x5d) return "osc";
    if (code === 0x50 || code === 0x58 || code === 0x5e || code === 0x5f) return "string";
    return code >= 0x30 && code <= 0x7e ? "ground" : state;
  }
  if (state === "csi") return code >= 0x40 && code <= 0x7e ? "ground" : state;
  return "ground";
}

function stateAfter(text: string, initial: ParseState, end = text.length): ParseState {
  let state = initial;
  for (let index = 0; index < end; index++) state = nextState(state, text.charCodeAt(index));
  return state;
}

/** Prefer complete lines, but do not mistake a newline inside OSC/DCS for one. */
export function trimToLineStart(text: string): string {
  let state: ParseState = "ground";
  for (let index = 0; index < Math.min(text.length, LINE_START_SEARCH); index++) {
    state = nextState(state, text.charCodeAt(index));
    if (state === "ground" && text[index] === "\n") return text.slice(index + 1);
  }
  return text;
}

interface Chunk { data: string; state: ParseState }

export class TerminalReplayBuffer {
  private readonly chunks: Chunk[] = [];
  private size = 0;
  private state: ParseState = "ground";
  private truncated = false;
  private cached: string | undefined;

  constructor(private readonly limit = TERMINAL_REPLAY_LIMIT) {}

  push(data: string): void {
    if (!data) return;
    let state = this.state;
    this.state = stateAfter(data, state);
    // A single huge write must not keep unbounded discarded output in memory.
    if (data.length > this.limit) {
      this.truncated = true;
      const offset = data.length - this.limit;
      state = stateAfter(data, state, offset);
      data = data.slice(offset);
    }
    this.chunks.push({ data, state });
    this.size += data.length;
    while (this.chunks.length > 1 && this.size - this.chunks[0]!.data.length >= this.limit) {
      this.truncated = true;
      this.size -= this.chunks.shift()!.data.length;
    }
    this.cached = undefined;
  }

  text(): string {
    if (this.cached === undefined) {
      const joined = this.chunks.map((chunk) => chunk.data).join("");
      const minimum = Math.max(0, joined.length - this.limit);
      let state = this.chunks[0]?.state ?? "ground";
      let start = 0;
      // Begin only in parser ground state. This also covers no-newline TUIs,
      // and sequences split across PTY chunks or the rolling replay boundary.
      for (; start < joined.length; start++) {
        const code = joined.charCodeAt(start);
        if (start >= minimum && state === "ground" && !(code >= 0xdc00 && code <= 0xdfff)) break;
        state = nextState(state, code);
      }
      const trimmed = joined.slice(start);
      this.cached = start > 0 || this.truncated ? trimToLineStart(trimmed) : trimmed;
    }
    return this.cached;
  }
}
