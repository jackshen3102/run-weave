import { readdirSync, readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";

function appendEntry(
  targetEnv: NodeJS.ProcessEnv,
  directory: string | null | undefined,
): NodeJS.ProcessEnv {
  if (!directory || directory === ".") return targetEnv;
  const pathKey =
    process.platform === "win32"
      ? (Object.keys(targetEnv)
          .sort()
          .find((key) => key.toUpperCase() === "PATH") ?? "PATH")
      : "PATH";
  const current = targetEnv[pathKey] ?? "";
  const entries = [...current.split(path.delimiter), directory]
    .map((entry) => entry.trim())
    .filter(Boolean);
  return {
    ...targetEnv,
    [pathKey]: Array.from(new Set(entries)).join(path.delimiter),
  };
}

function parseNodeVersionTuple(name: string): [number, number, number] {
  const match = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(name.trim());
  if (!match) return [-1, -1, -1];
  return [
    Number(match[1] ?? 0),
    Number(match[2] ?? 0),
    Number(match[3] ?? 0),
  ];
}

function resolveNvmDefaultPrefix(nvmDir: string): string | null {
  let target = "default";
  for (let hop = 0; hop < 4; hop += 1) {
    const clean = target.trim();
    if (!clean || clean.includes("..")) return null;
    if (/^v?\d+(?:\.\d+){0,2}$/.test(clean)) {
      return clean.startsWith("v") ? clean : `v${clean}`;
    }
    const aliasPath = path.join(
      nvmDir,
      "alias",
      ...clean.split("/").filter(Boolean),
    );
    try {
      target = readFileSync(aliasPath, "utf8").split(/\r?\n/)[0]?.trim() ?? "";
    } catch {
      return null;
    }
  }
  return /^v?\d+(?:\.\d+){0,2}$/.test(target)
    ? target.startsWith("v")
      ? target
      : `v${target}`
    : null;
}

function resolveActiveNvmNodeBin(nvmDir: string): string | null {
  const versionsDir = path.join(nvmDir, "versions", "node");
  let entries: string[];
  try {
    entries = readdirSync(versionsDir);
  } catch {
    return null;
  }
  const sorted = entries
    .filter((entry) => /^v?\d+/.test(entry))
    .sort((a, b) => {
      const ta = parseNodeVersionTuple(a);
      const tb = parseNodeVersionTuple(b);
      return tb[0] - ta[0] || tb[1] - ta[1] || tb[2] - ta[2];
    });
  if (sorted.length === 0) return null;
  const prefix = resolveNvmDefaultPrefix(nvmDir);
  const selected =
    (prefix
      ? sorted.find((entry) => {
          const norm = entry.startsWith("v") ? entry : `v${entry}`;
          return norm === prefix || norm.startsWith(`${prefix}.`);
        })
      : undefined) ?? sorted[0]!;
  return path.join(versionsDir, selected, "bin");
}

export function resolveUserToolchainBinDirs(
  sourceEnv: NodeJS.ProcessEnv,
): string[] {
  if (process.platform === "win32") return [];
  const homeDir = sourceEnv.HOME?.trim() || os.homedir();
  if (!homeDir) return [];
  const nvmDir = sourceEnv.NVM_DIR?.trim() || path.join(homeDir, ".nvm");
  const nvmBin = resolveActiveNvmNodeBin(nvmDir);
  const voltaHome = sourceEnv.VOLTA_HOME?.trim() || path.join(homeDir, ".volta");
  const candidates = [
    nvmBin,
    sourceEnv.PNPM_HOME?.trim(),
    process.platform === "darwin"
      ? path.join(homeDir, "Library", "pnpm")
      : null,
    path.join(homeDir, ".local", "share", "pnpm"),
    path.join(voltaHome, "bin"),
    path.join(homeDir, ".npm-global", "bin"),
    path.join(homeDir, ".cargo", "bin"),
    path.join(homeDir, ".local", "bin"),
    "/opt/homebrew/bin",
    "/opt/homebrew/sbin",
    "/usr/local/bin",
  ];
  const existing: string[] = [];
  const seen = new Set<string>();
  for (const dir of candidates) {
    const trimmed = dir?.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    try {
      if (statSync(trimmed).isDirectory()) existing.push(trimmed);
    } catch {
      /* ignore non-existent toolchain directory */
    }
  }
  return existing;
}

export function appendUserToolchainPathEntries(
  targetEnv: NodeJS.ProcessEnv,
  sourceEnv: NodeJS.ProcessEnv = targetEnv,
): NodeJS.ProcessEnv {
  let next = targetEnv;
  for (const dir of resolveUserToolchainBinDirs(sourceEnv)) {
    next = appendEntry(next, dir);
  }
  return next;
}
