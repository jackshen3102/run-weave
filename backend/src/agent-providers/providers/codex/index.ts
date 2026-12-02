import { AGENT_PROVIDER_MANIFESTS } from "@runweave/shared/agent-providers";
import type { BackendAgentProvider } from "../../types";
import { codexModelCatalogFacet } from "./catalog";
import { codexCliRuntimeFacet } from "./cli-runtime";
import { codexControlRpcFacet } from "./control-rpc";
import { codexHeadlessFacet } from "./headless";
import { codexTerminalFacet } from "./terminal";

export const codexProvider: BackendAgentProvider = {
  id: "codex",
  manifest: AGENT_PROVIDER_MANIFESTS.codex,
  declaredCapabilities: [
    "prepare",
    "conversation",
    "resume",
    "queue",
    "attachments",
    "liveSettings",
    "questions",
    "fork",
    "sideChat",
    "background",
  ],
  supportsQuota: true,
  cliRuntime: codexCliRuntimeFacet,
  modelCatalog: codexModelCatalogFacet,
  headless: codexHeadlessFacet,
  controlRpc: codexControlRpcFacet,
  terminal: codexTerminalFacet,
};
