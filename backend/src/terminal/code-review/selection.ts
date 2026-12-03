import { resolveConfiguredAgentProfiles } from "@runweave/config-node/agent-profiles";
import type { CreateCodeReviewRequest } from "@runweave/shared/terminal/code-review";
import {
  AgentProfileResolutionError,
  type AgentProfilesService,
} from "../../agent-profiles/service";
import type { TerminalSessionManager } from "../manager/manager";
import { getTerminalSessionAgent } from "../state/terminal-state-service";
import type { ReviewReply } from "./delivery";
import { resolveReviewerExecutable } from "./hooks";
import { CodeReviewError, type ReviewRecord } from "./store";

export interface ResolvedReviewerSelection {
  provider: "codex" | "agy";
  profileId: string | null;
  model: string | null;
  reasoningEffort: string | null;
  selectionNote: string | null;
}

export function resolveHeterogeneousTarget(
  sourceProvider: string | null,
): "codex" | "agy" | null {
  if (sourceProvider === "codex") return "agy";
  if (sourceProvider === "agy") return "codex";
  return null;
}

/** Strict live-only detection for non-replyTo requests; never reads historical lastThreadProvider. */
export function resolveLiveSourceProvider(
  manager: TerminalSessionManager,
  terminalId: string,
  reply?: ReviewReply,
): string | null {
  if (reply) {
    return reply.target.provider;
  }
  const session = manager.getSession(terminalId);
  if (!session || session.status !== "running") {
    return null;
  }
  const activePanelId = manager.getPanelWorkspace(terminalId)?.activePanelId;
  const activePanel = activePanelId ? manager.getPanel(activePanelId) : undefined;
  const panel =
    activePanel && activePanel.terminalSessionId === terminalId
      ? activePanel
      : undefined;
  const owner = panel ?? session;
  if (owner.status !== "running") {
    return null;
  }
  if (owner.terminalState?.state === "shell_idle") {
    return null;
  }
  return getTerminalSessionAgent(owner) ?? owner.terminalState?.agent ?? null;
}

async function resolveWithAgentProfiles(
  agentProfiles: AgentProfilesService | undefined,
  input: {
    profileId?: string | null;
    provider?: "codex" | "agy" | null;
    useDefaultCodeReviewProfile?: boolean;
  },
): Promise<ResolvedReviewerSelection> {
  if (agentProfiles) {
    try {
      const resolved = await agentProfiles.resolveExecutionSelection(input);
      return {
        provider: resolved.provider,
        profileId: resolved.profileId,
        model: resolved.model,
        reasoningEffort: resolved.reasoningEffort,
        selectionNote: null,
      };
    } catch (error) {
      if (error instanceof AgentProfileResolutionError) {
        throw new CodeReviewError(error.status, error.code, error.message);
      }
      throw error;
    }
  }
  if (input.profileId) {
    throw new CodeReviewError(
      400,
      "profile_not_found",
      `未找到指定的 Agent 预设：${input.profileId}`,
    );
  }
  return {
    provider: input.provider ?? "codex",
    profileId: null,
    model: null,
    reasoningEffort: null,
    selectionNote: null,
  };
}

export async function resolveReviewerSelection(input: {
  manager: TerminalSessionManager;
  agentProfiles?: AgentProfilesService;
  terminalId: string;
  request: CreateCodeReviewRequest;
  reply?: ReviewReply;
  previous?: ReviewRecord;
  continuing: boolean;
  previousActive: boolean;
}): Promise<ResolvedReviewerSelection> {
  const {
    manager,
    agentProfiles,
    terminalId,
    request,
    reply,
    previous,
    continuing,
    previousActive,
  } = input;

  // C-1: Explicit profileId / provider or explicit heterogeneous=true
  if (request.profileId || request.provider) {
    return resolveWithAgentProfiles(agentProfiles, {
      profileId: request.profileId,
      provider: request.provider,
      useDefaultCodeReviewProfile: false,
    });
  }
  if (request.heterogeneous === true) {
    const sourceProvider = resolveLiveSourceProvider(manager, terminalId, reply);
    const target = resolveHeterogeneousTarget(sourceProvider);
    if (!target) {
      throw new CodeReviewError(
        409,
        "heterogeneous_source_unsupported",
        "当前终端未运行 Codex 或 AGY 会话，无法确定异构 Review 目标",
      );
    }
    const executable = await resolveReviewerExecutable(target);
    if (!executable.resolved) {
      throw new CodeReviewError(
        409,
        "provider_unavailable",
        `目标异构 Review CLI（${target}）不可用，请检查安装状态或 agents.${target}.binary 配置`,
      );
    }
    return {
      provider: target,
      profileId: null,
      model: null,
      reasoningEffort: null,
      selectionNote: null,
    };
  }

  const configured = resolveConfiguredAgentProfiles();

  // C-2: Unclosed open-case re-review continuation (no explicit override)
  if (continuing && previous && !previousActive && request.heterogeneous === undefined) {
    const previousProfileId = previous.run.reviewerProfileId ?? null;
    if (
      previousProfileId &&
      agentProfiles &&
      configured.profiles.some((profile) => profile.id === previousProfileId)
    ) {
      return resolveWithAgentProfiles(agentProfiles, {
        profileId: previousProfileId,
        useDefaultCodeReviewProfile: false,
      });
    }
    const provider: "codex" | "agy" = previous.run.reviewerProvider ?? "codex";
    const executable = await resolveReviewerExecutable(provider);
    if (!executable.resolved) {
      throw new CodeReviewError(
        409,
        "provider_unavailable",
        `复审 Reviewer CLI（${provider}）不可用，请检查安装状态或 agents.${provider}.binary 配置`,
      );
    }
    return {
      provider,
      profileId: null,
      model: null,
      reasoningEffort: null,
      selectionNote: null,
    };
  }

  // C-3: Default named code-review profile
  if (agentProfiles && configured.defaultCodeReviewProfileId) {
    return resolveWithAgentProfiles(agentProfiles, {
      useDefaultCodeReviewProfile: true,
    });
  }

  // C-4: Global heterogeneous toggle (when not explicitly disabled)
  if (configured.codeReviewHeterogeneous && request.heterogeneous !== false) {
    const sourceProvider = resolveLiveSourceProvider(manager, terminalId, reply);
    const target = resolveHeterogeneousTarget(sourceProvider);
    if (!target) {
      const codexExec = await resolveReviewerExecutable("codex");
      if (!codexExec.resolved) {
        throw new CodeReviewError(
          409,
          "provider_unavailable",
          "默认 Review CLI（codex）不可用，请检查安装状态或 agents.codex.binary 配置",
        );
      }
      return {
        provider: "codex",
        profileId: null,
        model: null,
        reasoningEffort: null,
        selectionNote: "当前终端未运行 Codex 或 AGY 会话，已回退默认 codex",
      };
    }
    if (target === "agy") {
      const agyExec = await resolveReviewerExecutable("agy");
      if (agyExec.resolved) {
        return {
          provider: "agy",
          profileId: null,
          model: null,
          reasoningEffort: null,
          selectionNote: null,
        };
      }
      const codexExec = await resolveReviewerExecutable("codex");
      if (codexExec.resolved) {
        return {
          provider: "codex",
          profileId: null,
          model: null,
          reasoningEffort: null,
          selectionNote: "目标异构 Review CLI（agy）不可用，已自动回退默认 codex",
        };
      }
      throw new CodeReviewError(
        409,
        "provider_unavailable",
        "目标异构 Review CLI（agy）与回退 CLI（codex）均不可用",
      );
    }
    // target === "codex" (sourceProvider === "agy")
    const codexExec = await resolveReviewerExecutable("codex");
    if (codexExec.resolved) {
      return {
        provider: "codex",
        profileId: null,
        model: null,
        reasoningEffort: null,
        selectionNote: null,
      };
    }
    throw new CodeReviewError(
      409,
      "provider_unavailable",
      "目标异构 Review CLI（codex）不可用",
    );
  }

  // C-5: Default fallback
  return {
    provider: "codex",
    profileId: null,
    model: null,
    reasoningEffort: null,
    selectionNote: null,
  };
}
