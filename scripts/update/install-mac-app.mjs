import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { run, runChecked } from "./system.mjs";

const requireNative = createRequire(new URL("../../packages/config-node/package.json", import.meta.url));

export async function swapMacAppBundle(replacementAppPath, appPath) {
  await fs.access(replacementAppPath);
  if (!existsSync(appPath)) {
    await fs.rename(replacementAppPath, appPath);
    return { mode: "rename" };
  }
  const { swap } = requireNative("fs-native-extensions");
  await swap(replacementAppPath, appPath);
  return { mode: "swap" };
}

export async function installMacApp({
  releaseAppPath,
  appPath,
  appBackupPath,
  quit,
  requireFreshBackup = false,
}) {
  await fs.access(releaseAppPath);
  if (requireFreshBackup && appBackupPath && existsSync(appBackupPath)) {
    throw new Error(
      `Refusing to overwrite existing app backup path: ${appBackupPath}`,
    );
  }
  const { swap } = requireNative("fs-native-extensions");
  const stage = await fs.mkdtemp(path.join(path.dirname(appPath), `.${path.basename(appPath)}.updating-`));
  const stagedApp = path.join(stage, path.basename(appPath));
  let cleanup = true;
  try {
    // Keep serving the intact old bundle throughout the potentially long copy.
    await runChecked("ditto", [releaseAppPath, stagedApp]);
    await run("xattr", ["-dr", "com.apple.quarantine", stagedApp]);
    await quit();
    if (!existsSync(appPath)) {
      await fs.rename(stagedApp, appPath);
      return;
    }
    // A concurrent LaunchServices lookup must always see a complete helper tree.
    await swap(stagedApp, appPath);
    if (appBackupPath && !existsSync(appBackupPath)) {
      try {
        await fs.rename(stagedApp, appBackupPath);
      } catch (error) {
        cleanup = false;
        await swap(stagedApp, appPath);
        cleanup = true;
        throw error;
      }
    }
  } finally {
    if (cleanup) await fs.rm(stage, { force: true, recursive: true });
  }
}
