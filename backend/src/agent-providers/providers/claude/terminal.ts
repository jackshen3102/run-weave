import { lstat, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import { resolveClaudeConfiguration } from "@runweave/config-node/claude";
import { listAllAgentCommandNames } from "@runweave/shared/agent-providers";
import type { TerminalAgentFacet } from "../../types";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function resolveClaudeResumeTarget(
  threadId: string,
): Promise<string> {
  const normalized = threadId.trim();
  if (!UUID_PATTERN.test(normalized)) {
    throw new Error("Invalid Claude session ID");
  }
  const { projectsDirectory } = resolveClaudeConfiguration();
  const [rootReal, rootStat] = await Promise.all([
    realpath(projectsDirectory).catch(() => null),
    lstat(projectsDirectory).catch(() => null),
  ]);
  if (!rootReal || !rootStat?.isDirectory() || rootStat.isSymbolicLink()) {
    throw new Error("Claude projects directory is unavailable");
  }
  const entries = await readdir(projectsDirectory, {
    withFileTypes: true,
  }).catch(() => []);
  let matchCount = 0;
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const projectDir = path.join(projectsDirectory, entry.name);
    const transcriptPath = path.join(projectDir, `${normalized}.jsonl`);
    const stat = await lstat(transcriptPath).catch(() => null);
    if (!stat) continue;
    const projectStat = await lstat(projectDir).catch(() => null);
    const resolved = await realpath(transcriptPath).catch(() => null);
    if (
      !projectStat?.isDirectory() ||
      projectStat.isSymbolicLink() ||
      !stat.isFile() ||
      stat.isSymbolicLink() ||
      !resolved ||
      !resolved.startsWith(`${rootReal}${path.sep}`)
    ) {
      throw new Error("Claude session transcript path is unsafe");
    }
    matchCount += 1;
    if (matchCount > 1) {
      throw new Error("Claude session transcript is ambiguous across projects");
    }
  }
  if (matchCount === 0) {
    throw new Error(
      `Saved Claude session transcript not found: ${normalized}`,
    );
  }
  return normalized;
}

export const claudeTerminalFacet: TerminalAgentFacet = {
  kind: "claude",
  commandNames: listAllAgentCommandNames("claude"),
  supportsFork: false,
  supportsLiveSettings: false,
  supportsSideChat: false,

  buildModelArgs({ model }) {
    return model ? ["--model", model] : [];
  },

  resolveResumeTarget: resolveClaudeResumeTarget,
};
