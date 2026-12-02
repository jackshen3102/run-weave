import {
  AGENT_PROVIDER_MANIFESTS,
  normalizeAgentProviderId,
} from "../agent-providers";

/** CLI argument grammar only; filesystem validation belongs to the host adapter. */
export function buildAgentResumeArgs(agent: string, thread: string): string[] {
  const canonical = normalizeAgentProviderId(agent);
  const resumeArg = canonical
    ? AGENT_PROVIDER_MANIFESTS[canonical].terminalInteraction.resumeArg
    : null;
  return [resumeArg?.value ?? "resume", thread];
}
