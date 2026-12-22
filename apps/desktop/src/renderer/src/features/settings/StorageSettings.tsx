import type { SessionStorageStatus } from "@coilcoil/runtime-protocol";
import { useCallback, useEffect, useState } from "react";
import { ConfirmDialog } from "../../ui/dialog";
import { toastError, toastSuccess } from "../../ui/toast";
import { formatStorageBytes } from "./storageFormat";
import { countFeature } from "../../featureUse";

const PROGRESS_INTERVAL_MS = 1_000;

function errorText(caught: unknown): string {
  return caught instanceof Error ? caught.message : String(caught);
}

/** 占用空间与清理。两项都不删除会话，也不影响网站登录。 */
export function StorageSettings(): React.JSX.Element {
  const [cacheBytes, setCacheBytes] = useState<number>();
  const [sessions, setSessions] = useState<SessionStorageStatus>();
  const [clearing, setClearing] = useState(false);
  const [confirming, setConfirming] = useState(false);

  const loadSessions = useCallback(async (): Promise<void> => {
    setSessions(await window.coilcoil.request<SessionStorageStatus>({ type: "get_session_storage" }));
  }, []);

  useEffect(() => {
    void window.coilcoil.getBrowserCacheBytes().then(setCacheBytes).catch((caught: unknown) => toastError(errorText(caught)));
    void loadSessions().catch((caught: unknown) => toastError(errorText(caught)));
  }, [loadSessions]);

  const running = sessions?.running === true;
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => { void loadSessions().catch(() => undefined); }, PROGRESS_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [loadSessions, running]);

  const clearCache = async (): Promise<void> => {
    setClearing(true);
    try {
      setCacheBytes(await window.coilcoil.clearBrowserCache());
      countFeature("storage.clear-cache");
      toastSuccess("浏览器缓存已清理。");
    } catch (caught) {
      toastError(errorText(caught));
    } finally {
      setClearing(false);
    }
  };

  const shrinkImages = async (): Promise<void> => {
    setConfirming(false);
    try {
      setSessions(await window.coilcoil.request<SessionStorageStatus>({ type: "start_session_image_cleanup" }));
      countFeature("storage.shrink-images");
    } catch (caught) {
      toastError(errorText(caught));
    }
  };

  const finished = sessions && !running && sessions.processedFiles > 0;
  return (
    <div className="remote-settings">
      <section className="remote-section">
        <div className="remote-switch-row">
          <div>
            <h3>浏览器缓存</h3>
            <p className="remote-lead">所有工作区合计 {cacheBytes === undefined ? "计算中" : formatStorageBytes(cacheBytes)}。清理后不会退出网站登录；超过 1 GB 时，下次启动会自动清理。</p>
          </div>
          <button className="remote-action" type="button" disabled={clearing || !cacheBytes} onClick={() => void clearCache()}>
            {clearing ? "清理中" : "清理缓存"}
          </button>
        </div>
      </section>
      <section className="remote-section">
        <div className="remote-switch-row">
          <div>
            <h3>会话记录</h3>
            <p className="remote-lead">共 {sessions ? formatStorageBytes(sessions.sessionBytes) : "计算中"}。可压缩 30 天前会话中的大图，文字和会话不会删除。</p>
            {running ? <p className="remote-hint" role="status">压缩中：{sessions.processedFiles} / {sessions.totalFiles} 个会话，已节省 {formatStorageBytes(sessions.savedBytes)}</p> : null}
            {finished ? <p className="remote-hint" role="status">已压缩 {sessions.images} 张图片，节省 {formatStorageBytes(sessions.savedBytes)}{sessions.failedFiles > 0 ? `；${sessions.failedFiles} 个会话处理失败，已保留原文件` : ""}。</p> : null}
          </div>
          <button className="remote-action" type="button" disabled={!sessions || running} onClick={() => setConfirming(true)}>
            {running ? "压缩中" : "压缩旧图片"}
          </button>
        </div>
      </section>
      <ConfirmDialog
        open={confirming}
        title="压缩旧会话中的图片？"
        description="30 天前会话中的大图会降低尺寸和清晰度，压缩后无法恢复原图。文字内容不变，正在打开的会话会跳过。"
        actions={[
          { label: "取消", onClick: () => setConfirming(false) },
          { label: "压缩", onClick: () => void shrinkImages() },
        ]}
        onClose={() => setConfirming(false)}
      />
    </div>
  );
}
