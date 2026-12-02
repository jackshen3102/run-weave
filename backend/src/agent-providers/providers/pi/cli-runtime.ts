import { settingText } from "@runweave/config-node";
import { AGENT_PROVIDER_MANIFESTS } from "@runweave/shared/agent-providers";
import {
  buildSanitizedCliEnv,
  detectCliPackageManager,
  parseNumericVersion,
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

function readConfiguredPiBinary(): string {
  try {
    return settingText("agents.pi.binary")?.trim() || "pi";
  } catch {
    return "pi";
  }
}

export const piCliRuntimeFacet: CliRuntimeFacet = {
  async resolveLaunchSpec(source): Promise<CliLaunchSpec> {
    const command = readConfiguredPiBinary();
    const sanitized = buildSanitizedCliEnv(source);
    const resolvedPath = await resolveExecutablePath(command, sanitized);
    return {
      binary: resolvedPath ?? command,
      resolvedPath,
      env: sanitized,
      baseArgs: [],
    };
  },

  async probeHealth(ctx: CliProbeContext): Promise<CliHealthProbeResult> {
    const manifest = AGENT_PROVIDER_MANIFESTS.pi;
    const command = readConfiguredPiBinary();
    const spec = await this.resolveLaunchSpec(ctx.env, { mode: "probe" });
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
      provider: "pi",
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
