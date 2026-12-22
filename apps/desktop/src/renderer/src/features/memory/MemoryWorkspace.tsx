import { ArrowLeft, BookOpen, CheckCircle2, ChevronDown, ChevronRight, LoaderCircle, RefreshCw, Save, Sparkles } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  MemoryConfigurationSnapshot,
  MemoryDocumentSnapshot,
  MemorySettings,
  RuntimeInspectionSnapshot,
  RuntimeConfiguration,
} from "@coilcoil/runtime-protocol";
import { toastError, toastSuccess } from "../../ui/toast";
import { WindowDragBar } from "../../ui/WindowDragBar";
import { MemoryNebula } from "./MemoryNebula";
import type { NebulaNode } from "./nebulaLayout";
import { memoryMaxChars } from "./memoryState";
import { MemoryWorkerSettings } from "./MemoryWorkerSettings";
import "./memory.css";
import { Checkbox, TextArea, TextField } from "../../ui/form";
import { countFeature } from "../../featureUse";

function charCount(value: string): number {
  return Array.from(value).length;
}

/**
 * A path short enough for the panel, keeping the end that identifies the file.
 *
 * CSS ellipsis cuts the tail, which on these paths is the only part worth
 * reading — every memory file lives under the same long Application Support
 * prefix. Reversing the text direction to cut the head instead is worse: it
 * moves the trailing slash to the front and reads as gibberish.
 */
function shortPath(path: string, segments = 3): string {
  const parts = path.split("/").filter(Boolean);
  return parts.length <= segments ? path : `…/${parts.slice(-segments).join("/")}`;
}

const reviewGroups = [
  { status: "pending", label: "待筛选", empty: "当前工作区没有待筛选的随手记。" },
  { status: "reviewed", label: "已筛选", empty: "当前工作区还没有已筛选的随手记。" },
  { status: "unknown", label: "状态未知", empty: "所有随手记都有筛选状态。" },
] as const;
type MemoryView = "curated" | typeof reviewGroups[number]["status"];

function statusLabel(inspection?: RuntimeInspectionSnapshot): string {
  const state = inspection?.memory?.state;
  if (state === "running") return "整理中";
  if (state === "busy") return "工作区正忙";
  if (state === "succeeded") return "已完成";
  if (state === "failed") return "失败";
  if (state === "disabled") return "已停用";
  return "就绪";
}

/**
 * The memory workspace: every memory this machine holds, drawn as one map.
 *
 * It is deliberately not scoped to the open conversation. Memory outlives the
 * workspace you happen to be standing in, and a panel that only ever showed the
 * current one made the rest of the store invisible — including projects whose
 * folder is long gone but whose memory is still being kept.
 */
export function MemoryWorkspace({
  runtimeId,
  cwd,
  layoutPending,
  onClose,
}: {
  runtimeId?: string;
  cwd?: string;
  layoutPending: boolean;
  onClose: () => void;
}): React.JSX.Element {
  const [configuration, setConfiguration] = useState<MemoryConfigurationSnapshot>();
  const [inspection, setInspection] = useState<RuntimeInspectionSnapshot>();
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [settings, setSettings] = useState<MemorySettings>();
  const [models, setModels] = useState<RuntimeConfiguration["models"]>([]);
  const [view, setView] = useState<MemoryView>("curated");
  const [selectedPath, setSelectedPath] = useState<string>();
  const [rulesOpen, setRulesOpen] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [running, setRunning] = useState(false);
  const noteRequest = useRef(0);

  const load = useCallback(async (surfaceError = false): Promise<void> => {
    setLoading(true);
    try {
      const [next, nextInspection, nextModels] = await Promise.all([
        window.coilcoil.request<MemoryConfigurationSnapshot>({ type: "get_memory_configuration", cwd }, runtimeId),
        runtimeId
          ? window.coilcoil.request<RuntimeInspectionSnapshot>({ type: "get_runtime_inspection" }, runtimeId)
          : Promise.resolve(undefined),
        window.coilcoil.request<RuntimeConfiguration>({ type: "get_configuration" }, runtimeId),
      ]);
      setConfiguration(next);
      noteRequest.current++;
      setSettings(next.settings);
      setDrafts({});
      setInspection(nextInspection);
      setModels(nextModels.models);
      setSelectedPath((current) => current ?? next.global.filePath);
    } catch (caught) {
      if (surfaceError) toastError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setLoading(false);
    }
  }, [cwd, runtimeId]);

  useEffect(() => { void load(true); }, [load]);

  useEffect(() => {
    if (!runtimeId) return undefined;
    return window.coilcoil.onRuntimeEvent((event, eventRuntimeId) => {
      if (eventRuntimeId !== runtimeId || event.type !== "runtime_inspection_updated") return;
      setInspection(event.inspection);
    });
  }, [runtimeId]);

  const projectDirectory = configuration?.project?.directory;
  const memory = inspection?.memory;
  useEffect(() => {
    if (!projectDirectory || memory?.projectMemoryDir !== projectDirectory) return;
    const request = ++noteRequest.current;
    void window.coilcoil.request<MemoryConfigurationSnapshot>({ type: "get_memory_configuration", cwd }, runtimeId)
      .then((next) => {
        if (request !== noteRequest.current || next.project?.directory !== projectDirectory) return;
        setConfiguration((current) => current && { ...current, jottings: next.jottings });
      }).catch((error: Error) => { if (request === noteRequest.current) toastError(error.message); });
    return () => { noteRequest.current++; };
  }, [cwd, runtimeId, projectDirectory, memory?.projectMemoryDir, memory?.pendingNotes, memory?.completedAt]);

  const documents = useMemo((): MemoryDocumentSnapshot[] => (
    configuration ? [configuration.global, ...configuration.projects, ...(configuration.jottings ?? [])] : []
  ), [configuration]);
  const groups = reviewGroups.map((group) => ({
    ...group,
    notes: (configuration?.jottings ?? []).filter((note) => (note.reviewStatus ?? "unknown") === group.status),
  }));
  const group = groups.find((item) => item.status === view);
  const selected = group
    ? group.notes.find((note) => note.filePath === selectedPath) ?? group.notes[0]
    : documents.find((document) => document.filePath === selectedPath && document.kind !== "jotting") ?? configuration?.global;
  const selectedDraft = selected ? drafts[selected.filePath] ?? selected.content : "";
  const selectedLimit = selected
    ? selected.kind === "entry" || selected.kind === "jotting" ? 0 : memoryMaxChars(selected.scope, settings, selected)
    : 0;
  const selectedCount = charCount(selectedDraft);

  const editedDocuments = useMemo(
    () => documents.filter((document) => drafts[document.filePath] !== undefined && drafts[document.filePath] !== document.content),
    [documents, drafts],
  );
  const dirty = useMemo(() => {
    if (!configuration || !settings) return false;
    return editedDocuments.length > 0 || JSON.stringify(settings) !== JSON.stringify(configuration.settings);
  }, [configuration, editedDocuments, settings]);

  const updateSettings = <K extends keyof MemorySettings>(key: K, value: MemorySettings[K]): void => {
    setSettings((current) => current ? { ...current, [key]: value } : current);
  };

  const save = async (): Promise<void> => {
    if (!settings || !configuration) return;
    setSaving(true);
    try {
      const globalPath = configuration.global.filePath;
      const next = await window.coilcoil.request<MemoryConfigurationSnapshot>({
        type: "save_memory_configuration",
        cwd,
        input: {
          settings,
          globalContent: drafts[globalPath] ?? configuration.global.content,
          projectContents: editedDocuments
            .filter((document) => document.filePath !== globalPath)
            .map((document) => ({ filePath: document.filePath, content: drafts[document.filePath] ?? "" })),
        },
      }, runtimeId);
      setConfiguration(next);
      noteRequest.current++;
      setSettings(next.settings);
      setDrafts({});
      countFeature("memory.edit");
      toastSuccess("已保存。随手记由后台筛选，长期记忆更新将在新对话生效。");
    } catch (caught) {
      toastError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setSaving(false);
    }
  };

  const runMemory = async (): Promise<void> => {
    setRunning(true);
    try {
      await window.coilcoil.request({ type: "run_memory_now" }, runtimeId);
      countFeature("memory.run");
      toastSuccess("做梦 Agent 已在后台启动，筛选随手记和对话中的长期信息。");
    } catch (caught) {
      toastError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setRunning(false);
    }
  };

  const selectNode = (node: NebulaNode): void => {
    // A project whose MEMORY.md was never written has no file to open; its card
    // is still worth clicking, so fall back to leaving the current editor alone.
    if (node.filePath) setSelectedPath(node.filePath);
  };

  return (
    <section className="shell-surface memory-workspace" style={{ visibility: layoutPending ? "hidden" : undefined }} aria-labelledby="memory-workspace-title">
      <div className="memory-workspace-content">
        {loading && !configuration ? <div className="memory-loading"><LoaderCircle className="spin" size={15} />加载记忆…</div> : null}
        {configuration && settings ? <>
          {/* 固定选项放在最上面：它们管的是整个记忆模块，不属于底下任何一个节点。 */}
          <div className="memory-controls">
            <div className="memory-control-group">
              <label><Checkbox look="plain" className="memory-control-checkbox" checked={settings.globalEnabled} onChange={(event) => updateSettings("globalEnabled", event.target.checked)} /><span>注入全局记忆</span></label>
              <label><Checkbox look="plain" className="memory-control-checkbox" checked={settings.projectEnabled} onChange={(event) => updateSettings("projectEnabled", event.target.checked)} /><span>注入项目记忆</span></label>
              <label><Checkbox look="plain" className="memory-control-checkbox" checked={settings.autoSummarize} onChange={(event) => updateSettings("autoSummarize", event.target.checked)} /><span>启用后台做梦整理</span></label>
            </div>
            <div className="memory-control-group">
              <label><span>全局上限</span><TextField look="plain" className="memory-control-number" type="number" min={100} max={1000000} step={100} value={settings.globalMaxChars} onChange={(event) => updateSettings("globalMaxChars", Math.max(100, Number(event.target.value) || 100))} /></label>
              <label><span>索引上限</span><TextField look="plain" className="memory-control-number" type="number" min={100} max={1000000} step={100} value={settings.projectMaxChars} onChange={(event) => updateSettings("projectMaxChars", Math.max(100, Number(event.target.value) || 100))} /></label>
              <label><span>整理间隔</span><TextField look="plain" className="memory-control-number" type="number" min={1} max={1000} step={1} value={settings.summarizeEveryTurns} onChange={(event) => updateSettings("summarizeEveryTurns", Math.min(1000, Math.max(1, Math.round(Number(event.target.value) || 1))))} /><small>轮（已 {configuration.turnsSinceSummary.toLocaleString()}）</small></label>
            </div>
            <div className="memory-control-group end">
              <button className="memory-rules-toggle" type="button" aria-expanded={rulesOpen} onClick={() => setRulesOpen((open) => !open)}>
                {rulesOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}长期记忆筛选规则
              </button>
              <button className="memory-run-button" type="button" title={dirty ? "请先保存配置和编辑内容" : undefined} disabled={dirty || !runtimeId || running || inspection?.memory?.state === "running"} onClick={() => void runMemory()}>
                {running || inspection?.memory?.state === "running" ? <LoaderCircle className="spin" size={13} /> : <CheckCircle2 size={13} />}立即整理
              </button>
            </div>
          </div>
          <MemoryWorkerSettings settings={settings} models={models}
            onChange={(change) => setSettings((current) => current ? { ...current, ...change } : current)} />
          {configuration.migrationNotice ? <div className="memory-migration-notice" role="status">
            <p>{configuration.migrationNotice}</p>
            {configuration.legacyMemoryDir ? <code>{configuration.legacyMemoryDir}</code> : null}
          </div> : null}
          {rulesOpen ? <div className="memory-rules-strip">
            <TextArea look="plain" className="memory-rules-input" value={settings.generationRules} onChange={(event) => updateSettings("generationRules", event.target.value)} spellCheck={false} aria-label="记忆生成规则" />
            <p>做梦 Agent 按这些规则筛选长期信息、去重并维护索引；随手记不会直接进入长期记忆。</p>
          </div> : null}

          <div className="memory-view-tabs">
            <button type="button" aria-pressed={view === "curated"} onClick={() => { setView("curated"); setSelectedPath(configuration.project?.filePath ?? configuration.global.filePath); }}>长期记忆</button>
            <span>当前工作区随手记</span>
            {groups.filter((item) => item.status !== "unknown" || item.notes.length || view === "unknown").map((item) => (
              <button key={item.status} type="button" aria-pressed={view === item.status}
                onClick={() => setView(item.status)}>{item.label}（{item.notes.length}）</button>
            ))}
          </div>

          <div className="memory-stage">
            {view === "curated" ? <MemoryNebula
              global={configuration.global}
              documents={configuration.projects}
              selectedPath={selectedPath}
              onSelect={selectNode}
            /> : <div className="memory-jottings-list">
              {group?.notes.map((document) => <button type="button" key={document.filePath}
                aria-pressed={document.filePath === selected?.filePath} onClick={() => setSelectedPath(document.filePath)}>
                <strong>{document.label}</strong><small>{group.label} · {document.contentChars.toLocaleString()} 字</small>
              </button>)}
              {!group?.notes.length ? <p>{group?.empty}</p> : null}
            </div>}
            <aside className="memory-inspector">
              {selected ? <>
                <header>
                  <strong>{selected.kind === "jotting" ? `随手记 · ${selected.label}` : selected.kind === "entry" ? selected.label : `${selected.projectName ?? "全局"} 的索引`}</strong>
                  <small className={selectedLimit > 0 && selectedCount > selectedLimit ? "over" : ""}>
                    {selectedLimit > 0
                      ? `${selectedCount.toLocaleString()} / ${selectedLimit.toLocaleString()} 字`
                      : `${selectedCount.toLocaleString()} 字`}
                  </small>
                </header>
                {/* 路径从右往左省略：尾巴上的文件名比开头那一长串目录有用得多。 */}
                <code title={selected.filePath}>{shortPath(selected.filePath)}</code>
                <TextArea look="plain"
                  className="memory-content-editor"
                  value={selectedDraft}
                  onChange={(event) => setDrafts((current) => ({ ...current, [selected.filePath]: event.target.value }))}
                  spellCheck={false}
                  placeholder={selected.kind === "jotting" ? "候选观察、来源和证据…" : selected.kind === "entry" ? "这条记忆的正文，写细一点…" : "索引和重要事实…"}
                />
                <p>{selected.kind === "jotting" ? "筛选状态对应已保存的内容。后台会保留原始随手记，只将有长期价值的内容写入长期记忆。" : selected.kind === "entry"
                  ? "正文不常驻上下文，也不限字数——模型按索引里的一句话说明决定要不要读它。"
                  : "长期索引在新会话开始时注入；已开始的会话沿用原有快照。"}</p>
              </> : null}
            </aside>
          </div>
        </> : null}
      </div>
      {/* 页头排在内容后面，屏幕上的位置由 grid-row 摆回顶上：内容里的按钮矩形哪怕滚到或被拖到
          页头底下，页头排在后面也盖得住。约定见 ui/WindowDragBar.tsx。 */}
      <header className="memory-workspace-header window-drag-bar">
        <WindowDragBar />
        <div>
          <span className="settings-icon"><BookOpen size={17} /></span>
          <div>
            <h1 id="memory-workspace-title">记忆星云</h1>
            <p>Agent 先写随手记，每个 Workspace 的做梦 Agent 再筛选出长期记忆。</p>
          </div>
        </div>
        <div className="memory-header-actions">
          <span className={`memory-status ${inspection?.memory?.state ?? "idle"}`}><Sparkles size={12} />{statusLabel(inspection)}</span>
          <button className="settings-header-action" type="button" disabled={loading || saving} onClick={() => void load(true)}><RefreshCw className={loading ? "spin" : ""} size={13} />刷新</button>
          <button className="settings-header-action primary" type="button" disabled={!settings || !dirty || saving} onClick={() => void save()}><Save size={13} />保存</button>
          <button className="settings-header-action" type="button" onClick={onClose}><ArrowLeft size={14} />返回对话</button>
        </div>
      </header>
    </section>
  );
}
