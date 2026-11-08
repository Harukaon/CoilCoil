import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { claudeCodeTerminalKeyHandler, claudeCodeTerminalTarget } from "../src/renderer/src/features/claude-code/claudeCodeTerminalInput.ts";
import { ClaudeCodeStream } from "../src/renderer/src/features/claude-code/claudeCodeStream.ts";

function fixture(isMac = false) {
  const writes: string[] = [];
  const copies: string[] = [];
  let selected = "";
  const handler = claudeCodeTerminalKeyHandler({ isMac, selection: () => selected, copy: (text) => copies.push(text), write: (data) => writes.push(data) });
  const key = (options: Partial<Parameters<typeof handler>[0]> = {}) => {
    let prevented = false;
    const accepted = handler({ type: "keydown", key: "Enter", shiftKey: false, ctrlKey: false, altKey: false, metaKey: false,
      preventDefault: () => { prevented = true; }, stopPropagation: () => {}, ...options });
    return { accepted, prevented };
  };
  return { key, writes, copies, select: (text: string) => { selected = text; } };
}

test("Shift+Enter sends exactly one LF while Enter and composition keep xterm's input path", () => {
  const h = fixture();
  assert.deepEqual(h.key({ shiftKey: true }), { accepted: false, prevented: true });
  h.key({ type: "keypress", shiftKey: true });
  h.key({ type: "keyup", shiftKey: true });
  assert.deepEqual(h.writes, ["\n"]);
  assert.equal(h.key().accepted, true);
  assert.equal(h.key({ shiftKey: true, isComposing: true }).accepted, true);
  assert.equal(h.key({ shiftKey: true, keyCode: 229 }).accepted, true);
});

test("platform copy shortcuts use terminal selection without sending interrupt bytes", () => {
  for (const isMac of [true, false]) {
    const h = fixture(isMac);
    h.select("Claude 中文\nselected text");
    assert.equal(h.key({ key: "c", metaKey: isMac, ctrlKey: !isMac }).accepted, false);
    assert.deepEqual(h.copies, ["Claude 中文\nselected text"]);
    assert.deepEqual(h.writes, []);
  }
  const h = fixture();
  assert.equal(h.key({ key: "C", ctrlKey: true, shiftKey: true }).accepted, false);
  assert.deepEqual(h.copies, []);
  assert.equal(h.key({ key: "c", ctrlKey: true }).accepted, true, "Ctrl+C without selection still interrupts Claude");
});

test("system paste shortcuts bypass xterm bytes while preserving the native paste default", () => {
  for (const isMac of [true, false]) {
    const h = fixture(isMac);
    for (const type of ["keydown", "keypress", "keyup"]) {
      assert.deepEqual(h.key({ type, key: "v", metaKey: isMac, ctrlKey: !isMac }), { accepted: false, prevented: false });
    }
    if (!isMac) assert.deepEqual(h.key({ key: "V", ctrlKey: true, shiftKey: true }), { accepted: false, prevented: false });
    assert.deepEqual(h.key({ key: "Insert", shiftKey: true }), { accepted: false, prevented: false });
    assert.deepEqual(h.writes, []);
  }
});

test("replacement snapshots reset in the parser queue after already queued output", () => {
  const queue: string[] = [];
  const stream = new ClaudeCodeStream(claudeCodeTerminalTarget({ write: (data) => { queue.push(data); } }), () => {});
  stream.snapshot({ generation: "first", sequence: 1, output: "old" });
  stream.data({ sessionId: "id", generation: "first", sequence: 2, data: " pending" });
  stream.snapshot({ generation: "new", sequence: 0, output: "fresh" });
  assert.deepEqual(queue, ["\x18\x1bc", "old", " pending", "\x18\x1bc", "fresh"]);
  // Simulate xterm consuming its asynchronous write queue after the resnapshot.
  const rendered = queue.join("").split("\x18\x1bc").at(-1);
  assert.equal(rendered, "fresh");
});

test("queued snapshot reset cancels unfinished OSC/DCS/CSI in the actual xterm parser", async () => {
  // The browser terminal can parse without open(), so exercise our exact xterm
  // version without DOM mocks or depending on a different headless release.
  const { Terminal } = createRequire(import.meta.url)("@xterm/xterm") as typeof import("@xterm/xterm");
  for (const unfinished of ["\x1b]1234;partial", "\x1bPqpartial", "\x1b[31", "\x1b"]) {
    const terminal = new Terminal({ cols: 40, rows: 4, allowProposedApi: true });
    const payloads: string[] = [];
    terminal.parser.registerOscHandler(1234, (data) => { payloads.push(data); return true; });
    terminal.parser.registerDcsHandler({ final: "q" }, (data) => { payloads.push(data); return true; });
    try {
      const target = claudeCodeTerminalTarget(terminal);
      target.write(`stale${unfinished}`);
      target.reset();
      target.write("fresh");
      await new Promise<void>((resolve) => terminal.write("!", resolve));
      assert.equal(terminal.buffer.active.getLine(0)?.translateToString(true), "fresh!");
      assert.deepEqual(payloads, [], "abandoned control strings must be cancelled, not dispatched");
    } finally { terminal.dispose(); }
  }
});
