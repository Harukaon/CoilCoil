export const HTML_WIDGET_LANGUAGES: ReadonlySet<string> = new Set([
  "html-widget",
  "widget",
]);

export const HTML_WIDGET_MIN_HEIGHT = 56;
export const HTML_WIDGET_MAX_HEIGHT = 8000;

export const HTML_WIDGET_RESIZE_EVENT = "spark-widget-resize";
export const HTML_WIDGET_THEME_EVENT = "spark-widget-theme";
export const HTML_WIDGET_GESTURE_EVENT = "spark-widget-gesture";

export interface WidgetThemeTokens {
  dark: boolean;
  bg: string;
  card: string;
  surface: string;
  border: string;
  cardBorder: string;
  fg: string;
  muted: string;
  accent: string;
  accentText: string;
  success: string;
  warning: string;
  error: string;
  fontUi: string;
  fontMono: string;
}

export const DEFAULT_LIGHT_WIDGET_THEME: WidgetThemeTokens = {
  dark: false,
  bg: "hsl(0 0% 96.9%)",
  card: "hsl(0 0% 100%)",
  surface: "hsl(0 0% 93.5%)",
  border: "hsl(0 0% 86.1%)",
  cardBorder: "hsl(0 0% 88.6%)",
  fg: "hsl(0 0% 15.7%)",
  muted: "hsl(0 0% 53.1%)",
  accent: "hsl(214 33% 58.8%)",
  accentText: "hsl(202 23% 32.5%)",
  success: "hsl(126 29% 52.4%)",
  warning: "hsl(39 64% 53.7%)",
  error: "hsl(5 45% 53.3%)",
  fontUi: 'Inter, ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif',
  fontMono: '"SFMono-Regular", Consolas, ui-monospace, monospace',
};

export const DEFAULT_DARK_WIDGET_THEME: WidgetThemeTokens = {
  dark: true,
  bg: "hsl(0 0% 15.0%)",
  card: "hsl(0 0% 21.0%)",
  surface: "hsl(0 0% 18.0%)",
  border: "hsl(0 0% 26.0%)",
  cardBorder: "hsl(0 0% 23.0%)",
  fg: "hsl(0 0% 79.5%)",
  muted: "hsl(0 0% 62.0%)",
  accent: "hsl(214 33% 55.0%)",
  accentText: "hsl(202 31% 70.0%)",
  success: "hsl(126 29% 46.0%)",
  warning: "hsl(39 64% 62.0%)",
  error: "hsl(5 45% 62.0%)",
  fontUi: 'Inter, ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif',
  fontMono: '"SFMono-Regular", Consolas, ui-monospace, monospace',
};

/**
 * Check whether a fenced code block's hast `className` marks an inline HTML widget
 * (` ```html-widget ` or ` ```widget `). Ordinary `html` blocks stay code blocks.
 */
export function isHtmlWidgetClassName(className: unknown): boolean {
  const names = Array.isArray(className)
    ? className.filter((item): item is string => typeof item === "string")
    : typeof className === "string"
      ? className.split(/\s+/)
      : [];
  for (const name of names) {
    const lower = name.trim().toLowerCase();
    if (!lower.startsWith("language-")) continue;
    if (HTML_WIDGET_LANGUAGES.has(lower.slice("language-".length))) return true;
  }
  return false;
}

export function clampWidgetHeight(height: number): number {
  if (!Number.isFinite(height) || height <= 0) return HTML_WIDGET_MIN_HEIGHT;
  return Math.max(HTML_WIDGET_MIN_HEIGHT, Math.min(Math.ceil(height), HTML_WIDGET_MAX_HEIGHT));
}

/**
 * Extract an optional short title from `<title>...</title>` or a root `data-widget-title="..."`
 * attribute so the card header can label the widget cleanly.
 */
export function extractHtmlWidgetTitle(source: string): string | undefined {
  const titleTag = /<title[^>]*>([^<\r\n]{1,64})<\/title>/i.exec(source);
  const dataTitle = /data-widget-title\s*=\s*["']([^"'\r\n]{1,64})["']/i.exec(source);
  const raw = (titleTag?.[1] ?? dataTitle?.[1] ?? "").replace(/\s+/g, " ").trim();
  return raw || undefined;
}

function sanitizeCssValue(value: string): string {
  return value.replace(/[;{}\r\n]|<\/style/gi, "").trim();
}

function escapeInlineScriptJson(value: unknown): string {
  return JSON.stringify(value).replace(/</g, "\\u003c");
}

export function widgetThemeCssDeclarations(theme: WidgetThemeTokens): string {
  const pairs: Array<[string, string]> = [
    ["--bg", theme.bg],
    ["--card", theme.card],
    ["--surface", theme.surface],
    ["--border", theme.border],
    ["--card-border", theme.cardBorder],
    ["--fg", theme.fg],
    ["--muted", theme.muted],
    ["--accent", theme.accent],
    ["--accent-text", theme.accentText],
    ["--success", theme.success],
    ["--warning", theme.warning],
    ["--error", theme.error],
    ["--font-ui", theme.fontUi],
    ["--font-mono", theme.fontMono],
  ];
  return pairs
    .map(([key, value]) => `  ${key}: ${sanitizeCssValue(value)};`)
    .join("\n");
}

const WIDGET_CSP_META = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none';">`;

function buildBaseStyle(theme: WidgetThemeTokens): string {
  return `<style data-spark-widget-base>
:root {
  color-scheme: ${theme.dark ? "dark" : "light"};
${widgetThemeCssDeclarations(theme)}
}
*, *::before, *::after { box-sizing: border-box; }
html { height: auto; margin: 0; padding: 0; overflow-y: hidden; background: transparent; }
body {
  height: auto;
  min-height: 0;
  display: flow-root;
  margin: 0;
  padding: 14px 16px;
  overflow-x: auto;
  overflow-y: hidden;
  background: transparent;
  color: var(--fg);
  font-family: var(--font-ui);
  font-size: 13.5px;
  line-height: 1.6;
  -webkit-font-smoothing: antialiased;
}
h1, h2, h3, h4, p { margin-top: 0; }
code, pre { font-family: var(--font-mono); }
a { color: var(--accent-text); }
button, input, select, textarea { font: inherit; color: inherit; }
table { width: 100%; border-collapse: collapse; }
th, td { padding: 7px 10px; border-bottom: 1px solid var(--card-border); text-align: left; }
th { color: var(--muted); font-weight: 600; font-size: 12px; }
hr { border: 0; border-top: 1px solid var(--card-border); margin: 12px 0; }
svg { max-width: 100%; }
</style>`;
}

function buildBridgeScript(widgetId: string): string {
  const idLiteral = escapeInlineScriptJson(widgetId);
  const resizeEvent = escapeInlineScriptJson(HTML_WIDGET_RESIZE_EVENT);
  const themeEvent = escapeInlineScriptJson(HTML_WIDGET_THEME_EVENT);
  const gestureEvent = escapeInlineScriptJson(HTML_WIDGET_GESTURE_EVENT);
  return `<script data-spark-widget-bridge>
(() => {
  const widgetId = ${idLiteral};
  let lastHeight = 0;
  let rafId = 0;

  const measure = () => {
    rafId = 0;
    const body = document.body;
    if (!body) return;
    const rectHeight = Math.ceil(body.getBoundingClientRect().height);
    const scrollHeight = Math.ceil(body.scrollHeight);
    const height = Math.max(rectHeight, scrollHeight) + 2;
    if (!Number.isFinite(height) || height <= 2) return;
    if (Math.abs(height - lastHeight) < 2) return;
    lastHeight = height;
    window.parent.postMessage({ type: ${resizeEvent}, widgetId, height }, "*");
  };

  const scheduleMeasure = () => {
    if (rafId) return;
    rafId = window.requestAnimationFrame(measure);
  };

  if (typeof ResizeObserver !== "undefined" && document.body) {
    new ResizeObserver(scheduleMeasure).observe(document.body);
  }
  if (typeof MutationObserver !== "undefined" && document.body) {
    new MutationObserver(scheduleMeasure).observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      characterData: true,
    });
  }
  window.addEventListener("load", scheduleMeasure);
  window.addEventListener("resize", scheduleMeasure);
  scheduleMeasure();
  window.setTimeout(scheduleMeasure, 120);

  // Forward scroll/navigation gestures from inside the sandboxed iframe so the
  // parent timeline immediately pauses auto-follow when the user scrolls up.
  let lastGesturePost = 0;
  let lastTouchY = null;
  const notifyGesture = (leavingBottom) => {
    const now = performance.now();
    if (!leavingBottom && now - lastGesturePost < 80) return;
    lastGesturePost = now;
    window.parent.postMessage({ type: ${gestureEvent}, widgetId, leavingBottom: Boolean(leavingBottom) }, "*");
  };
  window.addEventListener("wheel", (event) => {
    notifyGesture(event.deltaY < 0);
  }, { passive: true, capture: true });
  window.addEventListener("touchstart", (event) => {
    lastTouchY = event.touches && event.touches[0] ? event.touches[0].clientY : null;
  }, { passive: true, capture: true });
  window.addEventListener("touchmove", (event) => {
    const y = event.touches && event.touches[0] ? event.touches[0].clientY : null;
    const leaving = y !== null && lastTouchY !== null && y > lastTouchY;
    lastTouchY = y;
    notifyGesture(leaving);
  }, { passive: true, capture: true });
  window.addEventListener("pointerdown", () => notifyGesture(false), { passive: true, capture: true });
  window.addEventListener("keydown", (event) => {
    if (["ArrowUp", "PageUp", "Home"].includes(event.key)) notifyGesture(true);
  }, { capture: true });

  const tokenMap = [
    ["bg", "--bg"],
    ["card", "--card"],
    ["surface", "--surface"],
    ["border", "--border"],
    ["cardBorder", "--card-border"],
    ["fg", "--fg"],
    ["muted", "--muted"],
    ["accent", "--accent"],
    ["accentText", "--accent-text"],
    ["success", "--success"],
    ["warning", "--warning"],
    ["error", "--error"],
    ["fontUi", "--font-ui"],
    ["fontMono", "--font-mono"],
  ];

  window.addEventListener("message", (event) => {
    if (event.source !== window.parent) return;
    const data = event.data;
    if (!data || data.type !== ${themeEvent} || data.widgetId !== widgetId || !data.theme) return;
    const root = document.documentElement;
    const theme = data.theme;
    const dark = Boolean(theme.dark);
    root.dataset.theme = dark ? "dark" : "light";
    root.style.colorScheme = dark ? "dark" : "light";
    for (const [field, cssVar] of tokenMap) {
      if (typeof theme[field] === "string" && theme[field]) {
        root.style.setProperty(cssVar, theme[field]);
      }
    }
    window.dispatchEvent(new CustomEvent("themechange", { detail: { dark, theme } }));
    scheduleMeasure();
  });
})();
</script>`;
}

/**
 * Wrap either a self-contained HTML fragment or a complete HTML document into a sandboxed
 * `srcDoc` with strict CSP, live host theme CSS variables, and automatic height reporting.
 */
export function buildHtmlWidgetSrcDoc(
  source: string,
  theme: WidgetThemeTokens,
  widgetId: string,
): string {
  const trimmed = source.trim();
  const baseHead = `<meta charset="utf-8">\n${WIDGET_CSP_META}\n${buildBaseStyle(theme)}`;
  const bridgeScript = buildBridgeScript(widgetId);
  const themeAttr = theme.dark ? "dark" : "light";

  if (/^(?:<!doctype\s+html\b|<html[\s>])/i.test(trimmed)) {
    let doc = trimmed;
    if (!/<html[^>]*\bdata-theme=/i.test(doc)) {
      doc = doc.replace(/<html(\b[^>]*)>/i, `<html$1 data-theme="${themeAttr}">`);
    }
    if (/<head[\s>]/i.test(doc)) {
      doc = doc.replace(/<head(\b[^>]*)>/i, `<head$1>\n${baseHead}`);
    } else if (/<html[\s>]/i.test(doc)) {
      doc = doc.replace(/<html(\b[^>]*)>/i, `<html$1>\n<head>\n${baseHead}\n</head>`);
    } else {
      doc = `${baseHead}\n${doc}`;
    }
    if (/<\/body>/i.test(doc)) {
      doc = doc.replace(/<\/body>/i, `${bridgeScript}\n</body>`);
    } else {
      doc = `${doc}\n${bridgeScript}`;
    }
    return doc;
  }

  return `<!doctype html>
<html lang="zh-CN" data-theme="${themeAttr}">
<head>
${baseHead}
</head>
<body>
${trimmed}
${bridgeScript}
</body>
</html>`;
}
