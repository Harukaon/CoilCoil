import { copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const description = "对话文件路径复用预览，修饰键另开，MP4 播放和跳转，草稿保留";

export async function run({ ui, page, paths, check, shot }) {
  const root = paths.projA;
  const names = ["one.txt", "two.txt", "three.txt", "sample.mp4"];
  for (const name of names.slice(0, 3)) writeFileSync(join(root, name), name);
  copyFileSync(new URL("../fixtures/preview-bars.mp4", import.meta.url), join(root, "sample.mp4"));
  await ui.newConversation("projA");
  await ui.send([{ text: "工具返回\n\n" + names.map((name) => `[${name}](${join(root, name)})`).join(" · ") }], "文件预览");
  const open = async (name, separate = false) => {
    const link = page.locator(`.markdown-file-link[data-file-path$="/${name}"]`).last();
    await link.click({ modifiers: separate ? ["ControlOrMeta"] : [], timeout: 5000 });
  };
  const tabs = async () => (await ui.browserTabs()).map((tab) => tab.label);
  const text = (name) => page.locator(".inline-file-preview .text-preview", { hasText: name }).waitFor({ timeout: 5000 });
  await open("one.txt");
  await text("one.txt");
  await open("two.txt");
  await text("two.txt");
  check("连续点文件只保留一个临时预览", (await tabs()).join() === "two.txt", JSON.stringify(await tabs()));
  await open("one.txt", true);
  await text("one.txt");
  await open("three.txt");
  await text("three.txt");
  check("修饰键另开的文件保留，普通点击只替换临时页", (await tabs()).join() === "three.txt,one.txt", JSON.stringify(await tabs()));
  await open("one.txt", true);
  await text("one.txt");
  check("重复另开同一文件只激活原标签", (await tabs()).length === 2);
  await open("sample.mp4");
  const player = page.locator("video.video-preview");
  await player.waitFor({ timeout: 6000 });
  const ready = await ui.waitFor(() => player.evaluate((video) => video.readyState >= 1 && video.videoWidth === 320).catch(() => false), 5000);
  check("MP4 元数据和播放器可用", ready, await page.locator(".inline-file-preview").innerText());
  if (!ready) return;
  const playback = await player.evaluate(async (video) => {
    video.muted = true;
    await video.play();
    video.currentTime = 2;
    return { duration: video.duration, controls: video.controls, src: video.src.split(":")[0] };
  });
  check("MP4 支持跳转并继续播放，使用流式本地地址", playback.duration === 4 && playback.controls
    && playback.src === "coilcoil-preview" && await ui.waitFor(() => player.evaluate((v) => !v.seeking && v.currentTime > 2.1), 5000),
    JSON.stringify(playback));
  await shot("video");
  const video = await player.elementHandle();
  await open("three.txt");
  await text("three.txt");
  check("替换预览后播放器已停止并释放地址", await video.evaluate((v) => v.paused && !v.hasAttribute("src")));
  await video.dispose();
  await page.locator(".inline-preview-edit").click({ timeout: 4000 });
  const editor = page.locator(".inline-file-preview textarea");
  await editor.fill("draft-three");
  await open("two.txt");
  await text("two.txt");
  await open("three.txt");
  await editor.waitFor({ timeout: 5000 });
  check("切换文件保留未保存编辑，不改磁盘", (await editor.inputValue()) === "draft-three"
    && readFileSync(join(root, "three.txt"), "utf8") === "three.txt");
  await shot("draft");
  const treeFile = (name) => page.locator(".files-tree-region .file-leaf").getByText(name, { exact: true });
  await treeFile("sample.mp4").click({ timeout: 5000 });
  await player.waitFor({ timeout: 5000 });
  check("文件树和对话使用同一临时页，可以打开 MP4", (await tabs()).join() === "three.txt,one.txt,sample.mp4", JSON.stringify(await tabs()));
  const hidden = await player.elementHandle();
  await page.getByRole("button", { name: "收起右侧栏" }).click({ timeout: 5000 });
  check("收起右侧栏释放隐藏播放器", await ui.waitFor(() => hidden.evaluate((v) => !v.hasAttribute("src") && v.paused)));
  await hidden.dispose();
  await page.getByRole("button", { name: "展开作业栏" }).click({ timeout: 5000 });
  await player.waitFor({ timeout: 5000 });
  await treeFile("two.txt").click({ modifiers: ["ControlOrMeta"], timeout: 5000 });
  await text("two.txt");
  check("在文件树按修饰键打开可保留其他预览", (await tabs()).join() === "three.txt,one.txt,sample.mp4,two.txt", JSON.stringify(await tabs()));
}
