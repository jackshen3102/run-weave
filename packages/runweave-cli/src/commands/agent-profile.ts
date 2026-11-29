import type { AgentProfilesResponse } from "@runweave/shared/agent-profiles";
import {
  getBooleanOption,
  getStringOption,
  parseArgs,
  resolveOutputMode,
} from "../args.js";
import { resolveAuthContext } from "../client/auth-context.js";
import { ProfileStore } from "../config/profile-store.js";
import { CliError } from "../errors.js";
import { writeOutput } from "../output/format.js";

export async function normalizeTerminalProfileOption(
  subcommand: string,
  positionals: string[],
  options: Record<string, string | boolean>,
): Promise<string | undefined> {
  const rawProfile = getStringOption(options, "profile");
  const supportsShorthand =
    !getStringOption(options, "agent-profile") &&
    ((subcommand === "task" && positionals[0] === "create") ||
      (subcommand === "review" && positionals[0] === "start"));
  if (rawProfile && supportsShorthand && rawProfile !== "local") {
    const saved = await new ProfileStore().load().catch(() => null);
    if (!saved || !Object.hasOwn(saved.profiles, rawProfile)) {
      options["agent-profile"] = rawProfile;
      delete options.profile;
      return undefined;
    }
  }
  return rawProfile;
}

const ALLOWED_OPTIONS = new Set([
  "json",
  "plain",
  "refresh",
  "profile",
  "backend-port",
  "instance",
  "config-dir",
]);

export async function runAgentProfileCommand(
  subcommand: string | undefined,
  args: string[],
  io: {
    stdout: Pick<NodeJS.WriteStream, "write">;
    env: NodeJS.ProcessEnv;
  },
): Promise<void> {
  if (subcommand !== "list") {
    throw new CliError(
      "Usage: rw agent-profile list [--refresh] [--profile <name>] [--backend-port <port>] [--json]",
      2,
    );
  }
  const parsed = parseArgs(args, new Set(["json", "plain", "refresh"]));
  if (parsed.positionals.length > 0) {
    throw new CliError("Unexpected positional argument for agent-profile list", 2);
  }
  for (const key of Object.keys(parsed.options)) {
    if (!ALLOWED_OPTIONS.has(key)) {
      throw new CliError(`Unsupported option --${key} for agent-profile list`, 2);
    }
  }
  const mode = resolveOutputMode(parsed.options);
  const auth = await resolveAuthContext({
    profileName: getStringOption(parsed.options, "profile"),
    backendPort: getStringOption(parsed.options, "backend-port"),
    env: io.env,
  });
  const refresh = getBooleanOption(parsed.options, "refresh");
  const response = await auth.requestJson<AgentProfilesResponse>(
    `/api/agent-profiles${refresh ? "?refresh=1" : ""}`,
  );
  if (mode === "json") {
    writeOutput(io.stdout, "json", {
      connection: { profile: auth.profileName, baseUrl: auth.baseUrl },
      ...response,
    });
    return;
  }
  if (response.profiles.length === 0) {
    writeOutput(io.stdout, mode, "(no agent profiles configured)");
    return;
  }
  const lines = response.profiles.map((profile) => {
    const modelLabel = [profile.model ?? "default", profile.reasoningEffort]
      .filter(Boolean)
      .join(":");
    const defaultBadge = profile.isDefaultCodeReview
      ? " [default-code-review]"
      : "";
    const reason = profile.availabilityReason
      ? ` (${profile.availabilityReason})`
      : "";
    const header = `${profile.id}\t${profile.label}\t${profile.provider}\t${modelLabel}\t${profile.availability}${defaultBadge}${reason}`;
    return profile.notes ? `${header}\n  notes: ${profile.notes}` : header;
  });
  writeOutput(io.stdout, mode, lines.join("\n"));
}
