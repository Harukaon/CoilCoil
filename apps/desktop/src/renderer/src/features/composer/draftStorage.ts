import type { PromptDocument } from "@coilcoil/runtime-protocol";
import { promptDocumentHasContent } from "./promptDocument";

const PREFIX = "coilcoil.composer-draft:";
const MAX_DRAFTS = 50;
const MAX_DRAFT_CHARS = 200_000;

type DraftStore = Pick<Storage, "getItem" | "setItem" | "removeItem" | "key" | "length">;

/** 启动时还没确定会话的占位键：存了也没有地方能再打开它。 */
function persistable(key: string): boolean {
  return key !== "pending:empty";
}

function isPromptDocument(value: unknown): value is PromptDocument {
  const document = value as Partial<PromptDocument> | null;
  return typeof document === "object" && document !== null && document.version === 1 && Array.isArray(document.parts)
    && document.parts.every((part) => typeof part === "object" && part !== null
      && ((part.type === "text" && typeof part.text === "string")
        || (part.type === "browser-element" && typeof part.label === "string" && typeof part.element === "object" && part.element !== null)));
}

function draftKeys(store: DraftStore): string[] {
  return Array.from({ length: store.length }, (_, index) => store.key(index))
    .filter((key): key is string => key?.startsWith(PREFIX) === true);
}

function savedAt(store: DraftStore, key: string): number {
  try { return Number((JSON.parse(store.getItem(key) ?? "") as { at?: unknown }).at) || 0; }
  catch { return 0; }
}

/** 没发出去的文字存在本机，重启后还在。图片太大不存，元素也就不再指向截图。 */
export function saveDraft(store: DraftStore, key: string, document: PromptDocument, now = Date.now()): void {
  if (!persistable(key)) return;
  const storageKey = PREFIX + key;
  try {
    if (!promptDocumentHasContent(document)) {
      store.removeItem(storageKey);
      return;
    }
    const parts = document.parts.map((part) => {
      if (part.type === "text") return part;
      const { screenshotId: _screenshotId, ...element } = part;
      return element;
    });
    const value = JSON.stringify({ at: now, document: { version: 1, parts } });
    if (value.length > MAX_DRAFT_CHARS) return;
    store.setItem(storageKey, value);
    const keys = draftKeys(store);
    if (keys.length <= MAX_DRAFTS) return;
    for (const old of keys.sort((a, b) => savedAt(store, a) - savedAt(store, b)).slice(0, keys.length - MAX_DRAFTS)) store.removeItem(old);
  } catch {
    // 存储满了或被禁用时，草稿仍留在内存里，不打断输入。
  }
}

export function loadDraft(store: DraftStore, key: string): PromptDocument | undefined {
  if (!persistable(key)) return undefined;
  try {
    const document = (JSON.parse(store.getItem(PREFIX + key) ?? "null") as { document?: unknown } | null)?.document;
    return isPromptDocument(document) ? document : undefined;
  } catch {
    return undefined;
  }
}
