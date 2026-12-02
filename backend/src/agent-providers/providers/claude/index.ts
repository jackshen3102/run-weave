import { AGENT_PROVIDER_MANIFESTS } from "@runweave/shared/agent-providers";
import type { BackendAgentProvider } from "../../types";
import { claudeCliRuntimeFacet } from "./cli-runtime";
import { claudeTerminalFacet } from "./terminal";

export const claudeProvider: BackendAgentProvider = {
  id: "claude",
  manifest: AGENT_PROVIDER_MANIFESTS.claude,
  // Explicitly empty: manifest.integrationVerified === false preserves integration_unverified gate.
  declaredCapabilities: [],
  supportsQuota: false,
  cliRuntime: claudeCliRuntimeFacet,
  terminal: claudeTerminalFacet,
};
