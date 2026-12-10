import { configurationLibrary } from "../lib/configuration.mjs";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { planCliUpdate, runCliUpdate } from "./cli.mjs";
import { runResearchMcpUpdate } from "./runtime-updates.mjs";
import { createUpdateSourceGuard } from "./source-identity.mjs";
import {
  parseRunweaveUpdateArgs,
  resolveDefaultRuntimeHome,
  resolveDefaultUpdateStatePath,
  resolveUpdatePlan,
  rotateAppBackups,
  validateResolvedUpdateOptions,
  validateUpdateTargetIsolation,
} from "./core.mjs";
import {
  appName,
  channel,
  electronBuilderConfig,
  isBetaTarget,
  isBetaTerminal,
} from "./context.mjs";
import {
  fingerprintFrontendBuildEnv,
  getGitChangedFilesSinceState,
  getPathIdentity,
  readInstalledMacAppVersion,
  readJsonFile,
  readPackageVersion,
  resolveCodesignIdentity,
} from "./system.mjs";
import {
  AppBuildError,
  getRunningAppLines,
  openApp,
  restartApp,
  runAppServerUpdate,
  runAppUpdate,
  runRuntimeUpdate,
  writeUpdateState,
} from "./operations.mjs";
import {
  DEFERRED_BUSY_EXIT_CODE,
  DesktopUpdateDeferredError,
  acquireDesktopUpdateLock,
  assertNoActiveScheduledRuns,
  configureScheduledRunGuard,
  scheduledTaskDatabasePath,
} from "./scheduled-task-guard.mjs";

async function main() {
  const args = parseRunweaveUpdateArgs(process.argv.slice(2));
  configureScheduledRunGuard({
    excludeRunId: args.excludeRunId,
    waitDrainSeconds: args.waitDrainSeconds,
  });
  const configuration = configurationLibrary.initializeConfiguration(
    configurationLibrary.resolveConfigurationContext({
      requireExplicit: !args.dryRun,
    }),
  );
  if ((configuration.context.kind === "dev") !== isBetaTarget)
    throw new Error("CONFIG_UPDATE_TARGET_MISMATCH");
  const sourceRoot = path.resolve(args.sourceRoot);
  const appPath = path.resolve(args.appPath ?? `/Applications/${appName}.app`);
  const ambientRuntimeHome = isBetaTerminal
    ? null
    : process.env.RUNWEAVE_RUNTIME_HOME;
  const ambientAppServerHome = isBetaTerminal
    ? null
    : process.env.RUNWEAVE_APP_SERVER_HOME;
  const ambientStatePath = isBetaTerminal
    ? null
    : process.env.RUNWEAVE_UPDATE_STATE_PATH;
  const runtimeHome = path.resolve(
    args.runtimeHome ?? ambientRuntimeHome ?? resolveDefaultRuntimeHome(),
  );
  const appServerHome = path.resolve(
    args.appServerHome ??
      ambientAppServerHome ??
      path.join(os.homedir(), ".runweave", "app-server"),
  );
  const statePath = path.resolve(
    args.statePath ?? ambientStatePath ?? resolveDefaultUpdateStatePath(),
  );
  const appBackupPath = args.appBackupPath
    ? path.resolve(args.appBackupPath)
    : isBetaTarget && process.env.RUNWEAVE_APP_BACKUP_PATH
      ? path.resolve(process.env.RUNWEAVE_APP_BACKUP_PATH)
      : null;
  validateUpdateTargetIsolation({
    appBackupPath,
    appName,
    appPath,
    appServerHome,
    channel,
    electronBuilderConfig,
    instanceId: process.env.RUNWEAVE_DESKTOP_INSTANCE_ID ?? "default",
    devSessionId:
      configuration.context.kind === "dev"
        ? configuration.context.instanceId
        : null,
    runtimeHome,
    statePath,
  });
  const state = readJsonFile(statePath);
  const sourceGuard = await createUpdateSourceGuard(sourceRoot);
  const { gitHead, gitDirty, worktreeSnapshot } = sourceGuard.identity;
  const sourceShellVersion = readPackageVersion(
    path.join(sourceRoot, "electron", "package.json"),
  );
  const installedAppVersion = await readInstalledMacAppVersion(appPath);
  const changedFiles = await getGitChangedFilesSinceState(sourceRoot, state);
  const plan = resolveUpdatePlan({
    appServerMode: args.appServerMode,
    changedFiles,
    forceMode: args.mode,
    hasPreviousAppServerState: Boolean(
      state?.appServerReleaseId ??
      state?.appServer?.releaseId ??
      state?.appServer?.action,
    ),
    hasPreviousState: Boolean(state?.gitHead),
    installedAppVersion,
    sourceShellVersion,
  });
  validateResolvedUpdateOptions({
    noRestart: args.noRestart,
    plan,
    verifyDesktop: args.verifyDesktop,
  });
  if (
    !args.dryRun &&
    process.platform === "darwin" &&
    (plan.mode === "app" || !args.noRestart) &&
    (await getRunningAppLines(appPath)).length > 0
  ) {
    await assertNoActiveScheduledRuns(
      scheduledTaskDatabasePath({ beta: isBetaTarget }),
      {
        excludeRunId: args.excludeRunId,
        waitDrainSeconds: args.waitDrainSeconds,
      },
    );
  }
  const cliPlan = await planCliUpdate({ sourceRoot, channel });
  await sourceGuard.check("after update planning");
  let codesignIdentity = await resolveCodesignIdentity(sourceRoot, {
    persistConfig: !args.dryRun,
  });
  const desktopVerification = args.verifyDesktop
    ? {
        appServerHome,
        expectedAppVersion:
          plan.mode === "app" ? null : installedAppVersion,
        runtimeHome,
        statusPath: path.join(
          path.dirname(statePath),
          "desktop-verification.json",
        ),
      }
    : null;

  console.log(`[runweave-update] channel: ${channel}`);
  console.log(`[runweave-update] source: ${sourceRoot}`);
  console.log(`[runweave-update] installed app: ${appPath}`);
  console.log(`[runweave-update] runtime home: ${runtimeHome}`);
  console.log(`[runweave-update] update state: ${statePath}`);
  console.log(
    `[runweave-update] installed version: ${installedAppVersion ?? "unknown"}`,
  );
  console.log(
    `[runweave-update] source shell version: ${sourceShellVersion ?? "unknown"}`,
  );
  console.log(`[runweave-update] selected mode: ${plan.mode}`);
  console.log(`[runweave-update] reason: ${plan.reason}`);
  console.log(`[runweave-update] app-server home: ${appServerHome}`);
  console.log(
    `[runweave-update] selected app-server action: ${plan.appServer.action}`,
  );
  console.log(`[runweave-update] app-server reason: ${plan.appServer.reason}`);
  console.log(`[runweave-update] selected cli action: ${cliPlan.action}`);
  console.log(`[runweave-update] cli reason: ${cliPlan.reason}`);
  console.log(
    `[runweave-update] cli command: ${cliPlan.commandPath ?? "not installed"}`,
  );
  if (cliPlan.prefix)
    console.log(`[runweave-update] cli npm prefix: ${cliPlan.prefix}`);
  if (cliPlan.shellCommand?.kind === "instance")
    console.log(
      `[runweave-update] shell rw: ${cliPlan.shellCommand.commandPath} (instance ${cliPlan.shellCommand.instanceId}; binding preserved automatically)`,
    );
  console.log(
    `[runweave-update] desktop verification: ${desktopVerification ? desktopVerification.statusPath : "disabled"}`,
  );
  if (plan.mode === "app") {
    console.log(
      `[runweave-update] codesign identity: ${codesignIdentity.identity ?? "ad-hoc"} (${codesignIdentity.source})`,
    );
  }
  if (plan.nativeFiles.length > 0) {
    console.log(
      `[runweave-update] native-sensitive changes: ${plan.nativeFiles.join(", ")}`,
    );
  }
  if (plan.appServer.changedFiles.length > 0) {
    console.log(
      `[runweave-update] app-server changes: ${plan.appServer.changedFiles.join(", ")}`,
    );
  }

  if (args.dryRun) {
    console.log("[runweave-update] dry run complete");
    return;
  }

  const updateLock = await acquireDesktopUpdateLock(
    path.join(path.dirname(statePath), "update.lock"),
  );
  try {

  let runtimeRelease = null;
  let appServerRelease = null;
  let desktopVerificationResult = null;
  const previousAppServerReleaseId =
    state?.appServerReleaseId ?? state?.appServer?.releaseId ?? null;
  // The Desktop passes its discovered App Server address to the packaged
  // Backend at launch. Restarting App Server afterwards can change its port,
  // leaving that Backend pinned to the old address until Desktop restarts.
  const deferDesktopRestartUntilAppServer =
    plan.appServer.action === "update" && !args.noRestart;
  if (plan.mode === "runtime") {
    runtimeRelease = await runRuntimeUpdate({
      channel,
      gitHead,
      installedAppVersion,
      runtimeHome,
      sourceRoot,
      sourceGuard,
    });
    if (!args.noRestart && !deferDesktopRestartUntilAppServer) {
      desktopVerificationResult = await restartApp(appPath, {
        desktopVerification,
      });
    }
  } else {
    if (!isBetaTarget && appBackupPath && existsSync(appBackupPath)) {
      throw new Error(
        `Refusing Stable app update: app backup path already exists (${appBackupPath})`,
      );
    }
    try {
      desktopVerificationResult = await runAppUpdate({
        appBackupPath,
        installedAppVersion,
        appPath,
        channel,
        codesignIdentity: codesignIdentity.identity,
        gitHead,
        launchAfterInstall: !deferDesktopRestartUntilAppServer,
        desktopVerification,
        sourceRoot,
        sourceGuard,
      });
    } catch (error) {
      if (!(error instanceof AppBuildError) || !codesignIdentity.identity) {
        throw error;
      }
      await sourceGuard.check("before retrying Desktop build");
      console.warn(
        `[runweave-update] Electron app build failed while using codesign identity ${codesignIdentity.identity}; refreshing identity once`,
      );
      codesignIdentity = await resolveCodesignIdentity(sourceRoot, {
        exclude: [codesignIdentity.identity],
      });
      if (!codesignIdentity.identity) {
        throw error;
      }
      desktopVerificationResult = await runAppUpdate({
        appBackupPath,
        installedAppVersion,
        appPath,
        channel,
        codesignIdentity: codesignIdentity.identity,
        gitHead,
        launchAfterInstall: !deferDesktopRestartUntilAppServer,
        desktopVerification,
        sourceRoot,
        sourceGuard,
      });
    }
    if (!isBetaTarget && appBackupPath) {
      await rotateAppBackups(appBackupPath, 2);
    }
  }
  await sourceGuard.check("after Desktop update");
  let appServerUpdateError = null;
  try {
    if (plan.appServer.action === "update") {
      appServerRelease = await runAppServerUpdate({
        appServerHome,
        controlCliPath: process.env.RUNWEAVE_CLI_BUNDLE_OUTFILE?.trim() || null,
        gitHead,
        sourceRoot,
        sourceGuard,
      });
    }
  } catch (error) {
    appServerUpdateError = error;
  }
  if (deferDesktopRestartUntilAppServer) {
    try {
      desktopVerificationResult =
        plan.mode === "runtime"
          ? await restartApp(appPath, { desktopVerification })
          : await openApp(appPath, { desktopVerification });
    } catch (error) {
      if (appServerUpdateError) {
        throw new AggregateError(
          [appServerUpdateError, error],
          `App Server update failed: ${appServerUpdateError.message}. Desktop restart failed: ${error.message}`,
        );
      }
      throw error;
    }
  }
  if (appServerUpdateError) throw appServerUpdateError;
  const researchMcp = plan.mode === "runtime"
    ? { action: "runtime-payload", releaseId: configurationLibrary.readResearchMcpInstallation()?.releaseId ?? null }
    : await runResearchMcpUpdate({ sourceRoot, sourceGuard });
  const cli = await runCliUpdate({ sourceRoot, plan: cliPlan, sourceGuard });
  console.log(`[runweave-update] cli verification: ${JSON.stringify(cli)}`);
  const nextInstalledVersion = await readInstalledMacAppVersion(appPath);
  await writeUpdateState(statePath, {
    devSessionId:
      configuration.context.kind === "dev"
        ? configuration.context.instanceId
        : null,
    channel,
    cli,
    researchMcp,
    appServer: {
      action: plan.appServer.action,
      changedFiles: plan.appServer.changedFiles,
      home: appServerHome,
      reason: plan.appServer.reason,
      releaseId: appServerRelease?.releaseId ?? previousAppServerReleaseId,
      status: appServerRelease?.status ?? null,
    },
    appServerAction: plan.appServer.action,
    appServerHome,
    appServerReason: plan.appServer.reason,
    appServerReleaseId:
      appServerRelease?.releaseId ?? previousAppServerReleaseId,
    appPath,
    appIdentity: await getPathIdentity(appPath),
    frontendBuildEnvFingerprint:
      plan.mode === "app"
        ? fingerprintFrontendBuildEnv({
            ...process.env,
            VITE_RUNWEAVE_CHANNEL: channel,
            VITE_RUNWEAVE_SOURCE_REVISION: gitHead ?? "unknown",
            VITE_RUNWEAVE_VERSION: nextInstalledVersion ?? installedAppVersion,
          })
        : (state?.frontendBuildEnvFingerprint ?? null),
    appVersion: nextInstalledVersion ?? installedAppVersion,
    gitDirty,
    gitHead,
    mode: plan.mode,
    nativeFiles: plan.nativeFiles,
    reason: plan.reason,
    codesignIdentity: plan.mode === "app" ? codesignIdentity.identity : null,
    codesignIdentitySource:
      plan.mode === "app" ? codesignIdentity.source : null,
    desktopVerification: desktopVerificationResult,
    runtimeHome,
    runtimeReleaseId: runtimeRelease?.releaseId ?? null,
    sourceRoot,
    updatedAt: new Date().toISOString(),
    worktreeSnapshot,
  });

  if (desktopVerificationResult) {
    console.log(
      `[runweave-update] desktop verification ready: ${JSON.stringify(desktopVerificationResult)}`,
    );
  }

    console.log("[runweave-update] done");
  } finally {
    await updateLock.release();
  }
}

await main().catch((error) => {
  if (
    error instanceof DesktopUpdateDeferredError ||
    error?.exitCode === DEFERRED_BUSY_EXIT_CODE
  ) {
    console.error(
      `[runweave-update] deferred (exit ${DEFERRED_BUSY_EXIT_CODE}): ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = DEFERRED_BUSY_EXIT_CODE;
    return;
  }
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
