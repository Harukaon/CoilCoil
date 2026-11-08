import assert from "node:assert/strict";
import test from "node:test";
import { randomBytes } from "node:crypto";
import { crc32, deflateSync } from "node:zlib";
import imageLimitsExtension, { COILCOIL_IMAGE_RESIZE, shrinkImages } from "../extensions/image-limits.ts";

/** A real RGB PNG; `noise` makes it incompressible so its size, not its dimensions, is what is over the limit. */
function png(width: number, height: number, noise = false): string {
  const chunk = (type: string, data: Buffer): Buffer => {
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // bit depth
  header[9] = 2; // RGB
  const rows = Buffer.alloc((width * 3 + 1) * height);
  const random = noise ? randomBytes(rows.length) : undefined;
  for (let y = 0; y < height; y += 1) {
    const offset = y * (width * 3 + 1);
    for (let x = 0; x < width * 3; x += 1) {
      rows[offset + 1 + x] = random ? random[offset + 1 + x]! : (x + y) & 0xff;
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(rows)),
    chunk("IEND", Buffer.alloc(0)),
  ]).toString("base64");
}

function dimensions(base64: string, mimeType: string): { width: number; height: number } {
  const bytes = Buffer.from(base64, "base64");
  if (mimeType === "image/png") return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
  // JPEG: walk to the first SOF marker.
  for (let index = 2; index < bytes.length;) {
    const marker = bytes[index + 1]!;
    const length = bytes.readUInt16BE(index + 2);
    if (marker >= 0xc0 && marker <= 0xc3) return { height: bytes.readUInt16BE(index + 5), width: bytes.readUInt16BE(index + 7) };
    index += 2 + length;
  }
  throw new Error("no SOF marker");
}

test("超过 1568px 的截图缩到 1568，并带上 Pi 的坐标换算说明", async () => {
  const content = [{ type: "image" as const, data: png(3000, 1000), mimeType: "image/png" }];
  const result = await shrinkImages(content);
  assert.notEqual(result, content);
  const image = result[0] as { data: string; mimeType: string };
  const size = dimensions(image.data, image.mimeType);
  assert.ok(size.width <= COILCOIL_IMAGE_RESIZE.maxWidth && size.height <= COILCOIL_IMAGE_RESIZE.maxHeight, JSON.stringify(size));
  assert.match((result[1] as { text: string }).text, /original 3000x1000/);
});

test("尺寸没超、体积超过字节上限的图也会重新编码到上限以内", async () => {
  const original = png(1200, 1200, true);
  assert.ok(original.length > COILCOIL_IMAGE_RESIZE.maxBytes, `fixture is ${original.length} bytes`);
  const result = await shrinkImages([{ type: "image" as const, data: original, mimeType: "image/png" }]);
  const image = result[0] as { data: string };
  assert.ok(image.data.length < COILCOIL_IMAGE_RESIZE.maxBytes, `${image.data.length} bytes`);
});

test("本来就够小的图和没有图的结果原样返回", async () => {
  const small = [{ type: "image" as const, data: png(200, 100), mimeType: "image/png" }];
  assert.equal(await shrinkImages(small), small);
  const text = [{ type: "text" as const, text: "no images" }];
  assert.equal(await shrinkImages(text), text);
});

test("扩展只在有图被缩过时改返回，结构化内容原样交还", async () => {
  let handler: ((event: unknown) => Promise<unknown>) | undefined;
  imageLimitsExtension({ on: (_name: string, registered: typeof handler) => { handler = registered; } } as never);
  const structuredContent = { pageId: 1 };
  const changed = await handler!({
    type: "tool_result", toolName: "mcp", toolCallId: "c1", input: {}, isError: false, structuredContent,
    content: [{ type: "text", text: "screenshot" }, { type: "image", data: png(2400, 1600), mimeType: "image/png" }],
  }) as { content: Array<{ type: string }>; structuredContent: unknown };
  assert.equal(changed.structuredContent, structuredContent);
  assert.deepEqual(changed.content.map((block) => block.type), ["text", "image", "text"]);
  const untouched = await handler!({ type: "tool_result", toolName: "read", toolCallId: "c2", input: {}, isError: false,
    content: [{ type: "image", data: png(100, 100), mimeType: "image/png" }] });
  assert.equal(untouched, undefined);
});
