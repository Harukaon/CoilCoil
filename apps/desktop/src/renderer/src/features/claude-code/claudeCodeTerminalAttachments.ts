import { MAX_CLAUDE_CODE_ATTACHMENT_BATCH_BYTES, MAX_CLAUDE_CODE_ATTACHMENT_BYTES, type ClaudeCodeAttachmentInput, type ClaudeCodeAttachmentResult } from "../../../../shared/claude-code";
import type { CoilCoilDesktopApi } from "../../../../shared/desktop-api";
import { countFeature } from "../../featureUse";

type AttachmentAPI = Pick<CoilCoilDesktopApi, "isRemote" | "filePath" | "prepareClaudeCodeAttachments" | "prepareClaudeCodeClipboardImage">;
interface AttachmentTerminal { paste(text: string): void; focus(): void; readonly modes?: { readonly bracketedPasteMode: boolean } }
interface AttachmentBinding {
  element: HTMLElement;
  terminal: AttachmentTerminal;
  sessionId: string;
  getGeneration(): string | undefined;
  report(error: unknown): void;
  onStatus?(status: string | undefined): void;
  api?: AttachmentAPI;
}

export function quoteClaudeAttachmentPaths(paths: readonly string[]): string {
  if (!paths.length || paths.some((path) => !path || /[\x00-\x1f\x7f]/.test(path))) throw new Error("附件路径无效。");
  return paths.map((path) => `'${path.replaceAll("'", "'\\''")}'`).join(" ");
}

export async function claudeAttachmentFileInput(file: File, api: AttachmentAPI): Promise<ClaudeCodeAttachmentInput> {
  if (file.size > MAX_CLAUDE_CODE_ATTACHMENT_BYTES) throw new Error(`文件「${file.name}」超过 20 MiB。`);
  if (/[\x00-\x1f\x7f]/.test(file.name)) throw new Error("附件名称不能包含控制字符。");
  // Browser clients never get permission to read a path on the host Mac.
  if (!api.isRemote) {
    let path = "";
    try { path = api.filePath(file); } catch { /* screenshots and constructed File objects contain bytes only */ }
    if (path) return { kind: "path", path };
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000) binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  return { kind: "data", name: file.name || "clipboard-image.png", mimeType: file.type || undefined, dataBase64: btoa(binary) };
}

/** Capture binary paste/drop before xterm's text-only paste handler. */
export function bindClaudeCodeTerminalAttachments(binding: AttachmentBinding): () => void {
  const api = binding.api ?? window.coilcoil;
  let disposed = false;
  let pending: Promise<void> = Promise.resolve();
  let queued = 0;
  const enqueue = (generation: string, prepare: () => Promise<ClaudeCodeAttachmentResult | undefined>) => {
    queued += 1; binding.onStatus?.("正在准备附件…");
    pending = pending.then(async () => {
      if (disposed || binding.getGeneration() !== generation) return;
      const result = await prepare();
      if (!result || disposed || binding.getGeneration() !== generation || result.generation !== generation || result.sessionId !== binding.sessionId) return;
      countFeature("claude.attach");
      const quoted = quoteClaudeAttachmentPaths(result.paths);
      // Claude's image detector handles a whole, unquoted path inside one
      // bracketed paste. Quoting it as shell text prevents native attachment.
      // Ordinary files still use shell quoting; no paste contains CR/Enter.
      if (binding.terminal.modes?.bracketedPasteMode && result.paths.some((path) => /\.(png|jpe?g|gif|webp)$/i.test(path))) {
        for (const path of result.paths) binding.terminal.paste(/\.(png|jpe?g|gif|webp)$/i.test(path) ? path : ` ${quoteClaudeAttachmentPaths([path])} `);
      } else binding.terminal.paste(` ${quoted} `);
      binding.terminal.focus();
    }).catch((error) => { if (!disposed) binding.report(error); }).finally(() => {
      queued -= 1;
      if (!disposed && !queued) binding.onStatus?.(undefined);
    });
  };
  const addFiles = (files: File[]) => {
    const generation = binding.getGeneration();
    if (!generation) { binding.report(new Error("终端尚未就绪，请稍后添加附件。")); return; }
    if (!files.length || files.length > 10 || files.reduce((sum, file) => sum + file.size, 0) > MAX_CLAUDE_CODE_ATTACHMENT_BATCH_BYTES) {
      binding.report(new Error("一次可添加 1–10 个文件，总量不能超过 50 MiB。")); return;
    }
    enqueue(generation, async () => {
      const inputs: ClaudeCodeAttachmentInput[] = [];
      for (const file of files) inputs.push(await claudeAttachmentFileInput(file, api));
      return api.prepareClaudeCodeAttachments(binding.sessionId, generation, inputs);
    });
  };
  const paste = (event: ClipboardEvent) => {
    const files = [...event.clipboardData?.files ?? []].filter((file) => file.type.startsWith("image/"));
    if (files.length) { event.preventDefault(); event.stopImmediatePropagation(); addFiles(files); return; }
    // Some native screenshot formats are not exposed as a Chromium File.
    // Only the actual desktop renderer may ask its OS clipboard for this case.
    if (!api.isRemote && !event.clipboardData?.getData("text/plain") && binding.getGeneration()) {
      event.preventDefault(); event.stopImmediatePropagation();
      const generation = binding.getGeneration()!;
      const preparation = api.prepareClaudeCodeClipboardImage(binding.sessionId, generation);
      // Attach an immediate rejection handler while earlier transfers finish.
      void preparation.catch(() => undefined);
      enqueue(generation, () => preparation);
    }
  };
  const dragOver = (event: DragEvent) => {
    if (!event.dataTransfer || ![...event.dataTransfer.types].includes("Files")) return;
    event.preventDefault(); event.stopPropagation(); event.dataTransfer.dropEffect = "copy";
  };
  const drop = (event: DragEvent) => {
    if (!event.dataTransfer?.files.length) return;
    event.preventDefault(); event.stopImmediatePropagation();
    const directories = [...event.dataTransfer.items].some((item) => item.webkitGetAsEntry?.()?.isDirectory);
    if (directories) { binding.report(new Error("请拖入文件；暂不支持上传文件夹。")); return; }
    addFiles([...event.dataTransfer.files]);
  };
  binding.element.addEventListener("paste", paste, true);
  binding.element.addEventListener("dragover", dragOver, true);
  binding.element.addEventListener("drop", drop, true);
  return () => {
    disposed = true;
    binding.element.removeEventListener("paste", paste, true);
    binding.element.removeEventListener("dragover", dragOver, true);
    binding.element.removeEventListener("drop", drop, true);
  };
}
