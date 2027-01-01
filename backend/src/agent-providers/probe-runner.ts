import { spawn } from "node:child_process";
import { accessSync, constants as fsConstants, readFileSync, statSync } from "node:fs";
import { access, realpath } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import type { AgentCapabilityReason } from "@runweave/shared/agent-capabilities";
import type { AgentCliPackageManager } from "@runweave/shared/agent-model-catalog";

function resolveCommandFromPath(
  command: string,
  sourceEnv: NodeJS.ProcessEnv,
): string {
  if (command.includes(path.sep) || (path.sep !== "/" && command.includes("/"))) {
    return command;
  }
  const pathKey =
    process.platform === "win32"
      ? (Object.keys(sourceEnv).find((key) => key.toUpperCase() === "PATH") ?? "PATH")
      : "PATH";
  const pathValue = sourceEnv[pathKey] ?? "";
  const extensions =
    process.platform === "win32"
      ? (sourceEnv.PATHEXT ?? ".EXE;.CMD;.BAT;.COM")
          .split(";")
          .map((ext) => ext.trim())
          .filter(Boolean)
      : [""];
  const hasExt = process.platform === "win32" && Boolean(path.extname(command));
  const checkMode =
    process.platform === "win32" ? fsConstants.F_OK : fsConstants.X_OK;
  for (const dir of pathValue.split(path.delimiter).filter(Boolean)) {
    for (const ext of hasExt ? [""] : extensions) {
      const candidate = path.join(dir, `${command}${ext}`);
      try {
        accessSync(candidate, checkMode);
        if (statSync(candidate).isFile()) return candidate;
      } catch {
        /* continue scanning PATH */
      }
    }
  }
  return command;
}

const DEFAULT_PROBE_TIMEOUT_MS = 3_000;
const CATALOG_RETRY_TIMEOUT_MS = 5_000;
const DEFAULT_MAX_OUTPUT_BYTES = 16 * 1_024;

export const BASE_CLI_ENV_ALLOWLIST = [
  "PATH",
  "Path",
  "PATHEXT",
  "HOME",
  "USER",
  "LOGNAME",
  "USERNAME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "APPDATA",
  "LOCALAPPDATA",
  "SHELL",
  "TERM",
  "COLORTERM",
  "TMPDIR",
  "TEMP",
  "TMP",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
  "PNPM_HOME",
  "COREPACK_HOME",
  "NVM_DIR",
  "VOLTA_HOME",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "all_proxy",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
  "NODE_OPTIONS",
  "SystemRoot",
  "SYSTEMROOT",
  "ComSpec",
  "COMSPEC",
  "WINDIR",
  "ProgramData",
  "ProgramFiles",
  "ProgramFiles(x86)",
] as const;

export interface CliProbeRunResult {
  stdout: string;
  stderr: string;
  reason: AgentCapabilityReason | null;
  exitCode: number | null;
}

export interface CliProbeRunOptions {
  cwd?: string;
  timeoutMs?: number;
  maxOutputBytes?: number;
  captureStderr?: boolean;
}

/** Owns bounded, read-only CLI probes with POSIX process-group cleanup on timeout/dispose. */
export class CliProbeRunner {
  private closed = false;
  private cleanupFailed = false;
  private readonly pending = new Map<() => void, Promise<CliProbeRunResult>>();

  run(
    binary: string,
    args: string[],
    env: NodeJS.ProcessEnv,
    options: CliProbeRunOptions = {},
  ): Promise<CliProbeRunResult> {
    if (this.closed) {
      return Promise.resolve({
        stdout: "",
        stderr: "",
        reason: "service_closed",
        exitCode: null,
      });
    }
    const timeoutMs = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
    const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
    let cancel = () => {};
    const result = new Promise<CliProbeRunResult>((resolve) => {
      let stdout = "";
      let stderr = "";
      let bytes = 0;
      let failure: AgentCapabilityReason | null = null;
      let finished = false;
      let exited = false;
      const child = spawn(binary, args, {
        env,
        cwd: options.cwd,
        shell: false,
        windowsHide: true,
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
      });
      const finish = (
        reason: AgentCapabilityReason | null,
        exitCode: number | null,
      ) => {
        if (finished) return;
        finished = true;
        clearTimeout(timeout);
        clearTimeout(killDeadline);
        resolve({
          stdout: reason && reason !== "probe_failed" ? "" : stdout,
          stderr: reason && reason !== "probe_failed" ? "" : stderr,
          reason,
          exitCode,
        });
      };
      const stop = (reason: AgentCapabilityReason) => {
        if (finished || failure) return;
        failure = reason;
        try {
          if (process.platform !== "win32" && child.pid) {
            process.kill(-child.pid, "SIGKILL");
          } else {
            child.kill("SIGKILL");
          }
        } catch {
          child.kill("SIGKILL");
        }
        killDeadline = setTimeout(() => {
          if (!exited) this.cleanupFailed = true;
          child.stdout.destroy();
          child.stderr.destroy();
          child.unref();
          finish(reason, null);
        }, 500);
      };
      let killDeadline: ReturnType<typeof setTimeout> | undefined;
      const timeout = setTimeout(() => stop("probe_timeout"), timeoutMs);
      cancel = () => stop("service_closed");
      child.stdout.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > maxOutputBytes) stop("probe_output_limit");
        else stdout += chunk.toString("utf8");
      });
      child.stderr.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > maxOutputBytes) stop("probe_output_limit");
        else if (options.captureStderr) stderr += chunk.toString("utf8");
      });
      child.once("error", (error: NodeJS.ErrnoException) => {
        finish(
          failure ?? (error.code === "ENOENT" ? "cli_missing" : "probe_failed"),
          null,
        );
      });
      child.once("exit", () => {
        exited = true;
      });
      child.once("close", (code) =>
        finish(failure ?? (code === 0 ? null : "probe_failed"), code),
      );
    }).catch(
      (): CliProbeRunResult => ({
        stdout: "",
        stderr: "",
        reason: "probe_failed",
        exitCode: null,
      }),
    );
    this.pending.set(cancel, result);
    void result.then(() => this.pending.delete(cancel));
    return result;
  }

  async runTextOrThrow(
    binary: string,
    args: string[],
    env: NodeJS.ProcessEnv,
    options: { cwd?: string; timeoutMs?: number; maxOutputBytes?: number } = {},
  ): Promise<string> {
    const runOptions = {
      cwd: options.cwd,
      timeoutMs: options.timeoutMs ?? 15_000,
      maxOutputBytes: options.maxOutputBytes ?? 8 * 1024 * 1024,
      captureStderr: true,
    };
    let res = await this.run(binary, args, env, runOptions);
    // Retry only the timed-out read-only catalog command, after its child has exited.
    if (res.reason === "probe_timeout" && !this.closed && !this.cleanupFailed) {
      res = await this.run(binary, args, env, {
        ...runOptions,
        timeoutMs: Math.min(runOptions.timeoutMs, CATALOG_RETRY_TIMEOUT_MS),
      });
    }
    if (res.reason === "cli_missing") {
      const error = new Error(`spawn ${binary} ENOENT`) as NodeJS.ErrnoException;
      error.code = "ENOENT";
      throw error;
    }
    if (res.reason) {
      const error = new Error(
        `Command ${binary} ${args.join(" ")} failed: ${res.reason}`,
      ) as NodeJS.ErrnoException & { exitCode?: number | null; stderr?: string };
      error.code = res.reason;
      error.exitCode = res.exitCode;
      if (res.stderr.trim()) {
        error.stderr = res.stderr.trim().replace(/\s+/g, " ").slice(0, 240);
      }
      throw error;
    }
    return res.stdout;
  }

  async dispose(): Promise<void> {
    this.closed = true;
    for (const cancel of this.pending.keys()) cancel();
    await Promise.all(this.pending.values());
    if (this.cleanupFailed) {
      throw new Error("agent_provider_probe_cleanup_unconfirmed");
    }
  }
}

export function buildSanitizedCliEnv(
  source: NodeJS.ProcessEnv,
  extraAllowedKeys: readonly string[] = [],
  overrides: Record<string, string | undefined> = {},
): NodeJS.ProcessEnv {
  const allowed = new Set<string>([...BASE_CLI_ENV_ALLOWLIST, ...extraAllowedKeys]);
  const result: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    if (allowed.has(key)) {
      result[key] = value;
    }
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) {
      delete result[key];
    } else {
      result[key] = value;
    }
  }
  return result;
}

export function appendPathEntry(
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

export function prependPathEntry(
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
  const entries = [directory, ...current.split(path.delimiter)]
    .map((entry) => entry.trim())
    .filter(Boolean);
  return {
    ...targetEnv,
    [pathKey]: Array.from(new Set(entries)).join(path.delimiter),
  };
}

export async function isExecutableFile(candidate: string): Promise<boolean> {
  try {
    await access(
      candidate,
      process.platform === "win32" ? fsConstants.F_OK : fsConstants.X_OK,
    );
    return true;
  } catch {
    return false;
  }
}

export async function resolveExecutablePath(
  binary: string,
  sourceEnv: NodeJS.ProcessEnv,
): Promise<string | null> {
  const trimmed = binary.trim();
  if (!trimmed) return null;
  if (
    trimmed.includes(path.sep) ||
    (path.sep !== "/" && trimmed.includes("/"))
  ) {
    const resolved = path.resolve(trimmed);
    return (await isExecutableFile(resolved)) ? resolved : null;
  }
  const resolved = resolveCommandFromPath(trimmed, sourceEnv);
  if (resolved === trimmed) return null;
  return (await isExecutableFile(resolved)) ? resolved : null;
}

export async function detectCliPackageManager(
  binaryPath: string | null,
  knownNpmPackages: readonly string[],
): Promise<{
  packageManager: AgentCliPackageManager;
  upgradeCommand: string | null;
}> {
  if (!binaryPath) {
    return { packageManager: "unknown", upgradeCommand: null };
  }
  const resolved = await realpath(binaryPath).catch(() => binaryPath);
  const normalized = resolved.replace(/\\/g, "/");

  const cellarMatch =
    /\/(?:opt\/homebrew|usr\/local|home\/linuxbrew\/\.linuxbrew)\/Cellar\/([A-Za-z0-9@._+-]+)\//.exec(
      normalized,
    );
  if (cellarMatch?.[1]) {
    return {
      packageManager: "homebrew",
      upgradeCommand: `brew upgrade ${cellarMatch[1]}`,
    };
  }

  const caskMatch =
    /\/(?:opt\/homebrew|usr\/local)\/Caskroom\/([A-Za-z0-9@._+-]+)\//.exec(
      normalized,
    );
  if (caskMatch?.[1]) {
    return {
      packageManager: "homebrew",
      upgradeCommand: `brew upgrade --cask ${caskMatch[1]}`,
    };
  }

  for (const pkg of knownNpmPackages) {
    const escapedPkg = pkg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const pnpmPattern = new RegExp(`pnpm[/-].*node_modules/${escapedPkg}/`, "i");
    if (pnpmPattern.test(normalized)) {
      return {
        packageManager: "pnpm",
        upgradeCommand: `pnpm add -g ${pkg}@latest`,
      };
    }
    const npmPattern = new RegExp(`/node_modules/${escapedPkg}/`, "i");
    if (npmPattern.test(normalized)) {
      return {
        packageManager: "npm",
        upgradeCommand: `npm install -g ${pkg}@latest`,
      };
    }
  }

  return { packageManager: "unknown", upgradeCommand: null };
}

/** Return only a numeric semver version, never arbitrary stdout or account identifiers. */
export function parseNumericVersion(output: string): string | null {
  return (
    output
      .trim()
      .match(
        /^(?:[A-Za-z][A-Za-z ._-]{0,40} )?v?(\d{1,5}\.\d{1,5}\.\d{1,5})(?:[-+][0-9A-Za-z.-]{1,64})?(?:\s|$)/,
      )?.[1] ?? null
  );
}

/** Resolve npm's Windows Codex shim without a shell or extra wrapper process. */
export function resolveWindowsCodexBinary(
  binary: string,
  sourceEnv: NodeJS.ProcessEnv,
): string {
  if (process.platform !== "win32") return binary;
  const explicitPath = path.isAbsolute(binary) || /[\\/]/.test(binary);
  const pathValue =
    Object.entries(sourceEnv).find(([key]) => key.toUpperCase() === "PATH")?.[1] ??
    "";
  const candidates = explicitPath
    ? [binary]
    : pathValue
        .split(path.delimiter)
        .filter(Boolean)
        .flatMap((directory) =>
          path.extname(binary)
            ? [path.join(directory, binary)]
            : [".exe", ".com", "", ".cmd", ".ps1"].map((suffix) =>
                path.join(directory, binary + suffix),
              ),
        );
  for (const candidate of candidates) {
    if (!isRegularFileSync(candidate)) continue;
    if (/\.(?:exe|com)$/i.test(candidate)) return candidate;
    if (/^codex(?:\.cmd|\.ps1)?$/i.test(path.basename(candidate))) {
      const native = resolveNpmCodexBinary(path.dirname(candidate));
      if (native) return native;
    }
    return binary;
  }
  return binary;
}

function resolveNpmCodexBinary(directory: string): string | undefined {
  const packageRoot = path.join(directory, "node_modules", "@openai", "codex");
  const manifestPath = path.join(packageRoot, "package.json");
  try {
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
      name?: string;
    };
    if (manifest.name !== "@openai/codex") return undefined;
    const target =
      process.arch === "x64"
        ? "x86_64-pc-windows-msvc"
        : process.arch === "arm64"
          ? "aarch64-pc-windows-msvc"
          : null;
    if (!target) return undefined;
    let platformRoot: string | undefined;
    try {
      platformRoot = path.dirname(
        createRequire(manifestPath).resolve(
          `@openai/codex-win32-${process.arch}/package.json`,
        ),
      );
    } catch {
      /* Older Codex packages keep vendor inside the main package. */
    }
    for (const root of [platformRoot, packageRoot]) {
      if (!root) continue;
      const native = path.join(root, "vendor", target, "bin", "codex.exe");
      if (isRegularFileSync(native)) return native;
    }
  } catch {
    /* Preserve the original spawn error for a missing or broken installation. */
  }
  return undefined;
}

export function isRegularFileSync(filePath: string): boolean {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export {
  appendUserToolchainPathEntries,
  resolveUserToolchainBinDirs,
} from "./user-toolchain-path";
