import { AGENT_PROVIDER_MANIFESTS } from "@runweave/shared/agent-providers";
import type { BackendAgentProvider } from "../../types";
import { piCliRuntimeFacet } from "./cli-runtime";
import { piTerminalFacet } from "./terminal";

export const piProvider: BackendAgentProvider = {
  id: "pi",
  manifest: AGENT_PROVIDER_MANIFESTS.pi,
  declaredCapabilities: [
    "prepare",
    "conversation",
    "resume",
    "queue",
    "attachments",
  ],
  supportsQuota: false,
  cliRuntime: piCliRuntimeFacet,
  terminal: piTerminalFacet,
};
