import { spawn, type ChildProcess } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { resolveProviderBinary } from "./launch";
import { ProviderProcessError, readProviderOutput } from "./output";
import type {
  EvolutionProviderName,
  EvolutionProviderRequest,
  EvolutionProviderResult,
} from "./types";

const TERMINATION_GRACE_MS = 2_000;
const ENV_ALLOWLIST = [
  "PATH",
  "HOME",
  "CODEX_HOME",
  "TRAE_HOME",
  "XDG_CONFIG_HOME",
  "TMPDIR",
  "LANG",
  "LC_ALL",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
] as const;

const AGY_ENV_ALLOWLIST = [
  "SSH_CONNECTION",
  "SSH_CLIENT",
  "SSH_TTY",
  "RUNWEAVE_AGY_BIN",
  "AGY_BIN",
  "RUNWEAVE_AGY_CONFIG_DIR",
  "AGY_CONFIG_DIR",
] as const;

export async function runProviderProcess(params: {
  provider: EvolutionProviderName;
  binary: string;
  args: string[];
  request: EvolutionProviderRequest;
  env?: NodeJS.ProcessEnv;
}): Promise<EvolutionProviderResult> {
  // An abort may precede this call (for example while a run claim is pending).
  // Adding a listener cannot replay that event; do not spawn new work for it.
  if (params.request.signal?.aborted) throw new Error("provider_cancelled");
  const startedAt = Date.now();
  const outputFile = path.join(
    params.request.workingDirectory,
    "last-message.json",
  );
  const isAgy = params.provider === "agy";
  const resolvedBinary = resolveProviderBinary(
    params.provider,
    params.binary,
    params.env ?? process.env,
  );
  const child = spawn(
    resolvedBinary,
    isAgy ? params.args : [...params.args, "--output-last-message", outputFile, "-"],
    {
      cwd: params.request.workingDirectory,
      env: providerEnvironment(
        params.env ?? process.env,
        params.request,
        params.provider,
        resolvedBinary,
      ),
      stdio: [isAgy ? "ignore" : "pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
      windowsHide: true,
    },
  );
  const output = collectOutput(child, params.request.maxOutputBytes);
  const termination = createTermination(child);
  const timeout = setTimeout(
    () => termination("provider_timeout"),
    params.request.maxWallTimeMs,
  );
  timeout.unref();
  const onAbort = (): void => termination("provider_cancelled");
  params.request.signal?.addEventListener("abort", onAbort, { once: true });
  if (!isAgy) child.stdin?.end(params.request.prompt);

  try {
    const [exit, captured] = await Promise.all([waitForExit(child), output]);
    if (exit.error) throw exit.error;
    if (exit.terminationReason || exit.code !== 0) {
      throw new ProviderProcessError(
        exit.terminationReason ??
          (captured.stderr.includes("schema")
            ? "provider_output_schema_rejected"
            : "provider_exit_nonzero"),
        captured.stderr,
      );
    }
    const parsed = isAgy
      ? parseAgyStdoutJson(captured.stdout)
      : await readProviderOutput(
          outputFile,
          params.request.maxOutputBytes,
        );
    return {
      provider: params.provider,
      durationMs: Date.now() - startedAt,
      events: parseJsonLines(captured.stdout),
      output: parsed,
    };
  } finally {
    clearTimeout(timeout);
    params.request.signal?.removeEventListener("abort", onAbort);
  }
}

function unwrapAgyEnvelope(value: Record<string, unknown>): unknown {
  if ("structured_output" in value && value.structured_output !== undefined) {
    const structured = value.structured_output;
    if (typeof structured === "string") return JSON.parse(structured) as unknown;
    if (structured !== null) return structured;
  }
  if ("result" in value) {
    const result = value.result;
    if (typeof result === "string") return JSON.parse(result) as unknown;
    if (result && typeof result === "object" && !Array.isArray(result)) {
      return unwrapAgyEnvelope(result as Record<string, unknown>);
    }
  }
  if (typeof value.response === "string" && value.response.trim()) {
    return JSON.parse(value.response.trim()) as unknown;
  }
  return value;
}

export function parseAgyStdoutJson(stdout: string): unknown {
  const trimmed = stdout.trim();
  if (!trimmed) throw new Error("provider_output_invalid_json");
  const parsed = JSON.parse(trimmed) as unknown;
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    return unwrapAgyEnvelope(parsed as Record<string, unknown>);
  }
  return parsed;
}

function providerEnvironment(
  source: NodeJS.ProcessEnv,
  request: EvolutionProviderRequest,
  provider?: EvolutionProviderName,
  resolvedBinary?: string,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of ENV_ALLOWLIST) {
    if (source[key] !== undefined) env[key] = source[key];
  }
  if (provider === "agy") {
    for (const key of AGY_ENV_ALLOWLIST) {
      if (source[key] !== undefined) env[key] = source[key];
    }
    if (process.platform !== "win32") {
      const home = env.HOME?.trim() || os.homedir();
      const agyConfigDir =
        env.RUNWEAVE_AGY_CONFIG_DIR?.trim() ||
        env.AGY_CONFIG_DIR?.trim() ||
        path.join(home, ".gemini", "antigravity-cli");
      const extraDirs = [
        path.join(agyConfigDir, "bin"),
        path.join(home, ".local", "bin"),
        ...(resolvedBinary && path.isAbsolute(resolvedBinary)
          ? [path.dirname(resolvedBinary)]
          : []),
      ];
      const existing = (env.PATH ?? "").split(path.delimiter).filter(Boolean);
      env.PATH = [...new Set([...extraDirs, ...existing])].join(path.delimiter);
    }
  }
  if (request.mcp) {
    env.RUNWEAVE_EVOLUTION_MCP_TOKEN = request.mcp.bearerToken;
  }
  return env;
}

function collectOutput(
  child: ChildProcess,
  maxBytes: number,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    let bytes = 0;
    const append = (target: "stdout" | "stderr", chunk: Buffer): void => {
      bytes += chunk.byteLength;
      if (bytes > maxBytes) {
        reject(new Error("provider_output_limit_exceeded"));
        terminateProcessGroup(child, "SIGTERM");
        return;
      }
      if (target === "stdout") stdout += chunk.toString("utf8");
      else stderr += chunk.toString("utf8");
    };
    child.stdout?.on("data", (chunk: Buffer) => append("stdout", chunk));
    child.stderr?.on("data", (chunk: Buffer) => append("stderr", chunk));
    child.on("close", () => resolve({ stdout, stderr }));
    child.on("error", reject);
  });
}

function waitForExit(child: ChildProcess): Promise<{
  code: number | null;
  error?: Error;
  terminationReason?: string;
}> {
  return new Promise((resolve) => {
    child.once("error", (error) => resolve({ code: null, error }));
    child.once("close", (code) => {
      resolve({
        code,
        terminationReason: terminationReasons.get(child),
      });
    });
  });
}

const terminationReasons = new WeakMap<ChildProcess, string>();

function createTermination(child: ChildProcess): (reason: string) => void {
  return (reason) => {
    if (child.exitCode !== null || terminationReasons.has(child)) return;
    terminationReasons.set(child, reason);
    terminateProcessGroup(child, "SIGTERM");
    const forceTimer = setTimeout(() => {
      if (child.exitCode === null) terminateProcessGroup(child, "SIGKILL");
    }, TERMINATION_GRACE_MS);
    forceTimer.unref();
  };
}

function terminateProcessGroup(
  child: ChildProcess,
  signal: NodeJS.Signals,
): void {
  if (!child.pid) return;
  try {
    if (process.platform === "win32") child.kill(signal);
    else process.kill(-child.pid, signal);
  } catch {
    child.kill(signal);
  }
}

function parseJsonLines(value: string): unknown[] {
  return value.split(/\r?\n/u).flatMap((line) => {
    if (!line.trim()) return [];
    try {
      return [JSON.parse(line) as unknown];
    } catch {
      return [];
    }
  });
}
