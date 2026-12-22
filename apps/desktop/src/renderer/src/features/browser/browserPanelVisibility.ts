import type { BrowserUiViewport } from "../../../../shared/desktop-api";

const REMOTE_FRAME_INTERVAL_MS = 1_200;
type Visibility = Pick<Document, "hidden" | "addEventListener" | "removeEventListener">;

/** 只暂停面板的显示工作，Agent 和主进程里的网页仍照常运行。 */
function whileVisible(target: Visibility, start: () => () => void): () => void {
  let stop: (() => void) | undefined;
  const sync = (): void => {
    if (target.hidden) {
      stop?.();
      stop = undefined;
    } else {
      stop ??= start();
    }
  };
  target.addEventListener("visibilitychange", sync);
  sync();
  return () => {
    target.removeEventListener("visibilitychange", sync);
    stop?.();
  };
}

/** 主进程只用整数宽高。聊天记录滚动不改变面板尺寸，不需要监听全局 scroll。 */
export function watchBrowserViewport(
  host: HTMLElement,
  send: (size: BrowserUiViewport) => void,
  Observer = ResizeObserver,
): () => void {
  let last: BrowserUiViewport | undefined;
  const report = (width: number, height: number): void => {
    if (last?.width === width && last.height === height) return;
    last = { width, height };
    send(last);
  };
  if (host.ownerDocument.hidden) report(0, 0);
  return whileVisible(host.ownerDocument, () => {
    let stopped = false;
    const measure = (): void => {
      if (stopped) return;
      const rect = host.getBoundingClientRect();
      const width = Math.round(rect.width);
      const height = Math.round(rect.height);
      if (width > 0 && height > 0) report(width, height);
      else report(0, 0);
    };
    const observer = new Observer(measure);
    observer.observe(host);
    measure();
    return () => {
      stopped = true;
      observer.disconnect();
      report(0, 0);
    };
  });
}

/** 远程端切走就不再让 Mac 截图、缩放和编码。切回马上补一帧，旧请求不能覆盖它。 */
export function watchRemoteFrames(
  capture: () => Promise<string | undefined>,
  show: (frame: string) => void,
  target: Visibility = document,
  timers: Pick<Window, "setTimeout" | "clearTimeout"> = window,
): () => void {
  return whileVisible(target, () => {
    let stopped = false;
    let timer: number | undefined;
    const tick = async (): Promise<void> => {
      if (stopped) return;
      try {
        const next = await capture();
        if (!stopped && next) show(next);
      } catch {
        // 页面切换时偶尔截不到，下一帧再试。
      }
      if (!stopped) timer = timers.setTimeout(() => void tick(), REMOTE_FRAME_INTERVAL_MS);
    };
    void tick();
    return () => {
      stopped = true;
      if (timer !== undefined) timers.clearTimeout(timer);
    };
  });
}
