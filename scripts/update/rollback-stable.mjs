import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { withCliReleaseLock } from "../release/cli-artifact.mjs";
import { swapMacAppBundle } from "./install-mac-app.mjs";
import { getRunningAppLines, waitForAppExit } from "./operations.mjs";
import {
  createDesktopLaunchEnv,
  readJsonFile,
  run,
  runChecked,
  wait,
} from "./system.mjs";

const DEFAULT_HEALTH_URL = "http://127.0.0.1:5001/health";
const DEFAULT_HEALTH_TIMEOUT_MS = 30_000;
const DEFAULT_HEALTH_POLL_INTERVAL_MS = 1_000;

function serializeJsonPayload(value) {
  if (typeof value === "string") {
    return value.endsWith("\n") ? value : `${value}\n`;
  }
  return `${JSON.stringify(value, null, 2)}\n`;
}

async function atomicWriteText(filePath, content) {
  const resolved = path.resolve(filePath);
  await fs.mkdir(path.dirname(resolved), { recursive: true });
  const tempPath = `${resolved}.rollback-${process.pid}-${Date.now()}.tmp`;
  try {
    await fs.writeFile(tempPath, content, "utf8");
    await fs.rename(tempPath, resolved);
  } catch (error) {
    await fs.rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function quitDesktopUnchecked(appPath) {
  if (process.platform !== "darwin") return;
  if ((await getRunningAppLines(appPath)).length === 0) return;
  await run("osascript", [
    "-e",
    `tell application ${JSON.stringify(appPath)} to quit`,
  ]);
  await waitForAppExit(appPath);
}

async function launchDesktopApp(appPath) {
  if (process.platform !== "darwin") return;
  await fs.access(appPath);
  const launchEnv = createDesktopLaunchEnv();
  delete launchEnv.RUNWEAVE_APP_SERVER_URL;
  delete launchEnv.RUNWEAVE_APP_SERVER_TOKEN;
  await runChecked(
    "/usr/bin/open",
    [
      "-n",
      "-a",
      appPath,
      "--env",
      "RUNWEAVE_APP_SERVER_URL=",
      "--env",
      "RUNWEAVE_APP_SERVER_TOKEN=",
    ],
    { cwd: appPath, env: launchEnv },
  );
}

async function restartAppServer(anchor) {
  const cliBin =
    anchor.cliPrefix && existsSync(path.join(anchor.cliPrefix, "bin", "rw"))
      ? path.join(anchor.cliPrefix, "bin", "rw")
      : "rw";
  await runChecked(cliBin, [
    "app-server",
    "restart",
    "--home",
    anchor.appServerHome,
    "--instance",
    "stable",
    ...(anchor.configDir ? ["--config-dir", anchor.configDir] : []),
  ]);
}

async function verifyHealthEndpoint(
  healthUrl,
  expectedGitHead,
  timeoutMs,
  pollIntervalMs,
) {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  while (true) {
    try {
      const response = await fetch(healthUrl, {
        signal: AbortSignal.timeout(2_000),
      });
      if (response.ok) {
        const payload = await response.json();
        const statusOk = payload?.status === "ok";
        const revisionOk =
          !expectedGitHead || payload?.sourceRevision === expectedGitHead;
        if (statusOk && revisionOk) {
          return true;
        }
      }
    } catch {
      // Retry until deadline expires.
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return false;
    }
    await wait(Math.min(pollIntervalMs, remaining));
  }
}

async function discardSwappedBrokenBundle(backupPath) {
  const discardedPath = `${backupPath}.discarded-${Date.now()}`;
  try {
    await fs.rename(backupPath, discardedPath);
    await fs.rm(discardedPath, { recursive: true, force: true });
  } catch {
    await fs.rm(backupPath, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function rollbackStableRelease(anchor, options = {}) {
  if (!anchor || typeof anchor !== "object") {
    throw new Error("Rollback anchor object is required");
  }
  const dryRun = options.dryRun === true;
  const skipRestart = options.skipRestart === true;
  const skipHealth = options.skipHealth === true;
  const healthUrl = options.healthUrl ?? DEFAULT_HEALTH_URL;
  const healthTimeoutMs = options.healthTimeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS;
  const healthPollIntervalMs =
    options.healthPollIntervalMs ?? DEFAULT_HEALTH_POLL_INTERVAL_MS;

  const restoredComponents = [];
  let appQuitPerformed = false;

  // 1. Desktop Runtime: atomically restore or remove current.json
  if (anchor.desktopRuntimeCurrentPath) {
    if (
      anchor.desktopRuntimeCurrentJson !== null &&
      anchor.desktopRuntimeCurrentJson !== undefined
    ) {
      if (!dryRun) {
        await atomicWriteText(
          anchor.desktopRuntimeCurrentPath,
          serializeJsonPayload(anchor.desktopRuntimeCurrentJson),
        );
      }
      restoredComponents.push("desktop-runtime");
    } else if (
      anchor.desktopRuntimeCurrentJson === null &&
      existsSync(anchor.desktopRuntimeCurrentPath)
    ) {
      if (!dryRun) {
        await fs.rm(anchor.desktopRuntimeCurrentPath, { force: true });
      }
      restoredComponents.push("desktop-runtime");
    }
  }

  // 2. Desktop App: swap rollback backup back into desktopAppPath
  const shouldRestoreApp =
    (anchor.updateMode === "app" || anchor.updateMode === "auto") &&
    Boolean(anchor.desktopAppBackupPath) &&
    Boolean(anchor.desktopAppPath) &&
    existsSync(anchor.desktopAppBackupPath);
  if (shouldRestoreApp) {
    if (!dryRun) {
      if (options.quitAppFn) {
        await options.quitAppFn(anchor.desktopAppPath);
        appQuitPerformed = true;
      } else if (!skipRestart) {
        await quitDesktopUnchecked(anchor.desktopAppPath);
        appQuitPerformed = true;
      }
      const swapped = await swapMacAppBundle(
        anchor.desktopAppBackupPath,
        anchor.desktopAppPath,
      );
      if (swapped.mode === "swap") {
        await discardSwappedBrokenBundle(anchor.desktopAppBackupPath);
      }
    }
    restoredComponents.push("desktop-app");
  }

  // 3. App Server: atomically restore app-server runtime/current.json
  let appServerRestored = false;
  if (
    anchor.appServerCurrentPath &&
    anchor.appServerCurrentJson !== undefined
  ) {
    if (anchor.appServerCurrentJson !== null) {
      if (!dryRun) {
        await atomicWriteText(
          anchor.appServerCurrentPath,
          serializeJsonPayload(anchor.appServerCurrentJson),
        );
      }
      restoredComponents.push("app-server");
      appServerRestored = true;
    } else if (existsSync(anchor.appServerCurrentPath)) {
      if (!dryRun) {
        await fs.rm(anchor.appServerCurrentPath, { force: true });
      }
      restoredComponents.push("app-server");
    }
  }

  // 4. Global rw CLI: restore saved .tgz under cli release lock
  if (
    anchor.cliPrefix &&
    anchor.cliTarballPath &&
    existsSync(anchor.cliPrefix) &&
    existsSync(anchor.cliTarballPath)
  ) {
    if (!dryRun) {
      await withCliReleaseLock(anchor.cliPrefix, async () => {
        await runChecked("npm", [
          "install",
          "-g",
          "--prefix",
          anchor.cliPrefix,
          anchor.cliTarballPath,
        ]);
      });
    }
    restoredComponents.push("cli");
  }

  // 5. Update State: atomically restore state.json
  if (anchor.statePath) {
    if (
      anchor.previousStateJson !== null &&
      anchor.previousStateJson !== undefined
    ) {
      if (!dryRun) {
        await atomicWriteText(
          anchor.statePath,
          serializeJsonPayload(anchor.previousStateJson),
        );
      }
      restoredComponents.push("update-state");
    } else if (
      anchor.previousStateJson === null &&
      existsSync(anchor.statePath)
    ) {
      if (!dryRun) {
        await fs.rm(anchor.statePath, { force: true });
      }
      restoredComponents.push("update-state");
    }
  }

  // 6. Restart App Server (using restored CLI) & Desktop App, then verify /health
  if (!dryRun && !skipRestart) {
    if (appServerRestored && anchor.appServerHome) {
      if (options.cliRestartCommand) {
        await options.cliRestartCommand(anchor.appServerHome);
      } else {
        await restartAppServer(anchor);
      }
    }
    if (anchor.desktopAppPath && existsSync(anchor.desktopAppPath)) {
      if (!appQuitPerformed) {
        if (options.quitAppFn) {
          await options.quitAppFn(anchor.desktopAppPath);
        } else {
          await quitDesktopUnchecked(anchor.desktopAppPath);
        }
      }
      if (options.launchAppFn) {
        await options.launchAppFn(anchor.desktopAppPath);
      } else {
        await launchDesktopApp(anchor.desktopAppPath);
      }
    }
  }

  let healthVerified = false;
  if (!dryRun && !skipHealth) {
    if (options.verifyHealthFn) {
      healthVerified = Boolean(
        await options.verifyHealthFn(healthUrl, anchor.previousGitHead ?? null),
      );
    } else {
      healthVerified = await verifyHealthEndpoint(
        healthUrl,
        anchor.previousGitHead ?? null,
        healthTimeoutMs,
        healthPollIntervalMs,
      );
    }
  }

  return {
    rolledBack: !dryRun,
    dryRun,
    deploymentId: anchor.deploymentId ?? null,
    restoredComponents,
    healthVerified,
    previousGitHead: anchor.previousGitHead ?? null,
  };
}

function parseRollbackCliArgs(argv) {
  const parsed = {
    anchorPath: null,
    dryRun: false,
    skipRestart: false,
    skipHealth: false,
    healthUrl: DEFAULT_HEALTH_URL,
    healthTimeoutMs: DEFAULT_HEALTH_TIMEOUT_MS,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const readNext = (flag) => {
      const value = argv[i + 1];
      if (!value) throw new Error(`${flag} requires a value`);
      i += 1;
      return value;
    };
    if (arg === "--anchor") { parsed.anchorPath = readNext(arg); continue; }
    if (arg.startsWith("--anchor=")) { parsed.anchorPath = arg.slice(9); continue; }
    if (arg === "--dry-run") { parsed.dryRun = true; continue; }
    if (arg === "--skip-restart") { parsed.skipRestart = true; continue; }
    if (arg === "--skip-health") { parsed.skipHealth = true; continue; }
    if (arg === "--health-url") { parsed.healthUrl = readNext(arg); continue; }
    if (arg.startsWith("--health-url=")) { parsed.healthUrl = arg.slice(13); continue; }
    if (arg === "--health-timeout-ms") {
      parsed.healthTimeoutMs = Number.parseInt(readNext(arg), 10);
      continue;
    }
    if (arg.startsWith("--health-timeout-ms=")) {
      parsed.healthTimeoutMs = Number.parseInt(arg.slice(20), 10);
      continue;
    }
    throw new Error(`Unknown argument: ${arg}`);
  }
  if (!parsed.anchorPath) {
    throw new Error("--anchor <path> is required");
  }
  return parsed;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  try {
    const cli = parseRollbackCliArgs(process.argv.slice(2));
    const anchor = readJsonFile(path.resolve(cli.anchorPath));
    if (!anchor) {
      throw new Error(`Unable to read rollback anchor JSON: ${cli.anchorPath}`);
    }
    const summary = await rollbackStableRelease(anchor, {
      dryRun: cli.dryRun,
      skipRestart: cli.skipRestart,
      skipHealth: cli.skipHealth,
      healthUrl: cli.healthUrl,
      healthTimeoutMs: cli.healthTimeoutMs,
    });
    console.log(JSON.stringify(summary));
    if (!cli.dryRun && !cli.skipHealth && !summary.healthVerified) {
      process.exitCode = 1;
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
