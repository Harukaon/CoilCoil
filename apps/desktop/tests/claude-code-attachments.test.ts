import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, truncate, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { claudeAttachmentChunks, createClaudeAttachmentDirectory, saveClaudeAttachment, validateClaudeAttachments } from "../src/main/claude-code-attachments.ts";
import { MAX_CLAUDE_CODE_ATTACHMENT_BYTES } from "../src/shared/claude-code.ts";

test("local files retain their canonical path, clipboard images become private managed artifacts", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "coil-attachments-")); t.after(() => rm(directory, { recursive: true, force: true }));
  const original = join(directory, "a ' quoted.txt"); await writeFile(original, "original");
  const inputs = await validateClaudeAttachments([{ kind: "path", path: original }, { kind: "data", name: "image.png", dataBase64: Buffer.from("image bytes").toString("base64") }], true);
  assert.equal(await saveClaudeAttachment(join(directory, "cache"), inputs[0]!), await realpath(original));
  const image = await saveClaudeAttachment(join(directory, "cache"), inputs[1]!);
  assert.equal(await readFile(image, "utf8"), "image bytes");
  if (process.platform !== "win32") { assert.equal((await stat(image)).mode & 0o777, 0o600); assert.equal((await stat(join(directory, "cache"))).mode & 0o777, 0o700); }
  const chunks: Buffer[] = []; for await (const chunk of claudeAttachmentChunks(inputs[0]!)) chunks.push(chunk);
  assert.equal(Buffer.concat(chunks).toString(), "original");
});

test("remote browser paths, folders, oversized files, malformed base64 and control characters fail before insertion", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "coil-attachments-errors-")); t.after(() => rm(directory, { recursive: true, force: true }));
  await assert.rejects(validateClaudeAttachments([{ kind: "path", path: directory }], false), /浏览器/);
  await assert.rejects(validateClaudeAttachments([{ kind: "path", path: directory }], true), /文件夹/);
  const large = join(directory, "large.dat"); await writeFile(large, ""); await truncate(large, MAX_CLAUDE_CODE_ATTACHMENT_BYTES + 1);
  await assert.rejects(validateClaudeAttachments([{ kind: "path", path: large }], true), /20 MiB/);
  await assert.rejects(validateClaudeAttachments([{ kind: "data", name: "image.png", dataBase64: "!!!!" }], true), /无效/);
  await assert.rejects(validateClaudeAttachments([{ kind: "data", name: "bad\nname.png", dataBase64: "" }], true), /无效/);
  await assert.rejects(validateClaudeAttachments([{ kind: "path", path: `${directory}/bad\nname` }], true), /路径无效/);
  await assert.rejects(validateClaudeAttachments([], true), /1–10/);
  await mkdir(join(directory, "folder"));
});

test("binary chunks remain below the SSH protocol bound and preserve exact bytes", async () => {
  const data = Buffer.alloc(130_000); for (let i = 0; i < data.length; i += 1) data[i] = i % 251;
  const chunks: Buffer[] = []; for await (const chunk of claudeAttachmentChunks({ name: "image.png", size: data.length, data })) { assert.ok(chunk.length <= 48 * 1024); chunks.push(chunk); }
  assert.deepEqual(Buffer.concat(chunks), data);
});

test("long Unicode names are bounded by UTF-8 bytes while image extensions survive", async () => {
  const [attachment] = await validateClaudeAttachments([{ kind: "data", name: `${"截图".repeat(100)}.png`, dataBase64: "" }], true);
  assert.ok(Buffer.byteLength(attachment!.name) <= 180);
  assert.ok(attachment!.name.endsWith(".png"));
  assert.equal(attachment!.name.includes("\ufffd"), false);
});

test("managed screenshots use unique private OS temporary directories and reject a symlink replacement", async (t) => {
  const first = await createClaudeAttachmentDirectory(), second = await createClaudeAttachmentDirectory();
  t.after(() => Promise.all([rm(first, { recursive: true, force: true }), rm(second, { recursive: true, force: true })]));
  const prefix = join(await realpath(tmpdir()), "coilcoil-claude-attachments-");
  assert.ok(first.startsWith(prefix)); assert.ok(second.startsWith(prefix)); assert.notEqual(first, second);
  const [attachment] = await validateClaudeAttachments([{ kind: "data", name: "shot.png", dataBase64: Buffer.from("screenshot").toString("base64") }], true);
  const path = await saveClaudeAttachment(first, attachment!);
  assert.equal(await readFile(path, "utf8"), "screenshot");
  if (process.platform !== "win32") {
    assert.equal((await stat(first)).mode & 0o777, 0o700);
    const link = join(first, "pretend-private"); await symlink(second, link);
    await assert.rejects(saveClaudeAttachment(link, attachment!), /临时目录/);
  }
});
