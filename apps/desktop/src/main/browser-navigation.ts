import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { WebContents } from "electron";

const DEFAULT_BROWSER_URL = "about:blank";

/**
 * Normalize text entered by the user or sent through the browser MCP.
 *
 * CoilCoil intentionally does not maintain a protocol or filesystem allowlist:
 * the embedded Chromium instance decides whether it can load a given URL.
 * Absolute paths and home-relative paths are converted to file URLs so local
 * reports can be opened without callers having to encode them first.
 */
export function normalizeBrowserUrl(raw: string | undefined): string {
  const value = raw?.trim();
  if (!value || /^about:blank$/i.test(value)) return DEFAULT_BROWSER_URL;

  const localPath = value === "~"
    ? homedir()
    : value.startsWith("~/")
      ? resolve(homedir(), value.slice(2))
      : isAbsolute(value)
        ? value
        : undefined;
  if (localPath) return pathToFileURL(localPath).toString();

  if (/^[a-zA-Z][a-zA-Z\d+.-]*:/.test(value)) return new URL(value).toString();

  const candidate = value.includes(".") && !value.includes(" ")
    ? `https://${value}`
    : `https://www.google.com/search?q=${encodeURIComponent(value)}`;
  return new URL(candidate).toString();
}

/** The part of a guest this module needs, so the behaviour is testable without Electron. */
interface LoadableGuest {
  loadURL(url: string): Promise<void>;
  isDestroyed(): boolean;
}

/**
 * Navigate a guest, treating a rejected load as a finished navigation.
 *
 * `loadURL` rejects for outcomes nobody can act on. ERR_ABORTED is what a
 * redirect, a download, or the next navigation looks like from here; a page that
 * genuinely failed already shows Chromium's own error page inside the guest,
 * exactly as any browser would. Turning either into a thrown error cost us twice:
 * the address bar's promise came back rejected and nothing caught it (twelve
 * unhandled rejections in the user's log, every one of them `browser:navigate`),
 * and at tab creation it destroyed a tab whose error page was perfectly readable.
 *
 * A destroyed guest is different — the page is gone, so the failure is real and
 * still travels.
 */
export async function loadGuestUrl(guest: LoadableGuest, url: string): Promise<void> {
  try {
    await guest.loadURL(url);
  } catch (error) {
    if (guest.isDestroyed()) throw error;
    console.error("[browser] 页面没有加载完成", url, error);
  }
}

/** A user-opened link can accept input before its last image finishes. */
export async function loadGuestDocument(guest: WebContents, url: string): Promise<void> {
  let onReady!: () => void;
  const ready = new Promise<void>((resolve) => { onReady = resolve; });
  guest.once("dom-ready", onReady);
  try {
    await Promise.race([ready, loadGuestUrl(guest, url)]);
  } finally {
    if (!guest.isDestroyed()) guest.off("dom-ready", onReady);
  }
}

/**
 * Track main-document readiness independently of Chromium's network activity.
 * Frames, same-document navigation and images must not keep a usable tab busy.
 */
export function watchBrowserNavigation(contents: WebContents, handlers: {
  loading(value: boolean): void;
  changed(): void;
  committed(): void;
}): void {
  const ready = (): void => handlers.loading(false);
  contents.on("did-start-navigation", (_event, _url, inPlace, mainFrame) => {
    if (mainFrame && !inPlace) handlers.loading(true);
  });
  contents.on("dom-ready", ready);
  contents.on("did-fail-load", (_event, code, _message, _url, mainFrame) => {
    // ERR_ABORTED from a superseded navigation may arrive after the next one starts.
    if (mainFrame && (code !== -3 || !contents.isLoadingMainFrame())) ready();
  });
  contents.on("did-stop-loading", ready);
  contents.on("render-process-gone", ready);
  contents.on("page-title-updated", handlers.changed);
  contents.on("did-navigate-in-page", handlers.changed);
  contents.on("did-navigate", () => {
    handlers.committed();
    handlers.changed();
  });
}
