import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import test from "node:test";
import { watchBrowserViewport, watchRemoteFrames } from "../src/renderer/src/features/browser/browserPanelVisibility.ts";

class Page extends EventTarget {
  hidden = false;
  hide(hidden: boolean): void {
    this.hidden = hidden;
    this.dispatchEvent(new Event("visibilitychange"));
  }
}

test("面板只上报变化的整数尺寸，后台不测量，切回后立即重测", () => {
  const page = new Page();
  let width = 500;
  let reads = 0;
  const host = {
    ownerDocument: page,
    getBoundingClientRect() { reads++; return { width, height: 400 }; },
  } as unknown as HTMLElement;
  const observers: Observer[] = [];
  class Observer {
    disconnected = false;
    constructor(readonly measure: () => void) { observers.push(this); }
    observe(element: HTMLElement): void { assert.equal(element, host); }
    disconnect(): void { this.disconnected = true; }
  }
  const reports: number[][] = [];
  const stop = watchBrowserViewport(host, (size) => reports.push([size.width, size.height]), Observer as unknown as typeof ResizeObserver);
  for (let i = 0; i < 100; i++) page.dispatchEvent(new Event("scroll"));
  assert.equal(reads, 1);
  width = 500.2;
  observers[0].measure();
  width = 500.8;
  observers[0].measure();
  assert.deepEqual(reports, [[500, 400], [501, 400]]);
  page.hide(true);
  assert.ok(observers[0].disconnected);
  width = 640;
  observers[0].measure();
  assert.equal(reads, 3);
  page.hide(false);
  page.hide(false);
  assert.equal(observers.length, 2);
  width = 0;
  observers[1].measure();
  stop();
  assert.deepEqual(reports.slice(2), [[0, 0], [640, 400], [0, 0]]);
  assert.ok(observers[1].disconnected);
  assert.equal(getEventListeners(page, "visibilitychange").length, 0);
});

function clock() {
  const pending = new Map<number, () => void>();
  let id = 0;
  return {
    pending,
    setTimeout(fn: () => void, ms: number) {
      assert.equal(ms, 1_200);
      pending.set(++id, fn);
      return id;
    },
    clearTimeout(handle: number) { pending.delete(handle); },
    tick() {
      assert.equal(pending.size, 1);
      const [handle, run] = [...pending][0];
      pending.delete(handle);
      run();
    },
  };
}

test("远程面板在后台不请求截图，切回补帧，迟到的旧图不覆盖新图", async () => {
  const page = new Page();
  page.hide(true);
  const timers = clock();
  const frames: string[] = [];
  const requests: ((value: string) => void)[] = [];
  const capture = () => new Promise<string>((resolve) => requests.push(resolve));
  const stop = watchRemoteFrames(capture, (frame) => frames.push(frame), page, timers);
  assert.equal(requests.length, 0);
  page.hide(false);
  assert.equal(requests.length, 1);
  page.hide(true);
  page.hide(false);
  page.hide(false);
  assert.equal(requests.length, 2);
  requests[1]("新图");
  requests[0]("旧图");
  await Promise.resolve();
  assert.deepEqual(frames, ["新图"]);
  assert.equal(timers.pending.size, 1);
  page.hide(true);
  assert.equal(timers.pending.size, 0);
  page.hide(false);
  stop();
  requests[2]("已卸载");
  await Promise.resolve();
  assert.deepEqual(frames, ["新图"]);
  assert.equal(timers.pending.size, 0);
  assert.equal(getEventListeners(page, "visibilitychange").length, 0);
});

test("前台截图失败后仍按原节奏重试，卸载时移除定时器", async () => {
  const timers = clock();
  let calls = 0;
  const frames: string[] = [];
  const stop = watchRemoteFrames(async () => {
    if (++calls === 1) throw new Error("tab changed");
    return "下一帧";
  }, (frame) => frames.push(frame), new Page(), timers);
  await Promise.resolve();
  timers.tick();
  await Promise.resolve();
  assert.deepEqual(frames, ["下一帧"]);
  assert.equal(timers.pending.size, 1);
  stop();
  assert.equal(timers.pending.size, 0);
});
