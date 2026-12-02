import type {
  AgentCapabilityName,
  AgentCapabilityState,
} from "../agent-capabilities";

export const CANONICAL_AGENT_PROVIDERS = [
  "codex",
  "agy",
  "traex",
  "claude",
  "pi",
] as const;

export type AgentProviderId = (typeof CANONICAL_AGENT_PROVIDERS)[number];

/** Historical protocol, SQLite, and process-name aliases normalized into canonical provider IDs. */
export const AGENT_PROVIDER_LEGACY_ALIASES: Readonly<
  Record<string, AgentProviderId>
> = {
  trae: "traex",
  traecli: "traex",
};

export function isAgentProviderId(value: unknown): value is AgentProviderId {
  return (
    typeof value === "string" &&
    (CANONICAL_AGENT_PROVIDERS as readonly string[]).includes(value)
  );
}

export function normalizeAgentProviderId(
  raw: string | null | undefined,
): AgentProviderId | null {
  if (!raw) return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return null;
  if ((CANONICAL_AGENT_PROVIDERS as readonly string[]).includes(trimmed)) {
    return trimmed as AgentProviderId;
  }
  return AGENT_PROVIDER_LEGACY_ALIASES[trimmed] ?? null;
}

/** Legacy wire / SQLite key helper for consumers still expecting "trae" instead of "traex". */
export function toLegacyTraeProviderId(
  id: AgentProviderId,
): "codex" | "agy" | "trae" | "claude" | "pi" {
  return id === "traex" ? "trae" : id;
}

export type AgentQueueSubmitKey = "tab" | "alt_enter" | "alt_m";

export type AgentLiveModelSelectionMode =
  | "two_step_model_effort"
  | "single_step_variant"
  | "unsupported";

export type AgentEffortBinding = "flag" | "baked_in_model_id" | "none";

export interface AgentProviderTerminalInteraction {
  /** Queue submit shortcut key used by Web floating-composer and iOS AppSession+Input. */
  queueSubmitKey: AgentQueueSubmitKey | null;
  /** Interactive model switcher behavior used by Web & iOS live terminal settings. */
  liveModelSelectionMode: AgentLiveModelSelectionMode;
  /** Fallback reasoning effort choices when model catalog cache is unavailable. */
  fallbackEfforts: readonly string[];
  /** CLI resume argument syntax. */
  resumeArg:
    | { kind: "subcommand"; value: "resume" }
    | { kind: "flag"; value: "--resume" | "--session" };
  /** Initial prompt argument style when launching in a terminal. */
  initialPromptArg: { kind: "positional" } | { kind: "flag"; value: "-i" };
  /** Optional iOS touch scroll sensitivity multiplier (defaults to 1.0). */
  iosScrollSensitivity?: number;
}

export interface AgentProviderManifest {
  id: AgentProviderId;
  aliases: readonly string[];
  displayName: string;
  cliLabel: string;
  defaultBinary: string;
  configDomain: `agents.${AgentProviderId}`;
  docsUrl: string | null;
  knownNpmPackages: readonly string[];
  /** Whether this provider is allowed as a target for Agent Profiles. */
  profileEligible: boolean;
  /** Whether this provider is eligible as an independent code reviewer. */
  codeReviewEligible: boolean;
  /** Whether this provider is eligible for workspace terminal launch & context handoff. */
  terminalLaunchEligible: boolean;
  /** Whether interactive/backend integration has been verified (claude stays false). */
  integrationVerified: boolean;
  terminalInteraction: AgentProviderTerminalInteraction;
}

export const AGENT_PROVIDER_MANIFESTS: Readonly<
  Record<AgentProviderId, AgentProviderManifest>
> = {
  codex: {
    id: "codex",
    aliases: [],
    displayName: "Codex",
    cliLabel: "Codex CLI",
    defaultBinary: "codex",
    configDomain: "agents.codex",
    docsUrl: "https://github.com/openai/codex",
    knownNpmPackages: ["@openai/codex"],
    profileEligible: true,
    codeReviewEligible: true,
    terminalLaunchEligible: true,
    integrationVerified: true,
    terminalInteraction: {
      queueSubmitKey: "tab",
      liveModelSelectionMode: "two_step_model_effort",
      fallbackEfforts: ["low", "medium", "high", "xhigh"],
      resumeArg: { kind: "subcommand", value: "resume" },
      initialPromptArg: { kind: "positional" },
    },
  },
  agy: {
    id: "agy",
    aliases: [],
    displayName: "Antigravity CLI",
    cliLabel: "Antigravity CLI (agy)",
    defaultBinary: "agy",
    configDomain: "agents.agy",
    docsUrl: null,
    knownNpmPackages: [],
    profileEligible: true,
    codeReviewEligible: true,
    terminalLaunchEligible: true,
    integrationVerified: true,
    terminalInteraction: {
      queueSubmitKey: "alt_m",
      liveModelSelectionMode: "single_step_variant",
      fallbackEfforts: ["low", "medium", "high", "xhigh", "max"],
      resumeArg: { kind: "flag", value: "--resume" },
      initialPromptArg: { kind: "flag", value: "-i" },
    },
  },
  traex: {
    id: "traex",
    aliases: ["trae", "traecli"],
    displayName: "TraeX",
    cliLabel: "TraeX CLI",
    defaultBinary: "traex",
    configDomain: "agents.traex",
    docsUrl: null,
    knownNpmPackages: [],
    profileEligible: false,
    codeReviewEligible: false,
    terminalLaunchEligible: true,
    integrationVerified: true,
    terminalInteraction: {
      queueSubmitKey: "tab",
      liveModelSelectionMode: "two_step_model_effort",
      fallbackEfforts: ["low", "medium", "high", "xhigh"],
      resumeArg: { kind: "subcommand", value: "resume" },
      initialPromptArg: { kind: "positional" },
    },
  },
  claude: {
    id: "claude",
    aliases: [],
    displayName: "Claude Code",
    cliLabel: "Claude Code CLI",
    defaultBinary: "claude",
    configDomain: "agents.claude",
    docsUrl: "https://docs.anthropic.com/en/docs/claude-code/setup",
    knownNpmPackages: ["@anthropic-ai/claude-code"],
    profileEligible: false,
    codeReviewEligible: false,
    terminalLaunchEligible: true,
    integrationVerified: false,
    terminalInteraction: {
      queueSubmitKey: null,
      liveModelSelectionMode: "unsupported",
      fallbackEfforts: [],
      resumeArg: { kind: "flag", value: "--resume" },
      initialPromptArg: { kind: "positional" },
      iosScrollSensitivity: 0.75,
    },
  },
  pi: {
    id: "pi",
    aliases: [],
    displayName: "Pi Coding Agent",
    cliLabel: "Pi Coding Agent",
    defaultBinary: "pi",
    configDomain: "agents.pi",
    docsUrl: "https://www.npmjs.com/package/@mariozechner/pi-coding-agent",
    knownNpmPackages: [
      "@mariozechner/pi-coding-agent",
      "@earendil-works/pi-coding-agent",
    ],
    profileEligible: false,
    codeReviewEligible: false,
    terminalLaunchEligible: true,
    integrationVerified: true,
    terminalInteraction: {
      queueSubmitKey: "alt_enter",
      liveModelSelectionMode: "unsupported",
      fallbackEfforts: [],
      resumeArg: { kind: "flag", value: "--session" },
      initialPromptArg: { kind: "positional" },
    },
  },
};

export const AGENT_PROVIDER_MANIFEST_LIST: readonly AgentProviderManifest[] =
  Object.values(AGENT_PROVIDER_MANIFESTS);

export function listProfileEligibleAgentProviders(): AgentProviderId[] {
  return AGENT_PROVIDER_MANIFEST_LIST.filter((m) => m.profileEligible).map(
    (m) => m.id,
  );
}

export function listAllAgentCommandNames(id: AgentProviderId): string[] {
  const manifest = AGENT_PROVIDER_MANIFESTS[id];
  return [manifest.defaultBinary, ...manifest.aliases];
}

export interface AgentProviderSnapshot {
  manifest: AgentProviderManifest;
  availability: AgentCapabilityState;
  version: string | null;
  binaryPath: string | null;
  capabilities: Record<AgentCapabilityName, AgentCapabilityState>;
  features: {
    hasModelCatalog: boolean;
    hasHeadless: boolean;
    hasControlRpc: boolean;
    hasQuota: boolean;
    supportsImages: boolean;
    supportsMcp: boolean;
    supportsHeadlessResume: boolean;
  };
  catalogSummary: {
    source: "fresh" | "cache" | "none" | null;
    modelCount: number | null;
    refreshedAt: string | null;
  };
}

export interface AgentProvidersResponse {
  schemaVersion: 1;
  checkedAt: string;
  providers: AgentProviderSnapshot[];
}
