import { copyFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { openRemoteClient } from "../harness.mjs";

export const description = "远程网页端 MP4 分段读取，关闭预览后停止访问";
export const launchOptions = { remote: true };

export async function run({ app, page, paths, remotePort, check }) {
  const path = join(paths.projA, "sample.MP4");
  copyFileSync(new URL("../fixtures/preview-bars.mp4", import.meta.url), path);
  const remote = await openRemoteClient({ app, page, remotePort });
  const result = await remote.evaluate(async (root) => {
    const { document } = await window.coilcoil.openFilePreview({ root, path: "sample.MP4" });
    const src = document.content;
    const range = await fetch(src, { headers: { Range: "bytes=4-11" } });
    const bytes = await range.arrayBuffer();
    const anonymous = await fetch(src, { credentials: "omit" });
    await window.coilcoil.closeFilePreview(document.id);
    const closed = await fetch(src);
    return {
      kind: document.kind, route: src.startsWith("/__remote/video/"), status: range.status,
      size: bytes.byteLength, segment: range.headers.get("Content-Range"),
      anonymous: anonymous.headers.get("Content-Type"), closed: closed.status,
    };
  }, paths.projA);
  check("远端播放地址可按字节读取", result.kind === "video" && result.route && result.status === 206
    && result.size === 8 && result.segment === `bytes 4-11/${statSync(path).size}`, JSON.stringify(result));
  check("未配对请求无法读取内容", result.anonymous?.includes("text/html"), JSON.stringify(result));
  check("关闭后旧链接失效", result.closed === 404, JSON.stringify(result));
}
