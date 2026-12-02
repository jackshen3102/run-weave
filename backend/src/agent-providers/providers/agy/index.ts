import { AGENT_PROVIDER_MANIFESTS } from "@runweave/shared/agent-providers";
import type { BackendAgentProvider } from "../../types";
import { agyModelCatalogFacet } from "./catalog";
import { agyCliRuntimeFacet } from "./cli-runtime";
import { agyHeadlessFacet } from "./headless";
import { agyTerminalFacet } from "./terminal";

export const agyProvider: BackendAgentProvider = {
  id: "agy",
  manifest: AGENT_PROVIDER_MANIFESTS.agy,
  declaredCapabilities: [
    "prepare",
    "conversation",
    "resume",
    "queue",
    "attachments",
    "liveSettings",
    "background",
  ],
  supportsQuota: true,
  cliRuntime: agyCliRuntimeFacet,
  modelCatalog: agyModelCatalogFacet,
  headless: agyHeadlessFacet,
  terminal: agyTerminalFacet,
};
