import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readlinkSync,
  renameSync,
  statSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  readdir,
  readlink,
  rename,
  symlink,
  unlink,
} from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const BRIDGE_CHECK_THROTTLE_MS = 2_000;
const SOCKET_CONNECT_TIMEOUT_MS = 200;
const FORWARDED_SSH_AGENT_PATTERN = /(?:^|\/)ssh-[A-Za-z0-9._-]+\/agent\.\d+$/;

interface BridgeCacheEntry {
  stablePath: string;
  targetPath: string;
  targetDev: number;
  targetIno: number;
  targetCtimeMs: number;
  checkedAt: number;
}

const bridgeCache = new Map<string, BridgeCacheEntry>();
const refreshQueues = new Map<string, Promise<void>>();

export function isForwardedSshAgentPath(socketPath: string): boolean {
  return FORWARDED_SSH_AGENT_PATTERN.test(socketPath.trim());
}

export function resolveStableSshAuthSockPath(configRoot: string): string {
  const uid = typeof process.getuid === "function" ? process.getuid() : "user";
  const hash = createHash("sha256")
    .update(path.resolve(configRoot))
    .digest("hex")
    .slice(0, 16);
  // Keep path well below POSIX sockaddr_un.sun_path limit (104 bytes on macOS, 108 on Linux).
  return path.join("/tmp", `rw-ssh-${uid}`, `${hash}.sock`);
}

function isLiveOwnedSocketSync(
  socketPath: string,
  uid: number | null,
): { dev: number; ino: number; ctimeMs: number } | null {
  try {
    const stat = lstatSync(socketPath);
    if (stat.isSymbolicLink() || !stat.isSocket()) return null;
    if (uid !== null && stat.uid !== uid) return null;
    return { dev: stat.dev, ino: stat.ino, ctimeMs: stat.ctimeMs };
  } catch {
    return null;
  }
}

async function probeUnixSocketAlive(
  socketPath: string,
  timeoutMs = SOCKET_CONNECT_TIMEOUT_MS,
): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (alive: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(alive);
    };
    const socket = net.createConnection({ path: socketPath });
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
  });
}

async function discoverForwardedCandidates(
  stablePath: string,
  explicitSock: string | undefined,
  searchRoots: readonly string[],
  uid: number | null,
): Promise<string[]> {
  const candidates: Array<{ filePath: string; mtimeMs: number; priority: number }> = [];
  const seen = new Set<string>();
  const resolvedStable = path.resolve(stablePath);

  const pushIfValid = async (filePath: string, priority: number) => {
    const resolved = path.resolve(filePath);
    if (resolved === resolvedStable || seen.has(resolved)) return;
    const stat = await lstat(filePath).catch(() => null);
    if (!stat || stat.isSymbolicLink() || !stat.isSocket()) return;
    if (uid !== null && stat.uid !== uid) return;
    seen.add(resolved);
    candidates.push({ filePath, mtimeMs: stat.mtimeMs, priority });
  };

  if (explicitSock && isForwardedSshAgentPath(explicitSock)) {
    await pushIfValid(explicitSock, 0);
  }

  for (const root of searchRoots) {
    const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.name.startsWith("ssh-") || entry.isSymbolicLink() || !entry.isDirectory()) {
        continue;
      }
      const dirPath = path.join(root, entry.name);
      const dirStat = await lstat(dirPath).catch(() => null);
      if (
        !dirStat ||
        dirStat.isSymbolicLink() ||
        !dirStat.isDirectory() ||
        (uid !== null && dirStat.uid !== uid) ||
        (dirStat.mode & 0o077) !== 0
      ) {
        continue;
      }
      const inner = await readdir(dirPath, { withFileTypes: true }).catch(() => []);
      for (const sockEntry of inner) {
        if (!sockEntry.name.startsWith("agent.") || sockEntry.isSymbolicLink()) {
          continue;
        }
        await pushIfValid(path.join(dirPath, sockEntry.name), 1);
      }
    }
  }

  candidates.sort((a, b) => a.priority - b.priority || b.mtimeMs - a.mtimeMs);
  return candidates.map((item) => item.filePath);
}

function updateSymlinkAtomicSync(stablePath: string, targetPath: string, uid: number | null): void {
  const runtimeDir = path.dirname(stablePath);
  mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
  const dirStat = lstatSync(runtimeDir);
  if (
    !dirStat.isDirectory() ||
    dirStat.isSymbolicLink() ||
    (uid !== null && dirStat.uid !== uid)
  ) {
    throw new Error("Unsafe runtime directory for SSH agent symlink");
  }
  if (uid !== null && (dirStat.mode & 0o777) !== 0o700) {
    chmodSync(runtimeDir, 0o700);
  }
  const tmpPath = `${stablePath}.tmp.${randomBytes(4).toString("hex")}`;
  try {
    unlinkSync(tmpPath);
  } catch {
    // Ignore missing tmp link.
  }
  symlinkSync(targetPath, tmpPath);
  renameSync(tmpPath, stablePath);
}

async function updateSymlinkAtomic(
  stablePath: string,
  targetPath: string,
  uid: number | null,
): Promise<void> {
  const runtimeDir = path.dirname(stablePath);
  await mkdir(runtimeDir, { recursive: true, mode: 0o700 });
  const dirStat = await lstat(runtimeDir);
  if (
    !dirStat.isDirectory() ||
    dirStat.isSymbolicLink() ||
    (uid !== null && dirStat.uid !== uid)
  ) {
    throw new Error("Unsafe runtime directory for SSH agent symlink");
  }
  if (uid !== null && (dirStat.mode & 0o777) !== 0o700) {
    await chmod(runtimeDir, 0o700);
  }
  const tmpPath = `${stablePath}.tmp.${randomBytes(4).toString("hex")}`;
  await unlink(tmpPath).catch(() => undefined);
  await symlink(targetPath, tmpPath);
  await rename(tmpPath, stablePath);
}

function symlinkPointsToSync(stablePath: string, targetPath: string): boolean {
  try {
    const linkTarget = readlinkSync(stablePath);
    return (
      path.resolve(path.dirname(stablePath), linkTarget) ===
      path.resolve(targetPath)
    );
  } catch {
    return false;
  }
}

async function symlinkPointsTo(
  stablePath: string,
  targetPath: string,
): Promise<boolean> {
  try {
    const linkTarget = await readlink(stablePath);
    return (
      path.resolve(path.dirname(stablePath), linkTarget) ===
      path.resolve(targetPath)
    );
  } catch {
    return false;
  }
}

export function getBridgedSshAuthSock(
  configRoot: string,
  sourceEnv: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (process.platform === "win32") return undefined;
  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  const normalizedRoot = path.resolve(configRoot);
  const stablePath = resolveStableSshAuthSockPath(normalizedRoot);
  const rawSock = sourceEnv.SSH_AUTH_SOCK?.trim();

  if (
    rawSock &&
    path.resolve(rawSock) !== path.resolve(stablePath) &&
    !isForwardedSshAgentPath(rawSock) &&
    isLiveOwnedSocketSync(rawSock, uid)
  ) {
    // Local OS-managed agent (e.g. macOS launchd, 1Password, gpg-agent) is already stable.
    return undefined;
  }

  const explicitForwarded =
    rawSock &&
    path.resolve(rawSock) !== path.resolve(stablePath) &&
    isForwardedSshAgentPath(rawSock)
      ? rawSock
      : undefined;
  const cached = bridgeCache.get(normalizedRoot);
  const explicitDiffersFromCache = Boolean(
    explicitForwarded &&
      (!cached ||
        path.resolve(explicitForwarded) !== path.resolve(cached.targetPath)),
  );

  if (explicitForwarded && explicitDiffersFromCache) {
    const fp = isLiveOwnedSocketSync(explicitForwarded, uid);
    if (fp) {
      try {
        updateSymlinkAtomicSync(stablePath, explicitForwarded, uid);
        bridgeCache.set(normalizedRoot, {
          stablePath,
          targetPath: explicitForwarded,
          targetDev: fp.dev,
          targetIno: fp.ino,
          targetCtimeMs: fp.ctimeMs,
          checkedAt: Date.now(),
        });
        return stablePath;
      } catch {
        return undefined;
      }
    }
  }

  if (cached) {
    const fp = isLiveOwnedSocketSync(cached.targetPath, uid);
    if (
      fp &&
      fp.dev === cached.targetDev &&
      fp.ino === cached.targetIno &&
      symlinkPointsToSync(stablePath, cached.targetPath)
    ) {
      return cached.stablePath;
    }
  }

  if (explicitForwarded) {
    const fp = isLiveOwnedSocketSync(explicitForwarded, uid);
    if (fp) {
      try {
        updateSymlinkAtomicSync(stablePath, explicitForwarded, uid);
        bridgeCache.set(normalizedRoot, {
          stablePath,
          targetPath: explicitForwarded,
          targetDev: fp.dev,
          targetIno: fp.ino,
          targetCtimeMs: fp.ctimeMs,
          checkedAt: Date.now(),
        });
        return stablePath;
      } catch {
        return undefined;
      }
    }
  }

  try {
    const existingTarget = readlinkSync(stablePath);
    const resolvedTarget = path.resolve(path.dirname(stablePath), existingTarget);
    if (statSync(stablePath).isSocket() && isLiveOwnedSocketSync(resolvedTarget, uid)) {
      return stablePath;
    }
  } catch {
    // Symlink not initialized or target dead.
  }

  return undefined;
}

export async function refreshSshAuthSockBridge(
  configRoot: string,
  sourceEnv: NodeJS.ProcessEnv = process.env,
  options?: {
    searchRoots?: readonly string[];
    force?: boolean;
  },
): Promise<string | undefined> {
  if (process.platform === "win32") return undefined;
  const normalizedRoot = path.resolve(configRoot);
  const rawSock = sourceEnv.SSH_AUTH_SOCK?.trim();
  const previous = refreshQueues.get(normalizedRoot) ?? Promise.resolve();
  let releaseQueue: () => void = () => undefined;
  const currentGate = new Promise<void>((resolve) => {
    releaseQueue = resolve;
  });
  const chainedQueue = previous.catch(() => undefined).then(() => currentGate);
  refreshQueues.set(normalizedRoot, chainedQueue);

  await previous.catch(() => undefined);
  try {
    const uid = typeof process.getuid === "function" ? process.getuid() : null;
    const stablePath = resolveStableSshAuthSockPath(normalizedRoot);

    if (
      rawSock &&
      path.resolve(rawSock) !== path.resolve(stablePath) &&
      !isForwardedSshAgentPath(rawSock) &&
      isLiveOwnedSocketSync(rawSock, uid)
    ) {
      return undefined;
    }

    const explicitForwarded =
      rawSock &&
      path.resolve(rawSock) !== path.resolve(stablePath) &&
      isForwardedSshAgentPath(rawSock)
        ? rawSock
        : undefined;
    const now = Date.now();
    const cached = bridgeCache.get(normalizedRoot);
    const explicitDiffersFromCache = Boolean(
      explicitForwarded &&
        (!cached ||
          path.resolve(explicitForwarded) !== path.resolve(cached.targetPath)),
    );

    if (
      !options?.force &&
      !explicitDiffersFromCache &&
      cached &&
      now - cached.checkedAt < BRIDGE_CHECK_THROTTLE_MS
    ) {
      const fp = isLiveOwnedSocketSync(cached.targetPath, uid);
      if (
        fp &&
        fp.dev === cached.targetDev &&
        fp.ino === cached.targetIno &&
        fp.ctimeMs === cached.targetCtimeMs &&
        (await symlinkPointsTo(stablePath, cached.targetPath))
      ) {
        return cached.stablePath;
      }
    }

    const searchRoots =
      options?.searchRoots ?? Array.from(new Set(["/tmp", os.tmpdir()]));
    const candidates = await discoverForwardedCandidates(
      stablePath,
      explicitForwarded,
      searchRoots,
      uid,
    );

    for (const candidate of candidates) {
      const fp = isLiveOwnedSocketSync(candidate, uid);
      if (!fp) continue;
      if (!(await probeUnixSocketAlive(candidate))) continue;
      try {
        const alreadyLinked =
          cached !== undefined &&
          path.resolve(candidate) === path.resolve(cached.targetPath) &&
          (await symlinkPointsTo(stablePath, candidate));
        if (!alreadyLinked) {
          await updateSymlinkAtomic(stablePath, candidate, uid);
        }
        bridgeCache.set(normalizedRoot, {
          stablePath,
          targetPath: candidate,
          targetDev: fp.dev,
          targetIno: fp.ino,
          targetCtimeMs: fp.ctimeMs,
          checkedAt: Date.now(),
        });
        return stablePath;
      } catch {
        return undefined;
      }
    }

    bridgeCache.delete(normalizedRoot);
    return undefined;
  } finally {
    releaseQueue();
    if (refreshQueues.get(normalizedRoot) === chainedQueue) {
      refreshQueues.delete(normalizedRoot);
    }
  }
}
