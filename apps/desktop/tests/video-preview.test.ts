import assert from "node:assert/strict";
import { mkdtemp, open, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { closeFilePreview, closeOwnerFilePreviews, openFilePreview, previewKind, previewVideoRequest } from "../src/main/file-preview.ts";
import { DESKTOP_VIDEO_PREFIX, REMOTE_VIDEO_PREFIX, videoResponse } from "../src/main/video-preview.ts";

async function fixture(t: test.TestContext, ownerId: number | string = 56, size = 10, forceText = false) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "coilcoil-preview-video-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "我的视频 #1.MP4");
  const file = await open(path, "w");
  await file.write("0123456789");
  if (size > 10) await file.write("tail", size - 4);
  await file.close();
  let gone: (() => void) | undefined;
  const owner = {
    id: ownerId, alive: () => true, send: () => undefined,
    onGone(callback: () => void) { gone = callback; return () => { gone = undefined; }; },
  };
  const result = await openFilePreview(owner, { root, path, forceText }, async () => ({ root, path }));
  const doc = result.document!;
  t.after(() => closeFilePreview(owner.id, doc.id));
  return { root, path, doc, url: doc.content, destroy: () => gone?.() };
}

test("MP4 opens as a read-only opaque video URL, with no bytes, data URI or local path in the source", async (t) => {
  const { doc, url } = await fixture(t);
  assert.equal(previewKind("clip.Mp4", false), "video");
  assert.equal(previewKind("clip.mp4.zip", false), undefined);
  assert.equal(previewKind("clip.mp4", true), "text");
  assert.equal(doc.kind, "video");
  assert.equal(doc.editable, false);
  assert.equal(doc.truncated, false);
  assert.ok(url.startsWith(DESKTOP_VIDEO_PREFIX));
  assert.ok(url.endsWith(".mp4"));
  assert.ok(url.length < 150);
  assert.ok(!url.includes(doc.name) && !url.includes(doc.path));
});

test("GET, HEAD, open-ended, suffix and bounded ranges serve byte-accurate MP4 responses", async (t) => {
  const { url } = await fixture(t);
  for (const [range, contentRange, expected] of [
    [undefined, null, "0123456789"],
    ["bytes=0-1", "bytes 0-1/10", "01"],
    ["bytes=6-", "bytes 6-9/10", "6789"],
    ["bytes=-2", "bytes 8-9/10", "89"],
    ["bytes=3-5", "bytes 3-5/10", "345"],
    ["bytes=8-90", "bytes 8-9/10", "89"],
    ["bytes=-22", "bytes 0-9/10", "0123456789"],
  ] as const) {
    const response = videoResponse(await previewVideoRequest("desktop", url, "GET", range));
    assert.equal(response.status, range ? 206 : 200);
    assert.equal(response.headers.get("content-type"), "video/mp4");
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.get("accept-ranges"), "bytes");
    assert.equal(response.headers.get("content-length"), String(expected.length));
    assert.equal(response.headers.get("content-range"), contentRange);
    assert.equal(await response.text(), expected);
  }
  const head = videoResponse(await previewVideoRequest("desktop", url, "HEAD"));
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("content-length"), "10");
  assert.equal(head.body, null);
});

test("invalid or unsatisfiable byte ranges and write requests return no file contents", async (t) => {
  const { url } = await fixture(t);
  for (const range of ["bytes=-", "bytes=11-", "bytes=5-3", "bytes=-0", "bytes=0-2,6-8", "bytes=9007199254740992-", "items=1-2"]) {
    const reply = await previewVideoRequest("desktop", url, "GET", range);
    assert.equal(reply.status, 416);
    assert.equal(reply.headers["Content-Range"], "bytes */10");
    assert.equal(reply.body, undefined);
  }
  assert.equal((await previewVideoRequest("desktop", url, "POST")).status, 405);
});

test("a sparse large video can seek to its end without buffering it, and cancellation closes the stream", async (t) => {
  const size = 96 * 1024 * 1024;
  const { doc, url } = await fixture(t, 57, size);
  assert.equal(doc.truncated, false);
  const tail = videoResponse(await previewVideoRequest("desktop", url, "GET", "bytes=-4"));
  assert.equal(await tail.text(), "tail");
  const reply = await previewVideoRequest("desktop", url, "GET", "bytes=0-");
  const stream = reply.body!;
  const reader = videoResponse(reply).body!.getReader();
  assert.ok((await reader.read()).value!.length < size);
  const closed = new Promise<void>((resolve) => stream.once("close", resolve));
  await reader.cancel();
  await closed;
  assert.ok(stream.bytesRead < size);
  assert.ok(stream.closed);
});

test("force-text mode caps MP4 at the text limit and never enables editing or a video endpoint", async (t) => {
  const { doc } = await fixture(t, 58, 24 * 1024 * 1024, true);
  assert.equal(doc.kind, "text");
  assert.equal(doc.truncated, true);
  assert.equal(doc.editable, false);
  assert.equal(doc.content.length, 2 * 1024 * 1024);
  assert.equal(doc.content.slice(0, 10), "0123456789");
  assert.equal((await previewVideoRequest("desktop", DESKTOP_VIDEO_PREFIX + doc.id + "/bad.mp4", "GET")).status, 404);
});

test("cancelling a request releases that stream without revoking the next seek", async (t) => {
  const { url } = await fixture(t, 67, 24 * 1024 * 1024);
  const request = new AbortController();
  const reply = await previewVideoRequest("desktop", url, "GET", "bytes=0-", request.signal);
  const reader = videoResponse(reply).body!.getReader();
  await reader.read();
  request.abort();
  await assert.rejects(reader.closed, { name: "AbortError" });
  assert.equal(reply.body?.destroyed, true);
  const next = videoResponse(await previewVideoRequest("desktop", url, "GET", "bytes=-4"));
  assert.equal(await next.text(), "tail");
});

test("only live preview capabilities work and a closed owner interrupts reads immediately", async (t) => {
  const { url, doc, destroy } = await fixture(t, 60, 24 * 1024 * 1024);
  for (const invalid of [url + "?path=/other", url + "/../../other.mp4", url.replace(doc.id, "not-a-preview"), doc.path]) {
    assert.equal((await previewVideoRequest("desktop", invalid, "GET")).status, 404);
  }
  assert.equal((await previewVideoRequest("remote", url, "GET")).status, 404);
  closeFilePreview(999, doc.id);
  const reply = await previewVideoRequest("desktop", url, "GET");
  assert.equal(reply.status, 200);
  const reader = videoResponse(reply).body!.getReader();
  await reader.read();
  const done = reader.closed;
  destroy();
  await assert.rejects(done, { name: "AbortError" });
  assert.equal((await previewVideoRequest("desktop", url, "GET")).status, 404);
});

test("remote owner cannot consume a desktop preview and disconnect revokes remote playback", async (t) => {
  const { url } = await fixture(t, "remote:one");
  assert.ok(url.startsWith(REMOTE_VIDEO_PREFIX));
  assert.equal((await previewVideoRequest("desktop", url.replace(REMOTE_VIDEO_PREFIX, DESKTOP_VIDEO_PREFIX), "GET")).status, 404);
  closeOwnerFilePreviews("remote:two");
  assert.equal((await previewVideoRequest("remote", url, "HEAD")).status, 200);
  closeOwnerFilePreviews("remote:one");
  assert.equal((await previewVideoRequest("remote", url, "GET")).status, 404);
});

test("replacing a previewed path with a symlink cannot redirect a seek", async (t) => {
  const { root, path, url } = await fixture(t);
  const other = join(root, "secret.txt");
  await writeFile(other, "secret");
  await rename(path, path + ".old");
  await symlink(other, path);
  assert.equal((await previewVideoRequest("desktop", url, "GET", "bytes=0-1")).status, 404);
});
