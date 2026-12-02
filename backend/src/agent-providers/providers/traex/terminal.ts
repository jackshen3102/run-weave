import { listAllAgentCommandNames } from "@runweave/shared/agent-providers";
import type { TerminalAgentFacet } from "../../types";
import {
  readCodexFamilyCurrentModel,
  readCodexFamilyDefaultModel,
  readCodexFamilyScreenModel,
} from "../codex/terminal";
import { traexControlRpcFacet } from "./control-rpc";

export const traexTerminalFacet: TerminalAgentFacet = {
  kind: "traex",
  commandNames: listAllAgentCommandNames("traex"),
  supportsFork: false,
  supportsLiveSettings: true,
  supportsSideChat: false,

  buildModelArgs({ model, effort }) {
    return [
      ...(model ? ["--model", model] : []),
      ...(effort
        ? ["--config", `model_reasoning_effort=${JSON.stringify(effort)}`]
        : []),
    ];
  },

  async resolveResumeTarget(threadId) {
    return threadId;
  },

  readScreenModel: readCodexFamilyScreenModel,

  readCurrentModel({ threadId }, models) {
    return readCodexFamilyCurrentModel(
      traexControlRpcFacet.getSingletonClient(),
      threadId,
      models,
    );
  },

  readDefaultModel({ cwd }, models) {
    return readCodexFamilyDefaultModel(
      traexControlRpcFacet.getSingletonClient(),
      cwd,
      models,
    );
  },
};
