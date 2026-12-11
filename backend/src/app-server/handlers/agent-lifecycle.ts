import { isAgyAgentContext } from "@runweave/shared/terminal/agy-agent";
import { isPiAgentContext } from "@runweave/shared/terminal/pi-agent";
import type { AppServerEventEnvelope } from "@runweave/shared/app-server-events";
import { resolveAppServerEventThreadId } from "@runweave/shared/trajectory";
import type { TerminalAgentKind } from "@runweave/shared/terminal/state";
import type { TerminalActivityDependencies } from "../../terminal/runtime/activity-events";
import { processTerminalAgentHook } from "../../terminal/application/agent-hook-processor";
import type { TerminalSessionManager } from "../../terminal/manager/manager";
import type { TerminalStateService } from "../../terminal/state/terminal-state-service";
import { readAppServerPayloadString } from "./agent-event-payload";
import {
  hashTraceIdentifier,
  recordSessionStateTrace,
  snapshotTraceProjectionForManager,
} from "../../terminal/state/terminal-state-trace";

const TERMINAL_AGENTS = new Set<TerminalAgentKind>([
  "codex",
  "trae",
  "traecli",
  "traex",
  "pi",
  "agy",
]);

export async function handleAgentLifecycleEvent(
  event: AppServerEventEnvelope,
  options: {
    terminalSessionManager: TerminalSessionManager;
    terminalStateService: TerminalStateService;
    activity?: TerminalActivityDependencies;
  },
): Promise<void> {
  const terminalSessionId = event.scope?.terminalSessionId;
  const threadId = resolveAppServerEventThreadId(event);
  const provider = readProvider(event.payload);
  const observedStatus = readAppServerPayloadString(
    event.payload,
    "observedStatus",
  );
  const observedLifecycle = readAppServerPayloadString(event.payload, "observedLifecycle");
  const turnId = readAppServerPayloadString(event.payload, "turnId");
  if (
    !terminalSessionId ||
    !threadId ||
    !provider ||
    (observedStatus !== "idle" && observedStatus !== "running")
  ) {
    return;
  }
  const session = options.terminalSessionManager.getSession(terminalSessionId);
  if (!session) {
    return;
  }
  const panel = resolvePanel(event, options.terminalSessionManager);
  const owner = panel?.threadId || panel?.threadProvider ? panel : session;
  const currentThreadId = owner.threadId?.trim() || null;
  const currentProvider =
    owner.threadProvider ?? (currentThreadId ? "codex" : null);
  const lastOwner = panel?.lastThreadId ? panel : session;
  const lastThreadId = lastOwner.lastThreadId?.trim() || null;
  const shouldUpdateForeground =
    (!currentThreadId || currentThreadId === threadId) &&
    (!currentProvider || currentProvider === provider) &&
    // A historical running thread cannot take over an idle, newer conversation.
    (provider !== "codex" || Boolean(currentThreadId) || !lastThreadId || lastThreadId === threadId);
  const currentThreadIdentityMatched =
    currentThreadId === threadId && currentProvider === provider;
  // A normal Stop clears the active thread binding but retains the last one.
  const sameStoppedThread = !currentThreadId && lastThreadId === threadId &&
    lastOwner.lastThreadProvider === provider && lastOwner.lastThreadStatus === "idle";
  const startsTurn = observedStatus === "running" && observedLifecycle === "rollout:task_started";
  const endsTurn = observedStatus === "idle" && (currentThreadIdentityMatched || sameStoppedThread) &&
    (observedLifecycle === "rollout:task_complete" || observedLifecycle === "rollout:turn_aborted");
  const codexNativeTurn = provider === "codex" && turnId && (startsTurn || endsTurn)
    ? { phase: startsTurn ? "start" as const : "end" as const, turnId }
    : undefined;
  const activeTurn = (panel ?? session).codexNativeTurn;
  const staleCodexEnd = codexNativeTurn?.phase === "end" &&
    activeTurn?.threadId === threadId && activeTurn.turnId !== codexNativeTurn.turnId;
  const isRolloutCompensation =
    readBoolean(event.payload, "compensation") === true ||
    observedLifecycle === "rollout:task_complete" ||
    observedLifecycle === "rollout:turn_aborted";
  const previousProjection = isRolloutCompensation
    ? snapshotTraceProjectionForManager(options.terminalSessionManager, session.id)
    : undefined;
  const foregroundResult = shouldUpdateForeground && !staleCodexEnd
    ? await processTerminalAgentHook(
        options,
        {
          terminalSessionId: session.id,
          agent: provider,
          hookEvent: observedStatus === "running" ? "UserPromptSubmit" : "Stop",
          threadId,
          operationId: readAppServerPayloadString(event.payload, "operationId"),
          ...(isAgyAgentContext((event.payload as Record<string, unknown>)?.agy)
            ? {
                agy: (
                  event.payload as {
                    agy: import("@runweave/shared/terminal/agy-agent").AgyAgentContext;
                  }
                ).agy,
              }
            : {}),
          ...(isPiAgentContext((event.payload as Record<string, unknown>)?.pi)
            ? {
                pi: (
                  event.payload as {
                    pi: import("@runweave/shared/terminal/pi-agent").PiAgentContext;
                  }
                ).pi,
              }
            : {}),
          panelId: event.scope?.terminalPanelId,
          tmuxPaneId: event.scope?.terminalTmuxPaneId,
        },
        {
          currentThreadIdentityMatched, lifecycleObservation: true,
          codexNativeTurn,
        },
      )
    : null;
  if (isRolloutCompensation && previousProjection) {
    recordSessionStateTrace({
      manager: options.terminalSessionManager,
      terminalSessionId: session.id,
      input: {
        kind: "lifecycle_control",
        action: "rollout_compensation",
        panelId: panel?.id ?? null,
        agent: provider,
        targetState: observedStatus === "running" ? "agent_running" : "agent_idle",
      },
      env: {
        nowMs: Date.now(),
        ...(codexNativeTurn
          ? {
              codexRolloutMeta: {
                isSubagent: false,
                nativeTurnPhase: codexNativeTurn.phase,
                turnIdHash: hashTraceIdentifier(codexNativeTurn.turnId),
              },
            }
          : {}),
      },
      outcome: foregroundResult?.status === "recorded" ? "applied" : "ignored",
      ignoreReason:
        !shouldUpdateForeground
          ? "foreground_thread_mismatch"
          : staleCodexEnd
            ? "stale_codex_turn_end"
            : foregroundResult?.status === "ignored"
              ? foregroundResult.ignoreReason
              : null,
      previousProjection,
      emittedEventKinds:
        foregroundResult?.status === "recorded"
          ? ["terminal_state_changed"]
          : [],
    });
  }

  const preview = readAppServerPayloadString(event.payload, "preview");
  if (foregroundResult?.status === "recorded" && preview) {
    if (
      !panel ||
      options.terminalSessionManager.listPanels(session.id).length <= 1
    ) {
      await options.terminalSessionManager.updateSessionPreview(
        session.id,
        preview,
      );
    }
    if (panel) {
      await options.terminalSessionManager.updatePanelPreview(
        panel.id,
        preview,
      );
    }
  }

  let trajectoryId =
    (typeof options.terminalSessionManager.resolveTrajectoryIdForThread === "function"
      ? options.terminalSessionManager.resolveTrajectoryIdForThread(
          session.id,
          threadId,
        )
      : undefined) ??
    session.trajectoryId?.trim() ??
    undefined;
  if (
    !trajectoryId &&
    session.status !== "exited" &&
    typeof options.terminalSessionManager.ensureSessionTrajectoryId === "function"
  ) {
    trajectoryId = await options.terminalSessionManager
      .ensureSessionTrajectoryId(session.id)
      .catch(() => undefined);
  }

  options.activity?.recorder.record(
    options.activity.eventFactory.create({
      eventName: "agent.lifecycle.observed",
      occurredAt: event.createdAt,
      actorType: "agent",
      actorAgent:
        provider === "pi"
          ? "pi"
          : provider === "codex"
            ? "codex"
            : provider === "agy"
              ? "agy"
              : "trae",
      scope: {
        cwd: panel?.cwd ?? session.cwd,
        projectId: session.projectId,
        terminalSessionId: session.id,
        panelId: panel?.id,
        tmuxPaneId: event.scope?.terminalTmuxPaneId ?? undefined,
        threadId,
        turnId: turnId ?? undefined,
      },
      ...(trajectoryId ? { correlationId: trajectoryId } : {}),
      payload: {
        provider,
        observedStatus,
        observedLifecycle: observedLifecycle ?? "unknown",
        detailStatus:
          readAppServerPayloadString(event.payload, "detailStatus") ??
          observedStatus,
        lifecycleCursor:
          readAppServerPayloadString(event.payload, "lifecycleCursor") ??
          "unknown",
        compensation: readBoolean(event.payload, "compensation") ?? false,
        compensationReason:
          readAppServerPayloadString(event.payload, "compensationReason") ??
          null,
      },
    }),
  );
}

function resolvePanel(
  event: AppServerEventEnvelope,
  terminalSessionManager: TerminalSessionManager,
) {
  const panelId = event.scope?.terminalPanelId;
  const terminalSessionId = event.scope?.terminalSessionId;
  if (panelId) {
    const panel = terminalSessionManager.getPanel(panelId);
    return panel?.terminalSessionId === terminalSessionId ? panel : null;
  }
  const tmuxPaneId = event.scope?.terminalTmuxPaneId;
  return tmuxPaneId && terminalSessionId
    ? (terminalSessionManager
        .listPanels(terminalSessionId)
        .find((panel) => panel.tmuxPaneId === tmuxPaneId) ?? null)
    : null;
}

function readProvider(payload: unknown): TerminalAgentKind | null {
  const provider = readAppServerPayloadString(payload, "source");
  return provider && TERMINAL_AGENTS.has(provider as TerminalAgentKind)
    ? (provider as TerminalAgentKind)
    : null;
}

function readBoolean(payload: unknown, key: string): boolean | null {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return null;
  }
  const value = (payload as Record<string, unknown>)[key];
  return typeof value === "boolean" ? value : null;
}
