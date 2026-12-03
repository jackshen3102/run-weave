export type AgentProfileProvider = "codex" | "agy";

export type AgyAuthMode = "inherit" | "keychain" | "ssh-token";
export type AgyEffectiveAuthSource = "keychain" | "ssh-token";

export const AGENT_PROFILES_MAX_COUNT = 24;
export const AGENT_PROFILE_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,39}$/;
export const AGENT_PROFILE_LABEL_MAX_LENGTH = 80;
export const AGENT_PROFILE_NOTES_MAX_LENGTH = 280;

export interface ConfiguredAgentProfile {
  id: string;
  label: string;
  provider: AgentProfileProvider;
  model?: string | null;
  reasoningEffort?: string | null;
  /** 供编排主 Agent 与人类了解该预设适用场景（<= 280 字符） */
  notes?: string | null;
}

export type AgentProfileAvailability =
  | "available"
  | "provider_unavailable"
  | "model_unavailable";

export interface ResolvedAgentProfile extends ConfiguredAgentProfile {
  availability: AgentProfileAvailability;
  availabilityReason?: string | null;
  isDefaultCodeReview: boolean;
}

export interface AgentProfilesResponse {
  profiles: ResolvedAgentProfile[];
  defaultCodeReviewProfileId: string | null;
  codeReviewHeterogeneous?: boolean;
}
