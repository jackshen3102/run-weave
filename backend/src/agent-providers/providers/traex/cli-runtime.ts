import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { settingText } from "@runweave/config-node";
import { AGENT_PROVIDER_MANIFESTS } from "@runweave/shared/agent-providers";
import {
  buildSanitizedCliEnv,
  detectCliPackageManager,
  isRegularFileSync,
  parseNumericVersion,
  prependPathEntry,
  resolveExecutablePath,
} from "../../probe-runner";
import {
  availableState,
  unavailableState,
  type CliHealthProbeResult,
  type CliLaunchSpec,
  type CliProbeContext,
  type CliRuntimeFacet,
} from "../../types";

const TRAEX_EXTRA_ENV_KEYS = ["TRAE_HOME", "TRAEX_BIN", "RUNWEAVE_TRAE_BIN"] as const;

function readConfiguredTraexBinary(): string | null {
  try {
    return settingText("agents.traex.binary")?.trim() || null;
  } catch {
    return null;
  }
}

export function resolveTraexBinarySync(source: NodeJS.ProcessEnv): {
  binary: string;
  resolvedPath: string | null;
} {
  const configured = readConfiguredTraexBinary();
  if (configured && existsSync(configured) && isRegularFileSync(configured)) {
    return { binary: configured, resolvedPath: configured };
  }
  if (configured) {
    return { binary: configured, resolvedPath: null };
  }
  const candidates = [
    ...(source.PATH ?? "")
      .split(path.delimiter)
      .filter(Boolean)
      .map((entry) => path.join(entry, "traex")),
    path.join(os.homedir(), ".local", "bin", "traex"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate) && isRegularFileSync(candidate)) {
      return { binary: candidate, resolvedPath: candidate };
    }
  }
  return { binary: "traex", resolvedPath: null };
}

export const traexCliRuntimeFacet: CliRuntimeFacet = {
  async resolveLaunchSpec(source, options): Promise<CliLaunchSpec> {
    const { binary, resolvedPath: syncResolved } = resolveTraexBinarySync(source);
    const resolvedPath =
      syncResolved ?? (await resolveExecutablePath(binary, source));
    const effectiveBinary = resolvedPath ?? binary;
    const overrides: Record<string, string | undefined> = {};
    if (options?.mcpBearerToken) {
      overrides.RUNWEAVE_EVOLUTION_MCP_TOKEN = options.mcpBearerToken;
    }
    let sanitized = buildSanitizedCliEnv(source, TRAEX_EXTRA_ENV_KEYS, overrides);
    if (resolvedPath) {
      sanitized = prependPathEntry(sanitized, path.dirname(resolvedPath));
    }
    return {
      binary: effectiveBinary,
      resolvedPath,
      env: sanitized,
      baseArgs: [],
      configDirectory: sanitized.TRAE_HOME?.trim() || path.join(os.homedir(), ".trae"),
    };
  },

  async probeHealth(ctx: CliProbeContext): Promise<CliHealthProbeResult> {
    const manifest = AGENT_PROVIDER_MANIFESTS.traex;
    const spec = await this.resolveLaunchSpec(ctx.env, { mode: "probe" });
    const command = readConfiguredTraexBinary() ?? manifest.defaultBinary;
    const result = await ctx.probeRunner.run(spec.binary, ["--version"], spec.env, {
      cwd: ctx.homedir,
    });
    const version = result.reason ? null : parseNumericVersion(result.stdout);
    const availability = result.reason
      ? unavailableState(result.reason)
      : version
        ? availableState()
        : unavailableState("version_unrecognized");
    const installed = spec.resolvedPath !== null && result.reason !== "cli_missing";
    const { packageManager, upgradeCommand } = await detectCliPackageManager(
      spec.resolvedPath,
      manifest.knownNpmPackages,
    );
    return {
      provider: "traex",
      command,
      binaryPath: spec.resolvedPath,
      installed,
      version: installed ? version : null,
      availability,
      packageManager,
      upgradeCommand,
    };
  },
};
