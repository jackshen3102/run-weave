import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { configurationLibrary } from "../../lib/configuration.mjs";
import {
  assertOutsideGitRepo,
  resolveEvolutionRepoRoot,
  resolveEvolutionStateRoot,
  safeJsonParse,
} from "../harvester/paths.mts";
import { defaultCommandRunner, runGit, type CommandRunner } from "../repair/git-ops.mts";
import type { RollbackAnchorSnapshot } from "../types.mts";

export const DEFAULT_HEALTH_URL = "http://127.0.0.1:5001/health";

export interface CaptureRollbackAnchorOptions {
  deploymentId: string;
  stateRoot?: string;
  repoRoot?: string;
  updateMode?: "runtime" | "app" | "auto";
  runtimeHome?: string;
  appPath?: string;
  appBackupPath?: string;
  appServerHome?: string;
  updateStatePath?: string;
  nowIso?: string;
}

function readTextIfExists(filePath: string): string | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    return fs.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

function findCliTarball(releasePath: string | null): string | null {
  if (!releasePath || !fs.existsSync(releasePath)) return null;
  try {
    const tgz = fs.readdirSync(releasePath).filter((f) => f.endsWith(".tgz")).sort().at(-1);
    return tgz ? path.join(releasePath, tgz) : null;
  } catch {
    return null;
  }
}

export function atomicWritePrivateFile(filePath: string, content: string, repoRoot?: string): void {
  const resolved = path.resolve(filePath);
  assertOutsideGitRepo(resolved, repoRoot ?? resolveEvolutionRepoRoot());
  const dir = path.dirname(resolved);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(dir, 0o700); } catch { /* best-effort */ }
  const tmp = path.join(dir, `.${path.basename(resolved)}.tmp-${process.pid}-${crypto.randomUUID()}`);
  const fd = fs.openSync(tmp, "wx", 0o600);
  try {
    fs.writeFileSync(fd, content, "utf8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try { fs.chmodSync(tmp, 0o600); } catch { /* best-effort */ }
  fs.renameSync(tmp, resolved);
}

export function resolveDefaultStablePaths(stateRoot: string, homeDir = os.homedir()) {
  return {
    runtimeHome: path.join(homeDir, "Library", "Application Support", "@runweave", "electron", "runtime"),
    appPath: "/Applications/Runweave.app",
    get appServerHome() {
      configurationLibrary.initializeConfiguration(
        configurationLibrary.resolveConfigurationContext({ args: ["--instance", "stable", "--config-dir", stateRoot] }),
      );
      return configurationLibrary.resolveAppServerHomeDir();
    },
    updateStatePath: path.join(homeDir, "Library", "Application Support", "RunweaveLocalUpdate", "state.json"),
  };
}

export function buildStableAppBackupPath(appPath: string, deploymentId: string): string {
  const resolved = path.resolve(appPath);
  return path.join(path.dirname(resolved), `.${path.basename(resolved)}.rollback-${deploymentId}`);
}

export function captureRollbackAnchor(
  options: CaptureRollbackAnchorOptions,
): { anchor: RollbackAnchorSnapshot; anchorPath: string } {
  const stateRoot = resolveEvolutionStateRoot(options.stateRoot);
  const repoRoot = options.repoRoot ?? resolveEvolutionRepoRoot();
  const defaults = resolveDefaultStablePaths(stateRoot);

  const runtimeHome = path.resolve(options.runtimeHome ?? defaults.runtimeHome);
  const desktopRuntimeCurrentPath = path.join(runtimeHome, "current.json");
  const desktopRuntimeCurrentJson = readTextIfExists(desktopRuntimeCurrentPath);
  const parsedRuntime = safeJsonParse<{ releaseId?: string }>(desktopRuntimeCurrentJson);
  const desktopRuntimeReleaseExists = Boolean(
    parsedRuntime?.releaseId && fs.existsSync(path.join(runtimeHome, "releases", parsedRuntime.releaseId)),
  );

  const desktopAppPath = path.resolve(options.appPath ?? defaults.appPath);
  const desktopAppBackupPath = path.resolve(
    options.appBackupPath ?? buildStableAppBackupPath(desktopAppPath, options.deploymentId),
  );

  const appServerHome = path.resolve(options.appServerHome ?? defaults.appServerHome);
  const appServerCurrentPath = path.join(appServerHome, "runtime", "current.json");
  const appServerCurrentJson = readTextIfExists(appServerCurrentPath);

  const statePath = path.resolve(options.updateStatePath ?? defaults.updateStatePath);
  const previousStateJson = safeJsonParse<Record<string, unknown>>(readTextIfExists(statePath));
  const previousGitHead = typeof previousStateJson?.gitHead === "string" ? previousStateJson.gitHead : null;

  const cliObj =
    previousStateJson?.cli && typeof previousStateJson.cli === "object"
      ? (previousStateJson.cli as Record<string, unknown>)
      : null;
  const cliPrefix = typeof cliObj?.prefix === "string" ? cliObj.prefix : null;
  const cliVersion = typeof cliObj?.version === "string" ? cliObj.version : null;
  const cliReleasePath = typeof cliObj?.releasePath === "string" ? cliObj.releasePath : null;
  const cliTarballPath = findCliTarball(cliReleasePath);

  const anchor: RollbackAnchorSnapshot = {
    deploymentId: options.deploymentId,
    capturedAt: options.nowIso ?? new Date().toISOString(),
    updateMode: options.updateMode ?? "auto",
    previousGitHead,
    statePath,
    previousStateJson,
    desktopRuntimeCurrentPath,
    desktopRuntimeCurrentJson,
    desktopRuntimeReleaseExists,
    desktopAppPath,
    desktopAppBackupPath,
    configDir: stateRoot,
    appServerCurrentPath,
    appServerCurrentJson,
    appServerHome,
    cliPrefix,
    cliVersion,
    cliReleasePath,
    cliTarballPath,
  };

  const anchorPath = path.join(stateRoot, "evolution-loop", "deploy-anchors", `${options.deploymentId}.json`);
  atomicWritePrivateFile(anchorPath, `${JSON.stringify(anchor, null, 2)}\n`, repoRoot);
  return { anchor, anchorPath };
}

export interface SyncDeployRepoOptions {
  deployRepoDir: string;
  sourceRepoRoot?: string;
  remoteUrl?: string;
  targetRef?: string;
  skipInstall?: boolean;
  runner?: CommandRunner;
}

function isDirectGitUrl(raw: string): boolean {
  return (
    /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw) ||
    /^[^/\\]+:[^/\\]/.test(raw) ||
    path.isAbsolute(raw)
  );
}

export async function resolveDeployRemoteUrl(params: {
  sourceRepoRoot?: string;
  remoteUrl?: string;
  runner?: CommandRunner;
}): Promise<string | null> {
  if (params.remoteUrl?.trim()) return params.remoteUrl.trim();
  if (!params.sourceRepoRoot?.trim()) return null;
  const sourceRoot = path.resolve(params.sourceRepoRoot);
  const runner = params.runner ?? defaultCommandRunner;
  const originRes = await runGit(sourceRoot, ["remote", "get-url", "origin"], runner);
  const rawOrigin = originRes.exitCode === 0 ? originRes.stdout.trim() : "";
  if (rawOrigin) {
    return isDirectGitUrl(rawOrigin) ? rawOrigin : path.resolve(sourceRoot, rawOrigin);
  }
  return sourceRoot;
}

export async function syncDeployRepo(
  options: SyncDeployRepoOptions,
): Promise<{ deployRepoDir: string; targetCommitSha: string; installedDependencies: boolean; remoteUrl: string | null }> {
  const runner = options.runner ?? defaultCommandRunner;
  const deployRepoDir = path.resolve(options.deployRepoDir);
  const targetRef = options.targetRef ?? "origin/main";
  const effectiveRemoteUrl = await resolveDeployRemoteUrl({
    sourceRepoRoot: options.sourceRepoRoot,
    remoteUrl: options.remoteUrl,
    runner,
  });

  if (!fs.existsSync(path.join(deployRepoDir, ".git"))) {
    if (!effectiveRemoteUrl) {
      throw new Error(`Deploy repo missing at ${deployRepoDir} and no remoteUrl provided`);
    }
    fs.mkdirSync(path.dirname(deployRepoDir), { recursive: true, mode: 0o700 });
    const cloneRes = await runner("git", ["clone", effectiveRemoteUrl, deployRepoDir], {
      cwd: path.dirname(deployRepoDir),
      timeoutMs: 300_000,
    });
    if (cloneRes.exitCode !== 0) {
      throw new Error(`Failed to clone deploy repo: ${(cloneRes.stderr || cloneRes.stdout).trim()}`);
    }
  } else if (effectiveRemoteUrl) {
    const currentOrigin = await runGit(deployRepoDir, ["remote", "get-url", "origin"], runner);
    const currentUrl = currentOrigin.exitCode === 0 ? currentOrigin.stdout.trim() : "";
    if (currentUrl !== effectiveRemoteUrl) {
      const updateArgs = currentUrl
        ? ["remote", "set-url", "origin", effectiveRemoteUrl]
        : ["remote", "add", "origin", effectiveRemoteUrl];
      const setRes = await runGit(deployRepoDir, updateArgs, runner);
      if (setRes.exitCode !== 0) {
        throw new Error(`Failed to update deploy repo origin URL: ${(setRes.stderr || setRes.stdout).trim()}`);
      }
    }
  }

  const fetchRes = await runGit(deployRepoDir, ["fetch", "origin"], runner, 180_000);
  if (fetchRes.exitCode !== 0) {
    throw new Error(`git fetch origin failed in deploy repo: ${(fetchRes.stderr || fetchRes.stdout).trim()}`);
  }
  const checkoutRes = await runGit(deployRepoDir, ["checkout", "--detach", targetRef], runner);
  if (checkoutRes.exitCode !== 0) {
    throw new Error(`git checkout --detach ${targetRef} failed: ${(checkoutRes.stderr || checkoutRes.stdout).trim()}`);
  }
  const headRes = await runGit(deployRepoDir, ["rev-parse", "HEAD"], runner);
  const targetCommitSha = headRes.stdout.trim();
  if (headRes.exitCode !== 0 || !targetCommitSha) {
    throw new Error("Unable to resolve HEAD commit in deploy repo");
  }

  let installedDependencies = false;
  const lockPath = path.join(deployRepoDir, "pnpm-lock.yaml");
  if (!options.skipInstall && fs.existsSync(lockPath)) {
    const hashFile = path.join(deployRepoDir, ".git", "evolution-pnpm-lock.sha256");
    const currentHash = crypto.createHash("sha256").update(fs.readFileSync(lockPath)).digest("hex");
    const cachedHash = readTextIfExists(hashFile)?.trim() ?? "";
    const hasNodeModules = fs.existsSync(path.join(deployRepoDir, "node_modules"));
    if (!hasNodeModules || currentHash !== cachedHash) {
      const installRes = await runner("pnpm", ["install", "--frozen-lockfile"], {
        cwd: deployRepoDir,
        timeoutMs: 600_000,
      });
      if (installRes.exitCode !== 0) {
        throw new Error(`pnpm install --frozen-lockfile failed: ${(installRes.stderr || installRes.stdout).trim().slice(0, 800)}`);
      }
      fs.writeFileSync(hashFile, `${currentHash}\n`, "utf8");
      installedDependencies = true;
    }
  }

  return { deployRepoDir, targetCommitSha, installedDependencies, remoteUrl: effectiveRemoteUrl };
}

export interface HealthProbeOptions {
  healthUrl?: string;
  expectedRevision: string;
  desktopVerificationPath?: string | null;
  timeoutMs?: number;
  pollIntervalMs?: number;
  fetchFn?: typeof fetch;
}

export interface HealthProbeResult {
  ok: boolean;
  healthRevision: string | null;
  sourceDirty: boolean | null;
  desktopWindowVisible: boolean | null;
  error: string | null;
}

export function revisionMatches(actual: string | null, expected: string): boolean {
  if (!actual || !expected) return false;
  return actual === expected || expected.startsWith(actual) || actual.startsWith(expected);
}

export async function probeDeploymentHealth(options: HealthProbeOptions): Promise<HealthProbeResult> {
  const healthUrl = options.healthUrl ?? DEFAULT_HEALTH_URL;
  const timeoutMs = options.timeoutMs ?? 30_000;
  const pollIntervalMs = Math.max(50, options.pollIntervalMs ?? 1_000);
  const fetchImpl = options.fetchFn ?? fetch;
  const deadline = Date.now() + Math.max(0, timeoutMs);
  let lastErr = "health probe timed out";

  while (true) {
    try {
      const resp = await fetchImpl(healthUrl, { signal: AbortSignal.timeout(2_500) });
      if (resp.ok) {
        const body = (await resp.json()) as { status?: string; sourceRevision?: string; sourceDirty?: boolean };
        const healthRevision = typeof body?.sourceRevision === "string" ? body.sourceRevision : null;
        const sourceDirty = typeof body?.sourceDirty === "boolean" ? body.sourceDirty : null;
        let desktopWindowVisible: boolean | null = null;
        let desktopOk = true;
        if (options.desktopVerificationPath && fs.existsSync(options.desktopVerificationPath)) {
          const dv = safeJsonParse<{ window?: { visible?: boolean } }>(readTextIfExists(options.desktopVerificationPath));
          if (dv && typeof dv.window?.visible === "boolean") {
            desktopWindowVisible = dv.window.visible;
            desktopOk = dv.window.visible === true;
          }
        }
        if (body?.status === "ok" && revisionMatches(healthRevision, options.expectedRevision) && sourceDirty === false && desktopOk) {
          return { ok: true, healthRevision, sourceDirty, desktopWindowVisible, error: null };
        }
        lastErr = `health mismatch: status=${body?.status} rev=${healthRevision} dirty=${sourceDirty} desktopVisible=${desktopWindowVisible}`;
      } else {
        lastErr = `health HTTP ${resp.status}`;
      }
    } catch (err) {
      lastErr = err instanceof Error ? err.message : String(err);
    }

    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return { ok: false, healthRevision: null, sourceDirty: null, desktopWindowVisible: null, error: lastErr };
    }
    await new Promise((resolve) => setTimeout(resolve, Math.min(pollIntervalMs, remaining)));
  }
}
