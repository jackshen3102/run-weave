import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  createReadStream,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

export function writeAtomic(target, content, mode = 0o600) {
  mkdirSync(path.dirname(target), { recursive: true });
  const temporary = `${target}.${randomUUID()}.tmp`;
  writeFileSync(temporary, content, { mode });
  renameSync(temporary, target);
  chmodSync(target, mode);
}

export function copyAtomic(source, target, mode = 0o755) {
  mkdirSync(path.dirname(target), { recursive: true });
  const temporary = `${target}.${randomUUID()}.tmp`;
  copyFileSync(source, temporary);
  chmodSync(temporary, mode);
  renameSync(temporary, target);
}

export function readJson(target) {
  try {
    return JSON.parse(readFileSync(target, "utf8"));
  } catch {
    return null;
  }
}

export function fingerprint(target) {
  const value = statSync(target);
  return `${value.dev}:${value.ino}:${value.mtimeMs}:${value.size}`;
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

export function cachedFingerprint(guardPaths) {
  try {
    return readFileSync(guardPaths.fingerprint, "utf8").trim();
  } catch {
    return null;
  }
}

export async function refreshLastGood(guardPaths, binary) {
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
