import type { AppHomeOverviewResponse, AppHomeOverviewSession } from "@runweave/shared/terminal/session";
import type { TerminalState } from "@runweave/shared/terminal/state";
import { deriveDisplayStatus } from "@runweave/shared/terminal/state-projection";
import { Router } from "express";
import { z } from "zod";
import { BranchUpdatesTargetChangedError, HomeBranchStatusService } from "../../terminal/git/home-branch-status";
import path from "node:path";
import { logger } from "../../logging/index";
import type { TerminalSessionManager } from "../../terminal/manager/manager";
import {
  getTerminalSessionAgent,
  type TerminalStateService,
} from "../../terminal/state/terminal-state-service";
import {
  toPanelWorkspacePayload,
  toProjectPayload,
  toSessionListItem,
} from "../../terminal/application/payloads";
import { resolveEffectiveTerminalState } from "../../terminal/application/terminal-state-projection";
import { homeConversation, readHomeConversationPreviews } from "../../terminal/application/home-conversation";

type TerminalSession = ReturnType<
  TerminalSessionManager["listSessions"]
>[number];
type DisplayStatusPayload = Pick<
  AppHomeOverviewSession,
  "displayStatus" | "displayStatusLabel" | "terminalState"
>;

function resolveThreadIdentity(
  terminalSessionManager: TerminalSessionManager,
  session: TerminalSession,
  effectiveState: TerminalState,
): {
  provider: NonNullable<TerminalSession["threadProvider"]>;
  id: string;
  preview?: string;
} | null {
  const activeAgent = effectiveState.agent ?? getTerminalSessionAgent(session);
  if (!activeAgent) {
    return null;
  }
  const runningPanels = terminalSessionManager
    .listPanels(session.id)
    .filter((panel) => panel.status === "running");
  const activePanelId =
    terminalSessionManager.getPanelWorkspace(session.id)?.activePanelId ?? null;
  const matchingPanels = runningPanels
    .filter(
      (panel) =>
        (panel.terminalState?.agent ?? getTerminalSessionAgent(panel)) ===
        activeAgent,
    )
    .sort((left, right) => {
      const leftFocused = left.id === activePanelId ? 1 : 0;
      const rightFocused = right.id === activePanelId ? 1 : 0;
      if (leftFocused !== rightFocused) return rightFocused - leftFocused;
      return left.id.localeCompare(right.id);
    });
  for (const panel of matchingPanels) {
    if (panel.threadId) {
      const provider = panel.threadProvider ?? "codex";
      if (provider === activeAgent) {
        return { provider, id: panel.threadId, preview: panel.preview };
      }
    }
    if (panel.lastThreadId && panel.lastThreadProvider === activeAgent) {
      return {
        provider: panel.lastThreadProvider,
        id: panel.lastThreadId,
        preview: panel.preview,
      };
    }
  }
  if (session.threadId) {
    const provider = session.threadProvider ?? "codex";
    return provider === activeAgent
      ? { provider, id: session.threadId, preview: session.preview }
      : null;
  }
  if (
    session.lastThreadId &&
    session.lastThreadProvider &&
    session.lastThreadProvider === activeAgent
  ) {
    return {
      provider: session.lastThreadProvider,
      id: session.lastThreadId,
      preview: session.preview,
    };
  }
  return null;
}

const appHomeLogger = logger.child({ component: "app-home-overview" });

function basename(value: string): string {
  const normalized = value.trim().replace(/[\\/]+$/, "");
  return path.basename(normalized) || normalized || value;
}

function buildSessionTitle(
  session: TerminalSession,
  effectiveState: TerminalState,
): string {
  const alias = session.alias?.trim();
  if (alias) {
    return alias;
  }

  const agent = effectiveState.agent ?? getTerminalSessionAgent(session);
  const commandLabel =
    agent ?? session.activeCommand?.trim() ?? basename(session.command);
  const directoryLabel = basename(session.cwd);
  return directoryLabel ? `${commandLabel} · ${directoryLabel}` : commandLabel;
}

function buildDisplayStatus(
  session: TerminalSession,
  terminalState: TerminalState,
): DisplayStatusPayload {
  const effectiveState: TerminalState =
    session.status === "exited"
      ? { state: "shell_idle", agent: null }
      : terminalState;
  const display = deriveDisplayStatus(session.status, effectiveState);
  return {
    displayStatus: display.displayStatus,
    displayStatusLabel: display.displayStatusLabel,
    terminalState: effectiveState,
  };
}

export async function buildAppHomeOverviewPayload(
  terminalSessionManager: TerminalSessionManager,
  terminalStateService: TerminalStateService,
): Promise<AppHomeOverviewResponse> {
  const sessions = terminalSessionManager.listSessions().map((session) => {
    const conversation = homeConversation(terminalSessionManager, session);
    const state = resolveEffectiveTerminalState(
      terminalSessionManager,
      terminalStateService,
      session,
    );
    const identity = resolveThreadIdentity(
      terminalSessionManager,
      session,
      state,
    );
    return {
      ...toSessionListItem(
        session,
        state,
        toPanelWorkspacePayload(terminalSessionManager, session.id),
      ),
      threadId: identity?.id,
      preview: identity?.preview?.trim() || undefined,
      title: buildSessionTitle(session, state),
      subtitle: conversation.subtitle,
      conversationKey: conversation.key,
      ...buildDisplayStatus(session, state),
    };
  });

  return {
    projects: terminalSessionManager
      .listProjects()
      .map((project) => toProjectPayload(project)),
    sessions,
  };
}

export function createAppHomeOverviewRouter(options: {
  terminalSessionManager: TerminalSessionManager;
  terminalStateService: TerminalStateService;
}) {
  const router = Router();
  const branchStatus = new HomeBranchStatusService();
  const mainBranchFor = (projectId: string): string | null => options.terminalSessionManager.getProject(
    options.terminalSessionManager.resolveParentProjectId(projectId),
  )?.mainBranch ?? null;
  const branchRequest = z.object({
    terminalSessionIds: z.array(z.string().min(1).max(200)).max(100),
    refresh: z.boolean().optional(),
  }).strict();

  router.get("/home/branch-updates/:terminalSessionId", async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const parsed = z.object({ refresh: z.enum(["true", "false"]).optional() }).strict().safeParse(req.query);
    if (!parsed.success) { res.status(400).json({ message: "Invalid branch updates request" }); return; }
    const session = options.terminalSessionManager.getSession(req.params.terminalSessionId);
    if (!session) { res.status(404).json({ message: "Terminal not found" }); return; }
    const cwd = session.cwd;
    const projectId = session.projectId;
    const mainBranch = mainBranchFor(projectId);
    try {
      const value = await branchStatus.branchUpdates({ kind: "terminal", terminalSessionId: session.id, cwd }, parsed.data.refresh === "true", mainBranch);
      if (options.terminalSessionManager.getSession(session.id)?.cwd !== cwd
        || options.terminalSessionManager.getSession(session.id)?.projectId !== projectId
        || mainBranchFor(projectId) !== mainBranch) throw new BranchUpdatesTargetChangedError();
      res.json(value);
    } catch (error) {
      res.status(error instanceof BranchUpdatesTargetChangedError ? 409 : 503).json({
        message: error instanceof BranchUpdatesTargetChangedError ? "读取目标已变化，请重新打开" : "主分支更新暂不可用",
        code: error instanceof BranchUpdatesTargetChangedError ? "branch_updates_target_changed" : "branch_updates_unavailable",
      });
    }
  });

  router.post("/home/conversation-previews", async (req, res) => {
    const parsed = z.object({ terminalSessionIds: z.array(z.string().min(1).max(200)).max(100) })
      .strict().safeParse(req.body);
    if (!parsed.success) { res.status(400).json({ message: "Invalid conversation preview request" }); return; }
    try {
      res.json(await readHomeConversationPreviews(options.terminalSessionManager, [...new Set(parsed.data.terminalSessionIds)]));
    } catch {
      res.status(503).json({ message: "Conversation previews unavailable" });
    }
  });

  router.post("/home/branch-status", async (req, res) => {
    const parsed = branchRequest.safeParse(req.body);
    if (!parsed.success) { res.status(400).json({ message: "Invalid branch status request" }); return; }
    const ids = new Set(parsed.data.terminalSessionIds);
    const sessions = options.terminalSessionManager.listSessions().filter((session) => ids.has(session.id));
    const statuses = await Promise.all(sessions.map((session) =>
      branchStatus.status(session.id, session.cwd, parsed.data.refresh, mainBranchFor(session.projectId))));
    res.json({ statuses });
  });

  router.get("/home/overview", async (_req, res) => {
    try {
      res.json(
        await buildAppHomeOverviewPayload(
          options.terminalSessionManager,
          options.terminalStateService,
        ),
      );
    } catch (error) {
      appHomeLogger.error("app.home-overview.request.failed", {
        message: "App home overview request failed",
        error,
      });
      res.status(500).json({
        message: "App home overview request failed",
        error: String(error),
      });
    }
  });

  return router;
}
