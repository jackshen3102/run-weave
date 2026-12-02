import { listAllAgentCommandNames } from "@runweave/shared/agent-providers";
import type { TerminalAgentFacet } from "../../types";

export const piTerminalFacet: TerminalAgentFacet = {
  kind: "pi",
  commandNames: listAllAgentCommandNames("pi"),
  supportsFork: false,
  supportsLiveSettings: false,
  supportsSideChat: false,

  buildModelArgs({ model }) {
    return model ? ["--model", model] : [];
  },
};
