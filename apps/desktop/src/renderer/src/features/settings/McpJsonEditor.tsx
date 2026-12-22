import { FileJson, LoaderCircle, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { McpConfigurationSnapshot, McpJsonDocument } from "@coilcoil/runtime-protocol";
import { validateMcpJsonText } from "@coilcoil/runtime-protocol";
import { toastError, toastSuccess } from "../../ui/toast";
import { TextArea } from "../../ui/form";
import type { McpJsonCompletion } from "./mcpJsonCompletions";
import { countFeature } from "../../featureUse";

export function McpJsonEditor({
  open,
  cwd,
  runtimeId,
  onClose,
  onSaved,
}: {
  open: boolean;
  cwd?: string;
  runtimeId?: string;
  onClose: () => void;
  onSaved: (snapshot: McpConfigurationSnapshot) => void;
}): React.JSX.Element | null {
  const [path, setPath] = useState("");
  const [draft, setDraft] = useState("");
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [completions, setCompletions] = useState<McpJsonCompletion[]>();
  const editor = useRef<HTMLTextAreaElement>(null);
  const completionRequest = useRef(0);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setCompletions(undefined);
    setLoading(true);
    void window.coilcoil.request<McpJsonDocument>({ type: "get_mcp_json" }, runtimeId)
      .then((document) => {
        if (cancelled) return;
        if (!document || typeof document.path !== "string" || typeof document.content !== "string") {
          throw new Error("运行时未返回 mcp.json，请重启应用后再试。");
        }
        setPath(document.path);
        setDraft(document.content);
      })
      .catch((caught) => {
        if (cancelled) return;
        toastError(caught instanceof Error ? caught.message : String(caught));
        onClose();
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
      completionRequest.current++;
    };
    // Intentionally omit onClose: parent may pass an unstable callback.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, runtimeId]);

  const validation = useMemo(() => validateMcpJsonText(draft), [draft]);

  if (!open) return null;

  const complete = async (): Promise<void> => {
    const input = editor.current;
    if (!input) return;
    const request = ++completionRequest.current;
    try {
      const { mcpJsonCompletions } = await import("./mcpJsonCompletions");
      const results = await mcpJsonCompletions(draft, input.selectionStart);
      if (completionRequest.current === request) setCompletions(results);
    } catch (error) {
      if (completionRequest.current === request) toastError(error instanceof Error ? error.message : String(error));
    }
  };

  const applyCompletion = (item: McpJsonCompletion): void => {
    setDraft(draft.slice(0, item.start) + item.text + draft.slice(item.end));
    setCompletions(undefined);
    requestAnimationFrame(() => {
      editor.current?.focus();
      editor.current?.setSelectionRange(item.start + item.text.length, item.start + item.text.length);
    });
  };

  const save = async (): Promise<void> => {
    if (!validation.ok) {
      toastError(validation.error);
      return;
    }
    setSaving(true);
    try {
      const snapshot = await window.coilcoil.request<McpConfigurationSnapshot>({
        type: "save_mcp_json",
        content: draft,
        cwd,
      }, runtimeId);
      onSaved(snapshot);
      countFeature("mcp.json");
      toastSuccess("已保存 mcp.json");
      onClose();
    } catch (caught) {
      toastError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="mcp-json-overlay" role="dialog" aria-modal="true" aria-labelledby="mcp-json-title">
      <div className="mcp-json-dialog">
        <header>
          <div>
            <strong id="mcp-json-title"><FileJson size={15} />编辑 mcp.json</strong>
            <small title={path}>{path || "…"}</small>
          </div>
          <button type="button" aria-label="关闭" disabled={saving} onClick={onClose}><X size={15} /></button>
        </header>
        <p className="mcp-json-hint">
          这是 Spark Agent 自己的 <code>mcp.json</code>，格式与 Cursor 一致。<code>imports</code> 里列出的来源（Claude、Codex、opencode 等）中的服务器仍然保存在各自的应用里，这里只会留下对它们的覆盖，例如 <code>{"{ \"disabled\": true }"}</code>；所以本文件通常比左侧列表短。
          新建服务器时用 <code>command</code>（stdio）或 <code>url</code>（HTTP）二选一，可搭配 <code>args</code>、<code>env</code>、<code>headers</code>、<code>auth</code>、<code>lifecycle</code> 等字段。保存前会校验 JSON，不合法则拒绝写入。
        </p>
        {loading ? (
          <div className="settings-loading"><LoaderCircle className="spin" size={15} />加载配置…</div>
        ) : (
          <TextArea
            ref={editor}
            className="mcp-json-editor"
            spellCheck={false}
            value={draft}
            onChange={(event) => {
              completionRequest.current++;
              setCompletions(undefined);
              setDraft(event.target.value);
            }}
            onKeyDown={(event) => {
              if ((event.ctrlKey || event.metaKey) && event.code === "Space") {
                event.preventDefault();
                void complete();
              } else if (event.key === "Escape" && completions) {
                event.preventDefault();
                event.stopPropagation();
                setCompletions(undefined);
              }
            }}
            aria-invalid={!validation.ok}
          />
        )}
        {completions ? <div className="mcp-json-completions" aria-label="配置补全">
          {completions.length
            ? completions.map((item) => <button type="button" key={item.label} onClick={() => applyCompletion(item)}>{item.label}</button>)
            : <small>光标所在位置没有可补全的字段。</small>}
        </div> : null}
        <footer className="ui-form-footer">
          <span className={validation.ok ? "ok" : "error"}>
            {loading ? "" : validation.ok ? "JSON 合法" : validation.error}
          </span>
          <div>
            <button type="button" title="Ctrl+空格" disabled={loading || saving} onClick={() => void complete()}>字段补全</button>
            <button type="button" disabled={saving} onClick={onClose}>取消</button>
            <button className="primary-button" type="button" disabled={loading || saving || !validation.ok} onClick={() => void save()}>
              {saving ? <LoaderCircle className="spin" size={13} /> : null}
              保存
            </button>
          </div>
        </footer>
      </div>
    </div>
  );
}
