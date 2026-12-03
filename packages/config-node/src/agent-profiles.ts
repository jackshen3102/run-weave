import {
  AGENT_PROVIDER_MANIFESTS,
  isAgentProviderId,
} from "@runweave/shared/agent-providers";
import {
  AGENT_PROFILES_MAX_COUNT,
  AGENT_PROFILE_ID_PATTERN,
  AGENT_PROFILE_LABEL_MAX_LENGTH,
  AGENT_PROFILE_NOTES_MAX_LENGTH,
  type AgentProfileProvider,
  type ConfiguredAgentProfile,
} from "@runweave/shared/agent-profiles";
import { isConfigurationObject } from "@runweave/shared/configuration";
import { ConfigurationError } from "./errors";
import { configuration, setting, settingText } from "./runtime";

function hasControlCharacters(value: string): boolean {
  return [...value].some(
    (character) =>
      character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
  );
}

function isAgentProfileProvider(value: unknown): value is AgentProfileProvider {
  return (
    isAgentProviderId(value) && AGENT_PROVIDER_MANIFESTS[value].profileEligible
  );
}

export function resolveConfiguredAgentProfiles(): {
  profiles: ConfiguredAgentProfile[];
  defaultCodeReviewProfileId: string | null;
  codeReviewHeterogeneous: boolean;
} {
  configuration().requireDomain("agents.profiles");
  configuration().requireDomain("agents.defaults");

  const rawProfiles = setting("agents.profiles");
  const profiles: ConfiguredAgentProfile[] = [];
  const seenIds = new Set<string>();

  if (rawProfiles !== undefined && rawProfiles !== null) {
    if (
      !Array.isArray(rawProfiles) ||
      rawProfiles.length > AGENT_PROFILES_MAX_COUNT
    ) {
      throw new ConfigurationError("CONFIG_DOMAIN_INVALID", ["agents.profiles"]);
    }
    for (let index = 0; index < rawProfiles.length; index += 1) {
      const item = rawProfiles[index];
      if (!isConfigurationObject(item)) {
        throw new ConfigurationError("CONFIG_DOMAIN_INVALID", [
          `agents.profiles.${index}`,
        ]);
      }
      const id = typeof item.id === "string" ? item.id : "";
      const label = typeof item.label === "string" ? item.label.trim() : "";
      const provider = item.provider;
      if (
        !AGENT_PROFILE_ID_PATTERN.test(id) ||
        seenIds.has(id) ||
        !label ||
        label.length > AGENT_PROFILE_LABEL_MAX_LENGTH ||
        hasControlCharacters(label) ||
        !isAgentProfileProvider(provider)
      ) {
        throw new ConfigurationError("CONFIG_DOMAIN_INVALID", [
          `agents.profiles.${index}`,
        ]);
      }
      seenIds.add(id);
      const model =
        typeof item.model === "string" && item.model.trim()
          ? item.model
          : null;
      const reasoningEffort =
        typeof item.reasoningEffort === "string" && item.reasoningEffort.trim()
          ? item.reasoningEffort
          : null;
      const notes =
        typeof item.notes === "string"
          ? [...item.notes].length <= AGENT_PROFILE_NOTES_MAX_LENGTH
            ? item.notes
            : null
          : null;
      profiles.push({
        id,
        label,
        provider,
        model,
        reasoningEffort,
        notes,
      });
    }
  }

  const defaultCodeReviewProfileId =
    settingText("agents.defaults.codeReviewProfileId")?.trim() || null;
  if (
    defaultCodeReviewProfileId &&
    !seenIds.has(defaultCodeReviewProfileId)
  ) {
    throw new ConfigurationError("CONFIG_AGENT_PROFILE_NOT_FOUND", [
      "agents.defaults.codeReviewProfileId",
    ]);
  }

  const codeReviewHeterogeneous =
    setting("agents.defaults.codeReviewHeterogeneous") === true;

  return {
    profiles,
    defaultCodeReviewProfileId,
    codeReviewHeterogeneous,
  };
}
