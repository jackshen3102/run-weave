import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile, execFileSync, spawn } from "node:child_process";
import { ConfigurationStore, resolveConfigurationContext } from "@runweave/config-node";
import type { ActivityFactDto } from "@runweave/shared/activity";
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

export interface VerifiedIsolatedDevSessionTarget {
  origin: string;
  baseUrl: string;
  port: number;
  instanceId: string;
  configRoot: string;
  sourceRevision: string | null;
  sourceDirty: boolean | null;
}

const INSTANCE_ID_PATTERN = /^[a-zA-Z0-9._-]{1,80}$/;

function resolveRealOrAbsolute(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

/**
 * Mandatory pre-write isolation gate for live_terminal evaluations and harness-evolution drills.
 * Rejects omitted targets, "stable", non-dev backends, Stable configRoot (~/.runweave),
 * non-dedicated ownership, or mismatched source revisions BEFORE any write occurs.
 */
export async function assertIsolatedDevSessionTarget(
  target: string | undefined,
  options?: { expectedRepoHead?: string; requireCleanSource?: boolean; repoRoot?: string },
): Promise<VerifiedIsolatedDevSessionTarget> {
  const trimmed = target?.trim() ?? "";
  if (!trimmed || trimmed.toLowerCase() === "stable") {
    throw new Error(
      "ISOLATION_GATE_REJECTED: Refusing write to omitted or 'stable' target; supply a dedicated Dev Session URL via --target.",
    );
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(/^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`);
  } catch {
    throw new Error(`ISOLATION_GATE_REJECTED: Invalid target URL "${trimmed}".`);
  }
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    throw new Error(`ISOLATION_GATE_REJECTED: Unsupported target protocol "${parsedUrl.protocol}".`);
  }
  const origin = parsedUrl.origin;
  const port = Number(parsedUrl.port || (parsedUrl.protocol === "https:" ? 443 : 80));
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`ISOLATION_GATE_REJECTED: Invalid port in target "${origin}".`);
  }

  let health: {
    status?: string;
    sourceRevision?: string;
    sourceDirty?: boolean;
    environment?: { kind?: string; instanceId?: string; configRoot?: string };
  };
  try {
    const res = await fetch(`${origin}/health`, { signal: AbortSignal.timeout(5_000) });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    health = (await res.json()) as typeof health;
  } catch (err) {
    throw new Error(
      `ISOLATION_GATE_REJECTED: Failed to read ${origin}/health: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (health.environment?.kind !== "dev") {
    throw new Error(
      `ISOLATION_GATE_REJECTED: Target ${origin} reported environment.kind="${String(health.environment?.kind ?? "missing")}", expected "dev".`,
    );
  }

  const instanceId = health.environment.instanceId?.trim() ?? "";
  if (!instanceId || instanceId.toLowerCase() === "stable" || !INSTANCE_ID_PATTERN.test(instanceId)) {
    throw new Error(
      `ISOLATION_GATE_REJECTED: Target ${origin} reported invalid environment.instanceId="${instanceId}".`,
    );
  }

  const rawConfigRoot = health.environment.configRoot?.trim() ?? "";
  if (!rawConfigRoot || !fs.existsSync(rawConfigRoot)) {
    throw new Error(
      `ISOLATION_GATE_REJECTED: Target ${origin} reported missing or nonexistent configRoot="${rawConfigRoot}".`,
    );
  }
  const realConfigRoot = fs.realpathSync(rawConfigRoot);
  const stableRoot = resolveRealOrAbsolute(path.join(os.homedir(), ".runweave"));
  if (realConfigRoot === stableRoot) {
    throw new Error(
      `ISOLATION_GATE_REJECTED: Target ${origin} configRoot resolves to Stable root "${stableRoot}".`,
    );
  }

  const canonicalDevSessionRoot = path.join(stableRoot, "dev-sessions", instanceId);
  const tmpRoot = resolveRealOrAbsolute(os.tmpdir());
  const isCanonicalDevSession = realConfigRoot === canonicalDevSessionRoot;
  const isOutsideStable =
    realConfigRoot !== stableRoot && !realConfigRoot.startsWith(`${stableRoot}${path.sep}`);
  const isIsolatedTempRoot =
    isOutsideStable &&
    (realConfigRoot.startsWith(`${tmpRoot}${path.sep}`) ||
      path.basename(realConfigRoot).includes(instanceId));

  if (!isCanonicalDevSession && !isIsolatedTempRoot) {
    throw new Error(
      `ISOLATION_GATE_REJECTED: Target ${origin} configRoot="${realConfigRoot}" is not under ~/.runweave/dev-sessions/${instanceId} or an isolated temporary root.`,
    );
  }

  const repoRoot = options?.repoRoot ?? resolveRepoRoot();
  let devStatusRaw: string;
  try {
    devStatusRaw = execFileSync(
      "pnpm",
      ["--silent", "dev:status", "--session", instanceId, "--json"],
      { cwd: repoRoot, encoding: "utf8", timeout: 30_000, stdio: ["ignore", "pipe", "pipe"] },
    );
  } catch (err) {
    throw new Error(
      `ISOLATION_GATE_REJECTED: Failed to verify dev:status for session "${instanceId}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  let devStatus: {
    state?: string;
    devSessionId?: string;
    source?: { revision?: string; dirty?: boolean };
    services?: { backend?: { ownership?: string; url?: string } };
  };
  try {
    devStatus = JSON.parse(devStatusRaw) as typeof devStatus;
  } catch {
    throw new Error(
      `ISOLATION_GATE_REJECTED: Invalid JSON from dev:status for session "${instanceId}".`,
    );
  }

  let statusBackendOrigin = "";
  try {
    statusBackendOrigin = new URL(String(devStatus.services?.backend?.url ?? "")).origin;
  } catch {
    statusBackendOrigin = "";
  }

  if (
    devStatus.state !== "ready" ||
    devStatus.devSessionId !== instanceId ||
    devStatus.services?.backend?.ownership !== "dedicated" ||
    statusBackendOrigin !== origin
  ) {
    throw new Error(
      `ISOLATION_GATE_REJECTED: dev:status mismatch for "${instanceId}" (state=${String(devStatus.state)}, ownership=${String(devStatus.services?.backend?.ownership)}, url=${String(devStatus.services?.backend?.url)} vs ${origin}).`,
    );
  }

  const sourceRevision =
    typeof health.sourceRevision === "string" && health.sourceRevision.trim()
      ? health.sourceRevision.trim()
      : null;
  const sourceDirty =
    typeof health.sourceDirty === "boolean"
      ? health.sourceDirty
      : typeof devStatus.source?.dirty === "boolean"
        ? devStatus.source.dirty
        : null;

  let expectedHead = options?.expectedRepoHead?.trim() ?? "";
  if (!expectedHead) {
    try {
      expectedHead = execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: repoRoot,
        encoding: "utf8",
        timeout: 10_000,
        stdio: ["ignore", "pipe", "pipe"],
      }).trim();
    } catch (err) {
      throw new Error(
        `ISOLATION_GATE_REJECTED: Failed to resolve expected git HEAD for repo "${repoRoot}": ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  if (!expectedHead) {
    throw new Error(
      `ISOLATION_GATE_REJECTED: Could not resolve non-empty git HEAD for repo "${repoRoot}".`,
    );
  }
  if (sourceRevision !== expectedHead) {
    throw new Error(
      `ISOLATION_GATE_REJECTED: Target ${origin} sourceRevision="${String(sourceRevision)}" does not match expected HEAD "${expectedHead}".`,
    );
  }
  if (!devStatus.source?.revision || devStatus.source.revision !== expectedHead) {
    throw new Error(
      `ISOLATION_GATE_REJECTED: dev:status source.revision="${String(devStatus.source?.revision ?? "missing")}" does not match expected HEAD "${expectedHead}".`,
    );
  }
  if (options?.requireCleanSource && (sourceDirty !== false || devStatus.source?.dirty !== false)) {
    throw new Error(
      `ISOLATION_GATE_REJECTED: Target ${origin} is dirty (health.sourceDirty=${String(sourceDirty)}, status.dirty=${String(devStatus.source?.dirty)}).`,
    );
  }

  return {
    origin,
    baseUrl: origin,
    port,
    instanceId,
    configRoot: realConfigRoot,
    sourceRevision,
    sourceDirty,
  };
}

/**
 * Explicit instance-binding CLI flags for `rw` subprocesses targeting a verified dedicated Dev Session.
 * Never rely on RUNWEAVE_BASE_URL (which standard `rw` CLI does not read for baseUrl selection).
 */
export function buildIsolatedRwArgs(
  verifiedTarget: Pick<VerifiedIsolatedDevSessionTarget, "instanceId" | "configRoot" | "port">,
): string[] {
  return [
    "--instance",
    verifiedTarget.instanceId,
    "--config-dir",
    verifiedTarget.configRoot,
    "--backend-port",
    String(verifiedTarget.port),
  ];
}

export function resolveRunweaveCliCommand(repoRoot?: string): { bin: string; prefixArgs: string[] } {
  const root = repoRoot ?? resolveRepoRoot();
  // Prefer the unbound workspace CLI over ambient RUNWEAVE_CLI_BIN / `rw` shims,
  // because installed shims (bound-cli.cjs) hardcode `--instance stable` and
  // trigger CONFIG_ARGUMENT_CONFLICT when passed explicit `--instance <devId>`.
  const localDist = path.join(root, "packages", "runweave-cli", "dist", "index.js");
  if (fs.existsSync(localDist)) {
    return { bin: process.execPath, prefixArgs: [localDist] };
  }
  const tsxBin = path.join(root, "backend", "node_modules", ".bin", "tsx");
  const localSrc = path.join(root, "packages", "runweave-cli", "src", "index.ts");
  if (fs.existsSync(tsxBin) && fs.existsSync(localSrc)) {
    return { bin: tsxBin, prefixArgs: [localSrc] };
  }
  const envBin = process.env.RUNWEAVE_CLI_BIN?.trim();
  if (envBin) {
    return { bin: envBin, prefixArgs: [] };
  }
  return { bin: "rw", prefixArgs: [] };
}

export function runIsolatedRwJson<T = unknown>(params: {
  verifiedTarget: VerifiedIsolatedDevSessionTarget;
  args: string[];
  cwd: string;
  repoRoot?: string;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}): T {
  const { bin, prefixArgs } = resolveRunweaveCliCommand(params.repoRoot);
  const fullArgs = [
    ...prefixArgs,
    ...params.args,
    ...buildIsolatedRwArgs(params.verifiedTarget),
  ];
  if (!fullArgs.includes("--json")) fullArgs.push("--json");
  const childEnv: NodeJS.ProcessEnv = { ...process.env };
  delete childEnv.RUNWEAVE_BASE_URL;
  delete childEnv.RUNWEAVE_CONFIG_FILE;
  delete childEnv.RUNWEAVE_CONFIG_DIR;
  delete childEnv.RUNWEAVE_INSTANCE;
  delete childEnv.RUNWEAVE_ACCESS_TOKEN;
  delete childEnv.RUNWEAVE_TERMINAL_SESSION_ID;
  delete childEnv.RUNWEAVE_TERMINAL_PANEL_ID;
  delete childEnv.TMUX_PANE;
  Object.assign(childEnv, params.env ?? {});
  const stdout = execFileSync(bin, fullArgs, {
    cwd: params.cwd,
    env: childEnv,
    encoding: "utf8",
    timeout: params.timeoutMs ?? 60_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  return JSON.parse(stdout) as T;
}

export async function runIsolatedRwJsonAsync<T = unknown>(params: {
  verifiedTarget: VerifiedIsolatedDevSessionTarget;
  args: string[];
  cwd: string;
  repoRoot?: string;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}): Promise<T> {
  const { bin, prefixArgs } = resolveRunweaveCliCommand(params.repoRoot);
  const fullArgs = [
    ...prefixArgs,
    ...params.args,
    ...buildIsolatedRwArgs(params.verifiedTarget),
  ];
  if (!fullArgs.includes("--json")) fullArgs.push("--json");
  const childEnv: NodeJS.ProcessEnv = { ...process.env };
  delete childEnv.RUNWEAVE_BASE_URL;
  delete childEnv.RUNWEAVE_CONFIG_FILE;
  delete childEnv.RUNWEAVE_CONFIG_DIR;
  delete childEnv.RUNWEAVE_INSTANCE;
  delete childEnv.RUNWEAVE_ACCESS_TOKEN;
  delete childEnv.RUNWEAVE_TERMINAL_SESSION_ID;
  delete childEnv.RUNWEAVE_TERMINAL_PANEL_ID;
  delete childEnv.TMUX_PANE;
  Object.assign(childEnv, params.env ?? {});
  if (!childEnv.RUNWEAVE_ACCESS_TOKEN?.trim()) {
    const fallbackToken = await resolveIsolatedDevAccessToken(
      params.verifiedTarget.origin,
      params.verifiedTarget.configRoot,
    );
    if (fallbackToken) {
      childEnv.RUNWEAVE_ACCESS_TOKEN = fallbackToken;
    }
  }
  return new Promise<T>((resolve, reject) => {
    execFile(
      bin,
      fullArgs,
      {
        cwd: params.cwd,
        env: childEnv,
        encoding: "utf8",
        timeout: params.timeoutMs ?? 60_000,
        maxBuffer: 16 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error(`rw ${params.args.slice(0, 3).join(" ")} failed: ${stderr.trim() || err.message}`));
          return;
        }
        try {
          resolve(JSON.parse(stdout) as T);
        } catch (parseErr) {
          reject(
            new Error(
              `rw ${params.args.slice(0, 3).join(" ")} returned invalid JSON: ${parseErr instanceof Error ? parseErr.message : String(parseErr)} stdout=${stdout.slice(0, 300)}`,
            ),
          );
        }
      },
    );
  });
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

function readDevBackendAuthCredentials(
  settingsPath: string,
): { username: string; password: string } | null {
  if (!fs.existsSync(settingsPath)) return null;
  try {
    const parsed = parseYaml<{
      backend?: { auth?: { username?: string; password?: string } };
    }>(fs.readFileSync(settingsPath, "utf8"));
    const username = parsed?.backend?.auth?.username?.trim() ?? "";
    const password = parsed?.backend?.auth?.password?.trim() ?? "";
    if (!username || !password) return null;
    return { username, password };
  } catch {
    return null;
  }
}

async function loginDevInstanceWithCredentials(
  baseUrl: string,
  configRoot: string,
): Promise<{ accessToken: string; refreshToken: string; expiresAt: string } | null> {
  const creds = readDevBackendAuthCredentials(path.join(configRoot, "settings.yaml"));
  if (!creds) return null;
  try {
    const res = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-auth-client": "electron",
      },
      body: JSON.stringify(creds),
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as { accessToken?: string; refreshToken?: string; expiresIn?: number };
    if (!body.accessToken) return null;
    const expiresInSeconds =
      typeof body.expiresIn === "number" && Number.isFinite(body.expiresIn) && body.expiresIn > 0
        ? body.expiresIn
        : 3600;
    return {
      accessToken: body.accessToken,
      refreshToken: body.refreshToken ?? "",
      expiresAt: new Date(Date.now() + expiresInSeconds * 1_000).toISOString(),
    };
  } catch {
    return null;
  }
}

/**
 * Ensures an isolated Dev Session's settings.yaml has an authenticated CLI profile
 * matching `origin` so both HTTP clients (including older verifier checkouts) and
 * `rw` CLI subprocesses can authenticate on the very first request.
 */
export async function ensureDevInstanceCliAuth(params: {
  origin: string;
  instanceId: string;
  configRoot: string;
  profileName?: string;
}): Promise<string | null> {
  const normalizedBaseUrl = params.origin.replace(/\/+$/, "");
  const settingsPath = path.join(params.configRoot, "settings.yaml");
  const existing = readSettingsProfileFromFile(settingsPath, params.profileName, normalizedBaseUrl);
  if (existing?.profile.accessToken) {
    return existing.profile.accessToken;
  }
  const loggedIn = await loginDevInstanceWithCredentials(normalizedBaseUrl, params.configRoot);
  if (!loggedIn?.accessToken) return null;
  const profileName = params.profileName ?? "dev";
  try {
    const context = resolveConfigurationContext({
      args: ["--instance", params.instanceId, "--config-dir", params.configRoot],
      env: { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE },
    });
    const store = new ConfigurationStore(context);
    const current = store.read();
    store.patch({
      expectedRevision: current.value.revision,
      expectedDigest: current.digest,
      changes: {
        "cli.activeProfile": profileName,
        [`cli.profiles.${profileName}`]: {
          baseUrl: normalizedBaseUrl,
          accessToken: loggedIn.accessToken,
          ...(loggedIn.refreshToken ? { refreshToken: loggedIn.refreshToken } : {}),
          expiresAt: loggedIn.expiresAt,
        },
      },
    });
  } catch {
    // Still return the obtained token even if persisting settings.yaml hits a transient lock.
  }
  return loggedIn.accessToken;
}

export async function resolveIsolatedDevAccessToken(
  baseUrl: string,
  configRoot: string,
  profileName?: string,
): Promise<string | null> {
  const normalizedBaseUrl = baseUrl.replace(/\/+$/, "");
  const settingsPath = path.join(configRoot, "settings.yaml");
  const existing = readSettingsProfileFromFile(settingsPath, profileName, normalizedBaseUrl);
  if (existing?.profile.accessToken) {
    return existing.profile.accessToken;
  }
  const loggedIn = await loginDevInstanceWithCredentials(normalizedBaseUrl, configRoot);
  return loggedIn?.accessToken ?? null;
}

async function resolveDevInstanceProfile(
  baseUrl: string,
  profileName?: string,
): Promise<{
  isDev: boolean;
  configRoot: string | null;
  name: string;
  profile: StoredProfile;
} | null> {
  try {
    const res = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(2_000) });
    if (!res.ok) return null;
    const health = (await res.json()) as { environment?: { kind?: string; configRoot?: string } };
    const configRoot = health?.environment?.configRoot?.trim() || null;
    const isDev = health?.environment?.kind === "dev";
    if (!configRoot) {
      return isDev ? { isDev: true, configRoot: null, name: profileName ?? "dev", profile: {} } : null;
    }
    const stored = readSettingsProfileFromFile(
      path.join(configRoot, "settings.yaml"),
      profileName,
      baseUrl,
    );
    if (stored?.profile.accessToken) {
      return { isDev, configRoot, name: stored.name, profile: stored.profile };
    }
    if (isDev) {
      const loggedIn = await loginDevInstanceWithCredentials(baseUrl, configRoot);
      if (loggedIn?.accessToken) {
        return {
          isDev: true,
          configRoot,
          name: profileName ?? "dev",
          profile: {
            baseUrl,
            accessToken: loggedIn.accessToken,
            refreshToken: loggedIn.refreshToken,
          },
        };
      }
      return { isDev: true, configRoot, name: profileName ?? "dev", profile: { baseUrl } };
    }
    return stored ? { isDev: false, configRoot, name: stored.name, profile: stored.profile } : null;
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

  let devConfigRoot: string | null = null;
  let isIsolatedDevTarget = false;

  // When targeting an explicit Backend URL (e.g., an isolated Dev Session), resolve
  // credentials from that instance's own configRoot/settings.yaml (or backend.auth login)
  // rather than leaking Stable's ambient token or profile.
  if (target && target !== "stable") {
    const devInfo = await resolveDevInstanceProfile(baseUrl, options?.profileName);
    if (devInfo?.isDev) {
      isIsolatedDevTarget = true;
      devConfigRoot = devInfo.configRoot;
      name = devInfo.name;
      profile = devInfo.profile;
    } else if (
      devInfo?.profile.accessToken &&
      !process.env.RUNWEAVE_ACCESS_TOKEN?.trim() &&
      !process.env.RUNWEAVE_CONFIG_FILE?.trim() &&
      profile.baseUrl?.replace(/\/+$/, "") !== baseUrl
    ) {
      name = devInfo.name;
      profile = devInfo.profile;
    }
  }

  let accessToken = isIsolatedDevTarget
    ? profile.accessToken || ""
    : process.env.RUNWEAVE_ACCESS_TOKEN?.trim() || profile.accessToken || "";
  let refreshToken = profile.refreshToken || "";

  async function tryRefreshToken(): Promise<boolean> {
    if (refreshToken) {
      try {
        const res = await fetch(`${baseUrl}/api/auth/refresh`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ refreshToken }),
        });
        if (res.ok) {
          const body = (await res.json()) as { accessToken?: string; refreshToken?: string };
          if (body.accessToken) {
            accessToken = body.accessToken;
            if (body.refreshToken) refreshToken = body.refreshToken;
            return true;
          }
        }
      } catch {
        // Fall through to dev credential login if available.
      }
    }
    if (isIsolatedDevTarget && devConfigRoot) {
      const loggedIn = await loginDevInstanceWithCredentials(baseUrl, devConfigRoot);
      if (loggedIn?.accessToken) {
        accessToken = loggedIn.accessToken;
        refreshToken = loggedIn.refreshToken;
        return true;
      }
    }
    return false;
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
    if (
      res.status === 401 &&
      (isIsolatedDevTarget || !process.env.RUNWEAVE_ACCESS_TOKEN) &&
      (await tryRefreshToken())
    ) {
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
  facts: ActivityFactDto[];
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
): Promise<{ facts: ActivityFactDto[]; asOfActivityOffset: number; pageCount: number }> {
  const limit = Math.min(200, Math.max(1, params.limit ?? 200));
  const maxPages = params.maxPages ?? 50;
  const allFacts: ActivityFactDto[] = [];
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
