export type AgentModelProvider = "codex" | "traex" | "agy";

export interface AgentCatalogModel {
  id: string;
  label: string;
  description: string;
  contextWindow: number | null;
  defaultReasoningEffort: string | null;
  reasoningEfforts: string[];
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
}

export interface AgentModelCatalogsResponse {
  catalogs: Record<AgentModelProvider, AgentProviderCatalog>;
}

export type AgentCliId = "agy" | "codex" | "claude" | "pi" | "traex";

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
