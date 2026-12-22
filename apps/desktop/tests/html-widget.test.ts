import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import {
  buildHtmlWidgetSrcDoc,
  clampWidgetHeight,
  DEFAULT_DARK_WIDGET_THEME,
  DEFAULT_LIGHT_WIDGET_THEME,
  extractHtmlWidgetTitle,
  HTML_WIDGET_GESTURE_EVENT,
  HTML_WIDGET_MAX_HEIGHT,
  HTML_WIDGET_MIN_HEIGHT,
  HTML_WIDGET_RESIZE_EVENT,
  HTML_WIDGET_THEME_EVENT,
  isHtmlWidgetClassName,
} from "../src/renderer/src/features/conversation/htmlWidget.ts";

test("isHtmlWidgetClassName only matches html-widget and widget fenced languages", () => {
  assert.equal(isHtmlWidgetClassName(["language-html-widget"]), true);
  assert.equal(isHtmlWidgetClassName(["language-widget"]), true);
  assert.equal(isHtmlWidgetClassName("hljs language-HTML-WIDGET"), true);
  assert.equal(isHtmlWidgetClassName(["language-html"]), false);
  assert.equal(isHtmlWidgetClassName(["language-xml"]), false);
  assert.equal(isHtmlWidgetClassName(["language-mermaid"]), false);
  assert.equal(isHtmlWidgetClassName(undefined), false);
});

test("extractHtmlWidgetTitle reads optional title tags or data-widget-title attributes", () => {
  assert.equal(extractHtmlWidgetTitle("<title>Issue 进度看板</title><div>ok</div>"), "Issue 进度看板");
  assert.equal(extractHtmlWidgetTitle('<section data-widget-title="  本周   统计  "></section>'), "本周 统计");
  assert.equal(extractHtmlWidgetTitle("<div>plain widget</div>"), undefined);
});

test("clampWidgetHeight renders full natural height by default without half-cutting cards", () => {
  assert.equal(clampWidgetHeight(Number.NaN), HTML_WIDGET_MIN_HEIGHT);
  assert.equal(clampWidgetHeight(12), HTML_WIDGET_MIN_HEIGHT);
  assert.equal(clampWidgetHeight(320.2), 321);
  assert.equal(clampWidgetHeight(834), 834);
  assert.equal(clampWidgetHeight(1800), 1800);
  assert.equal(clampWidgetHeight(20000), HTML_WIDGET_MAX_HEIGHT);
});

test("buildHtmlWidgetSrcDoc wraps HTML fragments with strict offline CSP, theme tokens, and gesture/resize bridge", () => {
  const html = buildHtmlWidgetSrcDoc(
    `<div class="card">Hello Widget</div><script>console.log("ok")</script>`,
    DEFAULT_DARK_WIDGET_THEME,
    "spark-widget-1",
  );
  assert.match(html, /^<!doctype html>/i);
  assert.match(html, /data-theme="dark"/);
  assert.match(html, /Content-Security-Policy/);
  assert.match(html, /connect-src 'none'/);
  assert.match(html, /overflow-y:\s*hidden/);
  assert.match(html, /--fg:\s*hsl\(/);
  assert.match(html, /--accent:\s*hsl\(/);
  assert.ok(html.includes(HTML_WIDGET_RESIZE_EVENT));
  assert.ok(html.includes(HTML_WIDGET_THEME_EVENT));
  assert.ok(html.includes(HTML_WIDGET_GESTURE_EVENT));
  assert.ok(html.includes("spark-widget-1"));
  assert.ok(html.includes(`<div class="card">Hello Widget</div>`));
});

test("buildHtmlWidgetSrcDoc preserves full HTML documents while injecting CSP, theme, and bridge", () => {
  const fullDoc = `<!DOCTYPE html><html><head><title>Chart</title><style>.x{color:red}</style></head><body><main>Body</main></body></html>`;
  const html = buildHtmlWidgetSrcDoc(fullDoc, DEFAULT_LIGHT_WIDGET_THEME, "spark-widget-2");
  assert.match(html, /<html[^>]*data-theme="light"/i);
  assert.match(html, /Content-Security-Policy/);
  assert.ok(html.includes("<style>.x{color:red}</style>"));
  assert.ok(html.includes("<main>Body</main>"));
  assert.ok(html.includes("data-spark-widget-bridge"));
});

test("buildHtmlWidgetSrcDoc sanitizes hostile CSS token values and inline script breakouts", () => {
  const html = buildHtmlWidgetSrcDoc(
    "<div>safe</div>",
    { ...DEFAULT_LIGHT_WIDGET_THEME, fg: "red;}</style><script>alert(1)</script>" },
    "</script><script>alert(2)</script>",
  );
  assert.ok(!html.includes("</style><script>alert(1)</script>"));
  assert.ok(!html.includes('"</script><script>alert(2)</script>"'));
});

test("HtmlWidgetCard runs in sandbox='allow-scripts', collapses from header bar only, and forwards scroll gestures", () => {
  const rendererRoot = resolve(import.meta.dirname, "../src/renderer/src");
  const cardSource = readFileSync(resolve(rendererRoot, "features/conversation/HtmlWidgetCard.tsx"), "utf8");
  const timelineSource = readFileSync(resolve(rendererRoot, "features/conversation/ConversationTimeline.tsx"), "utf8");
  const previewSource = readFileSync(resolve(rendererRoot, "features/files/FilePreviewPane.tsx"), "utf8");

  const sandbox = cardSource.match(/sandbox="([^"]*)"/);
  assert.ok(sandbox, "HtmlWidgetCard iframe must declare sandbox");
  assert.equal(sandbox[1], "allow-scripts", "HtmlWidgetCard must never include allow-same-origin");
  assert.ok(!cardSource.includes("allow-same-origin"));
  assert.ok(!cardSource.includes("markdown-html-widget-expand"), "must not half-collapse with a bottom expand bar");
  assert.ok(cardSource.includes("HTML_WIDGET_GESTURE_EVENT"), "must bubble iframe scroll gestures to timeline viewport");
  assert.ok(cardSource.includes("markdown-html-widget-body"), "header collapse must fold card down to a single strip");
  assert.ok(timelineSource.includes("HtmlWidgetCard"));
  assert.ok(previewSource.includes("HtmlWidgetCard"));
});
