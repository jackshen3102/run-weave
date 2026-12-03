import { open, stat } from "node:fs/promises";
import type { RuntimeServices } from "../bootstrap/runtime-services";
import { logger } from "../logging/index";
import { toPanelListItem } from "../terminal/application/payloads";
import { recordPanelEvent } from "../terminal/application/panel-metadata";
import type {
  TerminalPanelRecord,
  TerminalSessionRecord,
} from "../terminal/manager/manager";
import { readCodexRolloutSessionMeta } from "../terminal/runtime/codex-rollout-meta";
export {
  findCodexRolloutFile,
  readCodexRolloutSessionMeta,
  type CodexRolloutSessionMeta,
} from "../terminal/runtime/codex-rollout-meta";
import {
  aggregatePanelTerminalState,
  getAgentForCommand,
} from "../terminal/state/terminal-state-service";
import {
  hashTraceIdentifier,
  recordSessionStateTrace,
  snapshotTraceProjectionForManager,
} from "../terminal/state/terminal-state-trace";

const CHECK_INTERVAL_MS = 15_000;
const MIN_RUNNING_AGE_MS = 15_000;
const MAX_PANELS_PER_ROUND = 8;
const TAIL_READ_BYTES = 1024 * 1024;

export interface CodexRolloutTerminalEvidence {
  lifecycle: "task_complete" | "turn_aborted";
  turnId: string | null;
  observedAtMs: number;
}

type Services = Pick<
  RuntimeServices,
  "terminalSessionManager" | "terminalStateService" | "terminalEventService"
>;

export async function readCodexRolloutTerminalEvidence(
  threadId: string,
  notBeforeMs: number,
  sessionsDir?: string,
): Promise<CodexRolloutTerminalEvidence | null> {
  const meta = await readCodexRolloutSessionMeta(threadId, sessionsDir);
  if (!meta || meta.isSubagent) return null;
  try {
    const fileStat = await stat(meta.filePath);
    const start = Math.max(0, fileStat.size - TAIL_READ_BYTES);
    const length = fileStat.size - start;
    if (length <= 0) return null;
    const handle = await open(meta.filePath, "r");
    let text: string;
    try {
      const buf = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buf, 0, length, start);
      text = buf.subarray(0, bytesRead).toString("utf8");
    } finally {
      await handle.close();
    }
    const lines = (start > 0 ? text.slice(text.indexOf("\n") + 1) : text).split(
      /\r?\n/,
    );
    let latest: {
      type: "task_started" | "task_complete" | "turn_aborted";
      turnId: string | null;
      tsMs: number;
    } | null = null;
    for (const line of lines) {
      if (!line.trim()) continue;
      let record: {
        timestamp?: string;
        type?: string;
        payload?: { type?: string; turn_id?: string };
      };
      try {
        record = JSON.parse(line);
      } catch {
        continue;
      }
      if (record.type !== "event_msg") continue;
      const evType = record.payload?.type;
      if (
        evType !== "task_started" &&
        evType !== "task_complete" &&
        evType !== "turn_aborted"
      ) {
        continue;
      }
      const parsedTs = record.timestamp ? Date.parse(record.timestamp) : NaN;
      const tsMs = Number.isFinite(parsedTs) ? parsedTs : fileStat.mtimeMs;
      latest = {
        type: evType,
        turnId:
          typeof record.payload?.turn_id === "string"
            ? record.payload.turn_id
            : null,
        tsMs,
      };
    }
    if (
      !latest ||
      (latest.type !== "task_complete" && latest.type !== "turn_aborted")
    ) {
      return null;
    }
    if (latest.tsMs < notBeforeMs) {
      return null;
    }
    return {
      lifecycle: latest.type,
      turnId: latest.turnId,
      observedAtMs: latest.tsMs,
    };
  } catch {
    return null;
  }
}

/**
 * Authoritative local Codex rollout reconciler for `agent_running` panels whose
 * Stop hook was lost (including unmanaged threads or when App Server is down).
 * Strictly requires native rollout `task_complete` / `turn_aborted` evidence
 * newer than the current turn; never guesses from standalone RPC `idle`.
 */
export class CodexRunningRolloutReconciler {
  private lastStartedAt = 0;

  constructor(private readonly services: Services) {}

  async poll(shutdown: AbortSignal): Promise<void> {
    const nowMs = Date.now();
    if (shutdown.aborted || nowMs - this.lastStartedAt < CHECK_INTERVAL_MS) {
      return;
    }
    this.lastStartedAt = nowMs;
    const manager = this.services.terminalSessionManager;
    const candidates: Array<{
      session: TerminalSessionRecord;
      panel: TerminalPanelRecord;
      threadId: string;
      notBeforeMs: number;
    }> = [];

    for (const session of manager.listSessions()) {
      if (session.status !== "running") continue;
      for (const panel of manager.listPanels(session.id)) {
        if (
          panel.status !== "running" ||
          panel.terminalState?.state !== "agent_running" ||
          panel.terminalState.agent !== "codex"
        ) {
          continue;
        }
        const threadId = panel.threadId?.trim();
        if (!threadId || (panel.threadProvider ?? "codex") !== "codex") {
          continue;
        }
        if (getAgentForCommand(panel.activeCommand) !== "codex") continue;
        const lastUpdatedMs = panel.lastActivityAt.getTime();
        if (nowMs - lastUpdatedMs < MIN_RUNNING_AGE_MS) continue;
        candidates.push({
          session,
          panel,
          threadId,
          notBeforeMs: lastUpdatedMs - 2_000,
        });
      }
    }

    for (const candidate of candidates.slice(0, MAX_PANELS_PER_ROUND)) {
      if (shutdown.aborted) break;
      const { session, panel, threadId, notBeforeMs } = candidate;
      const evidence = await readCodexRolloutTerminalEvidence(
        threadId,
        notBeforeMs,
      );
      if (!evidence || shutdown.aborted) continue;

      // Re-verify identity and running state before committing write-back.
      const currentSession = manager.getSession(session.id);
      const currentPanel = manager.getPanel(panel.id);
      if (
        currentSession !== session ||
        currentPanel !== panel ||
        session.status !== "running" ||
        panel.status !== "running" ||
        panel.terminalState?.state !== "agent_running" ||
        panel.terminalState.agent !== "codex" ||
        panel.threadId !== threadId
      ) {
        continue;
      }

      const previousProjection = snapshotTraceProjectionForManager(
        manager,
        session.id,
      );
      const coordinated = await manager.stateCoordinator?.setPanelTerminalState({
        terminalSessionId: session.id,
        panelId: panel.id,
        terminalState: { state: "agent_idle", agent: "codex" },
        reason: "agent_hook",
        clearOsc:
          panel.oscProgramStatus?.state === "working" ||
          panel.oscProgramStatus?.state === "blocked",
      });
      const aggregate =
        coordinated?.sessionState ??
        aggregatePanelTerminalState(manager.listPanels(session.id));
      recordPanelEvent(
        manager,
        this.services.terminalEventService,
        session,
        "terminal_panel_updated",
        {
          panel: toPanelListItem(
            panel,
            manager.getPanelWorkspace(session.id)?.activePanelId ?? null,
          ),
        },
      );
      recordSessionStateTrace({
        manager,
        terminalSessionId: session.id,
        input: {
          kind: "lifecycle_control",
          action: "rollout_compensation",
          panelId: panel.id,
          agent: "codex",
          targetState: "agent_idle",
        },
        env: {
          nowMs: Date.now(),
          codexRolloutMeta: {
            isSubagent: false,
            nativeTurnPhase: "end",
            turnIdHash: hashTraceIdentifier(evidence.turnId),
          },
        },
        outcome: "applied",
        previousProjection,
        fallbackNextTerminalState: aggregate,
        emittedEventKinds: ["terminal_state_changed", "terminal_panel_updated"],
      });
      logger.info("terminal.panel-state.codex-rollout-reconciled", {
        component: "terminal",
        message: "Reconciled running Codex panel from native rollout terminal event",
        terminalSessionId: session.id,
        panelId: panel.id,
        threadId,
        lifecycle: evidence.lifecycle,
      });
    }
  }
}
