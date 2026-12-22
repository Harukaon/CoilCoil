import { useEffect, useMemo, useSyncExternalStore } from "react";
import type { SshFileTransfer } from "../../../../shared/ssh-files";
import { isTransferActive } from "./remoteFileFormat";

/**
 * Transfers outlive the panel that started them (switching sessions remounts
 * it), so their state lives here, fed by the main process's progress events.
 */
let transfers: SshFileTransfer[] = [];
let subscribed = false;
const listeners = new Set<() => void>();
const finishedListeners = new Set<(transfer: SshFileTransfer) => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

export function recordTransfer(next: SshFileTransfer): void {
  const index = transfers.findIndex((item) => item.id === next.id);
  const previous = index >= 0 ? transfers[index] : undefined;
  // The invoke reply and progress events race; the newer revision wins.
  if (previous && previous.revision >= next.revision) return;
  transfers = index >= 0 ? transfers.map((item, position) => position === index ? next : item) : [next, ...transfers];
  emit();
  if ((!previous || isTransferActive(previous)) && !isTransferActive(next)) for (const listener of finishedListeners) listener(next);
}

function ensureSubscribed(): void {
  if (subscribed) return;
  subscribed = true;
  window.coilcoil.onSshTransferUpdated(recordTransfer);
}

export function dismissTransfer(id: string): void {
  transfers = transfers.filter((item) => item.id !== id);
  emit();
}

export function clearFinishedTransfers(hostAlias: string): void {
  transfers = transfers.filter((item) => item.hostAlias !== hostAlias || isTransferActive(item));
  emit();
}

function subscribe(listener: () => void): () => void {
  ensureSubscribed();
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useRemoteTransfers(hostAlias: string): SshFileTransfer[] {
  const all = useSyncExternalStore(subscribe, () => transfers);
  return useMemo(() => all.filter((item) => item.hostAlias === hostAlias), [all, hostAlias]);
}

/** Called once per transfer when it stops (done, failed or cancelled). */
export function useTransferFinished(listener: (transfer: SshFileTransfer) => void): void {
  useEffect(() => {
    ensureSubscribed();
    finishedListeners.add(listener);
    return () => { finishedListeners.delete(listener); };
  }, [listener]);
}
