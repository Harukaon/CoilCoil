import { useCallback, useEffect, useRef, useState } from "react";
import type {
  ClipboardEvent as ReactClipboardEvent,
  KeyboardEvent,
  RefObject,
} from "react";
import type {
  ModelOption,
  PromptBrowserElementPart,
  PromptDocument,
  PromptImage,
  RuntimeConfiguration,
} from "@coilcoil/runtime-protocol";
import type { BrowserElementSelection } from "../../../../shared/desktop-api";
import { quotePath } from "./pathInsert";
import { isPromptSendKey } from "./promptKeyboard";
import { appendPromptImages, clipboardImage, MAX_PROMPT_IMAGE_DATA_CHARS, MAX_PROMPT_IMAGES } from "./promptImages";
import {
  browserElementPart,
  clonePromptDocument,
  emptyPromptDocument,
  highestBrowserElementOrdinal,
  insertPartAtOffset,
  promptDocumentFromText,
  promptDocumentHasContent,
  promptDocumentText,
  replaceTextRange,
} from "./promptDocument";
import type { PromptEditorHandle } from "./PromptEditor";
import { loadDraft, saveDraft } from "./draftStorage";
import { countFeature } from "../../featureUse";

const DRAFT_SAVE_DELAY_MS = 300;

export interface CachedComposerDraft {
  document: PromptDocument;
  images: PromptImage[];
}

/** Recover into the originating draft without replacing text typed since send. */
export function recoverComposerSubmission(
  cache: Map<string, CachedComposerDraft>, activeKey: string, current: CachedComposerDraft,
  key: string, submitted: CachedComposerDraft,
): CachedComposerDraft | undefined {
  const existing = key === activeKey ? current : cache.get(key);
  const previous = existing?.document ?? emptyPromptDocument();
  const document = !promptDocumentHasContent(submitted.document) ? previous
    : !promptDocumentHasContent(previous) || JSON.stringify(previous) === JSON.stringify(submitted.document) ? submitted.document
    : { version: 1 as const, parts: [...submitted.document.parts, { type: "text" as const, text: "\n\n" }, ...previous.parts] };
  const images = [...new Map([...submitted.images, ...(existing?.images ?? [])].map((image) => [image.id, { ...image }])).values()];
  const restored = { document: clonePromptDocument(document), images };
  cache.set(key, restored);
  return key === activeKey ? restored : undefined;
}

export interface ComposerController {
  document: PromptDocument;
  draft: string;
  images: PromptImage[];
  inputRef: RefObject<PromptEditorHandle | null>;
  modelMenuOpen: boolean;
  modelChanging: boolean;
  setDocument: (document: PromptDocument) => void;
  setDraft: (value: string) => void;
  restoreDraft: (value: string) => void;
  restoreDocument: (document: PromptDocument) => void;
  restoreSubmission: (key: string, document: PromptDocument, images: PromptImage[]) => void;
  setImages: React.Dispatch<React.SetStateAction<PromptImage[]>>;
  setModelMenuOpen: (open: boolean) => void;
  reset: () => void;
  focus: () => void;
  insertPaths: (paths: string[]) => void;
  replaceTextRange: (start: number, end: number, replacement: string) => void;
  insertBrowserElement: (selection: BrowserElementSelection) => void;
  handlePaste: (event: ReactClipboardEvent<HTMLDivElement>) => void;
  handleCompositionStart: () => void;
  handleCompositionEnd: () => void;
  handleKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void;
  selectModel: (model: ModelOption) => Promise<void>;
  configureModelOptions: (model: ModelOption, thinkingLevel: RuntimeConfiguration["thinkingLevel"], contextWindow?: number) => Promise<void>;
  setFast: (enabled: boolean) => Promise<void>;
}

export function useComposerController({
  sessionKey,
  configuration,
  runtimeId,
  sessionThinkingLevel,
  onDraftFastChange,
  onConfigurationChange,
  onEmptyEnter,
  onError,
}: {
  sessionKey: string;
  configuration?: RuntimeConfiguration;
  runtimeId?: string;
  sessionThinkingLevel?: RuntimeConfiguration["thinkingLevel"];
  onDraftFastChange?: (enabled: boolean) => void;
  onConfigurationChange: (configuration: RuntimeConfiguration) => void;
  onEmptyEnter?: () => boolean;
  onError: (message?: string) => void;
}): ComposerController {
  const [document, setDocumentState] = useState<PromptDocument>(() => loadDraft(window.localStorage, sessionKey) ?? emptyPromptDocument());
  const [images, setImages] = useState<PromptImage[]>([]);
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const [modelChanging, setModelChanging] = useState(false);
  const inputRef = useRef<PromptEditorHandle>(null);
  const composingRef = useRef(false);
  const documentRef = useRef(document);
  documentRef.current = document;
  const draft = promptDocumentText(document);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const imagesRef = useRef(images);
  imagesRef.current = images;
  const emptyEnterRef = useRef(onEmptyEnter);
  emptyEnterRef.current = onEmptyEnter;
  const cacheRef = useRef(new Map<string, CachedComposerDraft>());
  const activeSessionKeyRef = useRef(sessionKey);
  // 每个会话的草稿里已经发到第几号元素。编号只往上加：删掉、剪切走的元素再撤销或粘贴回来时，
  // 不会和新插的撞名。消息发出去（reset）后，下一条从元素一重来。
  const elementOrdinalsRef = useRef(new Map<string, number>());

  const cacheCurrent = useCallback((key: string): void => {
    saveDraft(window.localStorage, key, documentRef.current);
    cacheRef.current.set(key, {
      document: clonePromptDocument(documentRef.current),
      images: imagesRef.current.map((image) => ({ ...image })),
    });
  }, []);

  useEffect(() => {
    const previousKey = activeSessionKeyRef.current;
    if (previousKey === sessionKey) return;
    cacheCurrent(previousKey);
    activeSessionKeyRef.current = sessionKey;
    const cached = cacheRef.current.get(sessionKey);
    setDocumentState(clonePromptDocument(cached?.document ?? loadDraft(window.localStorage, sessionKey) ?? emptyPromptDocument()));
    setImages(cached?.images?.map((image) => ({ ...image })) ?? []);
  }, [cacheCurrent, sessionKey]);

  // 停笔片刻就存；关窗口时把还没到点的那次也存上。
  useEffect(() => {
    const save = (): void => saveDraft(window.localStorage, activeSessionKeyRef.current, documentRef.current);
    const timer = setTimeout(save, DRAFT_SAVE_DELAY_MS);
    window.addEventListener("pagehide", save);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("pagehide", save);
    };
  }, [document]);

  const setDocument = useCallback((next: PromptDocument): void => {
    setDocumentState(clonePromptDocument(next));
  }, []);

  const reset = useCallback((): void => {
    documentRef.current = emptyPromptDocument();
    imagesRef.current = [];
    setDocumentState(documentRef.current);
    cacheRef.current.delete(activeSessionKeyRef.current);
    saveDraft(window.localStorage, activeSessionKeyRef.current, documentRef.current);
    elementOrdinalsRef.current.delete(activeSessionKeyRef.current);
    setImages([]);
  }, []);

  const restoreSubmission = useCallback((key: string, document: PromptDocument, images: PromptImage[]): void => {
    const restored = recoverComposerSubmission(cacheRef.current, activeSessionKeyRef.current,
      { document: documentRef.current, images: imagesRef.current }, key, { document, images });
    saveDraft(window.localStorage, key, restored?.document ?? cacheRef.current.get(key)?.document ?? emptyPromptDocument());
    if (!restored) return;
    documentRef.current = restored.document;
    imagesRef.current = restored.images;
    setDocumentState(restored.document);
    setImages(restored.images);
  }, []);

  const restoreDraft = useCallback((value: string): void => {
    if (!value.trim()) return;
    setDocumentState((current) => promptDocumentText(current).trim() ? current : promptDocumentFromText(value));
    requestAnimationFrame(() => inputRef.current?.focus());
  }, []);

  const restoreDocument = useCallback((value: PromptDocument): void => {
    if (promptDocumentHasContent(documentRef.current)) return;
    setDocumentState(clonePromptDocument(value));
    requestAnimationFrame(() => inputRef.current?.focus());
  }, []);

  const focus = useCallback((): void => {
    requestAnimationFrame(() => inputRef.current?.focus());
  }, []);

  const replaceTextRangeInDocument = useCallback((start: number, end: number, replacement: string): void => {
    const next = replaceTextRange(documentRef.current, start, end, replacement);
    setDocumentState(next);
    requestAnimationFrame(() => inputRef.current?.setCaretOffset(start + replacement.length));
  }, []);

  const insertPaths = useCallback((paths: string[]): void => {
    if (!paths.length) return;
    const current = documentRef.current;
    const start = inputRef.current?.getCaretOffset() ?? promptDocumentText(current).length;
    const plain = promptDocumentText(current);
    const before = plain.slice(0, start);
    const after = plain.slice(start);
    const leadingSpace = before.length && !/\s$/.test(before) ? " " : "";
    const trailingSpace = after.length && !/^\s/.test(after) ? " " : "";
    const insertion = `${leadingSpace}${paths.map(quotePath).join(" ")}${trailingSpace}`;
    replaceTextRangeInDocument(start, start, insertion);
  }, [replaceTextRangeInDocument]);

  const insertBrowserElement = useCallback((selection: BrowserElementSelection): void => {
    const imageMatch = selection.screenshot?.match(/^data:([^;,]+);base64,([\s\S]+)$/);
    const image = imageMatch ? {
      id: globalThis.crypto?.randomUUID?.() ?? `browser-element-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      name: `网页元素 · ${selection.selector}`,
      mimeType: imageMatch[1],
      data: imageMatch[2],
    } : undefined;
    if (image && image.data.length > MAX_PROMPT_IMAGE_DATA_CHARS) {
      onError("网页截图太大，单张图片不能超过约 7.5 MB。");
      return;
    }
    if (image && imagesRef.current.length >= MAX_PROMPT_IMAGES) {
      onError(`最多只能附加 ${MAX_PROMPT_IMAGES} 张图片。`);
      return;
    }
    const current = documentRef.current;
    // 以前按「现在有几个元素」编号：删掉一个或者元素被弄丢时，新元素会和旧的重名，甚至从元素一重来。
    const key = activeSessionKeyRef.current;
    const ordinal = Math.max(elementOrdinalsRef.current.get(key) ?? 0, highestBrowserElementOrdinal(current)) + 1;
    elementOrdinalsRef.current.set(key, ordinal);
    const part: PromptBrowserElementPart = browserElementPart(selection, image?.id, ordinal);
    // 输入框自己在光标处插入，光标跟在元素后面。拿不到输入框时才退回按纯文本位置插。
    if (!inputRef.current?.insertBrowserElement?.(part)) {
      const offset = inputRef.current?.getCaretOffset() ?? promptDocumentText(current).length;
      setDocumentState(insertPartAtOffset(current, part, offset));
      requestAnimationFrame(() => inputRef.current?.setCaretOffset(offset + part.label.length));
    }
    if (image) {
      setImages((existing) => {
        try {
          return appendPromptImages(existing, [image]);
        } catch (caught) {
          onError(caught instanceof Error ? caught.message : String(caught));
          return existing;
        }
      });
    }
  }, [onError]);

  const handlePaste = useCallback((event: ReactClipboardEvent<HTMLDivElement>): void => {
    const files = [...event.clipboardData.files].filter((file) => file.type.startsWith("image/"));
    if (!files.length) return;
    event.preventDefault();
    void Promise.all(files.map(clipboardImage))
      .then((nextImages) => setImages((current) => {
        try {
          return appendPromptImages(current, nextImages);
        } catch (caught) {
          onError(caught instanceof Error ? caught.message : String(caught));
          return current;
        }
      }))
      .catch((caught) => onError(caught instanceof Error ? caught.message : String(caught)));
  }, [onError]);

  const handleKeyDown = useCallback((event: KeyboardEvent<HTMLDivElement>): void => {
    // The Tiptap editor forwards the native KeyboardEvent, unlike the legacy
    // editor which forwards React's SyntheticEvent. isPromptSendKey handles both.
    if (composingRef.current || !isPromptSendKey(event)) return;
    event.preventDefault();
    if (!draftRef.current.trim() && !imagesRef.current.length && emptyEnterRef.current?.()) return;
    const currentTarget = event.currentTarget as unknown as HTMLElement | null;
    currentTarget?.closest("form")?.requestSubmit();
  }, []);

  const selectModel = useCallback(async (model: ModelOption): Promise<void> => {
    if (!configuration || modelChanging) return;
    setModelChanging(true);
    onError(undefined);
    setModelMenuOpen(false);
    try {
      const next = await window.coilcoil.request<RuntimeConfiguration>({
        type: runtimeId ? "set_session_model" : "configure_model",
        provider: model.provider,
        modelId: model.id,
        thinkingLevel: runtimeId ? (sessionThinkingLevel ?? configuration.thinkingLevel) : configuration.thinkingLevel,
      }, runtimeId);
      onConfigurationChange(next);
      countFeature("chat.model");
    } catch (caught) {
      onError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setModelChanging(false);
    }
  }, [configuration, modelChanging, onConfigurationChange, onError, runtimeId, sessionThinkingLevel]);

  const configureModelOptions = useCallback(async (
    model: ModelOption,
    thinkingLevel: RuntimeConfiguration["thinkingLevel"],
    contextWindow?: number,
  ): Promise<void> => {
    if (!configuration || modelChanging) return;
    setModelChanging(true);
    onError(undefined);
    try {
      const next = await window.coilcoil.request<RuntimeConfiguration>({
        type: runtimeId ? "set_session_model" : "configure_model",
        provider: model.provider,
        modelId: model.id,
        thinkingLevel,
        contextWindow,
      }, runtimeId);
      onConfigurationChange(next);
      countFeature("chat.model");
    } catch (caught) {
      onError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setModelChanging(false);
    }
  }, [configuration, modelChanging, onConfigurationChange, onError, runtimeId]);

  const setFast = useCallback(async (enabled: boolean): Promise<void> => {
    if (modelChanging) return;
    if (!runtimeId) {
      countFeature("chat.fast");
      return onDraftFastChange?.(enabled);
    }
    setModelChanging(true);
    onError(undefined);
    try {
      await window.coilcoil.request({ type: "set_session_fast", enabled }, runtimeId);
      countFeature("chat.fast");
    } catch (caught) {
      onError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setModelChanging(false);
    }
  }, [modelChanging, onDraftFastChange, onError, runtimeId]);

  return {
    document,
    draft,
    images,
    inputRef,
    modelMenuOpen,
    modelChanging,
    setDocument,
    setDraft: (value: string) => setDocumentState(promptDocumentFromText(value)),
    restoreDraft,
    restoreDocument,
    restoreSubmission,
    setImages,
    setModelMenuOpen,
    reset,
    focus,
    insertPaths,
    replaceTextRange: replaceTextRangeInDocument,
    insertBrowserElement,
    handlePaste,
    handleCompositionStart: () => { composingRef.current = true; },
    handleCompositionEnd: () => { composingRef.current = false; },
    handleKeyDown,
    selectModel,
    configureModelOptions,
    setFast,
  };
}
