import assert from "node:assert/strict";
import test from "node:test";
import { bindClaudeCodeTerminalAttachments, claudeAttachmentFileInput, quoteClaudeAttachmentPaths } from "../src/renderer/src/features/claude-code/claudeCodeTerminalAttachments.ts";
import type { ClaudeCodeAttachmentInput, ClaudeCodeAttachmentResult } from "../src/shared/claude-code.ts";

async function until(predicate: () => boolean): Promise<void> {
  for (let i = 0; i < 100; i += 1) { if (predicate()) return; await new Promise<void>((done) => setImmediate(done)); }
  assert.fail("attachment operation did not settle");
}
function elementFixture() {
  const handlers = new Map<string, (event: any) => void>();
  const element = { addEventListener(type: string, handler: (event: any) => void, capture: boolean) { assert.equal(capture, true); handlers.set(type, handler); },
    removeEventListener(type: string) { handlers.delete(type); } } as unknown as HTMLElement;
  const emit = (type: string, data: Record<string, unknown>) => {
    let prevented = false, stopped = false;
    handlers.get(type)?.({ ...data, preventDefault() { prevented = true; }, stopPropagation() { stopped = true; }, stopImmediatePropagation() { stopped = true; } });
    return { prevented, stopped };
  };
  return { element, emit, handlers };
}
const result = (paths = ["/remote/private/screenshot.png"]): ClaudeCodeAttachmentResult => ({ sessionId: "session", generation: "generation", paths });

test("browser image paste uploads this device's File bytes, never host clipboard/path, then pastes without Enter", async () => {
  const dom = elementFixture(), pasted: string[] = [], inputs: ClaudeCodeAttachmentInput[][] = [];
  let hostReads = 0;
  const dispose = bindClaudeCodeTerminalAttachments({ ...dom, sessionId: "session", getGeneration: () => "generation", terminal: { paste: (text) => pasted.push(text), focus() {} }, report: (error) => assert.fail(String(error)),
    api: { isRemote: true, filePath() { hostReads += 1; return "/host/private-file"; }, prepareClaudeCodeClipboardImage: async () => { hostReads += 1; return result(); },
      prepareClaudeCodeAttachments: async (_id, _generation, files) => { inputs.push(files); return result(); } } });
  const file = new File([Buffer.from("local screenshot bytes")], "screen.png", { type: "image/png" });
  const event = dom.emit("paste", { clipboardData: { files: [file], getData: () => "" } });
  await until(() => pasted.length === 1);
  assert.equal(event.prevented, true); assert.equal(event.stopped, true); assert.equal(hostReads, 0);
  assert.deepEqual(inputs[0], [{ kind: "data", name: "screen.png", mimeType: "image/png", dataBase64: Buffer.from("local screenshot bytes").toString("base64") }]);
  assert.equal(pasted[0], " '/remote/private/screenshot.png' "); assert.doesNotMatch(pasted[0]!, /[\r\n]/);
  dispose(); assert.equal(dom.handlers.size, 0);
});

test("ordinary text paste remains entirely with xterm and empty browser paste never reads host clipboard", async () => {
  const dom = elementFixture(); let requests = 0;
  const dispose = bindClaudeCodeTerminalAttachments({ ...dom, sessionId: "session", getGeneration: () => "generation", terminal: { paste() { assert.fail("unexpected paste"); }, focus() {} }, report: assert.fail,
    api: { isRemote: true, filePath() { assert.fail("unexpected path read"); }, prepareClaudeCodeClipboardImage: async () => { requests += 1; return result(); }, prepareClaudeCodeAttachments: async () => { requests += 1; return result(); } } });
  assert.equal(dom.emit("paste", { clipboardData: { files: [], getData: () => "text\nkeeps xterm bracketed paste" } }).prevented, false);
  assert.equal(dom.emit("paste", { clipboardData: { files: [], getData: () => "" } }).prevented, false);
  assert.equal(requests, 0); dispose();
});

test("native file drops use Electron paths and quote spaces/apostrophes safely", async () => {
  const dom = elementFixture(), pasted: string[] = [], inputs: ClaudeCodeAttachmentInput[][] = [];
  const path = "/project/a 'quoted file.txt";
  const dispose = bindClaudeCodeTerminalAttachments({ ...dom, sessionId: "session", getGeneration: () => "generation", terminal: { paste: (text) => pasted.push(text), focus() {} }, report: assert.fail,
    api: { filePath: () => path, prepareClaudeCodeClipboardImage: async () => undefined, prepareClaudeCodeAttachments: async (_id, _generation, files) => { inputs.push(files); return result([path]); } } });
  const file = new File(["content"], "a 'quoted file.txt");
  assert.equal(dom.emit("dragover", { dataTransfer: { types: ["Files"] } }).prevented, true);
  assert.equal(dom.emit("drop", { dataTransfer: { files: [file], items: [] } }).prevented, true);
  await until(() => pasted.length === 1);
  assert.deepEqual(inputs, [[{ kind: "path", path }]]);
  assert.equal(pasted[0], ` ${quoteClaudeAttachmentPaths([path])} `); assert.doesNotMatch(pasted[0]!, /[\r\n]/); dispose();
});

test("native screenshot fallback only runs on an empty native paste event", async () => {
  const dom = elementFixture(), pasted: string[] = []; let reads = 0;
  const dispose = bindClaudeCodeTerminalAttachments({ ...dom, sessionId: "session", getGeneration: () => "generation", terminal: { paste: (text) => pasted.push(text), focus() {} }, report: assert.fail,
    api: { filePath: () => "", prepareClaudeCodeClipboardImage: async () => { reads += 1; return result(["/private/cache/shot.png"]); }, prepareClaudeCodeAttachments: async () => { assert.fail("unexpected File upload"); } } });
  dom.emit("paste", { clipboardData: { files: [], getData: () => "ordinary text" } }); assert.equal(reads, 0);
  dom.emit("paste", { clipboardData: { files: [], getData: () => "" } });
  await until(() => pasted.length === 1); assert.equal(reads, 1); dispose();
});

test("an upload error, directory drop, or generation switch never inserts a bad or stale path", async () => {
  const dom = elementFixture(), pasted: string[] = [], errors: unknown[] = [];
  let generation = "generation", release!: (value: ClaudeCodeAttachmentResult) => void, started = false;
  const dispose = bindClaudeCodeTerminalAttachments({ ...dom, sessionId: "session", getGeneration: () => generation, terminal: { paste: (text) => pasted.push(text), focus() {} }, report: (error) => errors.push(error),
    api: { isRemote: true, filePath: () => "", prepareClaudeCodeClipboardImage: async () => undefined, prepareClaudeCodeAttachments: async () => { started = true; return new Promise((resolve) => { release = resolve; }); } } });
  const file = new File(["data"], "file.txt");
  dom.emit("drop", { dataTransfer: { files: [file], items: [{ webkitGetAsEntry: () => ({ isDirectory: true }) }] } }); assert.equal(errors.length, 1); assert.equal(started, false);
  dom.emit("drop", { dataTransfer: { files: [file], items: [] } }); await until(() => started);
  generation = "new-generation"; release(result());
  await new Promise<void>((done) => setImmediate(done)); assert.deepEqual(pasted, []); dispose();
  const next = elementFixture();
  const stop = bindClaudeCodeTerminalAttachments({ ...next, sessionId: "session", getGeneration: () => "generation", terminal: { paste: (text) => pasted.push(text), focus() {} }, report: (error) => errors.push(error),
    api: { isRemote: true, filePath: () => "", prepareClaudeCodeClipboardImage: async () => undefined, prepareClaudeCodeAttachments: async () => { throw new Error("upload failed"); } } });
  next.emit("drop", { dataTransfer: { files: [file], items: [] } }); await until(() => errors.length === 2); assert.deepEqual(pasted, []); stop();
});

test("file name controls and returned path controls are rejected", async () => {
  assert.throws(() => quoteClaudeAttachmentPaths(["/a\nwhoami"]), /路径无效/);
  await assert.rejects(claudeAttachmentFileInput(new File([""], "bad\nname.png"), { isRemote: true } as never), /控制字符/);
});

test("Claude image attachment receives one exact unquoted path when bracketed paste is enabled", async () => {
  const dom = elementFixture(), pasted: string[] = [], path = "/remote/private/screen 'shot.png";
  const dispose = bindClaudeCodeTerminalAttachments({ ...dom, sessionId: "session", getGeneration: () => "generation", terminal: { modes: { bracketedPasteMode: true }, paste: (text) => pasted.push(text), focus() {} }, report: assert.fail,
    api: { isRemote: true, filePath: () => "", prepareClaudeCodeClipboardImage: async () => undefined, prepareClaudeCodeAttachments: async () => result([path]) } });
  dom.emit("paste", { clipboardData: { files: [new File(["image"], "screen.png", { type: "image/png" })], getData: () => "" } });
  await until(() => pasted.length === 1);
  assert.equal(pasted[0], path, "no quotes or spaces are added around the image path");
  assert.doesNotMatch(pasted[0]!, /[\r\n]/); dispose();
});

test("multiple Claude images use individual bracketed pastes while ordinary files retain safe quoting", async () => {
  const dom = elementFixture(), pasted: string[] = [], paths = ["/remote/image one.PNG", "/remote/notes 'a.txt", "/remote/image-two.webp"];
  const dispose = bindClaudeCodeTerminalAttachments({ ...dom, sessionId: "session", getGeneration: () => "generation", terminal: { modes: { bracketedPasteMode: true }, paste: (text) => pasted.push(text), focus() {} }, report: assert.fail,
    api: { isRemote: true, filePath: () => "", prepareClaudeCodeClipboardImage: async () => undefined, prepareClaudeCodeAttachments: async () => result(paths) } });
  dom.emit("drop", { dataTransfer: { files: [new File(["x"], "anything")], items: [] } });
  await until(() => pasted.length === 3);
  assert.deepEqual(pasted, [paths[0], ` ${quoteClaudeAttachmentPaths([paths[1]!])} `, paths[2]]);
  assert.ok(pasted.every((value) => !/[\r\n]/.test(value))); dispose();
});
