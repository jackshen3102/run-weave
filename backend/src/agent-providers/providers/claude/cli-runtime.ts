import { resolveClaudeConfiguration } from "@runweave/config-node/claude";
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

export const claudeCliRuntimeFacet: CliRuntimeFacet = {
  async resolveLaunchSpec(source): Promise<CliLaunchSpec> {
    const native = resolveClaudeConfiguration(source);
    const sanitized = buildSanitizedCliEnv(source, [], {
      CLAUDE_CONFIG_DIR: native.configDirectory,
    });
    const resolvedPath = await resolveExecutablePath(native.binary, sanitized);
    return {
      binary: resolvedPath ?? native.binary,
      resolvedPath,
      env: sanitized,
      baseArgs: [],
      configDirectory: native.configDirectory,
    };
  },

  async probeHealth(ctx: CliProbeContext): Promise<CliHealthProbeResult> {
    const manifest = AGENT_PROVIDER_MANIFESTS.claude;
    let spec: CliLaunchSpec;
    let command = manifest.defaultBinary;
    try {
      const native = resolveClaudeConfiguration(ctx.env);
      command = native.binary;
      spec = await this.resolveLaunchSpec(ctx.env, { mode: "probe" });
    } catch {
      return {
        provider: "claude",
        command,
        binaryPath: null,
        installed: false,
        version: null,
        availability: unavailableState("configuration_invalid"),
        packageManager: "unknown",
        upgradeCommand: null,
      };
    }

    const versionResult = await ctx.probeRunner.run(
      spec.binary,
      ["--version"],
      spec.env,
      { cwd: ctx.homedir },
    );
    const installed =
      spec.resolvedPath !== null && versionResult.reason !== "cli_missing";
    const { packageManager, upgradeCommand } = await detectCliPackageManager(
      spec.resolvedPath,
      manifest.knownNpmPackages,
    );
    if (versionResult.reason) {
      return {
        provider: "claude",
        command,
        binaryPath: spec.resolvedPath,
        installed,
        version: null,
        availability: unavailableState(versionResult.reason),
        packageManager,
        upgradeCommand,
      };
    }
    const version = parseNumericVersion(versionResult.stdout);
    if (!version) {
      return {
        provider: "claude",
        command,
        binaryPath: spec.resolvedPath,
        installed,
        version: null,
        availability: unavailableState("version_unrecognized"),
        packageManager,
        upgradeCommand,
      };
    }

    const auth = await ctx.probeRunner.run(
      spec.binary,
      ["auth", "status", "--json"],
      spec.env,
      { cwd: ctx.homedir },
    );
    let availability = unavailableState(
      auth.reason && auth.reason !== "probe_failed"
        ? auth.reason
        : "authentication_unverified",
    );
    if (!auth.reason || auth.reason === "probe_failed") {
      try {
        const value: unknown = JSON.parse(auth.stdout);
        if (typeof value === "object" && value !== null && "loggedIn" in value) {
          if (value.loggedIn === false) {
            availability = unavailableState("authentication_required");
          } else if (value.loggedIn === true && !auth.reason) {
            availability = availableState();
          }
        }
      } catch {
        /* Unknown native output cannot establish authentication. */
      }
    }

    return {
      provider: "claude",
      command,
      binaryPath: spec.resolvedPath,
      installed,
      version,
      availability,
      packageManager,
      upgradeCommand,
    };
  },
};
