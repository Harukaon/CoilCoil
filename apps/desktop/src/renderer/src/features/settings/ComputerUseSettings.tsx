import { useCallback, useEffect, useState } from "react";
import type { ComputerUsePermission, ComputerUseState } from "../../../../shared/desktop-api";
import { toastError } from "../../ui/toast";
import { countFeature } from "../../featureUse";

const REFRESH_INTERVAL_MS = 2_000;

const PERMISSIONS: Array<{ id: ComputerUsePermission; name: string; purpose: string }> = [
  { id: "accessibility", name: "辅助功能", purpose: "用于识别界面内容、点击和输入。新版 macOS 中名为「设备控制和数据访问」。已开启但仍显示未授权时，请在列表中移除 Spark Agent 后重新添加。" },
  { id: "screen-recording", name: "屏幕录制", purpose: "用于查看软件窗口的画面。开启后可能需要重启 Spark Agent。" },
];

function errorText(caught: unknown): string {
  return caught instanceof Error ? caught.message : String(caught);
}

/** 「电脑操作」总开关和两项系统权限。权限在系统设置里改，所以这页定时刷新状态。 */
export function ComputerUseSettings(): React.JSX.Element {
  const [state, setState] = useState<ComputerUseState>();
  const [saving, setSaving] = useState(false);

  const load = useCallback(async (): Promise<void> => setState(await window.coilcoil.getComputerUse()), []);
  useEffect(() => {
    void load().catch((caught: unknown) => toastError(errorText(caught)));
    const timer = setInterval(() => { void load().catch(() => undefined); }, REFRESH_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [load]);

  const toggle = async (): Promise<void> => {
    if (!state) return;
    setSaving(true);
    try {
      setState(await window.coilcoil.setComputerUseEnabled(!state.enabled));
      countFeature("computer.toggle");
    } catch (caught) {
      toastError(errorText(caught));
    } finally {
      setSaving(false);
    }
  };

  const granted = (id: ComputerUsePermission): boolean =>
    (id === "accessibility" ? state?.accessibility : state?.screenRecording) === "granted";
  const ready = granted("accessibility") && granted("screen-recording");
  const status = !state ? "读取中"
    : !state.supported ? "当前版本不可用"
      : !state.enabled ? "已关闭"
        : !ready ? "待授权"
          : state.running ? "可用" : "未运行";

  return (
    <div className="remote-settings">
      <section className="remote-section">
        <div className="remote-switch-row">
          <div>
            <h3>允许 AI 操作电脑</h3>
            <p className="remote-lead">开启后，新对话中的 AI 可以查看并操作 Mac 软件，包括你已登录的 Chrome，执行前不会逐个询问。软件画面和文字会发送给当前使用的模型。子 Agent 不能使用。</p>
            <p className="remote-hint" role="status">状态：{status}</p>
          </div>
          <button
            className={`remote-switch ${state?.enabled ? "on" : ""}`}
            type="button"
            role="switch"
            aria-checked={state?.enabled ?? false}
            aria-label="允许 AI 操作电脑"
            disabled={!state?.supported || saving}
            onClick={() => void toggle()}
          ><span /></button>
        </div>
      </section>
      {PERMISSIONS.map((permission) => (
        <section className="remote-section" key={permission.id}>
          <div className="remote-switch-row">
            <div>
              <h3>{permission.name}</h3>
              <p className="remote-lead">{permission.purpose}</p>
            </div>
            {granted(permission.id)
              ? <span className="remote-hint">已授权</span>
              : (
                <button className="remote-action" type="button" onClick={() => {
                  void window.coilcoil.requestComputerUsePermission(permission.id).catch((caught: unknown) => toastError(errorText(caught)));
                }}>去授权</button>
              )}
          </div>
        </section>
      ))}
    </div>
  );
}
