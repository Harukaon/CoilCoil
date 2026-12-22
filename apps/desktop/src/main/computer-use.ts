import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HOST_BUNDLE_ID = "app.coilcoil.desktop";
/** 异常退出后最多连续重启这么多次；稳定运行一分钟后重新计数。 */
const MAX_RESTARTS = 3;
const STABLE_RUN_MS = 60_000;
const RESTART_DELAY_MS = 1_000;

/** 上报和更新检查默认都是开的，这里全部关掉；版本由 Spark Agent 固定。 */
export function computerUseDriverEnvironment(): Record<string, string> {
  return {
    CUA_DRIVER_EMBEDDED: "1",
    CUA_DRIVER_HOST_BUNDLE_ID: HOST_BUNDLE_ID,
    CUA_DRIVER_PERMISSION_MODE: "standard",
    CUA_DRIVER_RS_TELEMETRY_ENABLED: "0",
    CUA_TELEMETRY_ENABLED: "0",
    CUA_DRIVER_RS_UPDATE_CHECK: "0",
  };
}

interface ComputerUseOptions {
  driver: string;
  settingsFile: string;
  accessibilityGranted: () => boolean;
  log: (level: "info" | "warn" | "error", event: string, data?: Record<string, unknown>) => void;
}

/**
 * 「电脑操作」的开关和后台进程。
 *
 * macOS 把辅助功能、屏幕录制权限算在启动链最上面的应用头上，所以这个进程必须由主进程
 * 直接 spawn：这样用的就是 Spark Agent 自己的授权。用 `open` 启动会变成另一个应用。
 */
export class ComputerUseHost {
  private child?: ChildProcess;
  private directory?: string;
  private restarts = 0;
  private restartTimer?: ReturnType<typeof setTimeout>;
  private startedWithAccess = false;
  private disposed = false;
  readonly socket: string;

  constructor(private readonly options: ComputerUseOptions) {
    // Unix socket 路径最长约 104 字节，userData 路径太长，放系统临时目录（只有本人可读）。
    this.directory = mkdtempSync(join(tmpdir(), "spark-cu-"));
    this.socket = join(this.directory, "d.sock");
  }

  enabled(): boolean {
    try {
      return (JSON.parse(readFileSync(this.options.settingsFile, "utf8")) as { enabled?: unknown }).enabled === true;
    } catch {
      return false;
    }
  }

  /** 交给会话进程的连接信息；开关从设置文件实时读取。 */
  runtimeEnvironment(): Record<string, string> {
    return {
      COILCOIL_COMPUTER_USE: JSON.stringify({
        driver: this.options.driver,
        socket: this.socket,
        settingsFile: this.options.settingsFile,
        env: computerUseDriverEnvironment(),
      }),
    };
  }

  setEnabled(enabled: boolean): void {
    writeFileSync(this.options.settingsFile, `${JSON.stringify({ enabled })}\n`, { mode: 0o600 });
    this.restarts = 0;
    if (enabled) this.start();
    else this.stop();
    this.options.log("info", "computer_use_toggled", { enabled });
  }

  start(): void {
    if (this.disposed || this.child || !this.enabled()) return;
    if (!existsSync(this.options.driver)) {
      this.options.log("error", "computer_use_driver_missing", { driver: this.options.driver });
      return;
    }
    clearTimeout(this.restartTimer);
    rmSync(this.socket, { force: true });
    this.startedWithAccess = this.options.accessibilityGranted();
    const startedAt = Date.now();
    const child = spawn(this.options.driver, ["serve", "--embedded", "--socket", this.socket, "--grant", "existing-profile"], {
      // stdin 是存活信号：主进程崩溃时管道断开，后台进程自己退出，不会留下孤儿。
      env: { ...process.env, ...computerUseDriverEnvironment(), CUA_DRIVER_PARENT_LIVENESS_STDIN: "1" },
      stdio: ["pipe", "ignore", "pipe"],
    });
    this.child = child;
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-2_000); });
    child.stdin?.on("error", () => undefined);
    let ended = false;
    const finish = (reason: Record<string, unknown>): void => {
      if (ended) return;
      ended = true;
      if (this.child !== child) return;
      this.child = undefined;
      this.options.log("warn", "computer_use_exited", { ...reason, stderr });
      if (Date.now() - startedAt >= STABLE_RUN_MS) this.restarts = 0;
      if (this.disposed || !this.enabled() || this.restarts >= MAX_RESTARTS) return;
      this.restarts += 1;
      this.restartTimer = setTimeout(() => this.start(), RESTART_DELAY_MS);
      this.restartTimer.unref();
    };
    child.once("error", (error) => finish({ message: error.message }));
    child.once("exit", (code, signal) => finish({ code, signal }));
    this.options.log("info", "computer_use_started", { pid: child.pid });
  }

  /** 权限是启动时读的：运行途中才授权，要重启后台进程才生效。 */
  refreshAccess(): void {
    if (!this.child) this.start();
    else if (!this.startedWithAccess && this.options.accessibilityGranted()) {
      this.stop();
      this.start();
    }
  }

  running(): boolean {
    return this.child !== undefined;
  }

  stop(): void {
    clearTimeout(this.restartTimer);
    const child = this.child;
    this.child = undefined;
    child?.kill();
  }

  dispose(): void {
    this.disposed = true;
    this.stop();
    if (this.directory) rmSync(this.directory, { recursive: true, force: true });
    this.directory = undefined;
  }
}
