import { installMacApp } from "./install-mac-app.mjs";
import { configurationLibrary } from "../lib/configuration.mjs";
import fs from "node:fs/promises";
import { spawn } from "node:child_process";
import net from "node:net";
import path from "node:path";
import { appName, electronBuilderConfig, isBetaTarget } from "./context.mjs";
import { assertUpdateSourceUnchanged } from "./source-identity.mjs";
import {
  assertNoActiveScheduledRuns,
  scheduledTaskDatabasePath,
} from "./scheduled-task-guard.mjs";
import {
  createDesktopLaunchEnv,
  readJsonFile,
  run,
  runCapture,
  runChecked,
  wait,
} from "./system.mjs";

const DESKTOP_VERIFICATION_PORT_START = 9223;
const DESKTOP_VERIFICATION_PORT_ATTEMPTS = 50;

export async function getRunningAppLines(appPath) {
  const result = await runCapture("ps", ["-axo", "pid=,comm="]);

  if (!result.ok) {
    throw new Error(`ps failed with exit code ${result.code}`);
  }

  const executable = path.join(appPath, "Contents", "MacOS", appName);
  return result.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.replace(/^\d+\s+/, "") === executable);
}

function getProcessId(line) {
  const pid = Number.parseInt(line.split(/\s+/, 1)[0] ?? "", 10);
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

export async function waitForAppExit(appPath) {
  for (let attempt = 1; attempt <= 20; attempt += 1) {
    if ((await getRunningAppLines(appPath)).length === 0) {
      return;
    }

    await wait(1_000);
  }

  const remaining = await getRunningAppLines(appPath);
  if (remaining.length > 0) {
    console.warn(
      "[runweave-update] force stopping remaining Runweave processes",
    );
    const remainingProcessIds = remaining.map(getProcessId).filter(Boolean);
    if (remainingProcessIds.length > 0) {
      await run("kill", ["-TERM", ...remainingProcessIds.map(String)]);
    }
  }

  for (let attempt = 1; attempt <= 10; attempt += 1) {
    if ((await getRunningAppLines(appPath)).length === 0) {
      return;
    }

    await wait(1_000);
  }

  const survivors = await getRunningAppLines(appPath);
  if (survivors.length) throw new Error(`Desktop processes still running: ${survivors.join(", ")}`);
}

export async function waitForInstalledAppStart(appPath) {
  for (let attempt = 1; attempt <= 30; attempt += 1) {
    const runningLines = await getRunningAppLines(appPath);
    if (runningLines.length > 0) {
      return;
    }

    await wait(1_000);
  }

  throw new Error(`${appName} did not start from ${appPath}`);
}

async function waitForStableBackend(appPath, statusPath, launchedAt) {
  // The desktop publishes backend.available only after its own health check,
  // including authentication for installations that require it on loopback.
  const deadline = Date.now() + 10 * 60_000;
  do {
    const status = readJsonFile(statusPath);
    if (
      status?.app?.path === appPath &&
      Date.parse(status.app.startedAt) >= launchedAt &&
      !status.stoppedAt &&
      status.backend?.available === true
    ) {
      const running = await getRunningAppLines(appPath);
      if (running.some(line => getProcessId(line) === status.app.pid)) return;
    }
    await wait(1_000);
  } while (Date.now() < deadline);
  throw new Error(`Stable Backend did not become ready after relaunch. See ${statusPath}`);
}

async function isLoopbackPortAvailable(port) {
  return await new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(false));
    server.once("listening", () => server.close(() => resolve(true)));
    server.listen(port, "127.0.0.1");
  });
}

async function resolveDesktopVerificationPort() {
  for (
    let offset = 0;
    offset < DESKTOP_VERIFICATION_PORT_ATTEMPTS;
    offset += 1
  ) {
    const port = DESKTOP_VERIFICATION_PORT_START + offset;
    if (await isLoopbackPortAvailable(port)) {
      return port;
    }
  }
  throw new Error(
    `No desktop verification port is available from ${DESKTOP_VERIFICATION_PORT_START}`,
  );
}

export class AppBuildError extends Error {
  constructor(cause) {
    super(
      `Electron app build failed: ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    );
    this.name = "AppBuildError";
  }
}

export class DesktopVerificationError extends Error {
  constructor(details) {
    super(`Desktop verification did not become ready: ${JSON.stringify(details)}`);
    this.name = "DesktopVerificationError";
    this.details = details;
  }
}

export function describeDesktopVerificationState({
  appPath,
  cdpError,
  endpoint,
  expectedAppVersion,
  runningAppLines,
  status,
  statusPath,
  targets,
}) {
  const desktopTarget = Array.isArray(targets)
    ? targets.find(
        (target) =>
          target?.type === "page" &&
          (target.url?.startsWith("runweave://app") ||
            target.url?.startsWith("browser-viewer://app")),
      )
    : null;
  return {
    appPath,
    appRunning: runningAppLines.some((line) =>
      line.includes(`${appPath}/Contents/`),
    ),
    cdpError,
    endpoint,
    expectedAppVersion,
    pageUrl: desktopTarget?.url ?? null,
    statusAppPath: status?.app?.path ?? null,
    statusAppVersion: status?.app?.version ?? null,
    statusPath,
    statusPathExists: status !== null,
    statusPid: status?.app?.pid ?? null,
    statusWindowVisible: status?.window?.visible ?? null,
    targetCount: Array.isArray(targets) ? targets.length : null,
  };
}

export function resolveDesktopVerificationResult({
  appPath,
  endpoint,
  expectedAppVersion,
  status,
  statusPath,
  targets,
}) {
  if (
    status?.app?.path !== appPath ||
    status.app.version !== expectedAppVersion ||
    !Number.isInteger(status.app.pid) ||
    status.app.pid <= 0 ||
    status.cdp?.desktop?.endpoint !== endpoint ||
    status.cdp.desktop.pid !== status.app.pid ||
    status.backend?.available !== true ||
    status.window?.visible !== true
  ) {
    return null;
  }

  const page = Array.isArray(targets)
    ? targets.find(
        (target) =>
          target?.type === "page" &&
          (target.url?.startsWith("runweave://app") ||
            target.url?.startsWith("browser-viewer://app")),
      )
    : null;
  if (!page) {
    return null;
  }

  return {
    appServer: status.appServer,
    appPath: status.app.path,
    appVersion: status.app.version,
    backend: status.backend,
    endpoint,
    pageUrl: page.url,
    pid: status.app.pid,
    sourceRevision: status.sourceRevision,
    statusPath,
    window: status.window,
  };
}

async function waitForDesktopVerification({
  appPath,
  endpoint,
  expectedAppVersion,
  statusPath,
}) {
  let lastStatus = null;
  let lastTargets = null;
  let lastCdpError = null;
  for (let attempt = 1; attempt <= 60; attempt += 1) {
    lastStatus = readJsonFile(statusPath);
    if (lastStatus) {
      try {
        const response = await fetch(`${endpoint}/json/list`, { signal: AbortSignal.timeout(2000) });
        if (!response.ok) {
          lastCdpError = `HTTP ${response.status}`;
          lastTargets = null;
        } else {
          lastTargets = await response.json();
          lastCdpError = null;
        }
        const result = resolveDesktopVerificationResult({
          appPath,
          endpoint,
          expectedAppVersion,
          status: lastStatus,
          statusPath,
          targets: lastTargets,
        });
        if (result) {
          const port = new URL(endpoint).port;
          const listener = await runCapture("/usr/sbin/lsof", [
            "-nP", "-a", "-p", String(result.pid), `-iTCP:${port}`, "-sTCP:LISTEN", "-t",
          ]);
          if (listener.ok && listener.stdout.trim() === String(result.pid)) return result;
          lastCdpError = `Desktop PID ${result.pid} does not own the CDP listener on port ${port}`;
        }
      } catch (error) {
        lastCdpError =
          error instanceof Error ? error.message : String(error);
        lastTargets = null;
      }
    }
    await wait(500);
  }
  throw new DesktopVerificationError(
    describeDesktopVerificationState({
      appPath,
      cdpError: lastCdpError,
      endpoint,
      expectedAppVersion,
      runningAppLines: await getRunningAppLines(appPath),
      status: lastStatus,
      statusPath,
      targets: lastTargets,
    }),
  );
}

export async function quitApp(appPath) {
  if (process.platform !== "darwin") {
    return;
  }

  if (!(await getRunningAppLines(appPath)).length) return;
  await assertNoActiveScheduledRuns(scheduledTaskDatabasePath({ beta: isBetaTarget }));
  await run("osascript", ["-e", `tell application ${JSON.stringify(appPath)} to quit`]);
  await waitForAppExit(appPath);
}

export async function openApp(appPath, options = {}) {
  if (process.platform !== "darwin") {
    return;
  }

  await fs.access(appPath);
  const desktopVerification = options.desktopVerification ?? null;
  if (desktopVerification) {
    const port = await resolveDesktopVerificationPort();
    const endpoint = `http://127.0.0.1:${port}`;
    const statusPath = path.resolve(desktopVerification.statusPath);
    const executable = path.join(appPath, "Contents", "MacOS", appName);
    await fs.access(executable);
    await fs.mkdir(path.dirname(statusPath), { recursive: true });
    await fs.rm(statusPath, { force: true });
    // LaunchServices puts the renderer in the logged-in user's input-method session,
    // including when the updater itself runs in a background audit session.
    await runChecked("/usr/bin/open", [
      "-n", "-a", appPath,
      "--env", `RUNWEAVE_APP_SERVER_HOME=${desktopVerification.appServerHome}`,
      "--env", `RUNWEAVE_DESKTOP_CDP_PORT=${port}`,
      "--env", `RUNWEAVE_DESKTOP_STATUS_PATH=${statusPath}`,
      "--env", `RUNWEAVE_RUNTIME_HOME=${desktopVerification.runtimeHome}`,
    ], { env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin" } });
    return await waitForDesktopVerification({
      appPath,
      endpoint,
      expectedAppVersion: desktopVerification.expectedAppVersion,
      statusPath,
    });
  }
  const explicitAppServer =
    configurationLibrary.settingText("appServer.discovery") === "explicit";
  const externalBackend = process.env.RUNWEAVE_MANAGES_PACKAGED_BACKEND === "false";
  const launchEnv = createDesktopLaunchEnv();
  const launchedAt = Date.now();
  const statusPath = !isBetaTarget && !externalBackend
    ? path.resolve(launchEnv.RUNWEAVE_DESKTOP_STATUS_PATH ||
        path.join(configurationLibrary.configuration().context.configRoot, "desktop-update-status.json"))
    : null;
  if (statusPath) launchEnv.RUNWEAVE_DESKTOP_STATUS_PATH = statusPath;
  // A hosted terminal can retain a previous App Server's port and token.
  const discoverLocalOwner = !isBetaTarget && !explicitAppServer;
  if (discoverLocalOwner) {
    delete launchEnv.RUNWEAVE_APP_SERVER_URL;
    delete launchEnv.RUNWEAVE_APP_SERVER_TOKEN;
  }
  if (
    process.env.RUNWEAVE_DEV_SESSION_ID ||
    externalBackend ||
    explicitAppServer
  ) {
    const executable = path.join(appPath, "Contents", "MacOS", appName);
    await fs.access(executable);
    const child = spawn(executable, [], {
      cwd: appPath,
      detached: true,
      env: launchEnv,
      stdio: "ignore",
    });
    child.unref();
  } else {
    const args = ["-n", "-a", appPath];
    if (statusPath) args.push("--env", `RUNWEAVE_DESKTOP_STATUS_PATH=${statusPath}`);
    if (discoverLocalOwner) {
      args.push("--env", "RUNWEAVE_APP_SERVER_URL=", "--env", "RUNWEAVE_APP_SERVER_TOKEN=");
    }
    await runChecked("/usr/bin/open", args, {
      cwd: appPath,
      env: launchEnv,
    });
  }
  await waitForInstalledAppStart(appPath);
  if (statusPath) await waitForStableBackend(appPath, statusPath, launchedAt);
  return null;
}

export async function restartApp(appPath, options = {}) {
  if (process.platform !== "darwin") {
    return;
  }

  await quitApp(appPath);
  return await openApp(appPath, options);
}

export async function installBuiltApp({
  appBackupPath,
  appPath,
  releaseAppPath,
}) {
  if (process.platform !== "darwin") {
    return;
  }

  console.log(`[runweave-update] installing ${releaseAppPath} to ${appPath}`);
  await installMacApp({ releaseAppPath, appPath, appBackupPath, quit: () => quitApp(appPath) });
}

export async function runAppUpdate({
  appBackupPath,
  installedAppVersion,
  appPath,
  channel,
  codesignIdentity,
  gitHead,
  launchAfterInstall,
  desktopVerification,
  sourceRoot,
  sourceGuard,
}) {
  await sourceGuard.check("before Desktop build");
  const releaseAppPath = path.join(
    process.env.RUNWEAVE_ELECTRON_BUILD_ROOT ??
      path.join(sourceRoot, "electron"),
    "release",
    "mac-arm64",
    `${appName}.app`,
  );
  try {
    await runChecked(
      "node",
      [
        "./scripts/electron/dist-retry.mjs",
        "--config",
        electronBuilderConfig,
        "--mac",
        "--arm64",
        ...(channel === "beta" ? ["--dir"] : []),
      ],
      {
        cwd: sourceRoot,
        env: {
          ...process.env,
          RUNWEAVE_DESKTOP_CHANNEL: channel,
          RUNWEAVE_DESKTOP_SOURCE_REVISION: gitHead ?? "unknown",
          RUNWEAVE_ELECTRON_MINIMUM_VERSION: installedAppVersion ?? undefined,
          VITE_RUNWEAVE_CHANNEL: channel,
          VITE_RUNWEAVE_SOURCE_REVISION: gitHead ?? "unknown",
          ...(codesignIdentity
            ? { RUNWEAVE_CODESIGN_IDENTITY: codesignIdentity }
            : {}),
          RUNWEAVE_SKIP_ELECTRON_VERSION_BUMP: "true",
        },
      },
    );
  } catch (error) {
    throw new AppBuildError(error);
  }
  const buildRoot = process.env.RUNWEAVE_ELECTRON_BUILD_ROOT;
  const info = readJsonFile(
    path.join(
      buildRoot
        ? path.join(buildRoot, "electron")
        : path.join(sourceRoot, "electron"),
      "dist",
      "build-info.json",
    ),
  );
  await sourceGuard.check("before Desktop install", info);
  if (!info?.version) throw new Error("Desktop artifact version is missing");
  if (desktopVerification)
    desktopVerification.expectedAppVersion = info.version;
  const capability = readJsonFile(path.join(releaseAppPath, "Contents", "Resources", "configuration-compatibility.json"));
  if (!configurationLibrary.supportsConfiguration(capability, configurationLibrary.configuration().store.read().value)) throw new Error("CONFIG_RELEASE_INCOMPATIBLE");
  await installBuiltApp({ appBackupPath, appPath, releaseAppPath });
  if (launchAfterInstall) {
    return await openApp(appPath, { desktopVerification });
  }
  return null;
}

export async function writeUpdateState(statePath, state) {
  await fs.mkdir(path.dirname(statePath), { recursive: true });
  await assertUpdateSourceUnchanged(state.sourceRoot, state, "before writing update state");
  await fs.writeFile(statePath, `${JSON.stringify(state, null, 2)}\n`);
}

export { runRuntimeUpdate, runAppServerUpdate } from "./runtime-updates.mjs";
