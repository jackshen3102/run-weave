import { spawn } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { configureMacOSBuild } from "../lib/macos-toolchain.mjs";
import { publishComponentArtifact } from "../release/component-artifact.mjs";

const ROOT = process.cwd();
const ELECTRON_DIR = path.join(ROOT, "electron");
const DEFAULT_WAIT_MS = 5_000;
const DEFAULT_MAX_ATTEMPTS = 3;

function resolveDefaultCacheRoot() {
  const homeDir = os.homedir();
  if (process.platform === "darwin") {
    return path.join(homeDir, "Library", "Caches");
  }
  if (process.platform === "win32") {
    return path.join(
      process.env.LOCALAPPDATA ?? path.join(homeDir, "AppData", "Local"),
      "Cache",
    );
  }
  return path.join(process.env.XDG_CACHE_HOME ?? path.join(homeDir, ".cache"));
}

export function isRetriableHdiutilResizeBusyError(output) {
  return (
    /hdiutil:\s*resize:\s*failed\./i.test(output) &&
    /(?:resource temporarily unavailable|资源暂时不可用)\s*\(35\)/i.test(output)
  );
}

export async function runWithRetries({
  run,
  shouldRetry,
  maxAttempts = DEFAULT_MAX_ATTEMPTS,
  waitMs = DEFAULT_WAIT_MS,
  wait = defaultWait,
  onRetry,
}) {
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const result = await run(attempt);
    if (result.ok) {
      return result;
    }

    const canRetry =
      attempt < maxAttempts && shouldRetry(result.combinedOutput ?? "");
    if (!canRetry) {
      return result;
    }

    await onRetry?.(attempt, result);
    await wait(waitMs);
  }

  throw new Error("retry loop exhausted unexpectedly");
}

function defaultWait(delay) {
  return new Promise((resolve) => {
    setTimeout(resolve, delay);
  });
}

function commandName(binary) {
  return process.platform === "win32" ? `${binary}.cmd` : binary;
}

async function runStreamingCommand(command, args, options = {}) {
  if (process.platform === "win32" && command === "pnpm.cmd") {
    if (!process.env.npm_execpath) throw new Error("Build through pnpm on Windows");
    args = [process.env.npm_execpath, ...args];
    command = process.execPath;
  }
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd ?? ROOT,
      env: options.env ?? process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";

    child.stdout.on("data", (chunk) => {
      const text = chunk.toString();
      stdout += text;
      process.stdout.write(chunk);
    });

    child.stderr.on("data", (chunk) => {
      const text = chunk.toString();
      stderr += text;
      process.stderr.write(chunk);
    });

    child.on("error", reject);
    child.on("close", (code, signal) => {
      const combinedOutput = `${stdout}\n${stderr}`.trim();
      resolve({
        ok: code === 0,
        code: code ?? 1,
        signal,
        stdout,
        stderr,
        combinedOutput,
      });
    });
  });
}

async function runCheckedCommand(command, args, options = {}) {
  const result = await runStreamingCommand(command, args, options);
  if (!result.ok) {
    process.exit(result.code ?? 1);
  }
}

function takeBuilderConfig(builderArgs) {
  const remaining = [];
  let config = "electron-builder.yml";
  for (let index = 0; index < builderArgs.length; index += 1) {
    const arg = builderArgs[index];
    if (arg === "--config") {
      config = builderArgs[index + 1] ?? config;
      index += 1;
    } else if (arg.startsWith("--config=")) {
      config = arg.slice("--config=".length);
    } else {
      remaining.push(arg);
    }
  }
  return { config, remaining };
}

async function prepareIsolatedBuild(buildRoot, baseBuilderConfig, env) {
  const linux = path.basename(baseBuilderConfig) === "electron-builder.linux.yml";
  const windows = path.basename(baseBuilderConfig) === "electron-builder.windows.yml";
  const frontendDist = path.join(buildRoot, "frontend", "dist");
  const electronAppDir = path.join(buildRoot, "electron");
  const electronDist = path.join(electronAppDir, "dist");
  const releaseDir = path.join(buildRoot, "release");
  await rm(buildRoot, { force: true, recursive: true });
  await mkdir(buildRoot, { recursive: true, mode: 0o700 });
  await runCheckedCommand(
    commandName("pnpm"),
    ["-C", "frontend", "exec", "vite", "build", "--outDir", frontendDist],
    { cwd: ROOT, env },
  );
  await runCheckedCommand(
    "node",
    ["scripts/prepare-better-sqlite3-runtime.mjs"],
    { cwd: ELECTRON_DIR, env },
  );
  const whistleRuntime = path.join(buildRoot, "whistle-runtime");
  await runCheckedCommand("node", ["scripts/prepare-whistle-runtime.mjs"], {
    cwd: ELECTRON_DIR,
    env: { ...env, RUNWEAVE_WHISTLE_RUNTIME_DIR: whistleRuntime },
  });
  await runCheckedCommand("node", ["scripts/bundle.mjs"], {
    cwd: ELECTRON_DIR,
    env: { ...env, RUNWEAVE_ELECTRON_BUNDLE_OUTDIR: electronDist },
  });
  const appPackage = JSON.parse(
    await readFile(path.join(ELECTRON_DIR, "package.json"), "utf8"),
  );
  appPackage.dependencies = {};
  delete appPackage.devDependencies;
  await writeFile(
    path.join(electronAppDir, "package.json"),
    `${JSON.stringify(appPackage, null, 2)}\n`,
    { mode: 0o600 },
  );
  const configPath = path.join(buildRoot, "electron-builder.json");
  const builderIdentity = isolatedBuilderIdentity(baseBuilderConfig);
  await writeFile(
    configPath,
    `${JSON.stringify(
      {
        ...builderIdentity,
        afterPack: path.join(ELECTRON_DIR, "scripts", "adhoc-sign-mac.js"),
        copyright: "Copyright © 2024 Runweave contributors",
        npmRebuild: false,
        directories: {
          app: electronAppDir,
          buildResources: path.join(ELECTRON_DIR, "resources"),
          output: releaseDir,
        },
        files: [
          {
            from: electronAppDir,
            to: ".",
            filter: [
              "package.json",
              "dist/**/*",
              "!dist/companion/**/*",
              "!dist/backend/**/*",
            ],
          },
          {
            from: path.join(ELECTRON_DIR, "resources"),
            to: "resources",
            filter: ["**/*", "!icons/raw/**/*"],
          },
        ],
        extraResources: [
          {
            from: path.join(electronDist, "configuration-compatibility.json"),
            to: "configuration-compatibility.json",
          },
          {
            from: path.join(
              buildRoot,
              "electron",
              "dist",
              "cli",
              "node_modules",
            ),
            to: "node_modules",
            filter: ["**/*"],
          },
          ...(!linux && !windows
            ? [{
                from: path.join(electronDist, "companion"),
                to: "companion",
                filter: ["**/*"],
              }]
            : []),
          {
            from: path.join(ELECTRON_DIR, "resources", "hooks"),
            to: "runweave-hook-runtime/hooks",
            filter: ["**/*"],
          },
          { from: frontendDist, to: "frontend/dist", filter: ["**/*"] },
          {
            from: path.join(ROOT, "backend", "node_modules", "node-pty"),
            to: "backend/node_modules/node-pty",
            filter: [
              "lib/**/*",
              `prebuilds/${windows ? "win32-x64" : linux ? "linux-x64" : "darwin-arm64"}/**/*`,
              "package.json",
              "LICENSE",
            ],
          },
          {
            from: path.join(electronDist, "backend"),
            to: "backend",
            filter: [
              "index.cjs",
              "resource-sampler",
              "runweave-link",
              "tmux-output-writer",
              "dev-resources/**/*",
              "ios-simulators/**/*",
              "activity-sqlite-worker.cjs",
              "evolution-sqlite-worker.cjs",
              "scheduled-tasks-sqlite-worker.cjs",
              "quality-workflow-sqlite-worker.cjs",
              "session-search-worker.cjs",
              "experience-embedding-worker.cjs",
              "ort-wasm/**/*",
              "activity-sqlite-runtime-manifest.json",
              "node_modules/**/*",
            ],
          },
          {
            from: whistleRuntime,
            to: "whistle-runtime",
            filter: ["node_modules/**/*", "package.json"],
          },
        ],
        ...(linux
          ? { linux: {
              executableName: "runweave",
              icon: path.join(ELECTRON_DIR, "resources", "icons", "icon-preview.png"),
              category: "Development",
              target: [{ target: "tar.gz", arch: ["x64"] }],
            } }
          : {}),
        ...(windows ? { win: {
          target: [{ target: "zip", arch: ["x64"] }],
          icon: path.join(ELECTRON_DIR, "resources", "icons", "icon-preview.png"),
        } } : {}),
        mac: {
          icon: path.join(ELECTRON_DIR, "resources", "icons", "icon.icns"),
          category: "public.app-category.developer-tools",
          identity: null,
          hardenedRuntime: false,
          target: [
            { target: "dmg", arch: ["arm64"] },
            { target: "zip", arch: ["arm64"] },
          ],
        },
      },
      null,
      2,
    )}\n`,
    { mode: 0o600 },
  );
  return { configPath, releaseDir, frontendDist };
}

function isolatedBuilderIdentity(baseBuilderConfig) {
  const configName = path.basename(baseBuilderConfig);
  if (configName === "electron-builder.beta.yml") {
    return {
      appId: "com.runweave.desktop.beta",
      productName: "Runweave Beta",
      artifactName: "Runweave-Beta-${version}-${arch}.${ext}",
    };
  }
  if (configName === "electron-builder.local-updates.yml") {
    return {
      appId: "com.runweave.desktop",
      productName: "Runweave",
      publish: [
        {
          provider: "generic",
          url: "http://127.0.0.1:5500/updates/mac/",
        },
      ],
    };
  }
  if (configName === "electron-builder.linux.yml") {
    return {
      appId: "com.runweave.desktop",
      productName: "Runweave",
      artifactName: "Runweave-${version}-linux-${arch}.${ext}",
    };
  }
  if (configName === "electron-builder.windows.yml") {
    return {
      appId: "com.runweave.desktop",
      productName: "Runweave",
      artifactName: "Runweave-${version}-windows-${arch}.${ext}",
    };
  }
  if (configName === "electron-builder.yml") {
    return {
      appId: "com.runweave.desktop",
      productName: "Runweave",
    };
  }
  throw new Error(
    `Unsupported isolated Electron builder config: ${configName}`,
  );
}

async function main() {
  configureMacOSBuild();
  const parsedBuilder = takeBuilderConfig(process.argv.slice(2));
  const builderArgs = parsedBuilder.remaining;
  if (process.env.RUNWEAVE_LOCAL_UPDATE_APP_NAME) {
    builderArgs.push(
      `--config.productName=${process.env.RUNWEAVE_LOCAL_UPDATE_APP_NAME}`,
    );
  }
  if (process.env.RUNWEAVE_ELECTRON_APP_ID) {
    builderArgs.push(`--config.appId=${process.env.RUNWEAVE_ELECTRON_APP_ID}`);
  }
  const defaultCacheRoot = resolveDefaultCacheRoot();
  const electronEnv = {
    ...process.env,
    CSC_IDENTITY_AUTO_DISCOVERY:
      process.env.CSC_IDENTITY_AUTO_DISCOVERY ?? "false",
    ELECTRON_CACHE:
      process.env.ELECTRON_CACHE ?? path.join(defaultCacheRoot, "electron"),
    ELECTRON_BUILDER_CACHE:
      process.env.ELECTRON_BUILDER_CACHE ??
      path.join(defaultCacheRoot, "electron-builder"),
  };
  delete electronEnv.RUNWEAVE_ISOLATED_FRONTEND_DIST;
  const isolatedBuildRoot = process.env.RUNWEAVE_ELECTRON_BUILD_ROOT?.trim();
  let releaseDir = path.join(ELECTRON_DIR, "release");

  if (isolatedBuildRoot) {
    electronEnv.RUNWEAVE_ACTIVITY_SQLITE_ARTIFACT_ROOT = path.join(
      path.resolve(isolatedBuildRoot),
      "native-artifacts",
      "activity-sqlite",
    );
  }

  if (isolatedBuildRoot) {
    const isolated = await prepareIsolatedBuild(
      path.resolve(isolatedBuildRoot),
      parsedBuilder.config,
      electronEnv,
    );
    releaseDir = isolated.releaseDir;
    electronEnv.RUNWEAVE_ISOLATED_FRONTEND_DIST = isolated.frontendDist;
    builderArgs.unshift("--config", isolated.configPath);
  } else {
    await runCheckedCommand(commandName("pnpm"), ["build"]);
    builderArgs.unshift("--config", parsedBuilder.config);
  }
  const electronDist = isolatedBuildRoot
    ? path.join(path.resolve(isolatedBuildRoot), "electron", "dist")
    : path.join(ELECTRON_DIR, "dist");
  const frontendDist = isolatedBuildRoot
    ? path.join(path.resolve(isolatedBuildRoot), "frontend", "dist")
    : path.join(ROOT, "frontend", "dist");
  const packageInfo = JSON.parse(
    await readFile(path.join(ELECTRON_DIR, "package.json"), "utf8"),
  );
  const electronVersion = packageInfo.devDependencies.electron;
  delete packageInfo.version;
  delete packageInfo.scripts;
  delete packageInfo.devDependencies;
  const info = await publishComponentArtifact({
    component: `desktop-app-${process.env.RUNWEAVE_DESKTOP_CHANNEL === "beta" ? "beta" : "stable"}`,
    packageDirectory: ELECTRON_DIR,
    roots: [
      { name: "desktop", directory: electronDist, exclude: ["backend", "cli"] },
      { name: "backend", directory: path.join(electronDist, "backend") },
      { name: "cli", directory: path.join(electronDist, "cli") },
      {
        name: "node-pty",
        directory: path.join(ROOT, "backend/node_modules/node-pty/lib"),
      },
      {
        name: "node-pty-native",
        directory: path.join(
          ROOT,
          `backend/node_modules/node-pty/prebuilds/${process.platform}-${process.arch}`,
        ),
      },
      { name: "web", directory: frontendDist },
      {
        name: "resources",
        directory: path.join(ELECTRON_DIR, "resources"),
        exclude: ["icons/raw"],
      },
      {
        name: "whistle",
        directory: isolatedBuildRoot
          ? path.join(
              path.resolve(isolatedBuildRoot),
              "whistle-runtime/node_modules",
            )
          : path.join(ELECTRON_DIR, ".whistle-runtime/node_modules"),
        exclude: [
          ".modules.yaml",
          ".pnpm/lock.yaml",
          ".pnpm-workspace-state-v1.json",
        ],
      },
    ],
    descriptor: {
      packageInfo,
      electronVersion,
      nodePty: await readFile(
        path.join(ROOT, "backend/node_modules/node-pty/package.json"),
        "utf8",
      ),
      builder: await readFile(
        path.resolve(ELECTRON_DIR, parsedBuilder.config),
        "utf8",
      ),
      platform: process.platform,
      arch: process.arch,
    },
    minimumVersion: process.env.RUNWEAVE_ELECTRON_MINIMUM_VERSION,
    metadataFile: path.join(electronDist, "build-info.json"),
    entries: [path.join(electronDist, "main.cjs")],
  });
  builderArgs.push(
    `--config.extraMetadata.version=${info.version}`,
    `--config.extraMetadata.buildVersion=${info.version}`,
  );
  const distArgs = ["dist", ...builderArgs];

  const result = await runWithRetries({
    maxAttempts: DEFAULT_MAX_ATTEMPTS,
    waitMs: DEFAULT_WAIT_MS,
    shouldRetry: isRetriableHdiutilResizeBusyError,
    onRetry: async (attempt, runResult) => {
      process.stderr.write(
        `\nTransient DMG resize failure detected (attempt ${attempt}/${DEFAULT_MAX_ATTEMPTS}). Retrying electron packaging in ${DEFAULT_WAIT_MS / 1000}s.\n`,
      );
      if (runResult.code != null) {
        process.stderr.write(`Previous exit code: ${runResult.code}\n`);
      }
    },
    run: async () => {
      await rm(releaseDir, { force: true, recursive: true });
      return runStreamingCommand(commandName("pnpm"), distArgs, {
        cwd: ELECTRON_DIR,
        env: electronEnv,
      });
    },
  });

  if (!result.ok) {
    process.exit(result.code ?? 1);
  }
}

const currentFile = fileURLToPath(import.meta.url);

if (process.argv[1] && path.resolve(process.argv[1]) === currentFile) {
  await main();
}
