import { processImage } from "@earendil-works/pi-coding-agent";
import { COILCOIL_IMAGE_RESIZE } from "@coilcoil/workflow/extensions/image-limits.js";

/** 把历史会话里的一张图缩到新图片现在使用的上限；处理不了就返回 undefined，保留原图。 */
export async function shrinkSessionImage(
  image: { data: string; mimeType: string },
): Promise<{ data: string; mimeType: string } | undefined> {
  const result = await processImage(Buffer.from(image.data, "base64"), image.mimeType, {
    autoResizeImages: true,
    resizeOptions: COILCOIL_IMAGE_RESIZE,
  });
  return result.ok ? { data: result.data, mimeType: result.mimeType } : undefined;
}
