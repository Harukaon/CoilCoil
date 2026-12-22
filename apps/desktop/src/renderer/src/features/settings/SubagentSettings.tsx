import { LoaderCircle, Pencil, Plus, Save, Trash2 } from "lucide-react";
import { useMemo, useState } from "react";
import { AntigravityStatusLine, useAntigravityStatus } from "../subagents/AntigravityStatusLine";
import type {
  RuntimeConfiguration,
  SaveSubagentProfileInput,
  SubagentConfiguration,
  SubagentProfileInfo,
  SubagentProfileScope,
  SubagentProfilesSnapshot,
} from "@coilcoil/runtime-protocol";
import { ConfirmDialog } from "../../ui/dialog";
import { Select } from "../../ui/Select";
import { toastError, toastSuccess } from "../../ui/toast";
import { SubagentProfileDialog } from "./SubagentProfileDialog";
import {
  antigravityModelOptions,
  chosenSubagentModel,
  isAntigravitySubagent,
  isCustomSubagent,
  subagentBlurb,
  subagentModelOptions,
  subagentModelsToSave,
  subagentTitle,
  subagentUsable,
} from "../subagents/subagentProfiles";
import { useSubagentProfiles } from "../subagents/useSubagentProfiles";
import { countFeature } from "../../featureUse";

type CustomProfile = SubagentProfileInfo & { source: SubagentProfileScope };

function errorText(caught: unknown): string {
  return caught instanceof Error ? caught.message : String(caught);
}

export function SubagentSettings({
  runtimeId,
  cwd,
  configuration,
}: {
  runtimeId?: string;
  cwd?: string;
  configuration?: RuntimeConfiguration;
}): React.JSX.Element {
  const list = useSubagentProfiles(runtimeId, cwd);
  const { models, setModels } = list;
  const antigravity = useAntigravityStatus(runtimeId);
  const availableModels = useMemo(() => configuration?.models.filter((model) => model.configured) ?? [], [configuration?.models]);
  const [saving, setSaving] = useState(false);
  /** The form: open for a new subagent (no profile) or for one being changed. */
  const [form, setForm] = useState<{ profile?: CustomProfile }>();
  const [removing, setRemoving] = useState<CustomProfile>();
  const [removeBusy, setRemoveBusy] = useState(false);
  const configuredCount = list.profiles.filter((profile) => subagentUsable(profile, models)).length;

  const saveModels = async (): Promise<void> => {
    setSaving(true);
    try {
      const result = await window.coilcoil.request<SubagentConfiguration>({
        type: "save_subagent_configuration",
        // Every profile listed here is named, an empty choice included, so a cleared model
        // sticks; the ones this project does not list (other projects') are left as they are.
        input: { models: subagentModelsToSave(list.profiles, models) },
      }, runtimeId);
      setModels(result.models);
      countFeature("subagent.custom");
      const count = list.profiles.filter((profile) => subagentUsable(profile, result.models)).length;
      toastSuccess(count > 0
        ? `已保存子 Agent 模型配置（${count}/${list.profiles.length}）`
        : "已清除子 Agent 模型配置，它们都将不可用");
    } catch (caught) {
      toastError(errorText(caught));
    } finally {
      setSaving(false);
    }
  };

  /** Saves what the form holds; resolves to what went wrong, or to nothing once it is saved and the form closed. */
  const saveProfile = async (input: SaveSubagentProfileInput, model: string): Promise<string | undefined> => {
    const creating = !form?.profile;
    try {
      list.replace(await window.coilcoil.request<SubagentProfilesSnapshot>({ type: "save_subagent_profile", input, cwd }, runtimeId));
      countFeature("subagent.custom");
    } catch (caught) {
      return errorText(caught);
    }
    // The profile file and its model are saved separately.
    if (model || !creating) {
      try {
        const saved = await window.coilcoil.request<SubagentConfiguration>({
          type: "save_subagent_configuration",
          input: { models: { [input.name]: model } },
        }, runtimeId);
        // Only this one: the choices made in the other rows and not saved yet stay as they are.
        setModels((current) => ({ ...current, [input.name]: saved.models[input.name] ?? "" }));
      } catch (caught) {
        // Keep the choice available for a retry without having to recreate the file.
        setModels((current) => ({ ...current, [input.name]: model }));
        toastError(`子 Agent 已保存，但模型保存失败，请重试「保存配置」：${errorText(caught)}`);
        setForm(undefined);
        return undefined;
      }
    }
    toastSuccess(creating ? `已添加子 Agent「${input.name}」` : `已保存子 Agent「${input.name}」`);
    setForm(undefined);
    return undefined;
  };

  const removeProfile = async (): Promise<void> => {
    if (!removing) return;
    setRemoveBusy(true);
    try {
      const snapshot = await window.coilcoil.request<SubagentProfilesSnapshot>({
        type: "delete_subagent_profile",
        name: removing.name,
        scope: removing.source,
        cwd,
      }, runtimeId);
      list.replace(snapshot);
      // The runtime forgets the model chosen for a name once nothing carries that name any more.
      if (!snapshot.profiles.some((profile) => profile.name === removing.name)) {
        setModels((current) => Object.fromEntries(Object.entries(current).filter(([name]) => name !== removing.name)));
      }
      countFeature("subagent.custom");
      toastSuccess(`已删除子 Agent「${removing.name}」`);
      setRemoving(undefined);
    } catch (caught) {
      toastError(errorText(caught));
    } finally {
      setRemoveBusy(false);
    }
  };

  if (list.loading) return <p className="subagent-settings-message" role="status">正在读取子 Agent 配置…</p>;
  if (list.error) return (
    <div className="subagent-settings-message" role="alert">
      读取子 Agent 配置失败：{list.error}
      <button className="secondary-button" type="button" onClick={() => void list.reload()}>重试</button>
    </div>
  );

  return (
    <section className="subagent-settings">
      <header className="subagent-settings-toolbar">
        <strong>{configuredCount}/{list.profiles.length} 已配置</strong>
        <button className="settings-header-action" type="button" disabled={saving} onClick={() => setForm({})}>
          <Plus size={14} />添加子 Agent
        </button>
        <button
          className="primary-button"
          type="button"
          disabled={saving || list.profiles.length === 0}
          onClick={() => void saveModels()}
        >
          {saving ? <LoaderCircle className="spin" size={14} /> : <Save size={14} />}保存配置
        </button>
      </header>
      <div className="subagent-settings-list">
        {list.profiles.map((profile) => {
          const selected = chosenSubagentModel(models, profile.name);
          const title = subagentTitle(profile);
          return (
            <div className="subagent-settings-row" key={`${profile.source}:${profile.name}`}>
              <div className="subagent-settings-info">
                <div>
                  <strong>{title}</strong>
                  {isCustomSubagent(profile) ? (
                    <>
                      <span>{profile.source === "project" ? "本项目" : "所有项目"}</span>
                      <button type="button" disabled={saving} aria-label={`编辑 ${profile.name}`} title="编辑" onClick={() => setForm({ profile })}><Pencil size={13} /></button>
                      <button type="button" disabled={saving} aria-label={`删除 ${profile.name}`} title="删除" onClick={() => setRemoving(profile)}><Trash2 size={13} /></button>
                    </>
                  ) : null}
                </div>
                <small>{subagentBlurb(profile)}</small>
                {isAntigravitySubagent(profile) ? <AntigravityStatusLine {...antigravity} /> : null}
              </div>
              <Select
                value={selected}
                options={isAntigravitySubagent(profile) ? antigravityModelOptions(antigravity.status, selected)
                  : subagentModelOptions({ fileModel: profile.fileModel, selected, models: availableModels })}
                onChange={(model) => setModels((current) => ({ ...current, [profile.name]: model }))}
                ariaLabel={`${title} 默认模型`}
                disabled={saving}
                searchable
              />
            </div>
          );
        })}
        <p>模型选择按名称在所有项目中生效。未指定模型且文件中也没有默认模型时，主 Agent 无法派发任务给它。</p>
        {!availableModels.length ? <p>请先在「模型与服务商」中配置可用模型。</p> : null}
      </div>

      {form ? (
        <SubagentProfileDialog
          profile={form.profile}
          availableTools={list.availableTools}
          existingNames={list.profiles.map((profile) => profile.name)}
          hasProject={Boolean(cwd)}
          models={availableModels}
          initialModel={form.profile ? chosenSubagentModel(models, form.profile.name) : ""}
          onSave={saveProfile}
          onClose={() => setForm(undefined)}
        />
      ) : null}
      <ConfirmDialog
        open={Boolean(removing)}
        title={`删除子 Agent「${removing?.name ?? ""}」？`}
        description={`会删掉它的文件（${removing?.filePath ?? ""}），给它选的模型也一起清掉。已经派出去、还在跑的不受影响。`}
        onClose={() => { if (!removeBusy) setRemoving(undefined); }}
        actions={[
          { label: "取消", onClick: () => setRemoving(undefined) },
          { label: removeBusy ? "删除中…" : "删除", variant: "danger", onClick: () => { if (!removeBusy) void removeProfile(); } },
        ]}
      />
    </section>
  );
}
