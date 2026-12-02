import { AGENT_PROVIDER_MANIFESTS } from "@runweave/shared/agent-providers";
import type { BackendAgentProvider } from "../../types";
import { traexModelCatalogFacet } from "./catalog";
import { traexCliRuntimeFacet } from "./cli-runtime";
import { traexControlRpcFacet } from "./control-rpc";
import { traexHeadlessFacet } from "./headless";
import { traexTerminalFacet } from "./terminal";

export const traexProvider: BackendAgentProvider = {
  id: "traex",
  manifest: AGENT_PROVIDER_MANIFESTS.traex,
  declaredCapabilities: [
    "prepare",
    "conversation",
    "resume",
    "queue",
    "attachments",
    "liveSettings",
  ],
  supportsQuota: false,
  cliRuntime: traexCliRuntimeFacet,
  modelCatalog: traexModelCatalogFacet,
  headless: traexHeadlessFacet,
  controlRpc: traexControlRpcFacet,
  terminal: traexTerminalFacet,
};
