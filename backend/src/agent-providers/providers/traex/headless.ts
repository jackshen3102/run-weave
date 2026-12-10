import type {
  HeadlessCapabilities,
  HeadlessExecutionFacet,
} from "../../types";
import {
  buildCodexFamilyInvocation,
  extractCodexFinalOutput,
  parseCodexStreamLine,
} from "../codex/headless";

const TRAEX_HEADLESS_CAPABILITIES: HeadlessCapabilities = {
  supportsNativeSchema: true,
  supportsPromptSchema: true,
  supportsEffort: false,
  supportsMcp: true,
  supportsImages: false,
  supportsResume: false,
  supportsStreaming: true,
  supportedSandboxPolicies: ["full_access"],
};

export const traexHeadlessFacet: HeadlessExecutionFacet = {
  capabilities: TRAEX_HEADLESS_CAPABILITIES,

  buildInvocation(req, spec, workDir) {
    return buildCodexFamilyInvocation({
      request: req,
      spec,
      workDir,
      allowEffort: false,
      includeLastMessageFile: true,
    });
  },

  parseStreamLine: parseCodexStreamLine,

  extractFinalOutput(raw) {
    return extractCodexFinalOutput(raw, raw.maxOutputBytes);
  },
};
