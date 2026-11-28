import { randomBytes } from "node:crypto";
import { chmod, lstat, mkdir, readdir, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export const TERMINAL_CLIPBOARD_IMAGE_MAX_BYTES = 100 * 1024 * 1024;

export const TERMINAL_CLIPBOARD_IMAGE_MAX_MIB =
  TERMINAL_CLIPBOARD_IMAGE_MAX_BYTES / (1024 * 1024);

const BASE64_EXPANSION_RATIO = 4 / 3;
const JSON_BODY_OVERHEAD_BYTES = 1024 * 1024;

export const TERMINAL_CLIPBOARD_IMAGE_JSON_LIMIT =
  Math.ceil(TERMINAL_CLIPBOARD_IMAGE_MAX_BYTES * BASE64_EXPANSION_RATIO) +
  JSON_BODY_OVERHEAD_BYTES;

export const TERMINAL_CLIPBOARD_IMAGE_TTL_MS = 24 * 60 * 60 * 1000;
const CLEANUP_THROTTLE_MS = 10 * 60 * 1000;
const IMAGE_FILE_PREFIX = "runweave-terminal-image-";

let lastCleanupAt = 0;

export function resolveTerminalClipboardImageDir(
  baseTmpDir = os.tmpdir(),
): string {
  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  const dirName =
    uid !== null
      ? `runweave-terminal-images-${uid}`
      : "runweave-terminal-images";
  return path.join(baseTmpDir, dirName);
}

export function buildClipboardImageFileName(
  now: Date,
  extension: string,
  randomHex = randomBytes(6).toString("hex"),
): string {
  const date = now.toISOString().slice(0, 10).replaceAll("-", "");
  const time = now.toISOString().slice(11, 19).replaceAll(":", "");
  return `${IMAGE_FILE_PREFIX}${date}-${time}-${randomHex}.${extension}`;
}

export async function cleanupStaleTerminalClipboardImages(
  directory: string,
  nowMs = Date.now(),
  ttlMs = TERMINAL_CLIPBOARD_IMAGE_TTL_MS,
): Promise<void> {
  const entries = await readdir(directory, { withFileTypes: true }).catch(
    () => [],
  );
  await Promise.all(
    entries.map(async (entry) => {
      if (
        !entry.name.startsWith(IMAGE_FILE_PREFIX) ||
        entry.isSymbolicLink() ||
        !entry.isFile()
      ) {
        return;
      }
      const candidatePath = path.join(directory, entry.name);
      const stat = await lstat(candidatePath).catch(() => null);
      if (
        !stat ||
        stat.isSymbolicLink() ||
        !stat.isFile() ||
        nowMs - stat.mtimeMs < ttlMs
      ) {
        return;
      }
      await unlink(candidatePath).catch(() => undefined);
    }),
  );
}

export async function storeTerminalClipboardImage(params: {
  extension: string;
  imageBuffer: Buffer;
  now?: Date;
  baseTmpDir?: string;
}): Promise<{ fileName: string; filePath: string }> {
  const now = params.now ?? new Date();
  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  const terminalTempDir = resolveTerminalClipboardImageDir(params.baseTmpDir);
  await mkdir(terminalTempDir, { recursive: true, mode: 0o700 });
  const dirStat = await lstat(terminalTempDir);
  if (
    !dirStat.isDirectory() ||
    dirStat.isSymbolicLink() ||
    (uid !== null && dirStat.uid !== uid)
  ) {
    throw new Error("Terminal clipboard image directory is unsafe");
  }
  if (uid !== null && (dirStat.mode & 0o777) !== 0o700) {
    await chmod(terminalTempDir, 0o700);
  }

  const fileName = buildClipboardImageFileName(now, params.extension);
  const filePath = path.join(terminalTempDir, fileName);
  await writeFile(filePath, params.imageBuffer, { mode: 0o600, flag: "wx" });

  const nowMs = now.getTime();
  if (nowMs - lastCleanupAt >= CLEANUP_THROTTLE_MS) {
    lastCleanupAt = nowMs;
    void cleanupStaleTerminalClipboardImages(terminalTempDir, nowMs);
  }

  return { fileName, filePath };
}
