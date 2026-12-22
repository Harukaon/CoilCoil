import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SessionImageCleanup, shrinkSessionFile } from "../src/session-image-cleanup.ts";

const BIG = "A".repeat(600 * 1024);
const image = (data: string) => ({ type: "image", data, mimeType: "image/png" });
const lines = [
  '{"type":"session",  "id":"s1","cwd":"/tmp"}',
  JSON.stringify({ type: "message", id: "a", message: { role: "user", content: [{ type: "text", text: "行\u2028分隔 \"image\"" }, image(BIG)] } }),
  JSON.stringify({ type: "message", id: "b", message: { role: "toolResult", content: [image("small")], details: { generatedImages: [image(BIG)] } } }),
  "not json " + BIG + '"image"',
];
const old = new Date(Date.now() - 60 * 86_400_000);
const shrink = async () => ({ data: "tiny", mimeType: "image/jpeg" });

function fixture(t: { after(fn: () => void): void }, text = `${lines.join("\n")}\n`) {
  const directory = mkdtempSync(join(tmpdir(), "session-images-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "a.jsonl");
  writeFileSync(path, text);
  utimesSync(path, old, old);
  return { directory, path };
}

test("only large message images change; every other byte and the mtime stay", async (t) => {
  const { directory, path } = fixture(t);
  const result = await shrinkSessionFile(path, shrink);
  const after = readFileSync(path, "utf8").split("\n");
  assert.equal(result.images, 1);
  assert.ok(result.savedBytes > 500_000);
  assert.equal(after.length, 5);
  assert.deepEqual([after[0], after[2], after[3], after[4]], [lines[0], lines[2], lines[3], ""]);
  const expected = JSON.parse(lines[1]!);
  expected.message.content[1] = { type: "image", data: "tiny", mimeType: "image/jpeg" };
  assert.deepEqual(JSON.parse(after[1]!), expected);
  assert.equal(Math.round(statSync(path).mtimeMs / 1000), Math.round(old.getTime() / 1000));
  assert.deepEqual(readdirSync(directory), ["a.jsonl"]);
});

test("a session written to while being processed is left alone", async (t) => {
  const { directory, path } = fixture(t);
  const result = await shrinkSessionFile(path, async () => { appendFileSync(path, '{"type":"x"}\n'); return shrink(); });
  assert.equal(result.images, 0);
  assert.equal(readFileSync(path, "utf8"), `${lines.join("\n")}\n{"type":"x"}\n`);
  assert.deepEqual(readdirSync(directory), ["a.jsonl"]);
});

test("a failed conversion keeps the original and leaves no temporary file", async (t) => {
  const { directory, path } = fixture(t);
  await assert.rejects(shrinkSessionFile(path, async () => { throw new Error("boom"); }));
  assert.equal(readFileSync(path, "utf8"), `${lines.join("\n")}\n`);
  assert.deepEqual(readdirSync(directory), ["a.jsonl"]);
});

test("recent and open sessions are skipped", async (t) => {
  const { directory, path } = fixture(t);
  const recent = join(directory, "recent.jsonl");
  const open = join(directory, "open.jsonl");
  for (const file of [recent, open]) writeFileSync(file, readFileSync(path));
  utimesSync(open, old, old);
  const cleanup = new SessionImageCleanup(directory, (file) => file === open, (_path, error) => { throw error; }, shrink);
  let status = await cleanup.start();
  while (status.running) {
    await new Promise((resolve) => setTimeout(resolve, 5));
    status = await cleanup.status();
  }
  assert.equal(status.images, 1);
  assert.equal(status.processedFiles, 2);
  assert.equal(statSync(recent).size, statSync(open).size);
  assert.ok(statSync(path).size < statSync(open).size);
});
