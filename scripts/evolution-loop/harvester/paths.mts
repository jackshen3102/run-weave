import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
export interface SqliteStatement {
  run(...params: unknown[]): { changes: number; lastInsertRowid: number | bigint };
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
  iterate(...params: unknown[]): IterableIterator<unknown>;
}

export interface SqliteTransaction<T> {
  (): T;
  immediate(): T;
}

export interface SqliteDatabase {
  readonly open: boolean;
  pragma(source: string, options?: { simple?: boolean }): unknown;
  exec(sql: string): unknown;
  prepare(sql: string): SqliteStatement;
  transaction<T>(fn: () => T): SqliteTransaction<T>;
  close(): void;
}

export type SqliteDriver = new (
  filename: string,
  options?: { readonly?: boolean; fileMustExist?: boolean; timeout?: number },
) => SqliteDatabase;

import type {
  EvolutionSignalRecord,
  EvolutionSuiteName,
  HarvestSourceStats,
  LivingCaseOracleKind,
  LivingCaseOriginKind,
} from "../types.mts";

export function resolveEvolutionRepoRoot(startDir?: string): string {
  let dir = startDir ? path.resolve(startDir) : path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 10; i++) {
    if (fs.existsSync(path.join(dir, "pnpm-workspace.yaml")) && fs.existsSync(path.join(dir, "package.json"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return process.cwd();
}

export function assertOutsideGitRepo(targetPath: string, repoRoot = resolveEvolutionRepoRoot()): void {
  const resolvedTarget = path.resolve(targetPath);
  const resolvedRepo = path.resolve(repoRoot);
  const insideRepo = (p: string) => {
    const rel = path.relative(resolvedRepo, p);
    return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
  };
  if (insideRepo(resolvedTarget)) {
    throw new Error(`Refusing to write private evolution data inside git repository: ${resolvedTarget}`);
  }
  let ancestor = resolvedTarget;
  while (!fs.existsSync(ancestor)) {
    const parent = path.dirname(ancestor);
    if (parent === ancestor) break;
    ancestor = parent;
  }
  let real = ancestor;
  try { real = fs.realpathSync(ancestor); } catch { real = ancestor; }
  if (insideRepo(real)) {
    throw new Error(`Resolved private evolution destination points inside git repository: ${real}`);
  }
  for (let dir = real; ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, ".git"))) {
      throw new Error(`Refusing to write private evolution data inside Git checkout: ${resolvedTarget}`);
    }
    if (dir === path.dirname(dir)) break;
  }
}

export function loadBackendPackage<T>(pkgName: string, repoRoot = resolveEvolutionRepoRoot()): T {
  const anchors = [
    path.join(repoRoot, "backend", "package.json"),
    path.join(repoRoot, "package.json"),
    fileURLToPath(import.meta.url),
  ];
  for (const anchor of anchors) {
    if (!fs.existsSync(anchor)) continue;
    try { return createRequire(anchor)(pkgName) as T; } catch { /* next anchor */ }
  }
  throw new Error(`Unable to resolve package "${pkgName}". Run via \`pnpm --dir backend exec tsx ...\`.`);
}

let cachedSqliteDriver: SqliteDriver | null = null;
export function loadBetterSqlite3(repoRoot = resolveEvolutionRepoRoot()): SqliteDriver {
  if (!cachedSqliteDriver) {
    const envPkg = process.env.RUNWEAVE_BETTER_SQLITE3_PACKAGE_DIR?.trim();
    if (envPkg) {
      try {
        cachedSqliteDriver = loadBackendPackage<SqliteDriver>(envPkg, repoRoot);
      } catch {
        cachedSqliteDriver = loadBackendPackage<SqliteDriver>("better-sqlite3", repoRoot);
      }
    } else {
      cachedSqliteDriver = loadBackendPackage<SqliteDriver>("better-sqlite3", repoRoot);
    }
  }
  return cachedSqliteDriver;
}

export interface DiscoveredProductionSources {
  stateRoot: string;
  profileDir: string | null;
  qualityEvidenceDb: string | null;
  qualityPerfDb: string | null;
  supervisionDb: string | null;
  scheduledTasksDb: string | null;
  codeReviewStateJson: string | null;
  activityDb: string | null;
  sessionSearchDb: string | null;
  experienceDbs: string[];
  backendLogsDir: string | null;
  desktopIncidentsDir: string | null;
  runtimeStatusElectronJson: string | null;
  runtimeStatusTriageJson: string | null;
  runtimeStatusTriageDir: string | null;
}

export interface HarvestedIssueDraft {
  signal: EvolutionSignalRecord;
  failureClass: string;
  rootCauseKey: string;
  title: string;
  impactScore?: number;
}

export interface HarvestedLivingCandidate {
  caseId: string;
  suite: EvolutionSuiteName;
  source: string;
  originKind: LivingCaseOriginKind;
  oracleKind: LivingCaseOracleKind;
  isCoreAnchor?: boolean;
  fingerprint: string;
  title: string;
  description: string;
  group: string;
  occurredAt: string;
  expectedHealthy: boolean;
  oracle: Record<string, unknown>;
  snapshot: Record<string, unknown>;
}

export interface DomainHarvestOutput {
  reclassifiedReviewIssues?: string[];
  stats: HarvestSourceStats[];
  signals: EvolutionSignalRecord[];
  issues: HarvestedIssueDraft[];
  candidates: HarvestedLivingCandidate[];
  watermarks: Array<{ source: string; cursor: string; epoch?: string | null }>;
}

export function resolveEvolutionStateRoot(stateRoot?: string): string {
  return path.resolve(
    stateRoot?.trim() || process.env.RUNWEAVE_STATE_ROOT?.trim() || path.join(os.homedir(), ".runweave"),
  );
}

export function resolveEvolutionEvalHome(evalHome?: string, stateRoot?: string): string {
  return path.resolve(
    evalHome?.trim() || process.env.RUNWEAVE_EVAL_HOME?.trim() || path.join(resolveEvolutionStateRoot(stateRoot), "evals"),
  );
}

function statSafe(target: string): fs.Stats | null {
  try {
    return fs.statSync(target);
  } catch {
    return null;
  }
}

function isNonEmptyFile(filePath: string): boolean {
  const st = statSafe(filePath);
  return Boolean(st && st.isFile() && st.size > 0);
}

function isExistingDir(dirPath: string): boolean {
  const st = statSafe(dirPath);
  return Boolean(st && st.isDirectory());
}

const PROFILE_PROBE_FILES = [
  "quality-workflow/evidence.sqlite",
  "scheduled-tasks/scheduled-tasks.sqlite",
  "task-supervision/supervision.sqlite",
  "session-search/index.sqlite",
  "terminal-code-reviews/state.json",
];

export function resolveProfileDir(stateRoot: string, explicitProfileDir?: string): string | null {
  if (explicitProfileDir?.trim()) {
    const resolved = path.resolve(explicitProfileDir.trim());
    return isExistingDir(resolved) ? resolved : null;
  }
  const profilesRoot = path.join(stateRoot, "browser-profile");
  if (!isExistingDir(profilesRoot)) return null;
  let bestPath: string | null = null;
  let bestScore = -1;
  let bestMtime = -1;
  try {
    for (const entry of fs.readdirSync(profilesRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const candidate = path.join(profilesRoot, entry.name);
      let hits = 0;
      let totalSize = 0;
      let latestMtime = statSafe(candidate)?.mtimeMs ?? 0;
      for (const rel of PROFILE_PROBE_FILES) {
        const st = statSafe(path.join(candidate, rel));
        if (st && st.isFile() && st.size > 0) {
          hits += 1;
          totalSize += st.size;
          if (st.mtimeMs > latestMtime) latestMtime = st.mtimeMs;
        }
      }
      const score = hits * 1_000_000_000 + Math.min(totalSize, 900_000_000);
      if (score > bestScore || (score === bestScore && latestMtime > bestMtime)) {
        bestScore = score;
        bestMtime = latestMtime;
        bestPath = candidate;
      }
    }
  } catch {
    return null;
  }
  return bestPath;
}

function firstExistingFile(candidates: Array<string | null>): string | null {
  for (const candidate of candidates) {
    if (candidate && isNonEmptyFile(candidate)) return candidate;
  }
  return null;
}

function firstExistingDir(candidates: Array<string | null>): string | null {
  for (const candidate of candidates) {
    if (candidate && isExistingDir(candidate)) return candidate;
  }
  return null;
}

function discoverExperienceDbs(stateRoot: string, profileDir: string | null): string[] {
  const roots = [
    path.join(stateRoot, "experience", "production"),
    ...(profileDir ? [path.join(profileDir, "experience", "production")] : []),
  ];
  const found: Array<{ filePath: string; mtimeMs: number }> = [];
  const seen = new Set<string>();
  for (const base of roots) {
    if (!isExistingDir(base)) continue;
    try {
      for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name.startsWith("_")) continue;
        const dbPath = path.join(base, entry.name, "store.sqlite");
        if (seen.has(dbPath)) continue;
        const st = statSafe(dbPath);
        if (st && st.isFile() && st.size > 0) {
          seen.add(dbPath);
          found.push({ filePath: dbPath, mtimeMs: st.mtimeMs });
        }
      }
    } catch {
      // ignore unreadable experience root
    }
  }
  return found.sort((a, b) => b.mtimeMs - a.mtimeMs).map((item) => item.filePath);
}

export function discoverProductionSources(options?: {
  stateRoot?: string;
  profileDir?: string;
}): DiscoveredProductionSources {
  const stateRoot = resolveEvolutionStateRoot(options?.stateRoot);
  const profileDir = resolveProfileDir(stateRoot, options?.profileDir);
  const inProfile = (rel: string) => (profileDir ? path.join(profileDir, rel) : null);
  const inRoot = (rel: string) => path.join(stateRoot, rel);

  const runtimeStatusTriageDir = firstExistingDir([
    inRoot("runtime-status-triage"),
    inProfile("runtime-status-triage"),
  ]);

  return {
    stateRoot,
    profileDir,
    qualityEvidenceDb: firstExistingFile([inRoot("quality-workflow/evidence.sqlite"), inProfile("quality-workflow/evidence.sqlite")]),
    qualityPerfDb: firstExistingFile([inRoot("quality-workflow/perf-telemetry.sqlite"), inProfile("quality-workflow/perf-telemetry.sqlite")]),
    supervisionDb: firstExistingFile([inRoot("task-supervision/supervision.sqlite"), inProfile("task-supervision/supervision.sqlite")]),
    scheduledTasksDb: firstExistingFile([inRoot("scheduled-tasks/scheduled-tasks.sqlite"), inProfile("scheduled-tasks/scheduled-tasks.sqlite")]),
    codeReviewStateJson: firstExistingFile([
      inRoot("terminal-code-reviews/state.json"),
      inRoot("terminal/code-reviews/state.json"),
      inProfile("terminal-code-reviews/state.json"),
      inProfile("terminal/code-reviews/state.json"),
    ]),
    activityDb: firstExistingFile([inRoot("activity/activity.sqlite"), inProfile("activity/activity.sqlite")]),
    sessionSearchDb: firstExistingFile([inRoot("session-search/index.sqlite"), inProfile("session-search/index.sqlite")]),
    experienceDbs: discoverExperienceDbs(stateRoot, profileDir),
    backendLogsDir: firstExistingDir([inRoot("logs/backend"), inProfile("logs/backend")]),
    desktopIncidentsDir: firstExistingDir([inRoot("desktop-incidents"), inProfile("desktop-incidents")]),
    runtimeStatusElectronJson: firstExistingFile([inRoot("runtime-status/electron.json"), inProfile("runtime-status/electron.json")]),
    runtimeStatusTriageJson: firstExistingFile([
      inRoot("runtime-status-triage/state.json"),
      inProfile("runtime-status-triage/state.json"),
    ]),
    runtimeStatusTriageDir,
  };
}

export function openReadonlySqlite(dbPath: string | null | undefined): SqliteDatabase | null {
  if (!dbPath || !isNonEmptyFile(dbPath)) return null;
  try {
    const Driver = loadBetterSqlite3();
    return new Driver(dbPath, { readonly: true, fileMustExist: true, timeout: 5000 });
  } catch {
    return null;
  }
}

export function hasTable(db: SqliteDatabase, tableName: string): boolean {
  try {
    return Boolean(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type IN ('table','view') AND name = ? LIMIT 1").get(tableName),
    );
  } catch {
    return false;
  }
}

export function getTableColumns(db: SqliteDatabase, tableName: string): Set<string> {
  try {
    const rows = db.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{ name: string }>;
    return new Set(rows.map((r) => r.name));
  } catch {
    return new Set();
  }
}

export function safeJsonParse<T>(raw: unknown): T | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export function stableFingerprint(prefix: string, parts: ReadonlyArray<string | number | null | undefined>): string {
  const normalized = parts.map((p) => (p == null ? "" : String(p).trim().toLowerCase())).join("|");
  const digest = crypto.createHash("sha256").update(`${prefix}|${normalized}`).digest("hex").slice(0, 16);
  return `${prefix}:${digest}`;
}

export function makeLivingCaseId(suite: EvolutionSuiteName, fingerprint: string): string {
  const abbr = suite.split("-").map((w) => w[0] ?? "").join("").toUpperCase().slice(0, 4);
  const hash = crypto.createHash("sha256").update(`${suite}:${fingerprint}`).digest("hex").slice(0, 10);
  return `LV-${abbr}-${hash}`;
}

const REDACT_PATTERNS: Array<[RegExp, string]> = [
  [/\/Users\/[A-Za-z0-9._-]+/g, "<HOME>"],
  [/\/home\/[A-Za-z0-9._-]+/g, "<HOME>"],
  [/~\/\.runweave/g, "<RUNWEAVE_HOME>"],
  [/\b(?:sk|pk|ghp|gho|ghu|ghs|xoxb|xoxp|AKIA)[A-Za-z0-9_-]{12,}\b/g, "<REDACTED_TOKEN>"],
  [/Bearer\s+[A-Za-z0-9._-]{12,}/gi, "Bearer <REDACTED_TOKEN>"],
  [/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, "<REDACTED_EMAIL>"],
];

export function redactSensitiveText(text: string): string {
  let out = text;
  for (const [pattern, replacement] of REDACT_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

export function redactObject<T>(value: T, depth = 0): T {
  if (depth > 8 || value == null) return value;
  if (typeof value === "string") return redactSensitiveText(value) as T;
  if (Array.isArray(value)) return value.map((item) => redactObject(item, depth + 1)) as T;
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (/token|secret|password|authorization|api_?key|cookie/i.test(k) && typeof v === "string") {
        out[k] = "<REDACTED>";
      } else {
        out[k] = redactObject(v, depth + 1);
      }
    }
    return out as T;
  }
  return value;
}
