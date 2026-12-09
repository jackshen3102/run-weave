import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { chmod, mkdir, open, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { cycle, type CycleOptions } from "./orchestrator.mts";
import { manifest, stateHome } from "./private-store.mts";

export const DEFAULT_SCHEDULE_LABEL = "com.runweave.harness-evolution";
export const DEFAULT_INTERVAL_SECONDS = 21_600;
const MIN_INTERVAL_SECONDS = 300;
const MAX_RECEIPTS = 200;

export interface PeriodicReceipt {
  ranAt: string;
  trigger: "periodic" | "manual";
  mode: string;
  status: string;
  incidents: number | null;
  openAutoPrs: number | null;
  durationMs: number;
  error: string | null;
}

export interface SchedulePlistOptions {
  label?: string;
  repoRoot: string;
  stateRoot: string;
  mode?: "observe" | "pr_only";
  intervalSeconds?: number;
  pnpmPath?: string;
  envPath?: string;
  canaryUrl?: string;
  healthUrl?: string;
}

function xmlEscape(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function validateLabel(label: string): string {
  if (!/^[a-zA-Z0-9._-]{3,120}$/.test(label)) throw new Error("Invalid launchd label");
  return label;
}

function validateInterval(seconds: number): number {
  if (!Number.isSafeInteger(seconds) || seconds < MIN_INTERVAL_SECONDS || seconds > 86_400 * 7) {
    throw new Error(`Interval must be an integer between ${MIN_INTERVAL_SECONDS} and 604800 seconds`);
  }
  return seconds;
}

function resolvePnpmPath(explicit?: string): string {
  if (explicit) return explicit;
  try {
    const resolved = execFileSync("which", ["pnpm"], { encoding: "utf8" }).trim();
    if (resolved) return resolved;
  } catch {
    // Fallback to standard PATH lookup name.
  }
  return "/opt/homebrew/bin/pnpm";
}

function buildLaunchdPath(pnpmPath: string, explicitPath?: string): string {
  const candidates = [
    path.dirname(process.execPath),
    path.dirname(pnpmPath),
    ...(explicitPath ?? process.env.PATH ?? "").split(path.delimiter),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
    "/usr/sbin",
    "/sbin",
  ];
  const seen = new Set<string>();
  const entries: string[] = [];
  for (const raw of candidates) {
    const trimmed = raw.trim();
    if (!trimmed || !path.isAbsolute(trimmed) || seen.has(trimmed)) continue;
    if (trimmed.split(path.sep).includes(".worktree")) continue;
    seen.add(trimmed);
    entries.push(trimmed);
  }
  return entries.join(path.delimiter);
}

export function receiptsPath(stateRoot: string): string {
  return path.join(stateRoot, "harness-evolution", "periodic-receipts.jsonl");
}

export function plistFilePath(plistDir: string, label = DEFAULT_SCHEDULE_LABEL): string {
  return path.join(plistDir, `${validateLabel(label)}.plist`);
}

export function buildLaunchAgentPlist(options: SchedulePlistOptions): string {
  const label = validateLabel(options.label ?? DEFAULT_SCHEDULE_LABEL);
  const mode = options.mode ?? "observe";
  if (mode !== "observe" && mode !== "pr_only") {
    throw new Error("Scheduled mode must be observe or pr_only");
  }
  const interval = validateInterval(options.intervalSeconds ?? DEFAULT_INTERVAL_SECONDS);
  const pnpmPath = resolvePnpmPath(options.pnpmPath);
  const launchdPath = buildLaunchdPath(pnpmPath, options.envPath);
  const logDir = path.join(options.stateRoot, "harness-evolution", "logs");
  const args = [
    "/usr/bin/nice",
    "-n",
    "15",
    pnpmPath,
    "harness-evolution",
    "--",
    "schedule",
    "run-once",
    "--trigger",
    "periodic",
    "--mode",
    mode,
    "--state-root",
    options.stateRoot,
  ];
  if (options.canaryUrl) args.push("--canary-url", options.canaryUrl);
  if (options.healthUrl) args.push("--health-url", options.healthUrl);

  const argLines = args.map((arg) => `    <string>${xmlEscape(arg)}</string>`).join("\n");
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    "  <key>Label</key>",
    `  <string>${xmlEscape(label)}</string>`,
    "  <key>ProgramArguments</key>",
    "  <array>",
    argLines,
    "  </array>",
    "  <key>WorkingDirectory</key>",
    `  <string>${xmlEscape(options.repoRoot)}</string>`,
    "  <key>EnvironmentVariables</key>",
    "  <dict>",
    "    <key>PATH</key>",
    `    <string>${xmlEscape(launchdPath)}</string>`,
    "  </dict>",
    "  <key>StartInterval</key>",
    `  <integer>${interval}</integer>`,
    "  <key>RunAtLoad</key>",
    "  <false/>",
    "  <key>ProcessType</key>",
    "  <string>Background</string>",
    "  <key>LowPriorityIO</key>",
    "  <true/>",
    "  <key>StandardOutPath</key>",
    `  <string>${xmlEscape(path.join(logDir, "periodic.stdout.log"))}</string>`,
    "  <key>StandardErrorPath</key>",
    `  <string>${xmlEscape(path.join(logDir, "periodic.stderr.log"))}</string>`,
    "</dict>",
    "</plist>",
    "",
  ].join("\n");
}

async function atomicPrivateWrite(filePath: string, content: string): Promise<void> {
  const dir = path.dirname(filePath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  const handle = await open(tmp, "wx", 0o600);
  try {
    await handle.writeFile(content, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(tmp, filePath);
  await chmod(filePath, 0o600);
}

export async function appendPeriodicReceipt(stateRoot: string, receipt: PeriodicReceipt): Promise<string> {
  const file = receiptsPath(stateRoot);
  const existing = existsSync(file)
    ? readFileSync(file, "utf8")
        .split("\n")
        .filter((line) => line.trim().length > 0)
    : [];
  const bounded = [...existing, JSON.stringify(receipt)].slice(-MAX_RECEIPTS);
  await atomicPrivateWrite(file, `${bounded.join("\n")}\n`);
  return file;
}

export function readRecentReceipts(stateRoot: string, limit = 10): PeriodicReceipt[] {
  const file = receiptsPath(stateRoot);
  if (!existsSync(file)) return [];
  const lines = readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0);
  const out: PeriodicReceipt[] = [];
  for (const line of lines.slice(-limit)) {
    try {
      out.push(JSON.parse(line) as PeriodicReceipt);
    } catch {
      // Ignore malformed trailing line.
    }
  }
  return out;
}

export function isWorktreeRepoPath(repoRoot: string): boolean {
  const normalized = path.resolve(repoRoot);
  if (normalized.split(path.sep).includes(".worktree")) return true;
  if (!existsSync(normalized)) return false;
  try {
    const gitDir = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-dir"], {
      cwd: normalized,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const commonDir = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
      cwd: normalized,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (gitDir && commonDir) {
      return realpathSync(gitDir) !== realpathSync(commonDir);
    }
  } catch {
    // Non-git path or git unavailable; rely on path check above.
  }
  return false;
}

/**
 * Resolve the stable canonical main repository root via `git rev-parse --git-common-dir`,
 * ensuring LaunchAgents never silently bind to an ephemeral `.worktree/*` directory.
 */
export function resolveCanonicalMainRepoRoot(startDir?: string): string {
  const base = path.resolve(startDir ?? manifest.resolveRepoRoot());
  try {
    const commonDir = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
      cwd: base,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (commonDir && path.basename(commonDir) === ".git") {
      return path.dirname(realpathSync(commonDir));
    }
  } catch {
    // Fall back to base if git metadata is unavailable.
  }
  return existsSync(base) ? realpathSync(base) : base;
}

export async function installSchedule(
  options: Partial<SchedulePlistOptions> & { plistDir?: string; load?: boolean; allowWorktree?: boolean } = {},
) {
  const stateRoot = options.stateRoot ?? stateHome();
  let repoRoot: string;
  if (options.repoRoot) {
    const candidate = existsSync(options.repoRoot) ? realpathSync(options.repoRoot) : path.resolve(options.repoRoot);
    if (isWorktreeRepoPath(candidate) && !options.allowWorktree) {
      throw new Error(
        `Refusing to bind LaunchAgent to temporary worktree path "${candidate}". Omit --repo-root to bind the canonical main repo, or pass --allow-worktree explicitly for isolated tests.`,
      );
    }
    repoRoot = candidate;
  } else {
    repoRoot = resolveCanonicalMainRepoRoot(manifest.resolveRepoRoot());
    if (isWorktreeRepoPath(repoRoot) && !options.allowWorktree) {
      throw new Error(
        `Resolved repository root "${repoRoot}" is inside a temporary worktree; pass a stable main repo via --repo-root.`,
      );
    }
  }
  const isMainWorktree = !isWorktreeRepoPath(repoRoot);
  const label = validateLabel(options.label ?? DEFAULT_SCHEDULE_LABEL);
  const plistDir = options.plistDir ?? path.join(homedir(), "Library", "LaunchAgents");
  const mode = options.mode ?? "observe";
  const intervalSeconds = validateInterval(options.intervalSeconds ?? DEFAULT_INTERVAL_SECONDS);

  await mkdir(path.join(stateRoot, "harness-evolution", "logs"), { recursive: true, mode: 0o700 });
  const xml = buildLaunchAgentPlist({
    label,
    repoRoot,
    stateRoot,
    mode,
    intervalSeconds,
    pnpmPath: options.pnpmPath,
    canaryUrl: options.canaryUrl,
    healthUrl: options.healthUrl,
  });
  const file = plistFilePath(plistDir, label);
  await atomicPrivateWrite(file, xml);
  if (process.platform === "darwin") {
    execFileSync("plutil", ["-lint", file], { encoding: "utf8" });
  }
  let loaded = false;
  if (options.load && process.platform === "darwin" && typeof process.getuid === "function") {
    const domain = `gui/${process.getuid()}`;
    try {
      execFileSync("launchctl", ["bootout", `${domain}/${label}`], { stdio: "ignore" });
    } catch {
      // Not previously loaded.
    }
    execFileSync("launchctl", ["bootstrap", domain, file], { encoding: "utf8" });
    loaded = true;
  }
  return { label, plistPath: file, repoRoot, isMainWorktree, mode, intervalSeconds, loaded };
}

export async function uninstallSchedule(
  options: { label?: string; plistDir?: string; unload?: boolean } = {},
) {
  const label = validateLabel(options.label ?? DEFAULT_SCHEDULE_LABEL);
  const plistDir = options.plistDir ?? path.join(homedir(), "Library", "LaunchAgents");
  const file = plistFilePath(plistDir, label);
  let unloaded = false;
  if (options.unload && process.platform === "darwin" && typeof process.getuid === "function") {
    try {
      execFileSync("launchctl", ["bootout", `gui/${process.getuid()}/${label}`], { stdio: "ignore" });
      unloaded = true;
    } catch {
      // Not loaded.
    }
  }
  const existed = existsSync(file);
  if (existed) await rm(file, { force: true });
  return { label, plistPath: file, removed: existed, unloaded };
}

export function scheduleStatus(
  options: { label?: string; plistDir?: string; stateRoot?: string; checkLaunchctl?: boolean } = {},
) {
  const label = validateLabel(options.label ?? DEFAULT_SCHEDULE_LABEL);
  const plistDir = options.plistDir ?? path.join(homedir(), "Library", "LaunchAgents");
  const stateRoot = options.stateRoot ?? stateHome();
  const file = plistFilePath(plistDir, label);
  const installed = existsSync(file);
  let loaded = false;
  if (
    options.checkLaunchctl !== false &&
    process.platform === "darwin" &&
    typeof process.getuid === "function"
  ) {
    try {
      execFileSync("launchctl", ["print", `gui/${process.getuid()}/${label}`], { stdio: "ignore" });
      loaded = true;
    } catch {
      loaded = false;
    }
  }
  return {
    label,
    plistPath: file,
    installed,
    loaded,
    receiptsPath: receiptsPath(stateRoot),
    recentReceipts: readRecentReceipts(stateRoot, 10),
  };
}

export async function runScheduledOnce(
  options: CycleOptions & { trigger?: "periodic" | "manual" } = {},
) {
  const stateRoot = options.stateRoot ?? stateHome();
  const mode = options.mode ?? "observe";
  const trigger = options.trigger ?? "manual";
  const started = Date.now();
  try {
    const result = await cycle({ ...options, stateRoot, mode }, "cycle");
    const rec: PeriodicReceipt = {
      ranAt: new Date(started).toISOString(),
      trigger,
      mode,
      status: String((result as { status?: string }).status ?? "unknown"),
      incidents: typeof (result as { incidents?: unknown }).incidents === "number"
        ? (result as { incidents: number }).incidents
        : null,
      openAutoPrs: typeof (result as { openAutoPrs?: unknown }).openAutoPrs === "number"
        ? (result as { openAutoPrs: number }).openAutoPrs
        : null,
      durationMs: Date.now() - started,
      error: null,
    };
    const file = await appendPeriodicReceipt(stateRoot, rec);
    return { receipt: rec, receiptsPath: file, cycle: result };
  } catch (error) {
    const rec: PeriodicReceipt = {
      ranAt: new Date(started).toISOString(),
      trigger,
      mode,
      status: "error",
      incidents: null,
      openAutoPrs: null,
      durationMs: Date.now() - started,
      error: error instanceof Error ? error.message.slice(0, 200) : "Periodic run failed",
    };
    await appendPeriodicReceipt(stateRoot, rec);
    throw error;
  }
}
