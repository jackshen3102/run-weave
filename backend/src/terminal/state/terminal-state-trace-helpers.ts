import { createHash } from "node:crypto";
import path from "node:path";
import type {
  TerminalSessionDisplayStatus,
  TerminalSessionDisplayStatusLabel,
  TerminalSessionStateProjection,
  TerminalStateTraceEnvSnapshot,
  TerminalStateTraceInput,
} from "@runweave/shared/terminal/events";
import {
  aggregateProgramStatus,
  type ProgramStatusReport,
  type TerminalProgramStatus,
} from "@runweave/shared/terminal/program-status";
import type {
  TerminalAgentKind,
  TerminalState,
  TerminalStateValue,
} from "@runweave/shared/terminal/state";
import { aggregatePanelTerminalState as sharedAggregatePanelTerminalState } from "@runweave/shared/terminal/state-projection";
import { getExecutableCommandName } from "../completion/source-gate";
import type {
  TerminalPanelRecord,
  TerminalSessionRecord,
} from "../manager/records";

const SHELL_IDLE: TerminalState = { state: "shell_idle", agent: null };

export interface TerminalStateTraceRecorderPort {
  getSessionRevision(terminalSessionId: string): number;
  record(
    terminalSessionId: string,
    entry: {
      input: TerminalStateTraceInput;
      env: TerminalStateTraceEnvSnapshot;
      outcome: "applied" | "noop" | "ignored";
      ignoreReason?: string | null;
      reasonDetail?:
        | "subagent_filtered"
        | "agy_waiting_subagents"
        | "osc_child_cleared"
        | null;
      previousProjection: TerminalSessionStateProjection;
      nextProjection: TerminalSessionStateProjection;
      emittedEventKinds: Array<
        | "terminal_state_changed"
        | "terminal_panel_updated"
        | "terminal_session_metadata_changed"
      >;
      at?: string;
    },
  ): unknown;
}

export interface TraceableSessionReader {
  stateTraceRecorder?: TerminalStateTraceRecorderPort;
  getSession(terminalSessionId: string): TerminalSessionRecord | undefined;
  listPanels(terminalSessionId: string): TerminalPanelRecord[];
  getPanelWorkspace?(
    terminalSessionId: string,
  ): { activePanelId: string } | undefined;
}

export function hashTraceIdentifier(
  value: string | null | undefined,
): string | null {
  const normalized = value?.trim();
  if (!normalized) return null;
  return createHash("sha256").update(normalized).digest("hex").slice(0, 12);
}

export function sanitizeTraceCommandName(
  command: string | null | undefined,
): string | null {
  const normalized = command?.trim();
  if (!normalized) return null;
  const executable = getExecutableCommandName(normalized);
  if (executable) return executable;
  const firstToken = normalized.split(/\s+/u)[0] ?? "";
  const stripped = firstToken.replace(/^['"]|['"]$/gu, "");
  if (!stripped) return null;
  const base = path.posix.basename(stripped.replace(/\\/gu, "/"));
  return base || stripped;
}

export function sanitizeTraceInput(
  input: TerminalStateTraceInput,
): TerminalStateTraceInput {
  switch (input.kind) {
    case "agent_hook":
      return { ...input, commandName: sanitizeTraceCommandName(input.commandName) };
    case "metadata_sync":
      return {
        ...input,
        activeCommandName: sanitizeTraceCommandName(input.activeCommandName),
        paneCommandName: sanitizeTraceCommandName(input.paneCommandName),
        agentPrepareCommandName: sanitizeTraceCommandName(input.agentPrepareCommandName),
      };
    case "osc_program_status":
      return {
        ...input,
        report: {
          state: input.report.state,
          id: input.report.id,
          ...(input.report.app ? { app: input.report.app } : {}),
          ...(input.report.kind ? { kind: input.report.kind } : {}),
        },
      };
    case "lifecycle_control":
      return { ...input };
  }
}

function deriveHookProgramStatusForTrace(
  terminalState: TerminalState,
): TerminalProgramStatus | undefined {
  if (terminalState.state === "shell_idle") return undefined;
  const stateMap = {
    agent_starting: "starting",
    agent_running: "working",
    agent_idle: "idle",
  } as const;
  return { state: stateMap[terminalState.state], source: "hook" };
}

export function deriveDisplayStatusForTrace(
  status: "running" | "exited",
  terminalState: TerminalState,
): {
  displayStatus: TerminalSessionDisplayStatus;
  displayStatusLabel: TerminalSessionDisplayStatusLabel;
} {
  if (status === "exited") {
    return { displayStatus: "exited", displayStatusLabel: "Exited" };
  }
  switch (terminalState.state) {
    case "agent_running":
      return { displayStatus: "running", displayStatusLabel: "Agent Running" };
    case "agent_starting":
      return { displayStatus: "agent-starting", displayStatusLabel: "Agent Starting" };
    case "agent_idle":
      return { displayStatus: "agent-idle", displayStatusLabel: "Agent Idle" };
    default:
      return { displayStatus: "idle", displayStatusLabel: "Idle" };
  }
}

function aggregateRunningPanelStateForTrace(
  runningPanels: readonly Pick<
    TerminalPanelRecord,
    "id" | "status" | "activeCommand" | "terminalState"
  >[],
  activePanelId: string | null,
): TerminalState {
  return sharedAggregatePanelTerminalState(
    runningPanels.map((panel) => ({
      panelId: panel.id,
      status: panel.status,
      focused: Boolean(activePanelId && panel.id === activePanelId),
      activeCommand: panel.activeCommand,
      terminalState: panel.terminalState,
    })),
  );
}

export function buildTraceProjectionSnapshot(params: {
  sessionStatus: "running" | "exited";
  panels: readonly Pick<
    TerminalPanelRecord,
    "id" | "status" | "activeCommand" | "terminalState" | "oscProgramStatus"
  >[];
  sessionOscProgramStatus?: TerminalProgramStatus;
  terminalState: TerminalState;
  revision: number;
}): TerminalSessionStateProjection {
  const { sessionStatus, panels, sessionOscProgramStatus, terminalState, revision } = params;
  const effectiveState = sessionStatus === "exited" ? SHELL_IDLE : terminalState;
  const runningPanels = panels.filter((panel) => panel.status === "running");
  let programStatus: TerminalProgramStatus | undefined;
  if (sessionStatus === "running") {
    if (runningPanels.length > 0) {
      programStatus = aggregateProgramStatus(
        runningPanels.map((panel) => ({
          panelId: panel.id,
          status: panel.status,
          programStatus:
            panel.oscProgramStatus ??
            deriveHookProgramStatusForTrace(panel.terminalState ?? SHELL_IDLE),
        })),
      );
    } else {
      programStatus =
        sessionOscProgramStatus ?? deriveHookProgramStatusForTrace(effectiveState);
    }
  }
  const display = deriveDisplayStatusForTrace(sessionStatus, effectiveState);
  return {
    revision,
    status: sessionStatus,
    terminalState: { ...effectiveState },
    ...(programStatus ? { programStatus: { ...programStatus } } : {}),
    displayStatus: display.displayStatus,
    displayStatusLabel: display.displayStatusLabel,
  };
}

export function snapshotTraceProjectionForManager(
  manager: TraceableSessionReader,
  terminalSessionId: string,
  fallbackTerminalState?: TerminalState,
): TerminalSessionStateProjection {
  const session = manager.getSession(terminalSessionId);
  const panels = manager.listPanels(terminalSessionId);
  const revision = manager.stateTraceRecorder?.getSessionRevision(terminalSessionId) ?? 0;
  if (!session || session.status === "exited") {
    return buildTraceProjectionSnapshot({
      sessionStatus: "exited",
      panels: [],
      terminalState: SHELL_IDLE,
      revision,
    });
  }
  const runningPanels = panels.filter((panel) => panel.status === "running");
  const activePanelId =
    manager.getPanelWorkspace?.(terminalSessionId)?.activePanelId ?? null;
  const effectiveState =
    runningPanels.length > 0
      ? (fallbackTerminalState ??
          aggregateRunningPanelStateForTrace(runningPanels, activePanelId))
      : (fallbackTerminalState ?? session.terminalState ?? SHELL_IDLE);
  return buildTraceProjectionSnapshot({
    sessionStatus: session.status,
    panels,
    sessionOscProgramStatus: session.oscProgramStatus,
    terminalState: effectiveState,
    revision,
  });
}

export function projectionsEqualForTrace(
  left: TerminalSessionStateProjection,
  right: TerminalSessionStateProjection,
): boolean {
  return (
    left.status === right.status &&
    left.terminalState.state === right.terminalState.state &&
    left.terminalState.agent === right.terminalState.agent &&
    left.programStatus?.state === right.programStatus?.state &&
    left.programStatus?.source === right.programStatus?.source &&
    left.programStatus?.kind === right.programStatus?.kind &&
    left.displayStatus === right.displayStatus &&
    left.displayStatusLabel === right.displayStatusLabel
  );
}

export function recordSessionStateTrace(params: {
  manager: TraceableSessionReader;
  terminalSessionId: string;
  input: TerminalStateTraceInput;
  env: TerminalStateTraceEnvSnapshot;
  outcome: "applied" | "noop" | "ignored";
  ignoreReason?: string | null;
  reasonDetail?: "subagent_filtered" | "agy_waiting_subagents" | "osc_child_cleared" | null;
  previousProjection: TerminalSessionStateProjection;
  nextProjection?: TerminalSessionStateProjection;
  fallbackNextTerminalState?: TerminalState;
  emittedEventKinds: Array<
    "terminal_state_changed" | "terminal_panel_updated" | "terminal_session_metadata_changed"
  >;
}): void {
  const recorder = params.manager.stateTraceRecorder;
  if (!recorder) return;
  const nextRaw =
    params.nextProjection ??
    snapshotTraceProjectionForManager(
      params.manager,
      params.terminalSessionId,
      params.fallbackNextTerminalState,
    );
  const changed = !projectionsEqualForTrace(params.previousProjection, nextRaw);
  const nextProjection: TerminalSessionStateProjection = {
    ...nextRaw,
    revision: changed
      ? Math.max(params.previousProjection.revision + 1, nextRaw.revision)
      : Math.max(params.previousProjection.revision, nextRaw.revision),
  };
  recorder.record(params.terminalSessionId, {
    input: params.input,
    env: params.env,
    outcome: params.outcome,
    ...(params.ignoreReason !== undefined ? { ignoreReason: params.ignoreReason } : {}),
    ...(params.reasonDetail !== undefined ? { reasonDetail: params.reasonDetail } : {}),
    previousProjection: params.previousProjection,
    nextProjection,
    emittedEventKinds: params.emittedEventKinds,
  });
}

export function recordLifecycleTrace(
  manager: TraceableSessionReader,
  terminalSessionId: string,
  action: Extract<TerminalStateTraceInput, { kind: "lifecycle_control" }>["action"],
  previousProjection: TerminalSessionStateProjection,
  opts: {
    panelId?: string | null;
    agent?: TerminalAgentKind | null;
    targetState?: TerminalStateValue;
    outcome?: "applied" | "noop" | "ignored";
    ignoreReason?: string | null;
    nowMs?: number;
    emittedEventKinds?: Array<
      "terminal_state_changed" | "terminal_panel_updated" | "terminal_session_metadata_changed"
    >;
  } = {},
): void {
  if (!manager.stateTraceRecorder) return;
  recordSessionStateTrace({
    manager,
    terminalSessionId,
    input: {
      kind: "lifecycle_control",
      action,
      panelId: opts.panelId ?? null,
      ...(opts.agent !== undefined ? { agent: opts.agent } : {}),
      ...(opts.targetState !== undefined ? { targetState: opts.targetState } : {}),
    },
    env: { nowMs: opts.nowMs ?? Date.now() },
    outcome: opts.outcome ?? "applied",
    ...(opts.ignoreReason !== undefined ? { ignoreReason: opts.ignoreReason } : {}),
    previousProjection,
    emittedEventKinds: opts.emittedEventKinds ?? [],
  });
}

export function recordOscTraceIfChanged(
  manager: TraceableSessionReader,
  terminalSessionId: string,
  panelId: string | null,
  report: ProgramStatusReport,
  previousProjection: TerminalSessionStateProjection,
): void {
  if (!manager.stateTraceRecorder) return;
  const nextProjection = snapshotTraceProjectionForManager(manager, terminalSessionId);
  if (projectionsEqualForTrace(previousProjection, nextProjection)) return;
  recordSessionStateTrace({
    manager,
    terminalSessionId,
    input: { kind: "osc_program_status", panelId, report },
    env: { nowMs: Date.now() },
    outcome: "applied",
    previousProjection,
    nextProjection,
    emittedEventKinds: ["terminal_panel_updated"],
  });
}

export function recordAgentHookTraceResult(params: {
  manager: TraceableSessionReader;
  input: Parameters<typeof buildAgentHookTraceInput>[0];
  traceEnv: TerminalStateTraceEnvSnapshot;
  reasonDetail: "subagent_filtered" | "agy_waiting_subagents" | "osc_child_cleared" | null;
  previousProjection: TerminalSessionStateProjection;
  result:
    | { status: "not_found"; terminalSessionId: string }
    | { status: "exited"; terminalSessionId: string; terminalState: TerminalState }
    | { status: "ignored"; terminalSessionId: string; terminalState: TerminalState; ignoreReason: string }
    | { status: "recorded"; terminalSessionId: string; terminalState: TerminalState; panelId: string | null };
}): void {
  const { manager, result, previousProjection } = params;
  if (result.status === "not_found" || !manager.stateTraceRecorder) return;
  const nextProjection = snapshotTraceProjectionForManager(manager, result.terminalSessionId, result.terminalState);
  const changed = !projectionsEqualForTrace(previousProjection, nextProjection);
  const outcome = result.status === "ignored" || result.status === "exited" ? "ignored" : changed ? "applied" : "noop";
  recordSessionStateTrace({
    manager,
    terminalSessionId: result.terminalSessionId,
    input: buildAgentHookTraceInput(params.input),
    env: params.traceEnv,
    outcome,
    ignoreReason: result.status === "ignored" ? result.ignoreReason : result.status === "exited" ? "session_exited" : null,
    reasonDetail: params.reasonDetail,
    previousProjection,
    nextProjection,
    emittedEventKinds: outcome === "applied"
      ? ["terminal_state_changed", ...(result.status === "recorded" && result.panelId ? (["terminal_panel_updated"] as const) : [])]
      : [],
  });
}

export function buildAgentHookTraceInput(input: {
  agent: TerminalAgentKind;
  hookEvent: string;
  panelId?: string | null;
  tmuxPaneId?: string | null;
  operationId?: string | null;
  commandName?: string | null;
  threadId?: string | null;
  agy?: {
    instanceId: string;
    startedAt: number;
    observedAt: number;
    event: string;
    terminationReason?: string;
    fullyIdle?: boolean;
  };
  claude?: {
    instanceId: string;
    startedAt: number;
    observedAt: number;
    event: string;
    notificationType?: string;
  };
  pi?: {
    instanceId: string;
    sequence: number;
    event: string;
    outcome?: string | null;
  };
}): TerminalStateTraceInput {
  return {
    kind: "agent_hook",
    agent: input.agent,
    hookEvent: input.hookEvent,
    panelId: input.panelId ?? null,
    tmuxPaneId: input.tmuxPaneId ?? null,
    operationId: input.operationId ?? null,
    commandName: sanitizeTraceCommandName(input.commandName ?? null),
    threadIdHash: hashTraceIdentifier(input.threadId ?? null),
    ...(input.agy
      ? {
          agyMeta: {
            instanceId: input.agy.instanceId,
            startedAt: input.agy.startedAt,
            observedAt: input.agy.observedAt,
            event: input.agy.event,
            ...(input.agy.terminationReason !== undefined
              ? { terminationReason: input.agy.terminationReason }
              : {}),
            ...(input.agy.fullyIdle !== undefined
              ? { fullyIdle: input.agy.fullyIdle }
              : {}),
          },
        }
      : {}),
    ...(input.claude
      ? {
          claudeMeta: {
            instanceId: input.claude.instanceId,
            startedAt: input.claude.startedAt,
            observedAt: input.claude.observedAt,
            event: input.claude.event,
            ...(input.claude.notificationType !== undefined
              ? { notificationType: input.claude.notificationType }
              : {}),
          },
        }
      : {}),
    ...(input.pi
      ? {
          piMeta: {
            instanceId: input.pi.instanceId,
            sequence: input.pi.sequence,
            event: input.pi.event,
            ...(typeof input.pi.outcome === "string"
              ? { outcome: input.pi.outcome }
              : {}),
          },
        }
      : {}),
  };
}
