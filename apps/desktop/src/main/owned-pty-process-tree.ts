import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { collectOwnedProcesses, initialRootIdentity, parseProcessTable } from "@coilcoil/workflow/extensions/terminal/process-cleanup.js";
import type { ProcessIdentity, ProcessRecord, ProcessScan } from "@coilcoil/workflow/extensions/terminal/types.js";

const run = promisify(execFile);
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const live = (record: ProcessRecord | undefined): record is ProcessRecord => Boolean(record && !record.state.includes("Z"));
const identity = (record: ProcessRecord): ProcessIdentity => ({ pid: record.pid, birth: record.birth, pgid: record.pgid, tty: record.tty });
const same = (record: ProcessRecord, prior: ProcessIdentity): boolean => record.pid === prior.pid && record.birth === prior.birth
  && record.pgid === prior.pgid && record.tty === prior.tty;
const exists = (pid: number): boolean => {
  try { process.kill(pid, 0); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    if ((error as NodeJS.ErrnoException).code === "EPERM") return true;
    throw error;
  }
};

export interface OwnedProcessCleanupReport {
  verified: boolean;
  targetedPids: number[];
  killedPids: number[];
  residualPids: number[];
  unverifiedPids: number[];
  errors: string[];
}

export interface OwnedPtyProcessTree {
  ready: Promise<void>;
  markExited(): void;
  stop(options?: { graceMs?: number; killMs?: number }): Promise<OwnedProcessCleanupReport>;
  dispose(): void;
}

export interface OwnedPtyProcessTreeOptions {
  pid: number;
  startedAt: number;
  /** Windows console processes receive Ctrl-C before forced termination. */
  interrupt?: () => void;
  onError?: (error: unknown) => void;
}

// Only metadata for the current OS user is returned. In particular, a sudo/runas
// descendant must not authorize signaling a process owned by another account.
async function processTable(pids?: readonly number[]): Promise<Map<number, ProcessRecord>> {
  if (pids?.length === 0) return new Map();
  if (process.platform === "win32") {
    const powershell = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const filter = pids ? ` -Filter '${pids.map((pid) => `ProcessId=${pid}`).join(" OR ")}'` : "";
    const script = `$ErrorActionPreference='Stop';$sid=[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value;`
      + `$rows=@(Get-CimInstance Win32_Process${filter} | ForEach-Object {`
      + `try {$owner=Invoke-CimMethod -InputObject $_ -MethodName GetOwnerSid -ErrorAction Stop;`
      + `if($owner.Sid -eq $sid){[PSCustomObject]@{pid=$_.ProcessId;ppid=$_.ParentProcessId;pgid=$_.SessionId;birth=$_.CreationDate.ToUniversalTime().ToString('o');tty=$sid;state='R'}}}catch{}});`
      + `ConvertTo-Json -InputObject $rows -Compress`;
    const { stdout } = await run(powershell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script], {
      timeout: 5_000, maxBuffer: 2 * 1024 * 1024, encoding: "utf8", windowsHide: true,
    });
    const rows: unknown = JSON.parse(stdout.replace(/^\uFEFF/, ""));
    if (!Array.isArray(rows)) throw new Error("无法读取 Windows 进程身份。");
    const result = new Map<number, ProcessRecord>();
    for (const value of rows) {
      if (!value || typeof value !== "object") throw new Error("Windows 进程身份无效。");
      const record = value as ProcessRecord;
      if (![record.pid, record.ppid, record.pgid].every(Number.isInteger) || typeof record.tty !== "string"
        || !record.tty.startsWith("S-") || typeof record.birth !== "string" || !Number.isFinite(Date.parse(record.birth))) {
        throw new Error("Windows 进程身份无效。");
      }
      result.set(record.pid, record);
    }
    return result;
  }
  const selection = pids ? ["-p", pids.join(","), "-o"] : [process.platform === "darwin" ? "-axo" : "-eo"];
  let stdout: string;
  try {
    ({ stdout } = await run("/bin/ps", [...selection, "uid=,pid=,ppid=,pgid=,stat=,tty=,lstart="], {
      timeout: 2_000, maxBuffer: 10 * 1024 * 1024, encoding: "utf8", env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
    }));
  } catch (error) {
    const failure = error as { code?: number; stdout?: string; stderr?: string };
    if (pids && failure.code === 1 && !failure.stdout?.trim() && !failure.stderr?.trim()) return new Map();
    throw error;
  }
  const uid = process.getuid!();
  const ownRows: string[] = [];
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    const match = line.match(/^\s*(-?\d+)\s+(.+)$/);
    if (!match) throw new Error("无法读取进程所属用户。");
    if (Number(match[1]) === uid) ownRows.push(match[2]!);
  }
  return parseProcessTable(ownRows.join("\n"));
}

/** Track a PTY process generation, never a bare PID or a negative process group. */
export function createOwnedPtyProcessTree(options: OwnedPtyProcessTreeOptions): OwnedPtyProcessTree {
  if (!Number.isInteger(options.pid) || options.pid <= 1 || options.pid === process.pid) throw new Error("PTY 进程 ID 无效。");
  let rootIdentity: ProcessIdentity | undefined;
  const descendants = new Map<number, ProcessIdentity>();
  let exited = false;
  let rootGenerationEnded = false;
  let disposed = false;
  let scanning: Promise<ProcessScan> | undefined;
  let stopping: Promise<OwnedProcessCleanupReport> | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;

  const lostControllingTerminal = (record: ProcessRecord, prior: ProcessIdentity): boolean => process.platform !== "win32"
    && (exited || rootGenerationEnded) && rootIdentity !== undefined && prior.tty === rootIdentity.tty
    && (record.tty === "?" || record.tty === "??")
    && record.pid === prior.pid && record.birth === prior.birth && record.pgid === prior.pgid;

  const scan = (): Promise<ProcessScan> => {
    if (scanning) return scanning;
    scanning = (async () => {
      let table = await processTable();
      if (!rootIdentity && !exited) {
        const deadline = Date.now() + 250;
        while (true) {
          const root = table.get(options.pid);
          rootIdentity = process.platform === "win32"
            ? live(root) && Math.abs(Date.parse(root.birth) - options.startedAt) < 1_000 ? identity(root) : undefined
            : initialRootIdentity(root, options.pid, options.startedAt, exited);
          if (rootIdentity || exited || !live(root) || root.ppid !== process.pid || Date.now() >= deadline) break;
          await pause(10);
          table = await processTable();
        }
      }
      if (process.platform === "win32" && rootIdentity) {
        // Windows retains creation-time parent PIDs after the parent exits.
        // An older process cannot become a child of a newly recycled root PID.
        const rootBorn = Date.parse(rootIdentity.birth);
        table = new Map([...table].filter(([, record]) => record.tty === rootIdentity!.tty && Date.parse(record.birth) >= rootBorn));
        for (const [pid, record] of table) {
          const parent = table.get(record.ppid);
          if (parent && Date.parse(record.birth) < Date.parse(parent.birth)) table.set(pid, { ...record, ppid: 0 });
        }
      }
      if (rootIdentity) {
        const root = table.get(options.pid);
        // ps can observe the leader's exit before node-pty delivers onExit.
        if (root ? !live(root) || !same(root, rootIdentity) : !exists(options.pid)) rootGenerationEnded = true;
      }
      // A surviving child loses its controlling TTY when the session leader
      // exits. Preserve that already-proven generation only for this one-way
      // detach: PID, birth, process group and OS owner must still match. This
      // does not adopt an unknown process or permit a new terminal identity.
      for (const [pid, prior] of descendants) {
        const current = table.get(pid);
        if (current && lostControllingTerminal(current, prior)) descendants.set(pid, identity(current));
      }
      const result = collectOwnedProcesses(table, options.pid, rootIdentity, descendants, exited);
      // An absent row can mean an inaccessible/different account, not an exited
      // process. Never report that case as verified cleanup.
      if (!exited && !table.has(options.pid) && exists(options.pid)) result.unverifiedPids.push(options.pid);
      for (const [pid, prior] of descendants) {
        const current = table.get(pid);
        if (!current && exists(pid)) result.unverifiedPids.push(pid);
        else if (!live(current) || !same(current, prior)) descendants.delete(pid);
      }
      for (const record of result.owned) descendants.set(record.pid, identity(record));
      return result;
    })().finally(() => { scanning = undefined; });
    return scanning;
  };

  const dispose = (): void => {
    disposed = true;
    if (timer) clearInterval(timer);
    timer = undefined;
  };
  const ready = scan().then(() => undefined);
  // A caller can await ready; background identity failures are also observable
  // without an unhandled rejection before shutdown begins.
  void ready.catch((error) => options.onError?.(error));
  timer = setInterval(() => {
    if (!disposed && !stopping) void scan().catch((error) => options.onError?.(error));
  }, 1_000);
  timer.unref?.();

  const stop = async ({ graceMs = 1_000, killMs = 750 }: { graceMs?: number; killMs?: number } = {}): Promise<OwnedProcessCleanupReport> => {
    const targeted = new Set<number>(), killed = new Set<number>(), unverified = new Set<number>(), errors = new Set<string>();
    let latest: ProcessScan | undefined;
    const observe = async (): Promise<ProcessScan | undefined> => {
      try {
        const value = await scan();
        latest = value;
        for (const record of value.owned) targeted.add(record.pid);
        if (value.rootAlive) targeted.add(options.pid);
        for (const pid of value.unverifiedPids) unverified.add(pid);
        return value;
      } catch (error) { errors.add(error instanceof Error ? error.message : String(error)); return undefined; }
    };
    const signal = async (value: ProcessScan, kind: "SIGTERM" | "SIGKILL"): Promise<void> => {
      const candidates = [...value.owned, ...(value.rootAlive ? [value.table.get(options.pid)!] : [])];
      let fresh: Map<number, ProcessRecord>;
      try { fresh = await processTable(candidates.map((record) => record.pid)); }
      catch (error) { errors.add(error instanceof Error ? error.message : String(error)); return; }
      if (rootIdentity && candidates.some((record) => record.pid === options.pid)) {
        const root = fresh.get(options.pid);
        if (root ? !live(root) || !same(root, rootIdentity) : !exists(options.pid)) rootGenerationEnded = true;
      }
      for (const record of candidates) {
        const current = fresh.get(record.pid);
        if (!live(current)) continue;
        if (!same(current, record) && !(record.pid !== options.pid && lostControllingTerminal(current, record))) {
          unverified.add(record.pid); continue;
        }
        if (record.pid === options.pid && exited) continue;
        try {
          process.kill(record.pid, kind);
          if (kind === "SIGKILL") killed.add(record.pid);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") errors.add(`进程 ${record.pid} 关闭失败：${(error as Error).message}`);
        }
      }
    };
    try {
      await ready.catch(() => undefined);
      // Join startup tracking, then take a fresh stop-time snapshot before
      // signaling the root, so newly created/detached children remain owned.
      if (scanning) await scanning.catch(() => undefined);
      let value = await observe();
      if (process.platform === "win32" && value?.rootAlive && options.interrupt) {
        try { options.interrupt(); } catch (error) { errors.add((error as Error).message); }
      }
      const graceDeadline = Date.now() + Math.max(0, graceMs);
      while (value && (value.rootAlive || value.owned.length)) {
        if (process.platform !== "win32") await signal(value, "SIGTERM");
        if (Date.now() >= graceDeadline) break;
        await pause(Math.min(75, graceDeadline - Date.now()));
        value = await observe();
      }
      const killDeadline = Date.now() + Math.max(0, killMs);
      while (value && (value.rootAlive || value.owned.length)) {
        await signal(value, "SIGKILL");
        await pause(50);
        value = await observe();
        if (Date.now() >= killDeadline) break;
      }
      if (value) latest = value;
    } finally { dispose(); }
    const residual = latest ? [...latest.owned.map((record) => record.pid), ...(latest.rootAlive ? [options.pid] : [])] : [...targeted];
    return { verified: Boolean(latest) && !errors.size && !unverified.size,
      targetedPids: [...targeted], killedPids: [...killed], residualPids: residual,
      unverifiedPids: [...unverified], errors: [...errors] };
  };

  return {
    ready, markExited() { exited = true; }, dispose,
    stop(settings) {
      stopping ??= stop(settings).then((report) => {
        if (!report.verified || report.residualPids.length) stopping = undefined;
        return report;
      }, (error) => { stopping = undefined; throw error; });
      return stopping;
    },
  };
}
