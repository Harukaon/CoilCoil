import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { ClaudeCodeTerminalClipboard, writeClaudeCodeClipboard } from "../src/renderer/src/features/claude-code/claudeCodeTerminalClipboard.ts";
import { claudeCodeTerminalTarget } from "../src/renderer/src/features/claude-code/claudeCodeTerminalInput.ts";
import { ClaudeCodeStream } from "../src/renderer/src/features/claude-code/claudeCodeStream.ts";

const osc = (text: string, end = "\x07", selection = "c") => `\x1b]52;${selection};${Buffer.from(text).toString("base64")}${end}`;

test("Claude OSC 52 copies UTF-8 without reading the clipboard, across every chunk boundary", () => {
  for (const end of ["\x07", "\x1b\\", "\x9c"]) {
    const text = "\ufeffClaude 中文🙂\n第二行";
    const command = osc(text, end);
    for (let split = 0; split <= command.length; split++) {
      const copied: string[] = [];
      const clipboard = new ClaudeCodeTerminalClipboard((value) => copied.push(value));
      clipboard.write(command.slice(0, split));
      clipboard.write(command.slice(split));
      assert.deepEqual(copied, [text], `terminator ${JSON.stringify(end)}, split ${split}`);
    }
  }
  for (const selection of ["", "s", "p", "cp", "s0"]) {
    const copied: string[] = [];
    new ClaudeCodeTerminalClipboard((value) => copied.push(value)).write(osc("selection", "\x07", selection));
    assert.deepEqual(copied, ["selection"]);
  }
});

test("queries, aborted commands, invalid encodings and excessive payloads cannot replace the clipboard", () => {
  const copied: string[] = [];
  const clipboard = new ClaudeCodeTerminalClipboard((value) => copied.push(value));
  for (const invalid of [
    "\x1b]52;c;?\x07", "\x1b]52;c;not base64\x07", "\x1b]52;c;/w==\x07", "\x1b]52;c;A\x07",
    "\x1b]52;x;YQ==\x07", "\x1b]52;c;YQ==\x18", "\x1b]52;c;YQ==\x1a", "\x1b]52;c;YQ==\x1b[0m",
    `\x1b]52;c;${"Y".repeat(4 * 1024 * 1024 + 1)}\x07`,
  ]) clipboard.write(invalid);
  assert.deepEqual(copied, []);
  clipboard.write(osc(""));
  clipboard.write(osc("after invalid"));
  assert.deepEqual(copied, ["", "after invalid"]);
});

test("snapshots never copy, including an OSC or ESC completed by subsequent live output", () => {
  const copied: string[] = [];
  const data = osc("historical selection");
  for (let split = 1; split <= data.length; split++) {
    const clipboard = new ClaudeCodeTerminalClipboard((value) => copied.push(value));
    clipboard.write(data.slice(0, split), true);
    clipboard.write(data.slice(split));
    clipboard.write(osc("new selection"));
  }
  assert.deepEqual(copied, Array(data.length).fill("new selection"));
});

test("opaque VT strings cannot inject nested copy commands, and an aborted replay can start a new live OSC", () => {
  const copied: string[] = [];
  const clipboard = new ClaudeCodeTerminalClipboard((value) => copied.push(value));
  for (const introducer of ["\x1bP", "\x1bX", "\x1b^", "\x1b_", "\x90", "\x98", "\x9e", "\x9f"]) {
    clipboard.write(`${introducer}opaque${osc("nested")}\x1b\\`);
    clipboard.write(osc("outside"));
  }
  clipboard.write("\x1b]52;c;old", true);
  clipboard.write(osc("live after abandoned replay"));
  clipboard.write("\x9d52;c;YzE=\x9c");
  clipboard.write(osc("not primary", "\x07", "q"));
  assert.deepEqual(copied, [...Array(8).fill("outside"), "live after abandoned replay", "c1"]);
});

test("stream ordering deduplicates copies and discards replay side effects across resync and generations", () => {
  const copied: string[] = [];
  const clipboard = new ClaudeCodeTerminalClipboard((value) => copied.push(value));
  const stream = new ClaudeCodeStream(claudeCodeTerminalTarget({ write: () => {} }, clipboard), () => {});
  stream.snapshot({ generation: "g", sequence: 1, output: osc("old") });
  const event = { sessionId: "id", generation: "g", sequence: 2, data: osc("live") };
  stream.data(event);
  stream.data(event);
  stream.snapshot({ generation: "g", sequence: 3, output: osc("old") + osc("live") });
  stream.data({ ...event, sequence: 5, data: osc("after gap") });
  stream.snapshot({ generation: "g", sequence: 4, output: osc("replay") });
  stream.data({ ...event, sequence: 6, data: "\x1b]52;c;" });
  stream.snapshot({ generation: "new", sequence: 0, output: "" });
  stream.data({ ...event, sequence: 7, data: "YQ==\x07" });
  stream.data({ ...event, generation: "new", sequence: 1, data: osc("fresh") });
  assert.deepEqual(copied, ["live", "after gap", "fresh"]);
});

test("OSC is invisible to the actual xterm screen and queries emit no input", async () => {
  const { Terminal } = createRequire(import.meta.url)("@xterm/xterm") as typeof import("@xterm/xterm");
  const terminal = new Terminal({ cols: 40, rows: 4, allowProposedApi: true });
  const copied: string[] = [];
  const input: string[] = [];
  const data = terminal.onData((value) => input.push(value));
  const handler = terminal.parser.registerOscHandler(52, () => true);
  try {
    const target = claudeCodeTerminalTarget(terminal, new ClaudeCodeTerminalClipboard((value) => copied.push(value)));
    target.write(`before${osc("selected")}\x1b]52;c;?\x1b\\after`);
    await new Promise<void>((resolve) => terminal.write("", resolve));
    assert.equal(terminal.buffer.active.getLine(0)?.translateToString(true), "beforeafter");
    assert.deepEqual(copied, ["selected"]);
    assert.deepEqual(input, []);
  } finally { handler.dispose(); data.dispose(); terminal.dispose(); }
});

test("desktop copy uses native IPC even without browser access; remote never falls back to host", async () => {
  const copied: string[] = [];
  const desktop = { copyText: async (text: string) => { copied.push(text); } };
  const browser = { writeText: async () => { throw new Error("browser blocked"); } };
  await writeClaudeCodeClipboard("native", desktop, browser);
  assert.deepEqual(copied, ["native"]);
  await assert.rejects(writeClaudeCodeClipboard("remote", { ...desktop, isRemote: true }, browser), /browser blocked/);
  await assert.rejects(writeClaudeCodeClipboard("remote", { ...desktop, isRemote: true }), /剪贴板/);
  assert.deepEqual(copied, ["native"]);
  await writeClaudeCodeClipboard("remote client", { ...desktop, isRemote: true }, { writeText: async (text) => { copied.push(text); } });
  assert.deepEqual(copied, ["native", "remote client"]);
});
