import type { AntigravityStatus } from "@coilcoil/runtime-protocol";
import { useCallback, useEffect, useState } from "react";
import { toastError } from "../../ui/toast";
import { antigravityStatusText } from "./subagentProfiles";

const INSTALL_URL = "https://antigravity.google/docs/getting-started/?tab=cli";

interface AntigravityState {
  status?: AntigravityStatus;
  busy: boolean;
  refresh: () => void;
  login: () => void;
}

export function useAntigravityStatus(runtimeId: string | undefined): AntigravityState {
  const [status, setStatus] = useState<AntigravityStatus>();
  const [busy, setBusy] = useState(false);
  const ask = useCallback(async (type: "get_antigravity_status" | "login_antigravity"): Promise<void> => {
    setBusy(true);
    try {
      setStatus(await window.coilcoil.request<AntigravityStatus>({ type }, runtimeId));
    } catch (caught) {
      toastError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  }, [runtimeId]);
  useEffect(() => { void ask("get_antigravity_status"); }, [ask]);
  return { status, busy, refresh: () => void ask("get_antigravity_status"), login: () => void ask("login_antigravity") };
}

export function AntigravityStatusLine({ status, busy, refresh, login }: AntigravityState): React.JSX.Element {
  return (
    <small className="antigravity-status" role="status">
      {antigravityStatusText(status)}
      {status && !status.installed ? <a href={INSTALL_URL} target="_blank" rel="noreferrer">安装说明</a> : null}
      {status?.installed && !status.signedIn
        ? <button className="antigravity-status-action" type="button" disabled={busy} onClick={login}>{busy ? "等待登录" : "登录"}</button>
        : status ? <button className="antigravity-status-action" type="button" disabled={busy} onClick={refresh}>{busy ? "刷新中" : "刷新"}</button> : null}
    </small>
  );
}
