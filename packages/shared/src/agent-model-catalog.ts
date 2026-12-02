import type {
  AgentEffortBinding,
  AgentProviderId,
} from "./agent-providers";

export type AgentModelProvider = AgentProviderId;

export interface AgentCatalogModel {
  id: string;
  label: string;
  description: string;
  contextWindow: number | null;
  defaultReasoningEffort: string | null;
  reasoningEfforts: string[];
  effortBinding?: AgentEffortBinding;
  supportsFast: boolean;
  supportsMax: boolean;
}

export interface AgentProviderCatalog {
  provider: AgentModelProvider;
  command: AgentModelProvider;
  availability: "available" | "unavailable";
  source: "fresh" | "cache" | "none";
  version: string | null;
  binaryPath?: string | null;
  capturedAt: string | null;
  models: AgentCatalogModel[];
  errorCode: "cli_missing" | "catalog_unavailable" | null;
  authMode?: "inherit" | "keychain" | "ssh-token" | null;
  effectiveAuthSource?: "keychain" | "ssh-token" | null;
  providerMeta?: Record<string, string | null>;
}

export interface AgentModelCatalogsResponse {
  catalogs: Partial<Record<AgentModelProvider, AgentProviderCatalog>>;
}

export type AgentCliId = AgentProviderId;

export type AgentCliPackageManager = "npm" | "pnpm" | "homebrew" | "unknown";

export interface AgentCliHealthEntry {
  id: AgentCliId;
  label: string;
  command: string;
  installed: boolean;
  binaryPath: string | null;
  version: string | null;
  packageManager: AgentCliPackageManager;
  upgradeCommand: string | null;
  docsUrl: string | null;
  catalogRefreshedAt: string | null;
  catalogSource: "fresh" | "cache" | "none" | null;
  modelCount: number | null;
}

export interface AgentCliHealthResponse {
  checkedAt: string;
  backgroundRefreshIntervalMs: number;
  clis: AgentCliHealthEntry[];
}
