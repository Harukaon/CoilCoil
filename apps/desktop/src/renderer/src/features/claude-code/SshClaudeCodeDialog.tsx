import { useEffect, useRef, useState } from "react";
import { LoaderCircle } from "lucide-react";
import type { ClaudeCodeSshAvailability, ClaudeCodeSshTarget } from "../../../../shared/claude-code";
import { Modal } from "../../ui/dialog";
import { Field, TextField } from "../../ui/form";
import { Select } from "../../ui/Select";

const MANUAL_HOST = "\0manual";

export function SshClaudeCodeDialog({ open, workspacePath, onClose, onStart }: {
  open: boolean;
  workspacePath: string;
  onClose(): void;
  onStart(target: ClaudeCodeSshTarget): Promise<void>;
}): React.JSX.Element {
  const [hosts, setHosts] = useState<Array<{ alias: string }>>([]);
  const [hostsLoading, setHostsLoading] = useState(true);
  const [hostChoice, setHostChoice] = useState("");
  const [manualHost, setManualHost] = useState("");
  const [remoteCwd, setRemoteCwd] = useState("~");
  const [hostsError, setHostsError] = useState<string>();
  const [error, setError] = useState<string>();
  const [checking, setChecking] = useState(false);
  const [starting, setStarting] = useState(false);
  const [inspection, setInspection] = useState<{ key: string; result: ClaudeCodeSshAvailability }>();
  const revision = useRef(0);
  const alive = useRef(true);
  const inFlight = useRef<"inspect" | "start" | undefined>(undefined);
  const hostAlias = (hostChoice === MANUAL_HOST ? manualHost : hostChoice).trim();
  const target = { hostAlias, remoteCwd: remoteCwd.trim() || "~" };
  const key = JSON.stringify(target);
  const verified = inspection?.key === key && inspection.result.available;
  const busy = checking || starting;

  useEffect(() => {
    alive.current = open;
    inFlight.current = undefined;
    setChecking(false); setStarting(false); setInspection(undefined); setError(undefined);
    let cancelled = false;
    if (open) {
      setHostsLoading(true);
      setHostsError(undefined);
      void window.coilcoil.getClaudeCodeSshHosts().then(next => {
        if (cancelled) return;
        setHosts(next);
        setHostChoice(current => current || next[0]?.alias || MANUAL_HOST);
      }).catch((caught: unknown) => {
        if (cancelled) return;
        setHostsError(`读取 SSH 配置失败：${caught instanceof Error ? caught.message : String(caught)}`);
        setHostChoice(current => current || MANUAL_HOST);
      }).finally(() => { if (!cancelled) setHostsLoading(false); });
    }
    return () => { cancelled = true; alive.current = false; revision.current += 1; inFlight.current = undefined; };
  }, [open]);

  const close = () => {
    if (inFlight.current === "start") return;
    alive.current = false; revision.current += 1; inFlight.current = undefined;
    onClose();
  };
  const invalidate = () => { revision.current += 1; inFlight.current = undefined; setChecking(false); setInspection(undefined); setError(undefined); };
  const inspect = async () => {
    if (!alive.current || !hostAlias || inFlight.current) return;
    const current = ++revision.current;
    inFlight.current = "inspect";
    setChecking(true); setInspection(undefined); setError(undefined);
    try {
      const result = await window.coilcoil.inspectClaudeCodeSsh(target);
      if (!alive.current || current !== revision.current) return;
      setInspection({ key, result });
      if (!result.available) setError(result.reason ?? "远端 Claude Code 不可用。");
    } catch (caught) {
      if (alive.current && current === revision.current) setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      if (alive.current && current === revision.current) { inFlight.current = undefined; setChecking(false); }
    }
  };
  const start = async () => {
    if (!alive.current || !verified || inFlight.current) return;
    const current = ++revision.current;
    inFlight.current = "start";
    setStarting(true); setError(undefined);
    try { await onStart(target); if (alive.current && current === revision.current) { inFlight.current = undefined; close(); } }
    catch (caught) { if (alive.current && current === revision.current) setError(caught instanceof Error ? caught.message : String(caught)); }
    finally { if (alive.current && current === revision.current) { inFlight.current = undefined; setStarting(false); } }
  };

  return <Modal open={open} title="通过 SSH 启动 Claude Code" size="md" onClose={close}
    description="使用本机已有的 SSH 配置与密钥连接，在远端运行 Claude Code。"
    footer={<>
      <button className="coil-modal-button" type="button" disabled={starting} onClick={close}>取消</button>
      <button className="coil-modal-button" type="button" disabled={!hostAlias || busy} onClick={() => { void inspect(); }}>{checking ? "检测中…" : "检测连接与 Claude Code"}</button>
      <button className="coil-modal-button primary" type="button" disabled={!verified || busy} onClick={() => { void start(); }}>{starting ? "正在启动…" : "启动会话"}</button>
    </>}>
    <div className="claude-ssh-form">
      <Field>SSH 主机<Select ariaLabel="SSH 主机" searchable disabled={busy} value={hostChoice || undefined}
        placeholder={hostsLoading ? "正在读取 SSH 配置…" : "选择 SSH 主机"}
        options={[...hosts.map(host => ({ value: host.alias, label: host.alias })), { value: MANUAL_HOST, label: "手动输入主机或别名…" }]}
        onChange={value => { invalidate(); setHostChoice(value); }} /></Field>
      {hostChoice === MANUAL_HOST ? <Field>主机或 SSH 别名<TextField aria-label="主机或 SSH 别名" placeholder="orb 或 user@host" value={manualHost} disabled={busy}
        onChange={event => { invalidate(); setManualHost(event.target.value); }} /></Field> : null}
      <Field>远程工作目录<TextField aria-label="远程工作目录" placeholder="~/project" value={remoteCwd} disabled={busy}
        onChange={event => { invalidate(); setRemoteCwd(event.target.value); }} /></Field>
      <p className="claude-ssh-hint">会话显示在当前工作区：{workspacePath}</p>
      {hostsError ? <p className="claude-ssh-error" role="alert">{hostsError}</p> : null}
      {checking ? <p className="claude-ssh-result" role="status"><LoaderCircle className="spin" size={14} />正在检测 SSH 连接、目录和 Claude Code…</p> : null}
      {verified ? <p className="claude-ssh-result" role="status">检测通过 · {hostAlias} · Claude Code {inspection.result.version} · {inspection.result.remoteCwd}</p> : null}
      {error ? <p className="claude-ssh-error" role="alert">{error}</p> : null}
      <p className="claude-ssh-hint">首次连接请先在系统终端确认主机并配置密钥或 SSH Agent；这里不会保存密码。</p>
    </div>
  </Modal>;
}
