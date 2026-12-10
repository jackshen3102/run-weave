import {
  assertPrivateDirectory,
  readNativeHostRuntimeStatusReport,
  readPrivateFile,
} from "@runweave/config-node";
import {
  expireRuntimeStatusReport,
  type RuntimeStatusState,
} from "@runweave/shared/runtime-status";
import type { LocalRemoteDesktopInfo } from "@runweave/shared/tunnels";
import { execFileSync } from "node:child_process";
import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { CliError } from "../errors.js";

export const REMOTE_DESK_BUNDLE_ID = "com.runweave.remote-host";
export const REMOTE_DESK_APP_PATH = "/Applications/RemoteDesk.app";
const TERMINATE_TIMEOUT_SECONDS = 10;
const STARTUP_RECEIPT_TIMEOUT_MS = 20_000;
const STARTUP_POLL_INTERVAL_MS = 100;
const NON_LAN_INTERFACE_PREFIX_RE = /^(utun|awdl|llw|anpi|ap|gif|stf)/;

export interface RunningRemoteDeskProcess {
  pid: number;
  appPath: string;
  managed: boolean;
}

export interface InstalledRemoteDeskApp {
  installed: boolean;
  appPath: string;
  resolvedPath: string | null;
  bundleId: string | null;
  version: string | null;
  executablePath: string | null;
  error: string | null;
}

export interface LocalHostFileData extends LocalRemoteDesktopInfo {
  schemaVersion: 1;
  pid: number;
  running: boolean;
}

export interface AvailableLanInterface {
  name: string;
  address: string;
}

export interface RemoteDeskPermissionsSummary {
  screenRecording: "healthy" | "unconfigured" | "unknown";
  control: "healthy" | "unconfigured" | "disabled" | "unknown";
}

export interface RemoteDeskRuntimeStatusSummary {
  sourcePid: number | null;
  observedAt: number;
  receivedAt: number;
  processState: RuntimeStatusState | null;
  listenerState: RuntimeStatusState | null;
  listenerSummary: string | null;
  screenPermissionState: RuntimeStatusState | null;
  controlPermissionState: RuntimeStatusState | null;
}

export interface StartupReceipt {
  schemaVersion?: number;
  requestID?: string;
  state?: string;
  pid?: number;
  appPath?: string;
  interface?: string;
  address?: string;
  port?: number;
  hostID?: string;
  screenPermission?: boolean;
  controlPermission?: boolean;
  message?: string;
  remoteSessionVerified?: boolean;
}

export function remoteDeskSupportDir(): string {
  return path.join(os.homedir(), "Library", "Application Support", "RemoteDesk");
}

export function remoteHostStateDir(): string {
  return path.join(os.homedir(), ".runweave", "remote-host");
}

export function assertNoUpdateLock(): void {
  const lockPath = path.join(remoteHostStateDir(), "update.lock");
  if (existsSync(lockPath)) {
    throw new CliError(
      `RemoteDesk update is in progress (${lockPath} exists). Wait for update to finish or inspect owner.json before retrying.`,
      1,
    );
  }
}

function invalidInstallation(
  error: string,
  partial: Partial<InstalledRemoteDeskApp> = {},
): InstalledRemoteDeskApp {
  return {
    installed: false,
    appPath: REMOTE_DESK_APP_PATH,
    resolvedPath: null,
    bundleId: null,
    version: null,
    executablePath: null,
    error,
    ...partial,
  };
}

export function inspectInstalledApp(): InstalledRemoteDeskApp {
  if (!existsSync(REMOTE_DESK_APP_PATH)) {
    return invalidInstallation(`RemoteDesk is not installed at ${REMOTE_DESK_APP_PATH}.`);
  }
  const stat = lstatSync(REMOTE_DESK_APP_PATH);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    return invalidInstallation(`Installed RemoteDesk at ${REMOTE_DESK_APP_PATH} must be a regular application bundle, not a symlink.`);
  }
  const resolvedPath = realpathSync(REMOTE_DESK_APP_PATH);
  const plistPath = path.join(resolvedPath, "Contents", "Info.plist");
  if (!existsSync(plistPath)) {
    return invalidInstallation(`Missing Info.plist in ${REMOTE_DESK_APP_PATH}.`, { resolvedPath });
  }
  let plist: Record<string, unknown>;
  try {
    const raw = execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", plistPath], {
      encoding: "utf8",
      timeout: 5_000,
    });
    plist = JSON.parse(raw) as Record<string, unknown>;
  } catch (error) {
    return invalidInstallation(
      `Cannot read Info.plist at ${plistPath}: ${error instanceof Error ? error.message : String(error)}`,
      { resolvedPath },
    );
  }
  const bundleId = typeof plist.CFBundleIdentifier === "string" ? plist.CFBundleIdentifier : null;
  const version = typeof plist.CFBundleShortVersionString === "string" ? plist.CFBundleShortVersionString : null;
  const executableName = typeof plist.CFBundleExecutable === "string" ? plist.CFBundleExecutable : null;
  if (bundleId !== REMOTE_DESK_BUNDLE_ID || !executableName) {
    return invalidInstallation(
      `Expected ${REMOTE_DESK_BUNDLE_ID} at ${REMOTE_DESK_APP_PATH}, found ${bundleId ?? "unknown"}.`,
      { resolvedPath, bundleId, version },
    );
  }
  const executablePath = path.join(resolvedPath, "Contents", "MacOS", executableName);
  try {
    accessSync(executablePath, constants.X_OK);
  } catch {
    return invalidInstallation(`RemoteDesk executable is missing or not executable: ${executablePath}.`, {
      resolvedPath,
      bundleId,
      version,
      executablePath,
    });
  }
  return { installed: true, appPath: REMOTE_DESK_APP_PATH, resolvedPath, bundleId, version, executablePath, error: null };
}

export function inspectRunningApplications(managedAppPath: string): RunningRemoteDeskProcess[] {
  const script = `
function run(argv) {
  ObjC.import("AppKit");
  const apps = $.NSRunningApplication.runningApplicationsWithBundleIdentifier(String(argv[0]));
  const out = [];
  for (let i = 0; i < apps.count; i++) {
    const app = apps.objectAtIndex(i);
    const url = app.bundleURL;
    const resolved = url ? ObjC.unwrap(url.URLByResolvingSymlinksInPath.URLByStandardizingPath.path) : "";
    out.push({ pid: Number(app.processIdentifier), appPath: resolved || "" });
  }
  return JSON.stringify(out);
}`;
  const stdout = execFileSync(
    "/usr/bin/osascript",
    ["-l", "JavaScript", "-e", script, REMOTE_DESK_BUNDLE_ID],
    { encoding: "utf8", timeout: 10_000 },
  ).trim();
  const parsed = JSON.parse(stdout || "[]") as Array<{ pid: number; appPath: string }>;
  return parsed.map((entry) => ({
    pid: entry.pid,
    appPath: entry.appPath,
    managed: entry.appPath === managedAppPath,
  }));
}

export function terminateApplicationGracefully(
  pid: number,
  expectedAppPath: string,
  timeoutSeconds = TERMINATE_TIMEOUT_SECONDS,
): void {
  const script = `
function run(argv) {
  ObjC.import("AppKit");
  ObjC.import("Foundation");
  const bundleId = String(argv[0]);
  const targetPid = Number(argv[1]);
  const expectedPath = String(argv[2]);
  const timeoutSec = Number(argv[3]) || 10;
  const apps = $.NSRunningApplication.runningApplicationsWithBundleIdentifier(bundleId);
  let target = null;
  for (let i = 0; i < apps.count; i++) {
    const app = apps.objectAtIndex(i);
    if (Number(app.processIdentifier) === targetPid) { target = app; break; }
  }
  if (!target) return JSON.stringify({ ok: true, alreadyGone: true });
  const url = target.bundleURL;
  const actualPath = url ? ObjC.unwrap(url.URLByResolvingSymlinksInPath.URLByStandardizingPath.path) : "";
  if (actualPath !== expectedPath) {
    return JSON.stringify({ ok: false, error: "RemoteDesk PID " + targetPid + " path mismatch: " + actualPath });
  }
  // In JXA, accessing zero-arg Objective-C BOOL method 'terminate' invokes -[NSRunningApplication terminate].
  if (!Boolean(target.terminate)) {
    return JSON.stringify({ ok: false, error: "RemoteDesk PID " + targetPid + " rejected graceful termination request." });
  }
  const deadline = Number($.NSProcessInfo.processInfo.systemUptime) + timeoutSec;
  while (!Boolean(target.terminated) && Number($.NSProcessInfo.processInfo.systemUptime) < deadline) {
    $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(0.05));
  }
  if (!Boolean(target.terminated)) {
    return JSON.stringify({ ok: false, error: "RemoteDesk PID " + targetPid + " did not quit gracefully within " + timeoutSec + "s; no force kill was attempted." });
  }
  return JSON.stringify({ ok: true, alreadyGone: false });
}`;
  const stdout = execFileSync(
    "/usr/bin/osascript",
    ["-l", "JavaScript", "-e", script, REMOTE_DESK_BUNDLE_ID, String(pid), expectedAppPath, String(timeoutSeconds)],
    { encoding: "utf8", timeout: (timeoutSeconds + 10) * 1000 },
  ).trim();
  const outcome = JSON.parse(stdout || "{}") as { ok?: boolean; error?: string };
  if (!outcome.ok) {
    throw new CliError(
      outcome.error ?? `RemoteDesk PID ${pid} did not quit gracefully; no force kill was attempted.`,
      1,
    );
  }
}

export function readSavedInterface(): string | null {
  try {
    const value = execFileSync(
      "/usr/bin/defaults",
      ["read", REMOTE_DESK_BUNDLE_ID, "lanInterface"],
      { encoding: "utf8", timeout: 5_000, stdio: ["ignore", "pipe", "ignore"] },
    ).trim();
    return value.length > 0 ? value : null;
  } catch {
    return null;
  }
}

export function listLocalIpv4Interfaces(): AvailableLanInterface[] {
  const seen = new Set<string>();
  const result: AvailableLanInterface[] = [];
  for (const [name, addresses] of Object.entries(os.networkInterfaces())) {
    if (!addresses) continue;
    for (const addr of addresses) {
      if (addr.family !== "IPv4" || addr.internal) continue;
      const key = `${name}:${addr.address}`;
      if (seen.has(key)) continue;
      seen.add(key);
      result.push({ name, address: addr.address });
    }
  }
  result.sort((a, b) => {
    const aLinkLocal = a.address.startsWith("169.254.") ? 1 : 0;
    const bLinkLocal = b.address.startsWith("169.254.") ? 1 : 0;
    return aLinkLocal !== bLinkLocal ? aLinkLocal - bLinkLocal : a.name.localeCompare(b.name);
  });
  return result;
}

export function listAvailableLanInterfaces(allLocal = listLocalIpv4Interfaces()): AvailableLanInterface[] {
  return allLocal.filter((entry) => !NON_LAN_INTERFACE_PREFIX_RE.test(entry.name));
}

export function readLocalHostMetadata(): { data: LocalHostFileData | null; error: string | null } {
  const dir = remoteDeskSupportDir();
  const file = path.join(dir, "local-host.json");
  if (!existsSync(file)) return { data: null, error: null };
  try {
    assertPrivateDirectory(dir);
    const raw = JSON.parse(readPrivateFile(file, 16 * 1024)) as Record<string, unknown>;
    if (
      raw.schemaVersion !== 1 ||
      typeof raw.running !== "boolean" ||
      typeof raw.pid !== "number" || !Number.isInteger(raw.pid) || raw.pid <= 0 ||
      typeof raw.localAddress !== "string" ||
      typeof raw.localPort !== "number" || !Number.isInteger(raw.localPort) || raw.localPort < 1 || raw.localPort > 65535 ||
      typeof raw.certificateFingerprint !== "string" || !/^[a-f0-9]{64}$/.test(raw.certificateFingerprint)
    ) {
      return { data: null, error: "Invalid local-host.json metadata." };
    }
    return {
      data: {
        schemaVersion: 1,
        pid: raw.pid,
        running: raw.running,
        localAddress: raw.localAddress,
        localPort: raw.localPort,
        certificateFingerprint: raw.certificateFingerprint,
      },
      error: null,
    };
  } catch (error) {
    return { data: null, error: error instanceof Error ? error.message : String(error) };
  }
}

function parseRuntimeSourcePid(instanceId: string): number | null {
  const match = instanceId.match(/^remote-desktop-host:(\d+):/);
  if (!match) return null;
  const pid = Number(match[1]);
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

export function readRuntimeStatusSummary(
  expectedPid: number | null,
  now = Date.now(),
): { summary: RemoteDeskRuntimeStatusSummary | null; permissions: RemoteDeskPermissionsSummary } {
  const defaultPermissions: RemoteDeskPermissionsSummary = { screenRecording: "unknown", control: "unknown" };
  try {
    const stored = readNativeHostRuntimeStatusReport();
    if (!stored) return { summary: null, permissions: defaultPermissions };
    const sourcePid = parseRuntimeSourcePid(stored.report.source.instanceId);
    if (expectedPid !== null && sourcePid !== null && sourcePid !== expectedPid) {
      return { summary: null, permissions: defaultPermissions };
    }
    const report = expireRuntimeStatusReport(stored.report, stored.receivedAt, now);
    const byId = new Map(report.items.map((item) => [item.id, item] as const));
    const processItem = byId.get("remote-desktop-host.process");
    const listenerItem = byId.get("remote-desktop-host.listener");
    const screenItem = byId.get("remote-desktop-host.screen-permission");
    const controlItem = byId.get("remote-desktop-host.control-permission");
    const screenRecording =
      screenItem?.state === "healthy" || screenItem?.state === "unconfigured" ? screenItem.state : "unknown";
    const control =
      controlItem?.state === "healthy" || controlItem?.state === "unconfigured" || controlItem?.state === "disabled"
        ? controlItem.state
        : "unknown";
    return {
      summary: {
        sourcePid,
        observedAt: report.observedAt,
        receivedAt: stored.receivedAt,
        processState: processItem?.state ?? null,
        listenerState: listenerItem?.state ?? null,
        listenerSummary: listenerItem?.summary ?? null,
        screenPermissionState: screenItem?.state ?? null,
        controlPermissionState: controlItem?.state ?? null,
      },
      permissions: { screenRecording, control },
    };
  } catch {
    return { summary: null, permissions: defaultPermissions };
  }
}

export function launchRemoteDeskHost(options: {
  managedAppPath: string;
  receiptPath: string;
  requestID: string;
  requestedInterface?: string;
}): void {
  const openArgs = [
    "-g",
    options.managedAppPath,
    "--args",
    "--start-service",
    "--startup-result",
    options.receiptPath,
    "--startup-request-id",
    options.requestID,
  ];
  if (options.requestedInterface) {
    openArgs.push("--interface", options.requestedInterface);
  }
  execFileSync("/usr/bin/open", openArgs, { encoding: "utf8", timeout: 15_000 });
}

export async function waitForStartupReceipt(options: {
  receiptPath: string;
  requestID: string;
  managedAppPath: string;
  timeoutMs?: number;
}): Promise<{ receipt: StartupReceipt; runningPid: number }> {
  const deadline = Date.now() + (options.timeoutMs ?? STARTUP_RECEIPT_TIMEOUT_MS);
  const launchStartedAt = Date.now();
  let observedRunning = false;

  while (Date.now() < deadline) {
    if (existsSync(options.receiptPath)) {
      try {
        const parsed = JSON.parse(readFileSync(options.receiptPath, "utf8")) as StartupReceipt;
        if (parsed.requestID === options.requestID) {
          const matched = inspectRunningApplications(options.managedAppPath).find(
            (entry) => entry.managed && entry.pid === parsed.pid,
          );
          if (typeof parsed.pid !== "number" || !Number.isInteger(parsed.pid) || parsed.appPath !== options.managedAppPath || !matched) {
            throw new CliError("RemoteDesk startup receipt does not match the running managed application.", 1);
          }
          return { receipt: parsed, runningPid: matched.pid };
        }
      } catch (error) {
        if (error instanceof CliError) throw error;
      }
    }
    const running = inspectRunningApplications(options.managedAppPath).filter((entry) => entry.managed);
    if (running.length > 0) {
      observedRunning = true;
    } else if (observedRunning || Date.now() - launchStartedAt > 4_000) {
      throw new CliError("RemoteDesk exited before returning a startup receipt; inspect RemoteDesk.app on this Mac.", 1);
    }
    await delay(STARTUP_POLL_INTERVAL_MS);
  }
  throw new CliError("Timed out waiting for RemoteDesk startup receipt; inspect RemoteDesk.app and network interface status.", 1);
}
