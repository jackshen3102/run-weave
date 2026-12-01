#!/usr/bin/env node

import { createHash, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createReadStream } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const schemaVersion = 1;
const repository = "https://github.com/cli117/antigravity-hakimi.git";
const pinnedCommit = "4a4225211fb0f8d0072dc28c9c9584dd2de0837d";
const launchAgentLabel = "com.runweave.agy-guard";
const shellBlockStart = "### Runweave AGY upgrade guard";
const shellBlockEnd = "### end Runweave AGY upgrade guard";
const legacyShellBlockStart = "### AGY upgrade guard";
const legacyShellBlockEnd = "### end AGY upgrade guard";
const sourceScript = fileURLToPath(import.meta.url);

function paths() {
  const home = os.homedir();
  const root = path.join(home, ".runweave", "agy-guard");
  const state = path.join(root, "state");
  return {
    home,
    root,
    state,
    installedScript: path.join(root, "agy-guard.mjs"),
    installation: path.join(root, "installation.json"),
    vendor: path.join(root, "vendor", "antigravity-hakimi"),
    patchTool: path.join(
      root,
      "vendor",
      "antigravity-hakimi",
      "scripts",
      "cli-unlock.js",
    ),
    launcher: path.join(root, "bin", "agy"),
    lastGood: path.join(root, "last-good", "agy"),
    fallback: path.join(state, "fallback-runtime", "agy"),
    fingerprint: path.join(state, "patched.fingerprint"),
    patchedSha: path.join(state, "patched.sha256"),
    backupIdentity: path.join(state, "backup-identity.json"),
    lock: path.join(state, "repair.lock"),
    log: path.join(home, "Library", "Logs", "runweave-agy-guard.log"),
    launchAgent: path.join(
      home,
      "Library",
      "LaunchAgents",
      `${launchAgentLabel}.plist`,
    ),
    shell: path.join(home, ".zshrc"),
    shellBackup: path.join(root, "backups", "zshrc.before-guard"),
  };
}

function parseArgs(argv) {
  const separator = argv.indexOf("--");
  const commandArgs = separator === -1 ? argv : argv.slice(0, separator);
  const passthrough = separator === -1 ? [] : argv.slice(separator + 1);
  const command = commandArgs.shift() ?? "status";
  const options = { binary: null, json: false };
  for (let index = 0; index < commandArgs.length; index += 1) {
    const arg = commandArgs[index];
    if (arg === "--json") options.json = true;
    else if (arg === "--binary") options.binary = commandArgs[++index] ?? null;
    else if (arg.startsWith("--binary=")) options.binary = arg.slice(9);
    else throw new Error(`Unknown option: ${arg}`);
  }
  return { command, options, passthrough };
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    encoding: options.encoding ?? "utf8",
    env: options.env ?? process.env,
    maxBuffer: options.maxBuffer ?? 32 * 1024 * 1024,
    stdio: options.stdio ?? "pipe",
  });
  if (result.error) throw result.error;
  if (result.status !== 0 && !options.allowFailure) {
    throw new Error(
      `${command} ${args[0] ?? ""} failed: ${String(result.stderr || result.stdout).trim()}`,
    );
  }
  return result;
}

function writeAtomic(target, content, mode = 0o600) {
  mkdirSync(path.dirname(target), { recursive: true });
  const temporary = `${target}.${randomUUID()}.tmp`;
  writeFileSync(temporary, content, { mode });
  renameSync(temporary, target);
  chmodSync(target, mode);
}

function copyAtomic(source, target, mode = 0o755) {
  mkdirSync(path.dirname(target), { recursive: true });
  const temporary = `${target}.${randomUUID()}.tmp`;
  copyFileSync(source, temporary);
  chmodSync(temporary, mode);
  renameSync(temporary, target);
}

function readJson(target) {
  try {
    return JSON.parse(readFileSync(target, "utf8"));
  } catch {
    return null;
  }
}

function xml(value) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function shellQuote(value) {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

function commandPaths(command) {
  const result = run("/usr/bin/which", ["-a", command], {
    allowFailure: true,
  });
  return String(result.stdout)
    .split(/\r?\n/)
    .map((value) => value.trim())
    .filter(Boolean);
}

function isInside(candidate, parent) {
  const relative = path.relative(parent, candidate);
  return (
    relative === "" ||
    (!relative.startsWith("..") && !path.isAbsolute(relative))
  );
}

function resolveAgyBinary(explicit, guardPaths) {
  const candidates = [
    explicit,
    process.env.RUNWEAVE_AGY_BIN,
    process.env.AGY_CLI_BIN,
    path.join(guardPaths.home, ".local", "bin", "agy"),
    path.join(guardPaths.home, ".antigravity", "antigravity", "bin", "agy"),
    ...commandPaths("agy"),
  ].filter(Boolean);
  for (const candidate of [
    ...new Set(candidates.map((value) => path.resolve(value))),
  ]) {
    if (!existsSync(candidate) || isInside(candidate, guardPaths.root))
      continue;
    if (
      isInside(
        candidate,
        path.join(guardPaths.home, ".local", "share", "agy-guard"),
      )
    )
      continue;
    const real = realpathSync(candidate);
    if (real.includes("/Applications/Antigravity.app/")) continue;
    if (statSync(real).isFile()) return real;
  }
  throw new Error(
    "Cannot find the official agy binary; pass --binary <absolute path>",
  );
}

function gitHead(directory) {
  if (!existsSync(path.join(directory, ".git"))) return null;
  const result = run("git", ["-C", directory, "rev-parse", "HEAD"], {
    allowFailure: true,
  });
  return result.status === 0 ? String(result.stdout).trim() : null;
}

function installPinnedPatchSource(guardPaths) {
  if (gitHead(guardPaths.vendor) === pinnedCommit) return;
  const temporaryRoot = mkdtempSync(
    path.join(os.tmpdir(), "runweave-agy-guard-"),
  );
  const candidate = path.join(temporaryRoot, "antigravity-hakimi");
  try {
    run("git", ["clone", "--quiet", repository, candidate]);
    run("git", [
      "-C",
      candidate,
      "checkout",
      "--quiet",
      "--detach",
      pinnedCommit,
    ]);
    if (gitHead(candidate) !== pinnedCommit)
      throw new Error("Pinned patch checkout mismatch");
    mkdirSync(path.dirname(guardPaths.vendor), { recursive: true });
    rmSync(guardPaths.vendor, { recursive: true, force: true });
    renameSync(candidate, guardPaths.vendor);
  } finally {
    rmSync(temporaryRoot, { recursive: true, force: true });
  }
}

function readInstallation(guardPaths, required = true) {
  const value = readJson(guardPaths.installation);
  if (!value && required)
    throw new Error("AGY guard is not installed; run pnpm agy:guard install");
  if (value && value.schemaVersion !== schemaVersion)
    throw new Error("Unsupported AGY guard installation schema");
  return value;
}

function fingerprint(target) {
  const value = statSync(target);
  return `${value.dev}:${value.ino}:${value.mtimeMs}:${value.size}`;
}

function analyze(guardPaths, binary, action = "analyze") {
  const result = run(process.execPath, [
    guardPaths.patchTool,
    `--${action}`,
    "--binary",
    binary,
    "--json",
  ]);
  const parsed = JSON.parse(String(result.stdout));
  if (parsed.ok !== true)
    throw new Error(
      parsed.error || parsed.reason || "AGY patch analysis failed",
    );
  return parsed;
}

function verifyCodesign(binary) {
  if (process.platform !== "darwin") return;
  run("/usr/bin/codesign", ["--verify", "--strict", binary]);
}

function sha256(target) {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(target);
    stream.on("error", reject);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function acquireLock(guardPaths) {
  mkdirSync(guardPaths.state, { recursive: true });
  for (let attempt = 0; attempt < 150; attempt += 1) {
    try {
      mkdirSync(guardPaths.lock);
      return;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      const age = Date.now() - statSync(guardPaths.lock).mtimeMs;
      if (age > 5 * 60_000)
        rmSync(guardPaths.lock, { recursive: true, force: true });
      else await delay(200);
    }
  }
  throw new Error("Timed out waiting for AGY guard repair lock");
}

async function waitForStableBinary(binary) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const before = fingerprint(binary);
    await delay(1000);
    if (before === fingerprint(binary)) return;
  }
  throw new Error(
    "agy binary is still changing; retry after the updater finishes",
  );
}

function cachedFingerprint(guardPaths) {
  try {
    return readFileSync(guardPaths.fingerprint, "utf8").trim();
  } catch {
    return null;
  }
}

async function refreshLastGood(guardPaths, binary) {
  const sourceFingerprint = fingerprint(binary);
  const digest = await sha256(binary);
  const backup = guardPaths.lastGood;
  const identity = readJson(guardPaths.backupIdentity);
  const backupStat = statSync(backup, { throwIfNoEntry: false });
  const backupFingerprint = (stat) =>
    `${stat.dev}:${stat.ino}:${stat.size}:${stat.ctimeMs}`;
  const current = backupStat ? backupFingerprint(backupStat) : null;
  if (!current || identity?.fingerprint !== current || identity.sha256 !== digest) {
    // Existing installations have a backup but no identity yet.
    if (!current || (await sha256(backup)) !== digest) {
      const temporary = `${backup}.${randomUUID()}.tmp`;
      mkdirSync(path.dirname(backup), { recursive: true });
      try {
        copyFileSync(binary, temporary);
        if ((await sha256(temporary)) !== digest) {
          throw new Error("agy changed during backup; retry after the update finishes");
        }
        chmodSync(temporary, 0o755);
        renameSync(temporary, backup);
      } finally {
        rmSync(temporary, { force: true });
      }
    } else if ((backupStat.mode & 0o777) !== 0o755) {
      chmodSync(backup, 0o755);
    }
    writeAtomic(
      guardPaths.backupIdentity,
      JSON.stringify({ fingerprint: backupFingerprint(statSync(backup)), sha256: digest }),
    );
  }
  if (fingerprint(binary) !== sourceFingerprint) {
    throw new Error("agy changed during backup; retry after the update finishes");
  }
  if (
    !existsSync(guardPaths.patchedSha) ||
    readFileSync(guardPaths.patchedSha, "utf8").trim() !== digest
  ) {
    writeAtomic(guardPaths.patchedSha, `${digest}\n`);
  }
  if (cachedFingerprint(guardPaths) !== sourceFingerprint) {
    writeAtomic(guardPaths.fingerprint, `${sourceFingerprint}\n`);
  }
  return digest;
}

async function repair(guardPaths, { force = false } = {}) {
  const installation = readInstallation(guardPaths);
  await acquireLock(guardPaths);
  try {
    if (
      !force &&
      cachedFingerprint(guardPaths) === fingerprint(installation.binary)
    ) {
      return {
        changed: false,
        status: "patched",
        cached: true,
        binary: installation.binary,
      };
    }
    await waitForStableBinary(installation.binary);
    let result = analyze(guardPaths, installation.binary);
    const changed = result.status === "unpatched";
    if (result.status === "unpatched") {
      analyze(guardPaths, installation.binary, "apply");
      result = analyze(guardPaths, installation.binary);
    }
    if (result.status !== "patched") {
      throw new Error(
        `agy binary is not safely patchable: ${result.status}${result.reason ? ` (${result.reason})` : ""}`,
      );
    }
    verifyCodesign(installation.binary);
    const digest = await refreshLastGood(guardPaths, installation.binary);
    return {
      changed,
      status: result.status,
      cached: false,
      binary: installation.binary,
      version: run(installation.binary, ["--version"]).stdout.trim(),
      sha256: digest,
    };
  } finally {
    rmSync(guardPaths.lock, { recursive: true, force: true });
  }
}

function launchctl(args, allowFailure = false) {
  return run("/bin/launchctl", args, { allowFailure });
}

function launchAgentLoaded() {
  if (process.platform !== "darwin" || typeof process.getuid !== "function")
    return false;
  const result = launchctl(
    ["print", `gui/${process.getuid()}/${launchAgentLabel}`],
    true,
  );
  return result.status === 0;
}

function unloadLaunchAgent() {
  if (process.platform !== "darwin" || typeof process.getuid !== "function")
    return;
  launchctl(["bootout", `gui/${process.getuid()}/${launchAgentLabel}`], true);
}

function writeLaunchAgent(guardPaths, installation) {
  const content = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${launchAgentLabel}</string>
<key>ProgramArguments</key><array><string>${xml(installation.node)}</string><string>${xml(guardPaths.installedScript)}</string><string>repair</string><string>--json</string></array>
<key>RunAtLoad</key><true/><key>StartInterval</key><integer>300</integer>
<key>WatchPaths</key><array><string>${xml(installation.binary)}</string></array>
<key>ProcessType</key><string>Background</string>
<key>StandardOutPath</key><string>${xml(guardPaths.log)}</string>
<key>StandardErrorPath</key><string>${xml(guardPaths.log)}</string>
</dict></plist>
`;
  writeAtomic(guardPaths.launchAgent, content);
}

function writeLauncher(guardPaths, installation) {
  const content = `#!/bin/sh
exec ${shellQuote(installation.node)} ${shellQuote(guardPaths.installedScript)} exec -- "$@"
`;
  writeAtomic(guardPaths.launcher, content, 0o755);
}

function removeBlock(content, start, end) {
  const startIndex = content.indexOf(start);
  if (startIndex === -1) return content;
  const endIndex = content.indexOf(end, startIndex);
  if (endIndex === -1)
    throw new Error(`Incomplete managed shell block: ${start}`);
  const after = endIndex + end.length;
  return `${content.slice(0, startIndex)}${content.slice(after)}`.replace(
    /\n{3,}/g,
    "\n\n",
  );
}

function shellWithoutGuard(content) {
  return removeBlock(
    removeBlock(content, shellBlockStart, shellBlockEnd),
    legacyShellBlockStart,
    legacyShellBlockEnd,
  );
}

function writeShellPath(guardPaths) {
  const previous = existsSync(guardPaths.shell)
    ? readFileSync(guardPaths.shell, "utf8")
    : "";
  if (!existsSync(guardPaths.shellBackup))
    writeAtomic(guardPaths.shellBackup, previous);
  const clean = shellWithoutGuard(previous).trimEnd();
  writeAtomic(
    guardPaths.shell,
    `${clean}\n\n${shellBlockStart}\nexport PATH="${guardPaths.root}/bin:$PATH"\n${shellBlockEnd}\n`,
    statMode(guardPaths.shell, 0o600),
  );
}

function statMode(target, fallback) {
  try {
    return statSync(target).mode & 0o777;
  } catch {
    return fallback;
  }
}

function removeShellPath(guardPaths) {
  if (!existsSync(guardPaths.shell)) return;
  const previous = readFileSync(guardPaths.shell, "utf8");
  const clean = shellWithoutGuard(previous).trimEnd();
  writeAtomic(
    guardPaths.shell,
    `${clean}\n`,
    statMode(guardPaths.shell, 0o600),
  );
}

function installManagedFiles(guardPaths, installation) {
  copyAtomic(sourceScript, guardPaths.installedScript);
  writeAtomic(
    guardPaths.installation,
    `${JSON.stringify(installation, null, 2)}\n`,
  );
  writeLauncher(guardPaths, installation);
  writeLaunchAgent(guardPaths, installation);
  writeShellPath(guardPaths);
}

async function install(guardPaths, explicitBinary) {
  if (process.platform !== "darwin" || process.arch !== "arm64") {
    throw new Error("Managed AGY guard currently supports macOS arm64 only");
  }
  const binary = resolveAgyBinary(explicitBinary, guardPaths);
  installPinnedPatchSource(guardPaths);
  const installation = {
    schemaVersion,
    binary,
    node: process.execPath,
    pinnedCommit,
    repository,
    installedAt: new Date().toISOString(),
  };
  installManagedFiles(guardPaths, installation);
  const repairResult = await repair(guardPaths, { force: true });
  unloadLaunchAgent();
  launchctl(["bootstrap", `gui/${process.getuid()}`, guardPaths.launchAgent]);
  return {
    installed: true,
    installation,
    repair: repairResult,
    launchAgentLoaded: launchAgentLoaded(),
    launcher: guardPaths.launcher,
  };
}

function status(guardPaths) {
  const installation = readInstallation(guardPaths, false);
  if (!installation) return { installed: false };
  let analysis = null;
  let error = null;
  try {
    analysis = analyze(guardPaths, installation.binary);
  } catch (cause) {
    error = cause instanceof Error ? cause.message : String(cause);
  }
  return {
    installed: true,
    installation,
    analysis,
    error,
    launchAgentLoaded: launchAgentLoaded(),
    launcherExists: existsSync(guardPaths.launcher),
    lastGoodExists: existsSync(guardPaths.lastGood),
  };
}

function fallbackBinary(guardPaths) {
  if (!existsSync(guardPaths.lastGood)) return null;
  copyAtomic(guardPaths.lastGood, guardPaths.fallback);
  verifyCodesign(guardPaths.fallback);
  return guardPaths.fallback;
}

async function execute(guardPaths, args) {
  const installation = readInstallation(guardPaths);
  let binary = installation.binary;
  try {
    await repair(guardPaths);
  } catch (error) {
    if (args[0] !== "update") binary = fallbackBinary(guardPaths) ?? binary;
    process.stderr.write(
      `AGY guard repair failed; using ${binary === installation.binary ? "official" : "last-known-good"} binary: ${error.message}\n`,
    );
  }
  const result = run(binary, args, { stdio: "inherit", allowFailure: true });
  if (result.signal) process.kill(process.pid, result.signal);
  process.exitCode = result.status ?? 1;
}

function uninstall(guardPaths) {
  const installation = readInstallation(guardPaths, false);
  unloadLaunchAgent();
  rmSync(guardPaths.launchAgent, { force: true });
  removeShellPath(guardPaths);
  rmSync(guardPaths.root, { recursive: true, force: true });
  return {
    uninstalled: true,
    binaryPreserved: installation?.binary ?? null,
    note: "The currently patched agy binary and its upstream backup were preserved.",
  };
}

function usage() {
  return "Usage: pnpm agy:guard <install|status|repair|uninstall> [--binary <absolute path>] [--json]";
}

async function main() {
  const parsed = parseArgs(process.argv.slice(2));
  const guardPaths = paths();
  let result;
  if (parsed.command === "install")
    result = await install(guardPaths, parsed.options.binary);
  else if (parsed.command === "status") result = status(guardPaths);
  else if (parsed.command === "repair")
    result = await repair(guardPaths, { force: true });
  else if (parsed.command === "exec")
    return execute(guardPaths, parsed.passthrough);
  else if (parsed.command === "uninstall") result = uninstall(guardPaths);
  else throw new Error(usage());
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

void main().catch((error) => {
  process.stderr.write(
    `${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
});
