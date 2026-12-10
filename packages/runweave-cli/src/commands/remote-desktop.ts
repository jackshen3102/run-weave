import { randomUUID } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  getBooleanOption,
  getStringOption,
  parseArgs,
  resolveOutputMode,
} from "../args.js";
import { CliError } from "../errors.js";
import { writeOutput } from "../output/format.js";
import {
  assertNoUpdateLock,
  inspectInstalledApp,
  inspectRunningApplications,
  launchRemoteDeskHost,
  listAvailableLanInterfaces,
  listLocalIpv4Interfaces,
  readLocalHostMetadata,
  readRuntimeStatusSummary,
  readSavedInterface,
  REMOTE_DESK_APP_PATH,
  remoteHostStateDir,
  terminateApplicationGracefully,
  waitForStartupReceipt,
  type AvailableLanInterface,
  type RemoteDeskPermissionsSummary,
  type RemoteDeskRuntimeStatusSummary,
  type RunningRemoteDeskProcess,
} from "../remote-desktop/macos-host.js";
import { acquireProcessLock } from "../runtime/process-lock.js";

const REMOTE_DESK_USAGE =
  "Usage: rw remote-desktop <status|start|stop> [--interface <name>] [--restart] [--json|--plain]";
const INTERFACE_NAME_RE = /^[a-zA-Z0-9._-]{1,64}$/;
const ALLOWED_STATUS_OPTIONS = new Set(["json", "plain", "instance", "config-dir"]);
const ALLOWED_START_OPTIONS = new Set(["json", "plain", "interface", "restart", "instance", "config-dir"]);
const ALLOWED_STOP_OPTIONS = new Set(["json", "plain", "instance", "config-dir"]);

interface RemoteDeskStatusPayload {
  schemaVersion: 1;
  state: "ready" | "stopped" | "starting" | "unhealthy" | "not_installed" | "conflict";
  installed: boolean;
  running: boolean;
  sharing: boolean;
  appPath: string;
  bundleId: string | null;
  version: string | null;
  pid: number | null;
  interface: string | null;
  savedInterface: string | null;
  availableInterfaces: AvailableLanInterface[];
  address: string | null;
  port: number | null;
  certificateFingerprint: string | null;
  permissions: RemoteDeskPermissionsSummary;
  runtimeStatus: RemoteDeskRuntimeStatusSummary | null;
  processes: RunningRemoteDeskProcess[];
  message: string;
  remoteSessionVerified: false;
}

interface RemoteDeskStartPayload {
  schemaVersion: 1;
  state: "ready";
  started: true;
  alreadyRunning: boolean;
  pid: number;
  appPath: string;
  interface: string;
  address: string;
  port: number;
  hostID: string | null;
  certificateFingerprint: string | null;
  screenPermission: boolean | null;
  controlPermission: boolean | null;
  previousPIDs: number[];
  message: string;
  remoteSessionVerified: false;
}

interface RemoteDeskStopPayload {
  schemaVersion: 1;
  state: "stopped";
  stopped: true;
  alreadyStopped: boolean;
  appPath: string;
  previousPIDs: number[];
  message: string;
}

function assertAllowedOptions(options: Record<string, string | boolean>, allowed: Set<string>): void {
  for (const key of Object.keys(options)) {
    if (!allowed.has(key)) throw new CliError(`Unknown option --${key}\n${REMOTE_DESK_USAGE}`, 2);
  }
}

function buildStatusPayload(): RemoteDeskStatusPayload {
  const installedApp = inspectInstalledApp();
  const managedPath = installedApp.resolvedPath ?? REMOTE_DESK_APP_PATH;
  const processes = inspectRunningApplications(managedPath);
  const allLocalInterfaces = listLocalIpv4Interfaces();
  const availableInterfaces = listAvailableLanInterfaces(allLocalInterfaces);
  const savedInterface = readSavedInterface();
  const localHost = readLocalHostMetadata();
  const unmanaged = processes.filter((entry) => !entry.managed);
  const managed = processes.filter((entry) => entry.managed);
  const activeProcess = processes.length === 1 && unmanaged.length === 0 ? managed[0] ?? null : null;
  const runtime = readRuntimeStatusSummary(activeProcess?.pid ?? null);
  const base = {
    schemaVersion: 1 as const,
    appPath: REMOTE_DESK_APP_PATH,
    bundleId: installedApp.bundleId,
    version: installedApp.version,
    savedInterface,
    availableInterfaces,
    certificateFingerprint: localHost.data?.certificateFingerprint ?? null,
    processes,
    remoteSessionVerified: false as const,
  };

  if (processes.length > 1 || unmanaged.length > 0) {
    const message = processes.length > 1
      ? `检测到多个 RemoteDesk 进程 (${processes.map((p) => `${p.pid}:${p.appPath}`).join(", ")})；请先清理冲突实例。`
      : `检测到非固定安装路径的 RemoteDesk 进程 (PID ${unmanaged[0]!.pid}, ${unmanaged[0]!.appPath})。`;
    return {
      ...base,
      state: "conflict",
      installed: installedApp.installed,
      running: managed.length > 0,
      sharing: false,
      pid: managed[0]?.pid ?? null,
      interface: null,
      address: null,
      port: null,
      permissions: runtime.permissions,
      runtimeStatus: runtime.summary,
      message,
    };
  }

  if (!installedApp.installed) {
    return {
      ...base,
      state: "not_installed",
      installed: false,
      running: false,
      sharing: false,
      pid: null,
      interface: null,
      address: null,
      port: null,
      certificateFingerprint: null,
      permissions: { screenRecording: "unknown", control: "unknown" },
      runtimeStatus: null,
      message: installedApp.error ?? `未在 ${REMOTE_DESK_APP_PATH} 找到 RemoteDesk。`,
    };
  }

  if (!activeProcess) {
    return {
      ...base,
      state: "stopped",
      installed: true,
      running: false,
      sharing: false,
      pid: null,
      interface: null,
      address: null,
      port: null,
      permissions: { screenRecording: "unknown", control: "unknown" },
      runtimeStatus: null,
      message: "RemoteDesk 未运行，共享未启用。",
    };
  }

  const matchedInterface =
    localHost.data && localHost.data.running && localHost.data.pid === activeProcess.pid
      ? allLocalInterfaces.find((entry) => entry.address === localHost.data!.localAddress) ?? null
      : null;
  const listenerHealthy = runtime.summary?.listenerState !== "unhealthy";
  const sharing = Boolean(matchedInterface) && listenerHealthy;

  let state: RemoteDeskStatusPayload["state"] = "stopped";
  let message = "RemoteDesk 进程运行中，但局域网共享未启动；可执行 rw remote-desktop start 开启共享。";
  if (sharing && localHost.data && matchedInterface) {
    state = "ready";
    message = `RemoteDesk 局域网共享运行中（${matchedInterface.name} ${localHost.data.localAddress}:${localHost.data.localPort}）。`;
  } else if (runtime.summary?.listenerState === "unhealthy") {
    state = "unhealthy";
    message = runtime.summary.listenerSummary ?? "RemoteDesk 监听异常，请检查网络接口与端口。";
  } else if (runtime.summary?.listenerState === "recovering") {
    state = "starting";
    message = runtime.summary.listenerSummary ?? "RemoteDesk 正在恢复局域网监听。";
  }

  return {
    ...base,
    state,
    installed: true,
    running: true,
    sharing,
    pid: activeProcess.pid,
    interface: matchedInterface?.name ?? null,
    address: sharing && localHost.data ? localHost.data.localAddress : null,
    port: sharing && localHost.data ? localHost.data.localPort : null,
    permissions: runtime.permissions,
    runtimeStatus: runtime.summary,
    message,
  };
}

function formatStatusPlain(status: RemoteDeskStatusPayload): string {
  const lines = [
    `RemoteDesk: ${status.state} (${status.sharing ? "共享中" : status.running ? "进程运行中但未共享" : "未运行"})`,
    `说明: ${status.message}`,
    `安装: ${status.installed ? `${status.appPath}${status.version ? ` (v${status.version})` : ""}` : "未安装"}`,
  ];
  if (status.pid !== null) lines.push(`进程 PID: ${status.pid}`);
  if (status.sharing && status.address && status.port) {
    lines.push(`监听: ${status.interface ?? "unknown"} · ${status.address}:${status.port}`);
  }
  if (status.savedInterface) lines.push(`默认网卡: ${status.savedInterface}`);
  if (status.availableInterfaces.length > 0) {
    lines.push(`可用网卡: ${status.availableInterfaces.map((item) => `${item.name}(${item.address})`).join(", ")}`);
  }
  lines.push(`权限: 屏幕录制=${status.permissions.screenRecording} · 辅助功能=${status.permissions.control}`);
  return lines.join("\n");
}

function formatStartPlain(payload: RemoteDeskStartPayload): string {
  return [
    payload.alreadyRunning ? "RemoteDesk 共享已在运行（未重启）" : "RemoteDesk 共享已启动",
    `进程: PID ${payload.pid} (${payload.appPath})`,
    `监听: ${payload.interface} · ${payload.address}:${payload.port}`,
    `权限: 屏幕录制=${payload.screenPermission === null ? "unknown" : payload.screenPermission ? "已允许" : "未允许"} · 辅助功能=${payload.controlPermission === null ? "unknown" : payload.controlPermission ? "已允许" : "未允许"}`,
    `说明: ${payload.message}`,
    "提示: 若已启用桌面端 RemoteDesk 中转，Runweave 桌面端会在约 15 秒内自动重连并验证证书；手机画面与控制仍需真机单独验证。",
  ].join("\n");
}

function formatStopPlain(payload: RemoteDeskStopPayload): string {
  const lines = [
    payload.alreadyStopped ? "RemoteDesk 当前未运行" : "RemoteDesk 共享已停止",
    `说明: ${payload.message}`,
  ];
  if (payload.previousPIDs.length > 0) lines.push(`已退出 PID: ${payload.previousPIDs.join(", ")}`);
  return lines.join("\n");
}

async function runStart(options: { requestedInterface?: string; restart: boolean }): Promise<RemoteDeskStartPayload> {
  if (options.requestedInterface && !INTERFACE_NAME_RE.test(options.requestedInterface)) {
    throw new CliError(`Invalid --interface value: ${options.requestedInterface}`, 2);
  }
  const lock = await acquireProcessLock(path.join(remoteHostStateDir(), "cli.lock"), 5_000);
  try {
    assertNoUpdateLock();
    const installedApp = inspectInstalledApp();
    if (!installedApp.installed || !installedApp.resolvedPath) {
      throw new CliError(installedApp.error ?? `RemoteDesk is not installed at ${REMOTE_DESK_APP_PATH}.`, 1);
    }
    const managedAppPath = installedApp.resolvedPath;
    const statusBefore = buildStatusPayload();
    if (statusBefore.state === "conflict") throw new CliError(statusBefore.message, 1);

    // Idempotent fast-path: keep active sharing session untouched unless --restart or interface change.
    if (
      !options.restart &&
      statusBefore.sharing &&
      statusBefore.pid !== null &&
      statusBefore.interface &&
      statusBefore.address &&
      statusBefore.port !== null &&
      (!options.requestedInterface || options.requestedInterface === statusBefore.interface)
    ) {
      return {
        schemaVersion: 1,
        state: "ready",
        started: true,
        alreadyRunning: true,
        pid: statusBefore.pid,
        appPath: managedAppPath,
        interface: statusBefore.interface,
        address: statusBefore.address,
        port: statusBefore.port,
        hostID: null,
        certificateFingerprint: statusBefore.certificateFingerprint,
        screenPermission: statusBefore.permissions.screenRecording === "unknown" ? null : statusBefore.permissions.screenRecording === "healthy",
        controlPermission: statusBefore.permissions.control === "unknown" ? null : statusBefore.permissions.control === "healthy",
        previousPIDs: [],
        message: "局域网服务就绪（已在运行，未重启）",
        remoteSessionVerified: false,
      };
    }

    const availableText = statusBefore.availableInterfaces.length > 0
      ? statusBefore.availableInterfaces.map((item) => `${item.name}(${item.address})`).join(", ")
      : "无可用 IPv4 网卡";
    const targetInterface = options.requestedInterface ?? statusBefore.savedInterface;
    if (!targetInterface) {
      throw new CliError(`首次启动 RemoteDesk 共享需要指定 --interface <网卡名>（当前可用：${availableText}）。`, 2);
    }
    if (
      statusBefore.sharing &&
      options.requestedInterface &&
      !statusBefore.availableInterfaces.some((item) => item.name === options.requestedInterface)
    ) {
      throw new CliError(`指定网卡 ${options.requestedInterface} 当前无可用局域网 IPv4 地址，已保留当前共享会话未中断（当前可用：${availableText}）。`, 1);
    }

    const previousPIDs: number[] = [];
    for (const proc of statusBefore.processes) {
      terminateApplicationGracefully(proc.pid, managedAppPath);
      previousPIDs.push(proc.pid);
    }
    const remaining = inspectRunningApplications(managedAppPath);
    if (remaining.length > 0) {
      throw new CliError(`RemoteDesk process still running after graceful quit (${remaining.map((p) => p.pid).join(", ")}); launch cancelled.`, 1);
    }

    const receiptDir = mkdtempSync(path.join(os.tmpdir(), "runweave-remote-desktop-"));
    chmodSync(receiptDir, 0o700);
    const requestID = randomUUID();
    const receiptPath = path.join(receiptDir, `startup-${requestID}.json`);
    try {
      launchRemoteDeskHost({ managedAppPath, receiptPath, requestID, requestedInterface: options.requestedInterface });
      const { receipt, runningPid } = await waitForStartupReceipt({ receiptPath, requestID, managedAppPath });
      if (receipt.state !== "ready") {
        throw new CliError(
          receipt.message ? `RemoteDesk 启动共享失败：${receipt.message}` : `RemoteDesk 启动共享失败（state=${receipt.state ?? "unknown"}）。`,
          1,
        );
      }
      const localHost = readLocalHostMetadata().data;
      return {
        schemaVersion: 1,
        state: "ready",
        started: true,
        alreadyRunning: false,
        pid: runningPid,
        appPath: managedAppPath,
        interface: receipt.interface || targetInterface,
        address: receipt.address || localHost?.localAddress || "",
        port: typeof receipt.port === "number" ? receipt.port : (localHost?.localPort ?? 48571),
        hostID: typeof receipt.hostID === "string" && receipt.hostID.length > 0 ? receipt.hostID : null,
        certificateFingerprint: localHost?.certificateFingerprint ?? null,
        screenPermission: typeof receipt.screenPermission === "boolean" ? receipt.screenPermission : null,
        controlPermission: typeof receipt.controlPermission === "boolean" ? receipt.controlPermission : null,
        previousPIDs,
        message: receipt.message || "局域网服务就绪",
        remoteSessionVerified: false,
      };
    } finally {
      rmSync(receiptDir, { recursive: true, force: true });
    }
  } finally {
    await lock.release();
  }
}

async function runStop(): Promise<RemoteDeskStopPayload> {
  const lock = await acquireProcessLock(path.join(remoteHostStateDir(), "cli.lock"), 5_000);
  try {
    assertNoUpdateLock();
    const installedApp = inspectInstalledApp();
    const managedAppPath = installedApp.resolvedPath ?? REMOTE_DESK_APP_PATH;
    const running = inspectRunningApplications(managedAppPath);
    if (running.length === 0) {
      return {
        schemaVersion: 1,
        state: "stopped",
        stopped: true,
        alreadyStopped: true,
        appPath: managedAppPath,
        previousPIDs: [],
        message: "RemoteDesk 当前未运行。",
      };
    }
    if (running.length > 1 || running.some((entry) => !entry.managed)) {
      throw new CliError(
        `Refusing to stop unmanaged or multiple RemoteDesk instances (${running.map((p) => `${p.pid}:${p.appPath}`).join(", ")}).`,
        1,
      );
    }
    const target = running[0]!;
    terminateApplicationGracefully(target.pid, managedAppPath);
    return {
      schemaVersion: 1,
      state: "stopped",
      stopped: true,
      alreadyStopped: false,
      appPath: managedAppPath,
      previousPIDs: [target.pid],
      message: "RemoteDesk 共享已停止。",
    };
  } finally {
    await lock.release();
  }
}

export async function runRemoteDesktopCommand(
  subcommand: string | undefined,
  args: string[],
  io: { stdout: Pick<NodeJS.WriteStream, "write">; env: NodeJS.ProcessEnv },
): Promise<void> {
  if (subcommand !== "status" && subcommand !== "start" && subcommand !== "stop") {
    throw new CliError(REMOTE_DESK_USAGE, 2);
  }
  if (process.platform !== "darwin") {
    throw new CliError("RemoteDesk CLI management is only supported on macOS.", 2);
  }
  const parsed = parseArgs(args, new Set(["json", "plain", "restart"]));
  if (parsed.positionals.length > 0) throw new CliError(REMOTE_DESK_USAGE, 2);
  const mode = resolveOutputMode(parsed.options);

  if (subcommand === "status") {
    assertAllowedOptions(parsed.options, ALLOWED_STATUS_OPTIONS);
    const payload = buildStatusPayload();
    writeOutput(io.stdout, mode, mode === "json" ? payload : formatStatusPlain(payload));
    return;
  }
  if (subcommand === "start") {
    assertAllowedOptions(parsed.options, ALLOWED_START_OPTIONS);
    const payload = await runStart({
      requestedInterface: getStringOption(parsed.options, "interface"),
      restart: getBooleanOption(parsed.options, "restart"),
    });
    writeOutput(io.stdout, mode, mode === "json" ? payload : formatStartPlain(payload));
    return;
  }
  assertAllowedOptions(parsed.options, ALLOWED_STOP_OPTIONS);
  const payload = await runStop();
  writeOutput(io.stdout, mode, mode === "json" ? payload : formatStopPlain(payload));
}
