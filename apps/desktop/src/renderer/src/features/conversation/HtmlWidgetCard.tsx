import { Check, ChevronDown, ChevronUp, Code2, Copy, Eye, LoaderCircle, RotateCw, Sparkles } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import {
  buildHtmlWidgetSrcDoc,
  clampWidgetHeight,
  DEFAULT_DARK_WIDGET_THEME,
  DEFAULT_LIGHT_WIDGET_THEME,
  extractHtmlWidgetTitle,
  HTML_WIDGET_GESTURE_EVENT,
  HTML_WIDGET_RESIZE_EVENT,
  HTML_WIDGET_THEME_EVENT,
  type WidgetThemeTokens,
} from "./htmlWidget";
import { countFeature } from "../../featureUse";

const INITIAL_SETTLE_MS = 180;
const STREAM_SETTLE_MS = 450;

function readDocumentWidgetTheme(): WidgetThemeTokens {
  if (typeof document === "undefined") return DEFAULT_LIGHT_WIDGET_THEME;
  const root = document.documentElement;
  const style = getComputedStyle(root);
  const dark = root.dataset.theme === "dark";
  const fallback = dark ? DEFAULT_DARK_WIDGET_THEME : DEFAULT_LIGHT_WIDGET_THEME;
  const th = style.getPropertyValue("--th").trim() || "0";
  const ts = style.getPropertyValue("--ts").trim() || "0%";
  const tone = (token: string, fallbackColor: string): string => {
    const lightness = style.getPropertyValue(token).trim();
    return lightness ? `hsl(${th} ${ts} ${lightness})` : fallbackColor;
  };
  const prop = (token: string, fallbackValue: string): string => {
    const value = style.getPropertyValue(token).trim();
    return value || fallbackValue;
  };

  return {
    dark,
    bg: tone("--l-969", fallback.bg),
    card: tone("--l-1000", fallback.card),
    surface: tone("--l-935", fallback.surface),
    border: tone("--l-861", fallback.border),
    cardBorder: tone("--l-886", fallback.cardBorder),
    fg: tone("--l-157", fallback.fg),
    muted: tone("--l-531", fallback.muted),
    accent: prop("--c-blue-solid", fallback.accent),
    accentText: prop("--c-blue-text", fallback.accentText),
    success: prop("--c-green-solid", fallback.success),
    warning: prop("--c-amber-solid", fallback.warning),
    error: prop("--c-red-solid", fallback.error),
    fontUi: prop("--font-ui", fallback.fontUi),
    fontMono: prop("--font-mono", fallback.fontMono),
  };
}

export function HtmlWidgetCard({ source, children }: { source: string; children: ReactNode }): React.JSX.Element {
  const widgetId = `spark-widget-${useId().replace(/[^\w-]/g, "")}`;
  const cardRef = useRef<HTMLElement>(null);
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const themeRef = useRef<WidgetThemeTokens>(readDocumentWidgetTheme());
  const [settledSource, setSettledSource] = useState<string>("");
  const [collapsed, setCollapsed] = useState(false);
  const [showSource, setShowSource] = useState(false);
  const [naturalHeight, setNaturalHeight] = useState<number>(180);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [copied, setCopied] = useState(false);
  const copyTimer = useRef<number | undefined>(undefined);

  // Debounce source updates so streaming HTML doesn't reload the iframe on every token.
  useEffect(() => {
    const trimmed = source.trim();
    if (!trimmed) {
      setSettledSource("");
      return;
    }
    if (trimmed === settledSource) return;
    const delay = settledSource ? STREAM_SETTLE_MS : INITIAL_SETTLE_MS;
    const timer = window.setTimeout(() => {
      setSettledSource(trimmed);
    }, delay);
    return () => window.clearTimeout(timer);
  }, [source, settledSource]);

  useEffect(() => () => {
    if (copyTimer.current) window.clearTimeout(copyTimer.current);
  }, []);

  // Receive intrinsic height and user scroll gestures strictly from this widget's iframe.
  useEffect(() => {
    const onMessage = (event: MessageEvent): void => {
      const frameWindow = iframeRef.current?.contentWindow;
      if (!frameWindow || event.source !== frameWindow) return;
      const data = event.data as {
        type?: unknown;
        widgetId?: unknown;
        height?: unknown;
        leavingBottom?: unknown;
      } | null;
      if (!data || data.widgetId !== widgetId) return;
      if (data.type === HTML_WIDGET_RESIZE_EVENT) {
        if (typeof data.height !== "number" || !Number.isFinite(data.height) || data.height <= 0) return;
        setNaturalHeight(Math.ceil(data.height));
        return;
      }
      if (data.type === HTML_WIDGET_GESTURE_EVENT) {
        // Bubble a synthetic gesture event up through the timeline DOM so
        // useConversationViewport stops auto-following when the reader scrolls up over the iframe.
        cardRef.current?.dispatchEvent(
          new CustomEvent(HTML_WIDGET_GESTURE_EVENT, {
            bubbles: true,
            detail: { leavingBottom: data.leavingBottom === true },
          }),
        );
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [widgetId]);

  // Keep embedded widgets synced with host light/dark & tone switches without reloading state.
  useEffect(() => {
    const syncTheme = (): void => {
      const nextTheme = readDocumentWidgetTheme();
      themeRef.current = nextTheme;
      iframeRef.current?.contentWindow?.postMessage(
        { type: HTML_WIDGET_THEME_EVENT, widgetId, theme: nextTheme },
        "*",
      );
    };
    const observer = new MutationObserver(syncTheme);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme", "data-light-tone", "data-dark-tone", "style"],
    });
    return () => observer.disconnect();
  }, [widgetId]);

  const srcDoc = useMemo(
    () => (settledSource ? buildHtmlWidgetSrcDoc(settledSource, themeRef.current, widgetId) : ""),
    [settledSource, widgetId, reloadNonce],
  );

  if (!source.trim()) return <>{children}</>;

  const title = extractHtmlWidgetTitle(settledSource || source);
  const streaming = settledSource !== source.trim();
  const frameHeight = clampWidgetHeight(naturalHeight);

  const handleCopy = (): void => {
    void navigator.clipboard.writeText(source)
      .catch(() => window.coilcoil.copyText(source))
      .then(() => {
        countFeature("chat.widget");
        setCopied(true);
        if (copyTimer.current) window.clearTimeout(copyTimer.current);
        copyTimer.current = window.setTimeout(() => setCopied(false), 1500);
      })
      .catch(() => undefined);
  };

  return (
    <figure ref={cardRef} className={`markdown-html-widget${collapsed ? " collapsed" : ""}`}>
      <div className="markdown-html-widget-header">
        <button
          className="markdown-html-widget-label"
          type="button"
          title={collapsed ? `展开：${title ?? "交互视图"}` : `收起：${title ?? "交互视图"}`}
          onClick={() => { countFeature("chat.widget"); setCollapsed((current) => !current); }}
        >
          <Sparkles size={12} aria-hidden="true" />
          <span>{title ?? "交互视图"}</span>
        </button>
        <div className="markdown-html-widget-actions">
          <button
            className={`markdown-html-widget-btn${collapsed ? " active" : ""}`}
            type="button"
            title={collapsed ? "展开交互视图" : "折叠为一条"}
            aria-expanded={!collapsed}
            onClick={() => { countFeature("chat.widget"); setCollapsed((current) => !current); }}
          >
            {collapsed ? <ChevronDown size={12} aria-hidden="true" /> : <ChevronUp size={12} aria-hidden="true" />}
            <span>{collapsed ? "展开" : "收起"}</span>
          </button>
          {!collapsed && !showSource && settledSource ? (
            <button
              className="markdown-html-widget-btn"
              type="button"
              title="重新加载视图"
              onClick={() => { countFeature("chat.widget"); setReloadNonce((n) => n + 1); }}
            >
              <RotateCw size={12} aria-hidden="true" />
              <span>刷新</span>
            </button>
          ) : null}
          <button
            className={`markdown-html-widget-btn${copied ? " copied" : ""}`}
            type="button"
            title="复制 HTML 源码"
            onClick={handleCopy}
          >
            {copied ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
            <span>{copied ? "已复制" : "复制"}</span>
          </button>
          <button
            className={`markdown-html-widget-btn${!collapsed && showSource ? " active" : ""}`}
            type="button"
            title={!collapsed && showSource ? "切回交互视图" : "查看 HTML 源码"}
            onClick={() => {
              countFeature("chat.widget");
              if (collapsed) {
                setCollapsed(false);
                setShowSource(true);
              } else {
                setShowSource((current) => !current);
              }
            }}
          >
            {!collapsed && showSource ? <Eye size={12} aria-hidden="true" /> : <Code2 size={12} aria-hidden="true" />}
            <span>{!collapsed && showSource ? "视图" : "源码"}</span>
          </button>
        </div>
      </div>

      <div className="markdown-html-widget-body" hidden={collapsed}>
        {showSource ? (
          <div className="markdown-html-widget-source">{children}</div>
        ) : !settledSource ? (
          <div className="markdown-html-widget-pending">
            <LoaderCircle className="spin" size={14} aria-hidden="true" />
            <span>正在生成交互视图…</span>
          </div>
        ) : (
          <div className={`markdown-html-widget-stage${streaming ? " updating" : ""}`}>
            <iframe
              key={reloadNonce}
              ref={iframeRef}
              className="markdown-html-widget-frame"
              title={title ? `交互视图：${title}` : "交互视图卡片"}
              sandbox="allow-scripts"
              srcDoc={srcDoc}
              style={{ height: `${frameHeight}px` }}
              onLoad={() => {
                iframeRef.current?.contentWindow?.postMessage(
                  { type: HTML_WIDGET_THEME_EVENT, widgetId, theme: themeRef.current },
                  "*",
                );
              }}
            />
          </div>
        )}
      </div>
    </figure>
  );
}
