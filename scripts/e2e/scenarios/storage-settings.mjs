import { mkdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { crc32, deflateSync } from "node:zlib";

export const description = "存储空间：清理浏览器缓存不影响登录，旧会话图片可压缩且文字不变";

function noisePng(size) {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8;
  header[9] = 2;
  const rows = randomBytes((size * 3 + 1) * size);
  for (let y = 0; y < size; y += 1) rows[y * (size * 3 + 1)] = 0;
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", header), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]).toString("base64");
}

export async function run({ app, page, check, shot }) {
  const data = await app.evaluate(({ app: electronApp }) => electronApp.getPath("userData"));
  const sessions = join(data, "sessions");
  mkdirSync(sessions, { recursive: true });
  const file = join(sessions, "old.jsonl");
  writeFileSync(file, [
    { type: "session", version: 3, id: "old", timestamp: "2026-01-01T00:00:00.000Z", cwd: "/tmp" },
    { type: "message", id: "m1", parentId: null, message: { role: "user", content: [{ type: "text", text: "保留文字" }, { type: "image", mimeType: "image/png", data: noisePng(900) }], timestamp: 1 } },
  ].map((entry) => `${JSON.stringify(entry)}\n`).join(""));
  const old = new Date(Date.now() - 60 * 86_400_000);
  utimesSync(file, old, old);
  const before = statSync(file).size;

  // 登录状态放在内置浏览器的分区里，清缓存前后都要在。
  await app.evaluate(({ session }) => session.fromPartition("persist:coilcoil-browser").cookies.set({
    url: "https://example.com", name: "login", value: "yes", expirationDate: Date.now() / 1000 + 86_400,
  }));
  const cache = join(data, "Partitions", "coilcoil-browser", "Cache");
  mkdirSync(cache, { recursive: true });
  writeFileSync(join(cache, "e2e-filler"), Buffer.alloc(3 * 1024 * 1024));

  await page.getByRole("button", { name: "设置", exact: false }).first().click();
  await page.getByRole("button", { name: "存储空间" }).click();
  await page.getByText(/所有工作区合计 \d/).waitFor();
  await page.getByText(/共 \d+ MB/).waitFor();
  await shot("ready");

  await page.getByRole("button", { name: "清理缓存" }).click();
  await page.getByText("浏览器缓存已清理。").waitFor();
  const cookies = await app.evaluate(({ session }) => session.fromPartition("persist:coilcoil-browser").cookies.get({ name: "login" }));
  check("清理缓存后登录状态还在", cookies.length === 1);

  await page.getByRole("button", { name: "压缩旧图片" }).click();
  await page.getByRole("button", { name: "压缩", exact: true }).click();
  await page.getByText(/已压缩 1 张图片/).waitFor({ timeout: 30_000 });
  await shot("finished");
  const lines = readFileSync(file, "utf8").trimEnd().split("\n").map((line) => JSON.parse(line));
  check("旧图片变小", statSync(file).size < before, `${before} -> ${statSync(file).size}`);
  check("文字没有变化", lines.length === 2 && lines[1].message.content[0].text === "保留文字");
  check("会话时间没有变化", Math.abs(statSync(file).mtimeMs - old.getTime()) < 1000);
}
