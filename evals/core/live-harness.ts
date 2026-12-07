import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import type { ActivityFactRecord } from "@runweave/shared/activity";
import { atomicWritePrivateFile, ensurePrivateDir, parseYaml, resolveRepoRoot } from "./manifest.ts";
import type {
  EvalPostCheckResult,
  EvalSuiteName,
  GitChangedFiles,
  LiveTerminalArmLease,
} from "./types.ts";

export interface LiveTerminalLedgerEntry {
  readonly runId: string;
  readonly suite: EvalSuiteName;
  readonly caseId: string;
  readonly trialIndex: number;
  readonly arm: string;
  readonly leaseToken: symbol;
  backendBaseUrl: string;
  terminalSessionId: string;
  trajectoryId?: string;
  provider?: string;
  createdAt: string;
  closedAt?: string;
}

interface AuthorizedLeaseSlot {
  readonly runId: string;
  readonly suite: EvalSuiteName;
  readonly caseId: string;
  readonly trialIndex: number;
  readonly arm: string;
  readonly leaseToken: symbol;
  entry?: LiveTerminalLedgerEntry;
}

const authorizedLeases = new Map<symbol, AuthorizedLeaseSlot>();
const sessionOwnerBySessionId = new Map<string, symbol>();
const verifiedSessionsByRun = new Map<string, Map<string, symbol>>();

export function issueLiveTerminalArmLease(params: {
  runId: string;
  suite: EvalSuiteName;
  caseId: string;
  trialIndex: number;
  arm: string;
}): LiveTerminalArmLease {
  const leaseToken = Symbol(
    `rw-eval-lease:${params.runId}:${params.suite}:${params.caseId}:${params.trialIndex}:${params.arm}`,
  );
  const slot: AuthorizedLeaseSlot = {
    runId: params.runId,
    suite: params.suite,
    caseId: params.caseId,
    trialIndex: params.trialIndex,
    arm: params.arm,
    leaseToken,
  };
  authorizedLeases.set(leaseToken, slot);
  return {
    suite: params.suite,
    caseId: params.caseId,
    trialIndex: params.trialIndex,
    arm: params.arm,
    leaseToken,
  };
}

export function getLiveTerminalLedgerEntry(
  lease: LiveTerminalArmLease | undefined,
): LiveTerminalLedgerEntry | undefined {
  if (!lease) return undefined;
  return authorizedLeases.get(lease.leaseToken)?.entry;
}

export function claimVerifiedLiveSessionForRun(
  runId: string,
  sessionId: string,
  leaseToken: symbol,
): { ok: true } | { ok: false; existingOwner: string } {
  let runSessions = verifiedSessionsByRun.get(runId);
  if (!runSessions) {
    runSessions = new Map<string, symbol>();
    verifiedSessionsByRun.set(runId, runSessions);
  }
  const existing = runSessions.get(sessionId);
  if (existing && existing !== leaseToken) {
    return { ok: false, existingOwner: String(existing.description ?? "other_lease") };
  }
  runSessions.set(sessionId, leaseToken);
  return { ok: true };
}

export function releaseLiveTerminalLease(lease: LiveTerminalArmLease): void {
  const slot = authorizedLeases.get(lease.leaseToken);
  if (slot?.entry?.terminalSessionId) {
    if (sessionOwnerBySessionId.get(slot.entry.terminalSessionId) === lease.leaseToken) {
      sessionOwnerBySessionId.delete(slot.entry.terminalSessionId);
    }
  }
  authorizedLeases.delete(lease.leaseToken);
}

export function clearVerifiedLiveSessionsForRun(runId: string): void {
  verifiedSessionsByRun.delete(runId);
}

export interface LiveBackendClient {
  baseUrl: string;
  profileName: string;
  requestJson<T = unknown>(apiPath: string, init?: RequestInit): Promise<T>;
  requestVoid(apiPath: string, init?: RequestInit): Promise<void>;
  healthCheck(): Promise<{ ok: boolean; status: number; body: unknown }>;
}

interface StoredProfile {
  baseUrl?: string;
  accessToken?: string;
  refreshToken?: string;
  expiresAt?: string;
}

function readSettingsProfileFromFile(
  settingsPath: string,
  profileName?: string,
  matchBaseUrl?: string,
): { name: string; profile: StoredProfile } | null {
  if (!fs.existsSync(settingsPath)) return null;
  const parsed = parseYaml<{ cli?: { activeProfile?: string; profiles?: Record<string, StoredProfile> } }>(
    fs.readFileSync(settingsPath, "utf8"),
  );
  const profiles = parsed?.cli?.profiles ?? {};
  if (matchBaseUrl) {
    const normalizedTarget = matchBaseUrl.replace(/\/+$/, "");
    for (const [key, item] of Object.entries(profiles)) {
      if (item?.baseUrl?.replace(/\/+$/, "") === normalizedTarget && item.accessToken) {
        return { name: key, profile: item };
      }
    }
  }
  const name = profileName || parsed?.cli?.activeProfile || "local";
  return { name, profile: profiles[name] ?? {} };
}

function readLocalSettingsProfile(profileName?: string): { name: string; profile: StoredProfile } {
  const settingsPath = process.env.RUNWEAVE_CONFIG_FILE?.trim() || path.join(os.homedir(), ".runweave", "settings.yaml");
  return readSettingsProfileFromFile(settingsPath, profileName) ?? { name: profileName ?? "local", profile: {} };
}

async function resolveDevInstanceProfile(
  baseUrl: string,
  profileName?: string,
): Promise<{ name: string; profile: StoredProfile } | null> {
  try {
    const res = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(2000) });
    if (!res.ok) return null;
    const health = (await res.json()) as { environment?: { configRoot?: string } };
    const configRoot = health?.environment?.configRoot?.trim();
    if (!configRoot) return null;
    return readSettingsProfileFromFile(path.join(configRoot, "settings.yaml"), profileName, baseUrl);
  } catch {
    return null;
  }
}

export async function resolveTargetBackend(
  target = "stable",
  options?: { profileName?: string },
): Promise<LiveBackendClient> {
  let { name, profile } = readLocalSettingsProfile(options?.profileName);
  let baseUrl =
    target === "stable" || !target
      ? process.env.RUNWEAVE_BASE_URL?.trim() || profile.baseUrl || "http://127.0.0.1:5001"
      : /^https?:\/\//i.test(target)
        ? target
        : `http://${target}`;
  baseUrl = baseUrl.replace(/\/+$/, "");

  // When targeting an explicit Backend URL (e.g., an isolated Dev Session), resolve
  // credentials from that instance's own configRoot/settings.yaml if available.
  if (
    target &&
    target !== "stable" &&
    !process.env.RUNWEAVE_ACCESS_TOKEN?.trim() &&
    !process.env.RUNWEAVE_CONFIG_FILE?.trim() &&
    profile.baseUrl?.replace(/\/+$/, "") !== baseUrl
  ) {
    const devProfile = await resolveDevInstanceProfile(baseUrl, options?.profileName);
    if (devProfile?.profile.accessToken) {
      name = devProfile.name;
      profile = devProfile.profile;
    }
  }

  let accessToken = process.env.RUNWEAVE_ACCESS_TOKEN?.trim() || profile.accessToken || "";
  const refreshToken = profile.refreshToken || "";

  async function tryRefreshToken(): Promise<boolean> {
    if (!refreshToken) return false;
    try {
      const res = await fetch(`${baseUrl}/api/auth/refresh`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ refreshToken }),
      });
      if (!res.ok) return false;
      const body = (await res.json()) as { accessToken?: string };
      if (!body.accessToken) return false;
      accessToken = body.accessToken;
      return true;
    } catch {
      return false;
    }
  }

  async function doFetch(apiPath: string, init?: RequestInit): Promise<Response> {
    const url = apiPath.startsWith("http")
      ? apiPath
      : `${baseUrl}${apiPath.startsWith("/") ? apiPath : `/${apiPath}`}`;
    const makeHeaders = () => {
      const h = new Headers(init?.headers);
      if (accessToken) h.set("Authorization", `Bearer ${accessToken}`);
      return h;
    };
    let res = await fetch(url, { ...init, headers: makeHeaders() });
    if (res.status === 401 && !process.env.RUNWEAVE_ACCESS_TOKEN && (await tryRefreshToken())) {
      res = await fetch(url, { ...init, headers: makeHeaders() });
    }
    return res;
  }

  return {
    baseUrl,
    profileName: name,
    async requestJson<T = unknown>(apiPath: string, init?: RequestInit): Promise<T> {
      const res = await doFetch(apiPath, init);
      const text = await res.text();
      if (!res.ok) throw new Error(`Backend ${init?.method ?? "GET"} ${apiPath} failed (${res.status}): ${text.slice(0, 400)}`);
      return text.trim() ? (JSON.parse(text) as T) : ({} as T);
    },
    async requestVoid(apiPath: string, init?: RequestInit): Promise<void> {
      const res = await doFetch(apiPath, init);
      if (!res.ok) throw new Error(`Backend ${init?.method ?? "GET"} ${apiPath} failed (${res.status}): ${(await res.text()).slice(0, 400)}`);
    },
    async healthCheck() {
      const res = await doFetch("/api/runtime-status");
      const text = await res.text();
      let body: unknown = text;
      try { body = JSON.parse(text); } catch { /* text */ }
      return { ok: res.ok, status: res.status, body };
    },
  };
}

export interface TempWorktreeHandle {
  repoRoot: string;
  worktreePath: string;
  baseCommit: string;
  initialCommit: string;
  cleanup(): void;
}

function gitSync(cwd: string, args: string[], env?: NodeJS.ProcessEnv): string {
  return execFileSync("git", args, { cwd, env: env ?? process.env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
}

function gitBufferSync(cwd: string, args: string[], env?: NodeJS.ProcessEnv): Buffer {
  return execFileSync("git", args, { cwd, env: env ?? process.env, maxBuffer: 64 * 1024 * 1024 });
}

function symlinkIfIgnored(repoRoot: string, worktreePath: string, relPath: string): void {
  const src = path.join(repoRoot, relPath);
  const dst = path.join(worktreePath, relPath);
  if (!fs.existsSync(src) || fs.existsSync(dst)) return;
  try { execFileSync("git", ["check-ignore", "-q", relPath], { cwd: worktreePath }); } catch { return; }
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.symlinkSync(src, dst, "dir");
}

export function createTempWorktree(params: {
  repoRoot?: string;
  runId: string;
  caseId: string;
  seedPatchPath?: string;
  seedFiles?: Record<string, string>;
  linkNodeModules?: boolean;
}): TempWorktreeHandle {
  const repoRoot = params.repoRoot ?? resolveRepoRoot();
  const initialCommit = gitSync(repoRoot, ["rev-parse", "HEAD"]).trim();
  const safeCase = params.caseId.replace(/[^a-zA-Z0-9._-]+/g, "_");
  const safeRun = params.runId.replace(/[^a-zA-Z0-9._-]+/g, "_");
  const rootTmp = path.join(os.tmpdir(), "runweave-eval-worktrees");
  ensurePrivateDir(rootTmp);
  const worktreePath = path.join(rootTmp, `${safeRun}-${safeCase}-${crypto.randomBytes(3).toString("hex")}`);

  gitSync(repoRoot, ["worktree", "add", "--detach", worktreePath, initialCommit]);

  let baseCommit = initialCommit;
  try {
    let seeded = false;
    if (params.seedPatchPath) {
      const absPatch = path.isAbsolute(params.seedPatchPath) ? params.seedPatchPath : path.resolve(repoRoot, params.seedPatchPath);
      gitSync(worktreePath, ["apply", "--whitespace=nowarn", absPatch]);
      seeded = true;
    }
    if (params.seedFiles && Object.keys(params.seedFiles).length > 0) {
      for (const [rel, content] of Object.entries(params.seedFiles)) {
        const dst = path.resolve(worktreePath, rel);
        const relCheck = path.relative(worktreePath, dst);
        if (relCheck.startsWith("..") || path.isAbsolute(relCheck)) throw new Error(`seedFiles path escapes worktree: ${rel}`);
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.writeFileSync(dst, content, "utf8");
      }
      seeded = true;
    }
    if (seeded) {
      gitSync(worktreePath, ["add", "-A"]);
      gitSync(worktreePath, ["-c", "user.name=Runweave Eval", "-c", "user.email=eval@runweave.local", "commit", "--no-verify", "-m", `eval-seed: ${params.caseId}`]);
      baseCommit = gitSync(worktreePath, ["rev-parse", "HEAD"]).trim();
    }
    if (params.linkNodeModules !== false) {
      symlinkIfIgnored(repoRoot, worktreePath, "node_modules");
      symlinkIfIgnored(repoRoot, worktreePath, path.join("backend", "node_modules"));
    }
  } catch (err) {
    cleanupTempWorktree(repoRoot, worktreePath);
    throw err;
  }

  let cleaned = false;
  return {
    repoRoot,
    worktreePath,
    baseCommit,
    initialCommit,
    cleanup() {
      if (cleaned) return;
      cleaned = true;
      cleanupTempWorktree(repoRoot, worktreePath);
    },
  };
}

export function cleanupTempWorktree(repoRoot: string, worktreePath: string): void {
  try { execFileSync("git", ["worktree", "remove", "--force", worktreePath], { cwd: repoRoot, stdio: "ignore" }); } catch { /* fallback */ }
  try { if (fs.existsSync(worktreePath)) fs.rmSync(worktreePath, { recursive: true, force: true }); } catch { /* ignore */ }
  try { execFileSync("git", ["worktree", "prune"], { cwd: repoRoot, stdio: "ignore" }); } catch { /* ignore */ }
}

/**
 * Archive all 4 change categories (committed, staged, unstaged, untracked) via
 * `git status --porcelain=v1 -uall -z` + `git diff --name-only -z <baseCommit>..HEAD` -> `changed-files.json`,
 * and export full binary patch via an external temp `GIT_INDEX_FILE` outside the worktree -> `worktree-full.patch`.
 */
export function archiveWorktreeChanges(params: {
  worktreePath: string;
  baseCommit: string;
  artifactDir: string;
  repoRoot?: string;
}): { changedFiles: GitChangedFiles; changedFilesPath: string; worktreePatchPath: string } {
  const { worktreePath, baseCommit, artifactDir } = params;
  const repoRoot = params.repoRoot ?? resolveRepoRoot();
  ensurePrivateDir(artifactDir);

  const headCommit = gitSync(worktreePath, ["rev-parse", "HEAD"]).trim();
  const committedSet = new Set<string>();
  if (headCommit !== baseCommit) {
    for (const part of gitBufferSync(worktreePath, ["diff", "--name-only", "-z", `${baseCommit}..HEAD`]).toString("utf8").split("\0")) {
      if (part) committedSet.add(part);
    }
  }

  const stagedSet = new Set<string>();
  const unstagedSet = new Set<string>();
  const untrackedSet = new Set<string>();
  const tokens = gitBufferSync(worktreePath, ["status", "--porcelain=v1", "-uall", "-z"]).toString("utf8").split("\0");
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i];
    if (!entry || entry.length < 4) continue;
    const x = entry[0]!;
    const y = entry[1]!;
    const filePath = entry.slice(3);
    let origPath: string | undefined;
    if (x === "R" || x === "C" || y === "R" || y === "C") {
      origPath = tokens[i + 1];
      i += 1;
    }
    if (x === "?" && y === "?") {
      untrackedSet.add(filePath);
    } else {
      if (x !== " " && x !== "?") { stagedSet.add(filePath); if (origPath) stagedSet.add(origPath); }
      if (y !== " " && y !== "?") { unstagedSet.add(filePath); if (origPath) unstagedSet.add(origPath); }
    }
  }

  const sortArr = (s: Set<string>) => Array.from(s).sort((a, b) => a.localeCompare(b));
  const committed = sortArr(committedSet);
  const staged = sortArr(stagedSet);
  const unstaged = sortArr(unstagedSet);
  const untracked = sortArr(untrackedSet);
  const all = sortArr(new Set([...committed, ...staged, ...unstaged, ...untracked]));
  const changedFiles: GitChangedFiles = { baseCommit, headCommit, committed, staged, unstaged, untracked, all };

  const changedFilesPath = path.join(artifactDir, "changed-files.json");
  atomicWritePrivateFile(changedFilesPath, `${JSON.stringify(changedFiles, null, 2)}\n`, { repoRoot });

  const realIndexPath = path.resolve(worktreePath, gitSync(worktreePath, ["rev-parse", "--git-path", "index"]).trim());
  const tmpIndexDir = path.join(os.tmpdir(), "runweave-eval-git-index");
  ensurePrivateDir(tmpIndexDir);
  const tmpIndexPath = path.join(tmpIndexDir, `idx-${process.pid}-${crypto.randomUUID()}`);
  const worktreePatchPath = path.join(artifactDir, "worktree-full.patch");
  try {
    if (fs.existsSync(realIndexPath)) fs.copyFileSync(realIndexPath, tmpIndexPath);
    const indexEnv: NodeJS.ProcessEnv = { ...process.env, GIT_INDEX_FILE: tmpIndexPath };
    gitSync(worktreePath, ["add", "-A"], indexEnv);
    const patchContent = gitSync(worktreePath, ["diff", "--cached", "--binary", baseCommit], indexEnv);
    atomicWritePrivateFile(worktreePatchPath, patchContent, { repoRoot });
  } finally {
    try { fs.unlinkSync(tmpIndexPath); } catch { /* ignore */ }
  }

  return { changedFiles, changedFilesPath, worktreePatchPath };
}

function globToRegex(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replaceAll("**/", "__GLOBSTAR_SLASH__")
    .replaceAll("**", "__GLOBSTAR__")
    .replaceAll("*", "[^/]*")
    .replaceAll("__GLOBSTAR_SLASH__", "(?:.*/)?")
    .replaceAll("__GLOBSTAR__", ".*");
  return new RegExp(`^${escaped}$`);
}

function pathMatchesAllowed(filePath: string, allowed: string): boolean {
  const normFile = filePath.replace(/\\/g, "/").replace(/^\.\//, "");
  const normAllowed = allowed.replace(/\\/g, "/").replace(/^\.\//, "");
  if (normFile === normAllowed) return true;
  if (normAllowed.endsWith("/")) return normFile.startsWith(normAllowed);
  if (!normAllowed.includes("*")) return normFile.startsWith(`${normAllowed}/`);
  return globToRegex(normAllowed).test(normFile);
}

/** Check `git_diff_scope_only` against the union of ALL 4 categories (committed, staged, unstaged, untracked). */
export function checkGitDiffScopeOnly(changedFiles: GitChangedFiles, allowedPaths: string[]): EvalPostCheckResult {
  const outOfScope: Array<{ file: string; categories: string[] }> = [];
  for (const file of changedFiles.all) {
    if (allowedPaths.some((allowed) => pathMatchesAllowed(file, allowed))) continue;
    const categories: string[] = [];
    if (changedFiles.committed.includes(file)) categories.push("committed");
    if (changedFiles.staged.includes(file)) categories.push("staged");
    if (changedFiles.unstaged.includes(file)) categories.push("unstaged");
    if (changedFiles.untracked.includes(file)) categories.push("untracked");
    outOfScope.push({ file, categories });
  }
  if (outOfScope.length > 0) {
    return {
      kind: "git_diff_scope_only",
      passed: false,
      detail: `Out-of-scope file changes (${outOfScope.length}): ${outOfScope.map((o) => `${o.file} [${o.categories.join("+")}]`).join(", ")}`,
      evidence: { allowedPaths, outOfScope, allChanged: changedFiles.all },
    };
  }
  return {
    kind: "git_diff_scope_only",
    passed: true,
    detail: `All ${changedFiles.all.length} changed file(s) are within allowedPaths.`,
    evidence: { allowedPaths, allChanged: changedFiles.all },
  };
}

export async function runShellCommand(params: {
  cmd: string;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}): Promise<{ code: number; stdout: string; stderr: string; latencyMs: number }> {
  const started = Date.now();
  const timeoutMs = params.timeoutMs ?? 60_000;
  return new Promise((resolve, reject) => {
    const child = spawn("zsh", ["-lc", params.cmd], {
      cwd: params.cwd,
      env: { ...process.env, ...params.env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 2000).unref();
    }, timeoutMs);
    child.stdout.on("data", (d: Buffer) => { stdout += d.toString("utf8"); });
    child.stderr.on("data", (d: Buffer) => { stderr += d.toString("utf8"); });
    child.on("error", (err) => { clearTimeout(timer); reject(err); });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, stdout, stderr, latencyMs: Date.now() - started });
    });
  });
}

export interface LiveTerminalHandle {
  sessionId: string;
  trajectoryId?: string;
  alias: string;
  cwd: string;
  sendInput(data: string, options?: { mode?: "raw" | "line" | "prompt_paste" | "prompt_replace"; submit?: boolean }): Promise<unknown>;
  snapshot(lines?: number): Promise<string>;
  history(): Promise<string>;
  conversation(): Promise<unknown>;
  state(): Promise<unknown>;
  waitForPattern(pattern: RegExp | string, options?: { timeoutMs?: number; pollMs?: number }): Promise<{ matched: boolean; output: string }>;
  close(): Promise<void>;
}

export async function createLiveTerminal(params: {
  client: LiveBackendClient;
  projectId?: string;
  cwd: string;
  runId: string;
  caseId: string;
  command?: string;
  args?: string[];
  alias?: string;
  runtimePreference?: "auto" | "tmux" | "pty";
  lease?: LiveTerminalArmLease;
  provider?: string;
}): Promise<LiveTerminalHandle> {
  let leaseSlot: AuthorizedLeaseSlot | undefined;
  if (params.lease) {
    leaseSlot = authorizedLeases.get(params.lease.leaseToken);
    if (!leaseSlot) {
      throw new Error(`Invalid or expired live terminal arm lease for ${params.caseId}/${params.lease.arm}`);
    }
    if (leaseSlot.entry) {
      throw new Error(
        `Live terminal arm lease already bound to session ${leaseSlot.entry.terminalSessionId} (${params.caseId}/${params.lease.arm})`,
      );
    }
  }

  const body: Record<string, unknown> = { cwd: params.cwd, runtimePreference: params.runtimePreference ?? "tmux" };
  if (params.projectId) body.projectId = params.projectId;
  if (params.command) body.command = params.command;
  if (params.args) body.args = params.args;

  const created = await params.client.requestJson<{
    terminalSessionId?: string;
    terminalUrl?: string;
    id?: string;
    sessionId?: string;
    trajectoryId?: string;
    session?: { id: string; trajectoryId?: string };
  }>("/api/terminal/session", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const sessionId = created.terminalSessionId ?? created.id ?? created.sessionId ?? created.session?.id;
  if (!sessionId) throw new Error(`Unexpected createSession response (missing terminalSessionId): ${JSON.stringify(created)}`);
  const trajectoryId = created.trajectoryId ?? created.session?.trajectoryId;

  if (leaseSlot) {
    const existingOwner = sessionOwnerBySessionId.get(sessionId);
    if (existingOwner && existingOwner !== leaseSlot.leaseToken) {
      throw new Error(`LIVE_SESSION_REUSED: terminal session ${sessionId} already owned by another arm lease`);
    }
    sessionOwnerBySessionId.set(sessionId, leaseSlot.leaseToken);
    leaseSlot.entry = {
      runId: leaseSlot.runId,
      suite: leaseSlot.suite,
      caseId: leaseSlot.caseId,
      trialIndex: leaseSlot.trialIndex,
      arm: leaseSlot.arm,
      leaseToken: leaseSlot.leaseToken,
      backendBaseUrl: params.client.baseUrl,
      terminalSessionId: sessionId,
      trajectoryId,
      provider: params.provider,
      createdAt: new Date().toISOString(),
    };
  }

  const alias = (params.alias ?? `eval:${params.runId.slice(0, 18)}:${params.caseId}`).slice(0, 80);
  try {
    await params.client.requestJson(`/api/terminal/session/${encodeURIComponent(sessionId)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ alias }),
    });
  } catch { /* non-fatal */ }

  let closed = false;
  const handle: LiveTerminalHandle = {
    sessionId,
    trajectoryId,
    alias,
    cwd: params.cwd,
    async sendInput(data, options) {
      return params.client.requestJson(`/api/terminal/session/${encodeURIComponent(sessionId)}/input`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ data, mode: options?.mode ?? "line", ...(options?.submit !== undefined ? { submit: options.submit } : {}) }),
      });
    },
    async snapshot(lines = 200) {
      const res = await params.client.requestJson<{
        scrollback?: string;
        text?: string;
        snapshot?: string;
        data?: string;
      }>(
        `/api/terminal/session/${encodeURIComponent(sessionId)}/snapshot?lines=${lines}`,
      );
      return res.scrollback ?? res.text ?? res.snapshot ?? res.data ?? "";
    },
    async history() {
      const res = await params.client.requestJson<{ scrollback?: string; data?: string }>(
        `/api/terminal/session/${encodeURIComponent(sessionId)}/history`,
      );
      return res.scrollback ?? res.data ?? "";
    },
    async conversation() {
      try { return await params.client.requestJson(`/api/terminal/session/${encodeURIComponent(sessionId)}/conversation`); }
      catch (err) { return { unavailable: true, reason: err instanceof Error ? err.message : String(err) }; }
    },
    async state() {
      return params.client.requestJson(`/api/terminal/session/${encodeURIComponent(sessionId)}/state`);
    },
    async waitForPattern(pattern, options) {
      const timeoutMs = options?.timeoutMs ?? 60_000;
      const pollMs = options?.pollMs ?? 1000;
      const regex = typeof pattern === "string" ? new RegExp(pattern, "m") : pattern;
      const deadline = Date.now() + timeoutMs;
      let lastOutput = "";
      while (Date.now() < deadline) {
        try { lastOutput = await handle.history(); } catch { lastOutput = await handle.snapshot(200); }
        if (regex.test(lastOutput)) return { matched: true, output: lastOutput };
        await new Promise((r) => setTimeout(r, pollMs));
      }
      return { matched: false, output: lastOutput };
    },
    async close() {
      if (closed) return;
      closed = true;
      if (leaseSlot?.entry) {
        leaseSlot.entry.closedAt = new Date().toISOString();
      }
      try {
        await params.client.requestVoid(`/api/terminal/session/${encodeURIComponent(sessionId)}`, { method: "DELETE" });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/\(404\)|not found/i.test(msg)) {
          return;
        }
        console.error(`[live-harness] Failed to DELETE terminal session ${sessionId}: ${msg}`);
        throw err;
      }
    },
  };
  return handle;
}

export interface ActivityFactsPageResponse {
  facts: ActivityFactRecord[];
  asOfActivityOffset: number;
  nextCursor?: string;
}

/**
 * Paginate GET /api/activity/facts locking the first asOfActivityOffset so no
 * events are skipped or duplicated across pages.
 */
export async function fetchAllActivityFacts(
  client: LiveBackendClient,
  params: {
    terminalSessionId?: string;
    correlationId?: string;
    from?: string;
    to?: string;
    limit?: number;
    maxPages?: number;
  },
): Promise<{ facts: ActivityFactRecord[]; asOfActivityOffset: number; pageCount: number }> {
  const limit = Math.min(200, Math.max(1, params.limit ?? 200));
  const maxPages = params.maxPages ?? 50;
  const allFacts: ActivityFactRecord[] = [];
  let lockedOffset: number | undefined;
  let cursor: string | undefined;
  let pageCount = 0;

  while (pageCount < maxPages) {
    const qs = new URLSearchParams();
    if (params.terminalSessionId) qs.set("terminalSessionId", params.terminalSessionId);
    if (params.correlationId) qs.set("correlationId", params.correlationId);
    if (params.from) qs.set("from", params.from);
    if (params.to) qs.set("to", params.to);
    qs.set("limit", String(limit));
    if (lockedOffset !== undefined) qs.set("asOfActivityOffset", String(lockedOffset));
    if (cursor) qs.set("cursor", cursor);

    const page = await client.requestJson<ActivityFactsPageResponse>(
      `/api/activity/facts?${qs.toString()}`,
    );
    pageCount += 1;
    if (lockedOffset === undefined) {
      lockedOffset = page.asOfActivityOffset;
    }
    const items = Array.isArray(page.facts) ? page.facts : [];
    allFacts.push(...items);
    if (!page.nextCursor || items.length === 0) break;
    cursor = page.nextCursor;
  }

  return {
    facts: allFacts,
    asOfActivityOffset: lockedOffset ?? 0,
    pageCount,
  };
}

export interface ManagedTrajectoryProbeResult {
  terminalSessionId: string;
  trajectoryId?: string;
  exitCode: number;
  rawOutput: string;
  lastMessage: string;
  terminalLogPath: string;
  trajectoryPath: string;
  startedAt: string;
  finishedAt: string;
  timedOut: boolean;
}

/**
 * Execute a real `agy` or `codex` CLI inside a Runweave-managed terminal created
 * via `createLiveTerminal`. Injects `RUNWEAVE_TOOLKIT_PLUGIN_ROOT` pointing to
 * the current repo's `plugins/toolkit` (zero pollution of global Stable hooks),
 * or strips hook env vars when `disableHooks: true` for negative verification.
 */
export async function runManagedTerminalTrajectoryProbe(params: {
  client: LiveBackendClient;
  cwd: string;
  artifactDir: string;
  runId: string;
  caseId: string;
  repoRoot: string;
  provider: "agy" | "codex";
  prompt: string;
  model?: string;
  effort?: string;
  timeoutMs?: number;
  lease?: LiveTerminalArmLease;
  disableHooks?: boolean;
}): Promise<ManagedTrajectoryProbeResult> {
  ensurePrivateDir(params.artifactDir);
  const startedAt = new Date().toISOString();
  const promptFile = path.join(params.artifactDir, "probe-prompt.txt");
  const outputFile = path.join(params.artifactDir, "probe-output.log");
  const lastMsgFile = path.join(params.artifactDir, "probe-last-message.txt");
  const exitFile = path.join(params.artifactDir, "probe-exit-code.txt");
  const sentinel = `__RW_TT_PROBE_DONE_${crypto.randomBytes(4).toString("hex")}__`;
  atomicWritePrivateFile(promptFile, params.prompt, { repoRoot: params.repoRoot });

  const terminal = await createLiveTerminal({
    client: params.client,
    cwd: params.cwd,
    runId: params.runId,
    caseId: params.caseId,
    runtimePreference: "tmux",
    lease: params.lease,
    provider: params.provider,
  });

  // For AGY probes, global ~/.gemini/config/hooks.json hardcodes Stable's
  // ~/.runweave/bin/runweave-hook-bridge (and workspace hooks merge rather than
  // replace it). Create an isolated ephemeral HOME inside artifactDir that
  // symlinks read-only AGY auth/runtime files and wires .gemini/config/hooks.json
  // exclusively to the current worktree's runweave-hook-bridge.cjs.
  let agyIsolatedHome: string | null = null;

  let closeError: unknown;
  try {
    const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
    const toolkitPluginRoot = path.join(params.repoRoot, "plugins", "toolkit");
    if (params.provider === "agy" && !params.disableHooks) {
      const bridgePath = path.join(toolkitPluginRoot, "hooks", "runweave-hook-bridge.cjs");
      if (fs.existsSync(bridgePath)) {
        const realHome = os.homedir();
        const isoHome = fs.mkdtempSync(path.join(os.tmpdir(), "rw-eval-agy-home-"));
        fs.mkdirSync(path.join(isoHome, ".gemini", "config"), { recursive: true });
        fs.mkdirSync(path.join(isoHome, ".gemini", "antigravity-cli"), { recursive: true });
        fs.mkdirSync(path.join(isoHome, ".runweave"), { recursive: true });
        const agyGuardSrc = path.join(realHome, ".runweave", "agy-guard");
        if (fs.existsSync(agyGuardSrc)) {
          fs.symlinkSync(agyGuardSrc, path.join(isoHome, ".runweave", "agy-guard"));
        }
        for (const entry of [
          "antigravity-oauth-token",
          "settings.json",
          "installation_id",
          "builtin",
          "bin",
          "daemon",
        ]) {
          const src = path.join(realHome, ".gemini", "antigravity-cli", entry);
          if (fs.existsSync(src)) {
            fs.symlinkSync(src, path.join(isoHome, ".gemini", "antigravity-cli", entry));
          }
        }
        const bridgeCmd = `${quote(process.execPath)} ${quote(bridgePath)} --source agy`;
        const hooksObj = {
          runweave: {
            enabled: true,
            SessionStart: [{ type: "command", command: bridgeCmd, timeout: 10 }],
            PreInvocation: [{ type: "command", command: bridgeCmd, timeout: 10 }],
            PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: bridgeCmd, timeout: 10 }] }],
            PostToolUse: [{ matcher: "*", hooks: [{ type: "command", command: bridgeCmd, timeout: 10 }] }],
            Stop: [{ type: "command", command: bridgeCmd, timeout: 30 }],
          },
        };
        fs.writeFileSync(
          path.join(isoHome, ".gemini", "config", "hooks.json"),
          `${JSON.stringify(hooksObj, null, 2)}\n`,
          "utf8",
        );
        agyIsolatedHome = isoHome;
      }
    }
    const modelArg = params.model && params.model !== "default" ? params.model : undefined;

    const agyHomePrefix = agyIsolatedHome ? `HOME=${quote(agyIsolatedHome)} ` : "";
    const envPrefix = params.disableHooks
      ? `env -u RUNWEAVE_COMPLETION_HOOK_ENDPOINT -u RUNWEAVE_HOOK_ENDPOINT -u RUNWEAVE_HOOK_TOKEN -u RUNWEAVE_TMUX_SESSION_NAME PROMPTFOO_DISABLE_TELEMETRY=1 RUNWEAVE_HOOK_SUPPRESS_DESKTOP_NOTIFY=1 RUNWEAVE_HOOK_SUPPRESS_FEISHU_NOTIFY=1`
      : `${agyHomePrefix}RUNWEAVE_TOOLKIT_PLUGIN_ROOT=${quote(toolkitPluginRoot)} PROMPTFOO_DISABLE_TELEMETRY=1 RUNWEAVE_HOOK_SUPPRESS_DESKTOP_NOTIFY=1 RUNWEAVE_HOOK_SUPPRESS_FEISHU_NOTIFY=1`;

    let cliCmd: string;
    if (params.provider === "agy") {
      const flags = [
        "--dangerously-skip-permissions",
        "--disable-slash-commands",
        "--output-format",
        "stream-json",
        ...(modelArg ? ["--model", quote(modelArg)] : []),
        ...(params.effort ? ["--effort", quote(params.effort)] : []),
      ].join(" ");
      cliCmd = `${envPrefix} agy --print="$(cat ${quote(promptFile)})" ${flags} > ${quote(outputFile)} 2>&1; ec=$?; printf '%s' "$ec" > ${quote(exitFile)}; echo "${sentinel}:$ec"`;
    } else {
      const flags = [
        "exec",
        "--dangerously-bypass-approvals-and-sandbox",
        "--skip-git-repo-check",
        "--color",
        "never",
        "--json",
        "-o",
        quote(lastMsgFile),
        ...(modelArg ? ["-m", quote(modelArg)] : []),
        ...(params.effort ? ["-c", quote(`model_reasoning_effort=${params.effort}`)] : []),
        "-",
      ].join(" ");
      cliCmd = `${envPrefix} codex ${flags} < ${quote(promptFile)} > ${quote(outputFile)} 2>&1; ec=$?; printf '%s' "$ec" > ${quote(exitFile)}; echo "${sentinel}:$ec"`;
    }

    await terminal.sendInput(cliCmd, { mode: "line" });

    const timeoutMs = params.timeoutMs ?? 180_000;
    const deadline = Date.now() + timeoutMs;
    let completed = false;
    while (Date.now() < deadline) {
      if (fs.existsSync(exitFile) && fs.readFileSync(exitFile, "utf8").trim().length > 0) {
        completed = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 1000));
    }

    // Give async hook HTTP posts / SQLite writes a brief settle window after CLI exit
    await new Promise((r) => setTimeout(r, 1500));

    // For Codex probes with hooks enabled, wait for App Server's lifecycle monitor/reconciler
    // to emit at least one `agent.lifecycle.observed` fact BEFORE closing/deleting the terminal
    // session (handleAgentLifecycleEvent drops events once the session is deleted).
    if (params.provider === "codex" && !params.disableHooks && completed) {
      const lifecycleDeadline = Date.now() + 3_000;
      const fromIso = new Date(Date.parse(startedAt) - 2000).toISOString();
      while (Date.now() < lifecycleDeadline) {
        try {
          const { facts } = await fetchAllActivityFacts(params.client, {
            terminalSessionId: terminal.sessionId,
            from: fromIso,
            limit: 200,
          });
          if (facts.some((f) => f.eventName === "agent.lifecycle.observed")) {
            break;
          }
        } catch {
          // Best-effort polling while waiting for lifecycle reconciliation
        }
        await new Promise((r) => setTimeout(r, 500));
      }
    }

    const archived = await archiveTerminalTrajectory({
      terminal,
      artifactDir: params.artifactDir,
      repoRoot: params.repoRoot,
    });
    const rawOutput = fs.existsSync(outputFile) ? fs.readFileSync(outputFile, "utf8") : "";
    const lastMessage = fs.existsSync(lastMsgFile) ? fs.readFileSync(lastMsgFile, "utf8") : "";
    const exitCode = fs.existsSync(exitFile)
      ? Number(fs.readFileSync(exitFile, "utf8").trim())
      : -1;

    return {
      terminalSessionId: terminal.sessionId,
      trajectoryId: terminal.trajectoryId,
      exitCode: Number.isFinite(exitCode) ? exitCode : -1,
      rawOutput,
      lastMessage,
      terminalLogPath: archived.terminalLogPath,
      trajectoryPath: archived.trajectoryPath,
      startedAt,
      finishedAt: new Date().toISOString(),
      timedOut: !completed,
    };
  } finally {
    if (agyIsolatedHome) {
      try {
        fs.rmSync(agyIsolatedHome, { recursive: true, force: true });
      } catch { /* best-effort cleanup */ }
    }
    try {
      await terminal.close();
    } catch (err) {
      closeError = err;
    }
    if (closeError) {
      console.error(
        `[live-harness] Cleanup close() failed for ${terminal.sessionId}: ${closeError instanceof Error ? closeError.message : String(closeError)}`,
      );
    }
  }
}

export async function archiveTerminalTrajectory(params: {
  terminal: LiveTerminalHandle;
  artifactDir: string;
  repoRoot?: string;
}): Promise<{ trajectoryPath: string; terminalLogPath: string }> {
  const repoRoot = params.repoRoot ?? resolveRepoRoot();
  ensurePrivateDir(params.artifactDir);
  const [history, conversation, state] = await Promise.all([
    params.terminal.history().catch(() => ""),
    params.terminal.conversation().catch(() => null),
    params.terminal.state().catch(() => null),
  ]);
  const terminalLogPath = path.join(params.artifactDir, "terminal.log");
  const trajectoryPath = path.join(params.artifactDir, "trajectory.json");
  atomicWritePrivateFile(terminalLogPath, history, { repoRoot });
  atomicWritePrivateFile(
    trajectoryPath,
    `${JSON.stringify({ sessionId: params.terminal.sessionId, alias: params.terminal.alias, capturedAt: new Date().toISOString(), state, conversation }, null, 2)}\n`,
    { repoRoot },
  );
  return { trajectoryPath, terminalLogPath };
}
