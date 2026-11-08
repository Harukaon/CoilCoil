/**
 * 图片进历史之前缩到模型实际用得上的大小。
 *
 * Pi 自己也会缩图，但它的上限是「别让请求被拒」：2000×2000、base64 4.5MB。8–11 月
 * 的会话里 read 读进来的图有 2,073 张、共 1.07GB，占了会话文件的四成；952 张 PNG
 * 有一边超过 1568px，而 Claude 会把超过约 1568px 的图在它那边缩小，多出来的像素
 * 只是存储和每次上传的成本。门槛以下的图 Pi 原样保留，一张 1500px 的截图照样以
 * 1MB 多的 PNG 存进会话。
 *
 * 这里用 Pi 自己的 processImage 按更紧的上限再处理一遍：长边 1568px、base64 500KB。
 * 没超的原样不动；超出的先缩尺寸，再按 Pi 的顺序选编码——PNG 在前，只要 PNG 没超
 * 字节上限就用 PNG，否则换 JPEG（质量 80 起）。所以字节上限才是真正起作用的那个
 * 数：拿会话里 60 张真实截图试，1MB 只小 6%（几乎全留成 PNG），500KB 小 53%，
 * 300KB 小 61% 但画质损失更多。缩过的图带上 Pi 自己那句坐标换算说明，模型照样能
 * 把坐标对回原图。处理失败就保留原图，和 Pi 对工具返回图片的做法一致。
 *
 * 去重另存（按哈希把图片拆成单独文件）没有做：同一批会话里 1,952 张是不同的图，
 * 去重只能省 6%，却要改 Pi 的会话格式和所有读它的地方。
 */
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import { processImage, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

export const COILCOIL_IMAGE_RESIZE = { maxWidth: 1568, maxHeight: 1568, maxBytes: 500 * 1024 } as const;

type Block = TextContent | ImageContent | { type: string };

function isImage(block: Block): block is ImageContent {
  return block.type === "image" && typeof (block as ImageContent).data === "string";
}

/** Same contract as Pi's normalizeToolResultImages: the original array when nothing changed. */
export async function shrinkImages<T extends Block>(content: T[]): Promise<T[]> {
  if (!content.some(isImage)) return content;
  const result: Block[] = [];
  let changed = false;
  for (const block of content) {
    if (!isImage(block)) {
      result.push(block);
      continue;
    }
    const processed = await processImage(Buffer.from(block.data, "base64"), block.mimeType, {
      autoResizeImages: true,
      resizeOptions: COILCOIL_IMAGE_RESIZE,
    });
    if (!processed.ok || (processed.data === block.data && processed.mimeType === block.mimeType)) {
      result.push(block);
      continue;
    }
    result.push({ type: "image", data: processed.data, mimeType: processed.mimeType });
    if (processed.hints.length > 0) result.push({ type: "text", text: processed.hints.join("\n") });
    changed = true;
  }
  return changed ? (result as T[]) : content;
}

export default function imageLimitsExtension(pi: ExtensionAPI): void {
  pi.on("tool_result", async (event) => {
    const content = await shrinkImages(event.content);
    if (content === event.content) return undefined;
    // Replacing content makes Pi drop structured content unless it is handed back.
    return event.structuredContent === undefined ? { content } : { content, structuredContent: event.structuredContent };
  });
}
