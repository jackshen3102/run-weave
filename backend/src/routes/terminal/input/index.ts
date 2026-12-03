import {
  submitTerminalInput,
  TerminalInputSubmissionError,
} from "../../../terminal/application/submit-input";
import type { TerminalTextAttachmentDelivery } from "../../../terminal/attachments/text-attachment-delivery";
import {
  registerTerminalTextAttachmentRoutes,
  sendTextAttachmentError,
} from "./text-attachment";
import type { Router } from "express";
import type { AuthService } from "../../../auth/service";
import { readBearerToken } from "../../../auth/middleware";
import type { TerminalAgentKind } from "@runweave/shared/terminal/state";
import type {
  SendTerminalInterruptRequest,
  SendTerminalInterruptResponse,
  SendTerminalInputRequest,
} from "@runweave/shared/terminal/input";
import { aiDiagnosticLog } from "../../../diagnostic-logs/recorder";
import { logger } from "../../../logging/index";
import type { TerminalSessionManager } from "../../../terminal/manager/manager";
import type { TerminalPanelRecord } from "../../../terminal/manager/manager";
import type { PtyService } from "../../../terminal/runtime/pty-service";
import type { TerminalRuntimeRegistry } from "../../../terminal/runtime/registry";
import type { TerminalStateService } from "../../../terminal/state/terminal-state-service";
import type { TerminalEventService } from "../../../terminal/state/terminal-event-service";
import type { TmuxService } from "../../../terminal/tmux/service";
import type { TmuxOutputWatcher } from "../../../terminal/tmux/output-watcher";
import type { TerminalQuickInputService } from "../../../terminal/quick-input/service";
import { isTmuxBackedSession } from "../../../terminal/runtime/launcher";
import {
  isMissingTerminalRuntimeError,
  normalizeCodexSlashCommand,
  sendInputToSession,
} from "../../../terminal/application/input-dispatcher";
import { getTerminalSessionAgent } from "../../../terminal/state/terminal-state-service";
import {
  sendTerminalInputSchema,
  sendTerminalInterruptSchema,
  TERMINAL_INTERRUPT_ESCAPE_INPUT,
} from "../sessions/helpers";
import {
  resolvePanelTarget,
  sendTerminalPanelRouteError,
} from "../panels/index";
import { registerTerminalClipboardImageRoutes } from "./clipboard-image";
import { registerTerminalClipboardFileRoutes } from "./clipboard-file";

const terminalLogger = logger.child({ component: "terminal" });
const INTERRUPT_AGENT_IDLE_POLL_INTERVAL_MS = 300;
const INTERRUPT_AGENT_IDLE_POLL_TIMEOUT_MS = 5_000;

interface TerminalInputRouteOptions {
  authService?: AuthService;
  textAttachmentDelivery?: TerminalTextAttachmentDelivery;
  ptyService?: PtyService;
  runtimeRegistry?: TerminalRuntimeRegistry;
  tmuxService?: TmuxService;
  tmuxOutputWatcher?: TmuxOutputWatcher;
  terminalEventService?: TerminalEventService;
  terminalStateService?: TerminalStateService;
  quickInputService?: TerminalQuickInputService;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function reconcileInterruptAgentState(params: {
  terminalSessionManager: TerminalSessionManager;
  terminalStateService: TerminalStateService;
  terminalSessionId: string;
  projectId: string;
  agent: TerminalAgentKind;
  panel: TerminalPanelRecord | null;
}): Promise<void> {
  // Pi settled (or its persisted lifecycle) owns the result of an interrupt.
  if (params.agent === "pi") return;
  const startedAt = Date.now();
  while (Date.now() - startedAt < INTERRUPT_AGENT_IDLE_POLL_TIMEOUT_MS) {
    const session = params.terminalSessionManager.getSession(
      params.terminalSessionId,
    );
    if (!session || session.status !== "running") {
      return;
    }
    const panel = params.panel
      ? (params.terminalSessionManager.getPanel(params.panel.id) ?? null)
      : null;
    const target = panel ?? session;
    if (target.activeCommand === null) {
      return;
    }
    const currentAgent = getTerminalSessionAgent(target);
    if (currentAgent !== params.agent) {
      return;
    }
    await delay(INTERRUPT_AGENT_IDLE_POLL_INTERVAL_MS);
  }

  const terminalState = { state: "agent_idle", agent: params.agent } as const;
  if (params.panel) {
    await params.terminalSessionManager.stateCoordinator?.setPanelTerminalState({
      terminalSessionId: params.terminalSessionId,
      panelId: params.panel.id,
      terminalState,
      reason: "interrupt",
      clearOsc: true,
    });
  } else {
    await params.terminalSessionManager.stateCoordinator?.setSessionTerminalState({
      terminalSessionId: params.terminalSessionId,
      terminalState,
      reason: "interrupt",
      clearOsc: true,
    });
  }
  aiDiagnosticLog("terminal interrupt reconciled agent state", {
    terminalSessionId: params.terminalSessionId,
    panelId: params.panel?.id ?? null,
    state: terminalState.state,
    agent: terminalState.agent,
  });
}

export function registerTerminalInputRoutes(
  router: Router,
  terminalSessionManager: TerminalSessionManager,
  options?: TerminalInputRouteOptions,
): void {
  if (options?.textAttachmentDelivery)
    registerTerminalTextAttachmentRoutes(
      router,
      terminalSessionManager,
      options.textAttachmentDelivery,
    );
  router.post("/session/:id/input", async (req, res) => {
    const parsed = sendTerminalInputSchema.safeParse(
      req.body as SendTerminalInputRequest,
    );
    if (!parsed.success) {
      res.status(400).json({
        message: "Invalid request body",
        errors: parsed.error.flatten(),
      });
      return;
    }

    const session = terminalSessionManager.getSession(req.params.id);
    if (!session) {
      res.status(404).json({ message: "Terminal session not found" });
      return;
    }
    if (session.status !== "running") {
      res.status(409).json({ message: "Terminal session is not running" });
      return;
    }
    if (!options?.runtimeRegistry || !options.ptyService) {
      res.status(503).json({ message: "Terminal runtime service unavailable" });
      return;
    }
    if (isTmuxBackedSession(session) && !options.tmuxService) {
      res.status(503).json({ message: "Terminal tmux service unavailable" });
      return;
    }
    if (
      parsed.data.mode === "codex_slash_command" &&
      !normalizeCodexSlashCommand(parsed.data.data)
    ) {
      res.status(400).json({ message: "Invalid Codex slash command input" });
      return;
    }
    if (
      parsed.data.quickInputSource === "web_browser_annotation" &&
      parsed.data.mode !== "prompt_paste"
    ) {
      res.status(400).json({
        message: "Browser comments require prompt_paste input mode",
      });
      return;
    }

    const identity = options.authService?.verifyAccessToken(readBearerToken(req) ?? "");
    const mobileReplySessionId = identity && options.authService?.getActiveAppSession(identity.sessionId)
      ? identity.sessionId : undefined;
    if (parsed.data.textAttachmentIds?.length) {
      if (!options.textAttachmentDelivery) {
        res.status(503).json({ message: "文本附件服务不可用" });
        return;
      }
      try {
        res.json(
          await options.textAttachmentDelivery.composer(
            session.id,
            parsed.data,
            mobileReplySessionId,
          ),
        );
      } catch (error) {
        sendTextAttachmentError(res, error);
      }
      return;
    }
    try {
      const payload = await submitTerminalInput(
        terminalSessionManager,
        { ...options, mobileReplySessionId },
        session,
        parsed.data,
      );
      res.status(200).json(payload);
    } catch (error) {
      if (error instanceof TerminalInputSubmissionError) {
        res.status(error.status).json({ message: error.message });
        return;
      }
      if (sendTerminalPanelRouteError(res, error)) {
        return;
      }
      if (isMissingTerminalRuntimeError(error)) {
        terminalSessionManager.markExited(session.id, session.exitCode);
        res.status(409).json({
          message: "Terminal session is not running",
          error: String(error),
        });
        return;
      }
      terminalLogger.error("terminal.input.failed", {
        message: "Terminal input failed",
        terminalSessionId: session.id,
        inputLength: parsed.data.data.length,
        hasNewline: parsed.data.data.includes("\n"),
        operationId: parsed.data.operationId,
        error,
      });
      res.status(500).json({
        message: "Terminal input failed",
        error: String(error),
      });
    }
  });

  router.post("/session/:id/interrupt", async (req, res) => {
    const parsed = sendTerminalInterruptSchema.safeParse(
      req.body as SendTerminalInterruptRequest | undefined,
    );
    if (!parsed.success) {
      res.status(400).json({
        message: "Invalid request body",
        errors: parsed.error.flatten(),
      });
      return;
    }

    const session = terminalSessionManager.getSession(req.params.id);
    if (!session) {
      res.status(404).json({ message: "Terminal session not found" });
      return;
    }
    if (session.status !== "running") {
      res.status(409).json({ message: "Terminal session is not running" });
      return;
    }
    if (!options?.runtimeRegistry || !options.ptyService) {
      res.status(503).json({ message: "Terminal runtime service unavailable" });
      return;
    }
    if (isTmuxBackedSession(session) && !options.tmuxService) {
      res.status(503).json({ message: "Terminal tmux service unavailable" });
      return;
    }

    try {
      aiDiagnosticLog("terminal interrupt requested", {
        terminalSessionId: session.id,
        operationId: parsed.data.operationId ?? null,
        runtimeKind: isTmuxBackedSession(session) ? "tmux" : "pty",
        interruptSequence: "escape",
      });
      const paneTarget =
        isTmuxBackedSession(session) && options.tmuxService
          ? (
              await resolvePanelTarget(
                terminalSessionManager,
                session,
                {
                  tmuxService: options.tmuxService,
                  terminalEventService: options.terminalEventService,
                },
                {
                  panelId: parsed.data.panelId,
                  panelAlias: parsed.data.panelAlias,
                  role: parsed.data.role,
                },
                "explicit-or-active",
              )
            ).paneTarget
          : undefined;
      const inputPayload = await sendInputToSession(
        terminalSessionManager,
        options,
        session,
        TERMINAL_INTERRUPT_ESCAPE_INPUT,
        undefined,
        parsed.data.operationId,
        paneTarget,
      );
      const payload: SendTerminalInterruptResponse = {
        ...inputPayload,
        interruptAccepted: true,
        interruptSequence: "escape",
      };
      const panel =
        isTmuxBackedSession(session) && options.tmuxService
          ? (
              await resolvePanelTarget(
                terminalSessionManager,
                session,
                {
                  tmuxService: options.tmuxService,
                  terminalEventService: options.terminalEventService,
                },
                {
                  panelId: parsed.data.panelId,
                  panelAlias: parsed.data.panelAlias,
                  role: parsed.data.role,
                },
                "explicit-or-active",
              )
            ).panel
          : null;
      const agent = getTerminalSessionAgent(panel ?? session);
      if (options.terminalStateService && agent) {
        void reconcileInterruptAgentState({
          terminalSessionManager,
          terminalStateService: options.terminalStateService,
          terminalSessionId: session.id,
          projectId: session.projectId,
          agent,
          panel,
        }).catch((error) => {
          terminalLogger.warn("terminal.interrupt.reconcile.failed", {
            message: "Terminal interrupt reconcile failed",
            terminalSessionId: session.id,
            error,
          });
        });
      }
      aiDiagnosticLog("terminal interrupt accepted", {
        terminalSessionId: session.id,
        operationId: parsed.data.operationId ?? null,
        runtimeKind: payload.runtimeKind,
        interruptSequence: payload.interruptSequence,
      });
      res.status(200).json(payload);
    } catch (error) {
      if (sendTerminalPanelRouteError(res, error)) {
        return;
      }
      aiDiagnosticLog("terminal interrupt failed", {
        terminalSessionId: session.id,
        operationId: parsed.data.operationId ?? null,
        error: error instanceof Error ? error.message : String(error),
      });
      terminalLogger.error("terminal.interrupt.failed", {
        message: "Terminal interrupt failed",
        terminalSessionId: session.id,
        operationId: parsed.data.operationId,
        error,
      });
      res.status(500).json({
        message: "Terminal interrupt failed",
        error: error instanceof Error ? error.message : String(error),
        operationId: parsed.data.operationId,
      });
    }
  });

  registerTerminalClipboardImageRoutes(router, terminalSessionManager);
  registerTerminalClipboardFileRoutes(router, terminalSessionManager);
}
