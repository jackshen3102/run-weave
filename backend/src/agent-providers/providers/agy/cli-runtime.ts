import os from "node:os";
import path from "node:path";
import {
  buildAgyProcessEnvironment,
  resolveAgyConfiguration,
} from "@runweave/config-node/agy";
import { AGENT_PROVIDER_MANIFESTS } from "@runweave/shared/agent-providers";
import {
  appendPathEntry,
  appendUserToolchainPathEntries,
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

const AGY_EXTRA_ENV_KEYS = [
  "AGY_BIN",
  "RUNWEAVE_AGY_BIN",
  "AGY_CONFIG_DIR",
  "RUNWEAVE_AGY_CONFIG_DIR",
  "SSH_CONNECTION",
  "SSH_CLIENT",
  "SSH_TTY",
] as const;

export function buildSanitizedAgyEnv(
  source: NodeJS.ProcessEnv,
  options?: { mcpBearerToken?: string },
): NodeJS.ProcessEnv {
  const sanitizedBase = buildSanitizedCliEnv(source, AGY_EXTRA_ENV_KEYS, {
    ...(options?.mcpBearerToken
      ? { RUNWEAVE_EVOLUTION_MCP_TOKEN: options.mcpBearerToken }
      : {}),
  });
  let agyEnv = buildAgyProcessEnvironment(sanitizedBase);
  const localBin = path.join(os.homedir(), ".local", "bin");
  agyEnv = appendPathEntry(agyEnv, localBin);
  agyEnv = appendUserToolchainPathEntries(agyEnv, source);
  return agyEnv;
}

export async function resolveAgyExecutable(
  binary: string,
  env: NodeJS.ProcessEnv,
): Promise<string | null> {
  let resolved = await resolveExecutablePath(binary, env);
  if (!resolved && binary === "agy") {
    resolved = await resolveExecutablePath(path.join(os.homedir(), ".local", "bin", "agy"), env);
  }
  return resolved && isRegularFileSync(resolved) ? path.resolve(resolved) : null;
}

export const agyCliRuntimeFacet: CliRuntimeFacet = {
  async resolveLaunchSpec(source, options): Promise<CliLaunchSpec> {
    const config = resolveAgyConfiguration(source);
    let agyEnv = buildSanitizedAgyEnv(source, options);
    const resolvedPath = await resolveAgyExecutable(config.binary, agyEnv);
    if (resolvedPath) {
      agyEnv = prependPathEntry(agyEnv, path.dirname(resolvedPath));
    }
    return {
      binary: resolvedPath ?? config.binary,
      resolvedPath,
      env: agyEnv,
      baseArgs: [],
      configDirectory: config.configDirectory,
    };
  },

  async probeHealth(ctx: CliProbeContext): Promise<CliHealthProbeResult> {
    const manifest = AGENT_PROVIDER_MANIFESTS.agy;
    let spec: CliLaunchSpec;
    let command = manifest.defaultBinary;
    try {
      const config = resolveAgyConfiguration(ctx.env);
      command = config.binary;
      spec = await this.resolveLaunchSpec(ctx.env, { mode: "probe" });
    } catch {
      return {
        provider: "agy",
        command,
        binaryPath: null,
        installed: false,
        version: null,
        availability: unavailableState("configuration_invalid"),
        packageManager: "unknown",
        upgradeCommand: null,
      };
    }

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
      provider: "agy",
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
