/**
 * Layer 2 Real-Source Replay Verifier for Terminal State (Backend + Web).
 *
 * Loads real repository Backend state/hook/reconciliation/overview modules and
 * real Web projection/event-patching logic, injecting recorded trace.env facts
 * through the read-only TerminalStateObservationPort (zero business mocks).
 *
 * Usage:
 *   pnpm terminal:verify-state
 *   pnpm terminal:verify-state -- --holdout /path/to/holdout-corpus.json
 *   pnpm terminal:verify-state -- --require-zero-expected-fail
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import type {
  TerminalEventEnvelope,
  TerminalSessionStateProjection,
  TerminalStateTraceEnvSnapshot,
  TerminalStateTraceInput,
} from "../../../packages/shared/src/terminal/runtime/events";
import {
  aggregateProgramStatus,
  resolveProgramStatus,
  updateProgramStatusRecords,
  type ProgramStatusReport,
  type TerminalProgramStatus,
} from "../../../packages/shared/src/terminal/runtime/program-status";
import type { TerminalState } from "../../../packages/shared/src/terminal/runtime/state";
import { applyWebSessionEventPatch } from "../../../packages/shared/src/terminal/runtime/state-projection";
import type { TerminalSessionListItem } from "../../../packages/shared/src/terminal/runtime/session";
import {
  AGENT_PROVIDER_MANIFEST_LIST,
  normalizeAgentProviderId,
  type AgentProviderId,
} from "../../../packages/shared/src/agent-providers/index";
import { resolveReadingTarget } from "../../../backend/src/terminal/application/conversation";
import { processTerminalAgentHook } from "../../../backend/src/terminal/application/agent-hook-processor";
import {
  recordPanelEvent,
  resolveEffectivePanelActiveCommand,
  resolveReconciledPanelTerminalState,
  syncSinglePanelMetadataToSession,
} from "../../../backend/src/terminal/application/panel-metadata";
import { resolveEffectiveTerminalState } from "../../../backend/src/terminal/application/terminal-state-projection";
import { buildRecentAgentActivityKey } from "../../../backend/src/terminal/completion/source-gate";
import {
  aggregatePanelTerminalState,
  applyUserInterruptTerminalStateFallback,
  TerminalStateService,
} from "../../../backend/src/terminal/state/terminal-state-service";
import { createTerminalStateCoordinator } from "../../../backend/src/terminal/state/terminal-state-coordinator";
import { TerminalStateStore } from "../../../backend/src/terminal/state/terminal-state-store";
import {
  deriveDisplayStatusForTrace,
  snapshotTraceProjectionForManager,
  TerminalStateTraceRecorder,
} from "../../../backend/src/terminal/state/terminal-state-trace";
import { TerminalEventService } from "../../../backend/src/terminal/state/terminal-event-service";
import type { TerminalStateObservationPort } from "../../../backend/src/terminal/state/observation-port";
import { TerminalSessionManager } from "../../../backend/src/terminal/manager/manager";
import type {
  TerminalPanelRecord,
  TerminalSessionRecord,
} from "../../../backend/src/terminal/manager/records";
import type {
  PersistedTerminalPanel,
  PersistedTerminalPanelWorkspace,
  PersistedTerminalProject,
  PersistedTerminalSession,
  TerminalSessionStore,
} from "../../../backend/src/terminal/store/store";
import { buildAppHomeOverviewPayload } from "../../../backend/src/routes/app/home-overview";
import { shouldKeepNodeWrappedActiveCommand } from "../../../backend/src/terminal/tmux/node-wrapped-command";

interface ExpectedParityFrame {
  status: "running" | "exited";
  terminalState: TerminalState;
  programStatus?: {
    state: TerminalProgramStatus["state"];
    source: TerminalProgramStatus["source"];
    kind?: TerminalProgramStatus["kind"];
  } | null;
  displayStatus: string;
  displayStatusLabel: string;
  doneAt?: string | null;
  completionRevision?: number;
  acknowledgedCompletionRevision?: number;
  sessionActiveCommand?: string | null;
  outcome?: "applied" | "noop" | "ignored";
  reasonDetail?: string | null;
  threadId?: string | null;
  readerThreadId?: string | null;
  unlabelable?: boolean;
}

interface BackendReplayStep {
  input: TerminalStateTraceInput & {
    threadId?: string | null;
    subagentHint?: { isSubagent: boolean; parentThreadId?: string | null };
    agy?: Record<string, unknown>;
    claude?: Record<string, unknown>;
    pi?: Record<string, unknown>;
    codexNativeTurn?: { phase: "start" | "end"; turnId: string };
    homeOverviewCheck?: boolean;
  };
  env?: TerminalStateTraceEnvSnapshot & {
    agyHierarchyResolved?: {
      isSubagent: boolean;
      parentConversationId: string | null;
      rootConversationId: string;
      depth: number;
      source: "db" | "fs" | "reverse_panel" | "none";
    };
    codexRolloutResolved?: {
      isSubagent: boolean;
      parentThreadId?: string | null;
    };
  };
  expected: ExpectedParityFrame;
}

interface CorpusCase {
  id: string;
  category: string;
  description: string;
  expectedFail?: boolean;
  expectedFailNote?: string;
  backendReplay?: {
    initialSession: {
      id: string;
      projectId: string;
      status: "running" | "exited";
      cwd?: string;
      command?: string;
      activeCommand: string | null;
      terminalState?: TerminalState;
      oscProgramStatus?: TerminalProgramStatus;
      threadId?: string;
      threadProvider?: TerminalState["agent"];
      lastThreadId?: string;
      lastThreadProvider?: TerminalState["agent"];
      doneAt?: string | null;
      completionRevision?: number;
      acknowledgedCompletionRevision?: number;
      runtimeKind?: "tmux" | "pty";
    };
    initialPanels?: Array<{
      id: string;
      alias?: string | null;
      role?: string | null;
      status: "running" | "exited";
      focused?: boolean;
      tmuxPaneId: string;
      cwd?: string;
      activeCommand: string | null;
      terminalState?: TerminalState;
      oscProgramStatus?: TerminalProgramStatus;
      threadId?: string;
      threadProvider?: TerminalState["agent"];
      lastThreadId?: string;
      lastThreadProvider?: TerminalState["agent"];
      agy?: Record<string, unknown>;
      claude?: Record<string, unknown>;
      pi?: Record<string, unknown>;
    }>;
    initialLeases?: Array<{
      panelId: string | null;
      phase: "starting" | "active" | "grace";
      source: NonNullable<TerminalState["agent"]>;
      operationId?: string | null;
      observedAt: number;
      clearedAt: number | null;
    }>;
    initialOperationGenerations?: Array<{
      panelId: string;
      operationId: string;
      provider: NonNullable<TerminalState["agent"]>;
    }>;
    steps: BackendReplayStep[];
  };
  clientReplay?: {
    protocol: "legacy" | "v2";
    initialSession: {
      terminalSessionId: string;
      projectId: string;
      status: "running" | "exited";
      cwd: string;
      command: string;
      activeCommand: string | null;
      terminalState: TerminalState;
      programStatus?: TerminalProgramStatus | null;
      displayStatus: string;
      displayStatusLabel: string;
      doneAt?: string | null;
      completionRevision?: number;
      acknowledgedCompletionRevision?: number;
      projectionRevision?: number;
    };
    wsEvents: TerminalEventEnvelope[];
    expectedFrames: ExpectedParityFrame[];
  };
}

interface CorpusFile {
  schemaVersion: number;
  cases: CorpusCase[];
}

function getArg(flag: string): string | undefined {
  const index = process.argv.indexOf(flag);
  if (index < 0 || index + 1 >= process.argv.length) return undefined;
  return process.argv[index + 1];
}

function hasFlag(flag: string): boolean {
  return process.argv.includes(flag);
}

/**
 * In-memory persistence adapter implementing TerminalSessionStore so real
 * TerminalSessionManager runs deterministically without touching user disk.
 */
class InMemoryTerminalSessionStore implements TerminalSessionStore {
  private projects: PersistedTerminalProject[] = [];
  private sessions: PersistedTerminalSession[] = [];
  private panels: PersistedTerminalPanel[] = [];
  private workspaces: PersistedTerminalPanelWorkspace[] = [];

  async initialize(): Promise<void> {}
  async dispose(): Promise<void> {}
  async listProjects(): Promise<PersistedTerminalProject[]> {
    return this.projects;
  }
  async createProject(project: PersistedTerminalProject): Promise<void> {
    this.projects.push(project);
  }
  async deleteProject(projectId: string): Promise<void> {
    this.projects = this.projects.filter((p) => p.id !== projectId);
  }
  async updateProjectMainBranch(): Promise<void> {}
  async listSessionMetadata(): Promise<PersistedTerminalSession[]> {
    return this.sessions;
  }
  async createSession(session: PersistedTerminalSession): Promise<void> {
    this.sessions.push(session);
  }
  async updateSessionProject(): Promise<void> {}
  async updateSessionExit(): Promise<void> {}
  async updateSessionStatus(): Promise<void> {}
  async updateSessionActivity(): Promise<void> {}
  async updateSessionMetadata(): Promise<void> {}
  async updateSessionLaunch(): Promise<void> {}
  async updateSessionAlias(): Promise<void> {}
  async setSessionPinned(): Promise<string | null> {
    return null;
  }
  async setSessionDone(): Promise<void> {}
  async updateSessionPanelSplitEnabled(): Promise<void> {}
  async updateSessionThreadId(): Promise<void> {}
  async updateSessionPreview(): Promise<void> {}
  async updateSessionLastThread(): Promise<void> {}
  async clearSessionConversation(): Promise<void> {}
  async updateSessionRuntimeMetadata(): Promise<void> {}
  async updateSessionTerminalState(): Promise<void> {}
  async updateSessionCompletion(): Promise<void> {}
  async updateSessionScrollback(): Promise<void> {}
  async updateLatestReply(): Promise<void> {}
  async updateFeishuNotificationState(): Promise<void> {}
  async deleteSession(id: string): Promise<void> {
    this.sessions = this.sessions.filter((s) => s.id !== id);
  }
  async listPanels(): Promise<PersistedTerminalPanel[]> {
    return this.panels;
  }
  async upsertPanel(input: { panel: PersistedTerminalPanel }): Promise<void> {
    this.panels = this.panels.filter((p) => p.id !== input.panel.id);
    this.panels.push(input.panel);
  }
  async updatePanelStatus(): Promise<void> {}
  async updatePanelThreadId(): Promise<void> {}
  async updatePanelPreview(): Promise<void> {}
  async updatePanelLastThread(): Promise<void> {}
  async clearPanelConversation(): Promise<void> {}
  async updatePanelTerminalState(): Promise<void> {}
  async deletePanelsForSession(id: string): Promise<void> {
    this.panels = this.panels.filter((p) => p.terminalSessionId !== id);
  }
  async listPanelWorkspaces(): Promise<PersistedTerminalPanelWorkspace[]> {
    return this.workspaces;
  }
  async updatePanelWorkspace(input: {
    workspace: PersistedTerminalPanelWorkspace;
  }): Promise<void> {
    this.workspaces = this.workspaces.filter(
      (w) => w.terminalSessionId !== input.workspace.terminalSessionId,
    );
    this.workspaces.push(input.workspace);
  }
  async listRecentAgentActivities() {
    return [];
  }
  async upsertRecentAgentActivity(): Promise<void> {}
  async deleteRecentAgentActivity(): Promise<void> {}
  async deleteRecentAgentActivitiesForSession(): Promise<void> {}
  async listProjectContexts() {
    return [];
  }
  async upsertProjectContext(): Promise<void> {}
  async deleteProjectContext(): Promise<void> {}
}

function deriveHookProgramStatus(
  state: TerminalState,
): TerminalProgramStatus | undefined {
  if (state.state === "shell_idle") return undefined;
  const map = {
    agent_starting: "starting",
    agent_running: "working",
    agent_idle: "idle",
  } as const;
  return { state: map[state.state], source: "hook" };
}

function compareExpectedFrame(
  label: string,
  actual: {
    status: "running" | "exited";
    terminalState: TerminalState;
    programStatus?: TerminalProgramStatus | null;
    displayStatus: string;
    displayStatusLabel: string;
    doneAt?: string | null;
    completionRevision?: number;
    acknowledgedCompletionRevision?: number;
    sessionActiveCommand?: string | null;
    outcome?: string;
    reasonDetail?: string | null;
    threadId?: string | null;
  },
  expected: ExpectedParityFrame,
): string[] {
  if (expected.unlabelable) return [];
  const diffs: string[] = [];
  if (actual.status !== expected.status) {
    diffs.push(`${label}.status: actual=${actual.status} expected=${expected.status}`);
  }
  if (actual.terminalState.state !== expected.terminalState.state) {
    diffs.push(
      `${label}.terminalState.state: actual=${actual.terminalState.state} expected=${expected.terminalState.state}`,
    );
  }
  if (actual.terminalState.agent !== expected.terminalState.agent) {
    diffs.push(
      `${label}.terminalState.agent: actual=${actual.terminalState.agent} expected=${expected.terminalState.agent}`,
    );
  }
  if (expected.programStatus !== undefined) {
    const exp = expected.programStatus;
    const act = actual.programStatus ?? null;
    if ((act?.state ?? null) !== (exp?.state ?? null)) {
      diffs.push(
        `${label}.programStatus.state: actual=${act?.state ?? null} expected=${exp?.state ?? null}`,
      );
    }
    if ((act?.source ?? null) !== (exp?.source ?? null)) {
      diffs.push(
        `${label}.programStatus.source: actual=${act?.source ?? null} expected=${exp?.source ?? null}`,
      );
    }
    if ((act?.kind ?? null) !== (exp?.kind ?? null)) {
      diffs.push(
        `${label}.programStatus.kind: actual=${act?.kind ?? null} expected=${exp?.kind ?? null}`,
      );
    }
  }
  if (actual.displayStatus !== expected.displayStatus) {
    diffs.push(
      `${label}.displayStatus: actual=${actual.displayStatus} expected=${expected.displayStatus}`,
    );
  }
  if (actual.displayStatusLabel !== expected.displayStatusLabel) {
    diffs.push(
      `${label}.displayStatusLabel: actual=${actual.displayStatusLabel} expected=${expected.displayStatusLabel}`,
    );
  }
  if (
    expected.doneAt !== undefined &&
    (actual.doneAt ?? null) !== expected.doneAt
  ) {
    diffs.push(
      `${label}.doneAt: actual=${actual.doneAt ?? null} expected=${expected.doneAt}`,
    );
  }
  if (
    expected.completionRevision !== undefined &&
    actual.completionRevision !== expected.completionRevision
  ) {
    diffs.push(
      `${label}.completionRevision: actual=${actual.completionRevision} expected=${expected.completionRevision}`,
    );
  }
  if (
    expected.acknowledgedCompletionRevision !== undefined &&
    actual.acknowledgedCompletionRevision !==
      expected.acknowledgedCompletionRevision
  ) {
    diffs.push(
      `${label}.acknowledgedCompletionRevision: actual=${actual.acknowledgedCompletionRevision} expected=${expected.acknowledgedCompletionRevision}`,
    );
  }
  if (
    expected.sessionActiveCommand !== undefined &&
    actual.sessionActiveCommand !== expected.sessionActiveCommand
  ) {
    diffs.push(
      `${label}.sessionActiveCommand: actual=${JSON.stringify(actual.sessionActiveCommand)} expected=${JSON.stringify(expected.sessionActiveCommand)}`,
    );
  }
  if (expected.outcome !== undefined && actual.outcome !== expected.outcome) {
    diffs.push(
      `${label}.outcome: actual=${actual.outcome} expected=${expected.outcome}`,
    );
  }
  if (
    expected.reasonDetail !== undefined &&
    (actual.reasonDetail ?? null) !== expected.reasonDetail
  ) {
    diffs.push(
      `${label}.reasonDetail: actual=${actual.reasonDetail ?? null} expected=${expected.reasonDetail}`,
    );
  }
  if (
    expected.threadId !== undefined &&
    (actual.threadId ?? null) !== expected.threadId
  ) {
    diffs.push(
      `${label}.threadId: actual=${actual.threadId ?? null} expected=${expected.threadId}`,
    );
  }
  return diffs;
}

async function replayBackendCase(c: CorpusCase): Promise<{
  diffs: string[];
  transitions: number;
  labelableTransitions: number;
}> {
  const spec = c.backendReplay;
  if (!spec) return { diffs: [], transitions: 0, labelableTransitions: 0 };

  const store = new InMemoryTerminalSessionStore();
  const events = new TerminalEventService();
  const traceRecorder = new TerminalStateTraceRecorder();
  const manager = new TerminalSessionManager(store);
  manager.stateTraceRecorder = traceRecorder;
  await manager.initialize();

  const stateStore = new TerminalStateStore();
  const stateService = new TerminalStateService(
    stateStore,
    events,
    (sessionId, nextState) => {
      void manager.updateSessionTerminalState(sessionId, nextState);
    },
  );
  const coordinator = createTerminalStateCoordinator({
    manager,
    stateService,
    eventService: events,
  });
  manager.stateCoordinator = coordinator;

  // Seed initial project, session, panels, leases, operation generations directly into real manager
  const now = new Date();
  const project = {
    id: spec.initialSession.projectId,
    name: "fixture-project",
    path: spec.initialSession.cwd ?? process.cwd(),
    createdAt: now,
    isDefault: true,
  };
  (manager as unknown as { projects: Map<string, unknown> }).projects.set(
    project.id,
    project,
  );

  const session: TerminalSessionRecord = {
    id: spec.initialSession.id,
    projectId: spec.initialSession.projectId,
    alias: "session-1",
    command: spec.initialSession.command ?? "/bin/zsh",
    args: ["-i"],
    cwd: spec.initialSession.cwd ?? process.cwd(),
    activeCommand: spec.initialSession.activeCommand,
    terminalState: spec.initialSession.terminalState,
    oscProgramStatus: spec.initialSession.oscProgramStatus,
    threadId: spec.initialSession.threadId,
    threadProvider: spec.initialSession.threadProvider ?? undefined,
    lastThreadId: spec.initialSession.lastThreadId,
    lastThreadProvider: spec.initialSession.lastThreadProvider ?? undefined,
    scrollback: "",
    status: spec.initialSession.status,
    doneAt: spec.initialSession.doneAt ?? null,
    completionRevision: spec.initialSession.completionRevision ?? 0,
    acknowledgedCompletionRevision:
      spec.initialSession.acknowledgedCompletionRevision ?? 0,
    createdAt: now,
    lastActivityAt: now,
    runtimeKind: spec.initialSession.runtimeKind ?? "tmux",
    panelSplitEnabled: true,
  };
  (manager as unknown as { sessions: Map<string, TerminalSessionRecord> }).sessions.set(
    session.id,
    session,
  );
  if (session.terminalState) {
    stateStore.set(session.id, session.terminalState);
  }

  const panelRecords: TerminalPanelRecord[] = [];
  for (const p of spec.initialPanels ?? []) {
    const panel: TerminalPanelRecord = {
      id: p.id,
      terminalSessionId: session.id,
      alias: p.alias ?? null,
      role: p.role ?? null,
      cwd: p.cwd ?? session.cwd,
      activeCommand: p.activeCommand,
      terminalState: p.terminalState,
      oscProgramStatus: p.oscProgramStatus,
      threadId: p.threadId,
      threadProvider: p.threadProvider ?? undefined,
      lastThreadId: p.lastThreadId,
      lastThreadProvider: p.lastThreadProvider ?? undefined,
      agy: p.agy as TerminalPanelRecord["agy"],
      claude: p.claude as TerminalPanelRecord["claude"],
      pi: p.pi as TerminalPanelRecord["pi"],
      status: p.status,
      createdAt: now,
      lastActivityAt: now,
      runtimeKind: "tmux",
      tmuxPaneId: p.tmuxPaneId,
    };
    await manager.upsertPanel(panel);
    panelRecords.push(panel);
  }
  if (panelRecords.length > 0) {
    const focusedPanel =
      spec.initialPanels?.find((p) => p.focused)?.id ?? panelRecords[0]!.id;
    await manager.upsertPanelWorkspace({
      terminalSessionId: session.id,
      activePanelId: focusedPanel,
      panelIds: panelRecords.map((p) => p.id),
      renderMode: "tmux-native",
    });
  }

  for (const lease of spec.initialLeases ?? []) {
    const key = buildRecentAgentActivityKey(session.id, lease.panelId);
    (
      manager as unknown as { recentAgentActivities: Map<string, unknown> }
    ).recentAgentActivities.set(key, {
      terminalSessionId: session.id,
      panelId: lease.panelId,
      source: lease.source,
      phase: lease.phase,
      operationId: lease.operationId ?? null,
      observedAt: lease.observedAt,
      clearedAt: lease.clearedAt,
    });
  }
  for (const gen of spec.initialOperationGenerations ?? []) {
    manager.restorePanelAgentOperationGeneration(
      session.id,
      gen.panelId,
      gen.operationId,
      gen.provider,
    );
  }

  const oscRecordsByPanel = new Map<string, Map<string, ProgramStatusReport>>();
  const diffs: string[] = [];
  let transitions = 0;
  let labelableTransitions = 0;

  for (let i = 0; i < spec.steps.length; i += 1) {
    const step = spec.steps[i]!;
    transitions += 1;
    if (!step.expected.unlabelable) labelableTransitions += 1;

    const observationPort: TerminalStateObservationPort = {
      nowMs: () => step.env?.nowMs ?? Date.now(),
      resolveAgyHierarchy: (conversationId) => {
        // A filtered child hook and the focused reader can refer to different conversations.
        if (step.env?.agyHierarchyResolved && step.input.agy?.conversationId === conversationId) {
          return step.env.agyHierarchyResolved;
        }
        return {
          isSubagent: false, parentConversationId: null, rootConversationId: conversationId,
          depth: 0, source: "none",
        };
      },
      readCodexRolloutMeta: () => step.env?.codexRolloutResolved ?? null,
      // Corpus panels have no native context file or live Codex App Server.
      readCodexContext: () => ({ managed: false, context: null }),
      readCodexThreadIdentity: () => Promise.resolve(null),
    };

    const traceBefore = traceRecorder.getTrace(session.id).length;
    let stepOutcome: string | undefined;

    if (step.input.kind === "agent_hook") {
      const hookResult = await processTerminalAgentHook(
        {
          terminalSessionManager: manager,
          terminalStateService: stateService,
          observationPort,
        },
        {
          terminalSessionId: session.id,
          agent: step.input.agent,
          hookEvent: step.input.hookEvent as Parameters<
            typeof processTerminalAgentHook
          >[1]["hookEvent"],
          panelId: step.input.panelId,
          tmuxPaneId: step.input.tmuxPaneId,
          operationId: step.input.operationId,
          commandName: step.input.commandName,
          threadId: step.input.threadId ?? undefined,
          subagentHint: step.input.subagentHint,
          agy: step.input.agy as Parameters<
            typeof processTerminalAgentHook
          >[1]["agy"],
          claude: step.input.claude as Parameters<
            typeof processTerminalAgentHook
          >[1]["claude"],
          pi: step.input.pi as Parameters<
            typeof processTerminalAgentHook
          >[1]["pi"],
        },
        step.input.codexNativeTurn
          ? {
              lifecycleObservation: true,
              codexNativeTurn: step.input.codexNativeTurn,
            }
          : {},
      );
      stepOutcome =
        hookResult.status === "ignored" || hookResult.status === "exited"
          ? "ignored"
          : "applied";
    } else if (step.input.kind === "metadata_sync") {
      if (step.input.panelId) {
        const panel = manager.getPanel(step.input.panelId);
        if (panel) {
          const paneInfo = {
            paneId: panel.tmuxPaneId,
            active: true,
            cwd: panel.cwd,
            liveCwd: panel.cwd,
            activeCommand: step.input.activeCommandName,
            activeCommandSource: step.input.activeCommandSource,
            paneCommand: step.input.paneCommandName,
            agentPrepareCommand: step.input.agentPrepareCommandName,
            agentPrepareExit: step.input.agentPreparePending
              ? "pending:op-1"
              : null,
            runweavePanelId: panel.id,
            missingCwd: null,
            fallbackCwd: null,
            paneLeft: 0,
            paneTop: 0,
            paneWidth: 80,
            paneHeight: 24,
            windowWidth: 80,
            windowHeight: 24,
          };
          const effectiveCmd = resolveEffectivePanelActiveCommand(
            paneInfo,
            panel.activeCommand,
          );
          const nextPanelState = resolveReconciledPanelTerminalState(
            paneInfo,
            effectiveCmd,
            panel.terminalState,
          );
          await manager.observePanelActiveCommand(
            session.id,
            panel.id,
            panel.activeCommand,
            effectiveCmd,
          );
          panel.activeCommand = effectiveCmd;
          await manager.upsertPanel(panel);
          await coordinator.setPanelTerminalState({
            terminalSessionId: session.id,
            panelId: panel.id,
            terminalState: nextPanelState,
            reason: "metadata",
          });
          const runningPanels = manager
            .listPanels(session.id)
            .filter((p) => p.status === "running");
          if (runningPanels.length === 1) {
            await syncSinglePanelMetadataToSession(manager, session, panel);
          }
        }
      } else {
        const current = manager.getSession(session.id);
        const keep = shouldKeepNodeWrappedActiveCommand(
          current?.activeCommand ?? null,
          {
            activeCommand: step.input.activeCommandName,
            activeCommandSource:
              step.input.activeCommandSource ?? "pane_current_command",
          },
        );
        const nextCmd = keep
          ? (current?.activeCommand ?? null)
          : step.input.activeCommandName;
        const updated = await manager.updateSessionMetadata(session.id, {
          cwd: session.cwd,
          activeCommand: nextCmd,
        });
        if (updated) {
          coordinator.syncSessionFromMetadata(
            session.id,
            updated,
            updated.status === "exited" ? "exit" : "metadata",
          );
        }
      }
    } else if (step.input.kind === "osc_program_status") {
      const key = step.input.panelId ?? "__session__";
      let records = oscRecordsByPanel.get(key);
      if (!records) {
        records = new Map();
        oscRecordsByPanel.set(key, records);
      }
      updateProgramStatusRecords(records, step.input.report);
      const resolved = resolveProgramStatus(records);
      if (step.input.panelId) {
        coordinator.setPanelProgramStatus(session.id, step.input.panelId, resolved);
      } else {
        coordinator.setSessionProgramStatus(session.id, resolved);
      }
    } else if (step.input.kind === "lifecycle_control") {
      if (step.input.action === "session_exit") {
        manager.markExited(session.id, 0);
      } else if (step.input.action === "user_interrupt") {
        const panel = step.input.panelId
          ? manager.getPanel(step.input.panelId)
          : undefined;
        await applyUserInterruptTerminalStateFallback({
          terminalSessionManager: manager,
          terminalStateService: stateService,
          session,
          panel,
        });
      } else if (step.input.action === "panel_exited" && step.input.panelId) {
        await manager.markPanelExited(step.input.panelId, 0);
        await manager.removePanelFromWorkspace(session.id, step.input.panelId);
        const runningPanels = manager
          .listPanels(session.id)
          .filter((p) => p.status === "running");
        if (runningPanels.length === 1) {
          await syncSinglePanelMetadataToSession(
            manager,
            session,
            runningPanels[0]!,
          );
        }
        coordinator.syncSessionFromMetadata(session.id, session, "metadata");
      } else if (step.input.action === "panel_focused" && step.input.panelId) {
        await manager.focusPanel(session.id, step.input.panelId);
        const focusedPanel = manager.getPanel(step.input.panelId);
        if (focusedPanel) {
          recordPanelEvent(manager, events, session, "terminal_panel_focused", {
            panelId: focusedPanel.id,
            alias: focusedPanel.alias,
            role: focusedPanel.role,
            source: "ui",
          });
        }
      } else if (
        step.input.action === "rollout_compensation" &&
        step.input.panelId &&
        step.input.agent &&
        step.input.targetState
      ) {
        const panel = manager.getPanel(step.input.panelId);
        if (panel && panel.terminalState?.state === "agent_running") {
          await coordinator.setPanelTerminalState({
            terminalSessionId: session.id,
            panelId: panel.id,
            terminalState: {
              state: step.input.targetState,
              agent: step.input.agent,
            },
            reason: "agent_hook",
            clearOsc: true,
          });
        }
      }
    }

    const latestTrace = traceRecorder.getTrace(session.id).slice(traceBefore).at(-1);
    const currentSession = manager.getSession(session.id)!;
    const effectiveState = resolveEffectiveTerminalState(
      manager,
      stateService,
      currentSession,
    );
    const panels = manager.listPanels(session.id);
    const runningPanels = panels.filter((p) => p.status === "running");
    const effectiveProgramStatus =
      currentSession.status === "running"
        ? runningPanels.length > 0
          ? aggregateProgramStatus(
              runningPanels.map((p) => ({
                panelId: p.id,
                status: p.status,
                programStatus:
                  p.oscProgramStatus ??
                  deriveHookProgramStatus(
                    p.terminalState ?? { state: "shell_idle", agent: null },
                  ),
              })),
            )
          : (currentSession.oscProgramStatus ??
            deriveHookProgramStatus(effectiveState))
        : undefined;
    const display = deriveDisplayStatusForTrace(
      currentSession.status,
      effectiveState,
    );

    const traceSnapshot = snapshotTraceProjectionForManager(manager, session.id);
    if (
      !step.expected.unlabelable &&
      (traceSnapshot.terminalState.state !== effectiveState.state ||
        traceSnapshot.terminalState.agent !== effectiveState.agent)
    ) {
      diffs.push(
        `backend.step[${i}].traceProjection: trace=${traceSnapshot.terminalState.state}/${traceSnapshot.terminalState.agent} vs effective=${effectiveState.state}/${effectiveState.agent}`,
      );
    }

    const targetPanel = step.input.panelId
      ? manager.getPanel(step.input.panelId)
      : runningPanels[0];

    // Read the focused panel before any workspace reconciliation can repair it.
    if (step.expected.readerThreadId !== undefined) {
      const { target } = await resolveReadingTarget(manager, session.id, undefined, undefined, true, observationPort);
      const expected = step.expected.readerThreadId;
      if ((target?.threadId ?? null) !== expected ||
          (target && (target.provider !== step.expected.terminalState.agent ||
            target.panelId !== (targetPanel?.id ?? null)))) {
        diffs.push(`backend.step[${i}].reader: expected=${expected} actual=${JSON.stringify(target)}`);
      }
    }

    let actualForCompare = {
      status: currentSession.status,
      terminalState: effectiveState,
      programStatus: effectiveProgramStatus ?? null,
      displayStatus: display.displayStatus as string,
      displayStatusLabel: display.displayStatusLabel as string,
      doneAt: currentSession.doneAt ?? null,
      completionRevision: currentSession.completionRevision,
      acknowledgedCompletionRevision:
        currentSession.acknowledgedCompletionRevision,
      sessionActiveCommand: currentSession.activeCommand,
      outcome: latestTrace?.outcome ?? stepOutcome,
      reasonDetail: latestTrace?.reasonDetail ?? null,
      threadId: targetPanel?.threadId ?? currentSession.threadId ?? null,
    };

    if (step.input.homeOverviewCheck) {
      const overview = await buildAppHomeOverviewPayload(manager, stateService);
      const item = overview.sessions.find(
        (s) => s.terminalSessionId === session.id,
      );
      if (item) {
        actualForCompare = {
          ...actualForCompare,
          status: item.status,
          terminalState: item.terminalState,
          programStatus: item.programStatus ?? null,
          displayStatus: item.displayStatus,
          displayStatusLabel: item.displayStatusLabel,
          threadId: item.threadId ?? null,
        };
      }
    }

    diffs.push(
      ...compareExpectedFrame(
        `backend.step[${i}]`,
        actualForCompare,
        step.expected,
      ),
    );
  }

  await manager.dispose();
  await traceRecorder.dispose();
  return { diffs, transitions, labelableTransitions };
}

function replayWebCase(c: CorpusCase): {
  diffs: string[];
  frames: number;
} {
  const spec = c.clientReplay;
  if (!spec) return { diffs: [], frames: 0 };

  let currentSession = {
    status: spec.initialSession.status,
    cwd: spec.initialSession.cwd,
    activeCommand: spec.initialSession.activeCommand,
    terminalState: { ...spec.initialSession.terminalState },
    ...(spec.initialSession.programStatus
      ? { programStatus: { ...spec.initialSession.programStatus } }
      : {}),
    doneAt: spec.initialSession.doneAt ?? null,
    completionRevision: spec.initialSession.completionRevision ?? 0,
    acknowledgedCompletionRevision:
      spec.initialSession.acknowledgedCompletionRevision ?? 0,
  };
  let workspace: import("../../../packages/shared/src/terminal/panel").TerminalPanelWorkspace | undefined;
  let projectionRevision = spec.initialSession.projectionRevision ?? 0;

  const diffs: string[] = [];
  for (let i = 0; i < spec.wsEvents.length; i += 1) {
    const event = spec.wsEvents[i]!;
    const patched = applyWebSessionEventPatch(
      currentSession,
      workspace,
      event,
      projectionRevision,
    );
    currentSession = patched.session;
    workspace = patched.workspace;
    projectionRevision = patched.projectionRevision;
    const expected = spec.expectedFrames[i];
    if (expected) {
      diffs.push(
        ...compareExpectedFrame(
          `web.frame[${i}]`,
          {
            status: currentSession.status,
            terminalState: currentSession.terminalState ?? {
              state: "shell_idle",
              agent: null,
            },
            programStatus: currentSession.programStatus ?? null,
            displayStatus: patched.displayStatus,
            displayStatusLabel: patched.displayStatusLabel,
            doneAt: currentSession.doneAt ?? null,
            completionRevision: currentSession.completionRevision,
            acknowledgedCompletionRevision:
              currentSession.acknowledgedCompletionRevision,
          },
          expected,
        ),
      );
    }
  }
  return { diffs, frames: spec.wsEvents.length };
}

interface ProviderCoverageBucket {
  running: number;
  idle: number;
  guardOrExit: number;
  readerIdle: number;
}

function evaluateRegisteredProviderCoverage(
  cases: CorpusCase[],
): {
  registeredProviders: AgentProviderId[];
  providerCoverage: Record<AgentProviderId, ProviderCoverageBucket>;
  missingBuckets: Array<{ provider: AgentProviderId; missing: string[] }>;
} {
  const registeredProviders = AGENT_PROVIDER_MANIFEST_LIST.map((m) => m.id);
  const providerCoverage = Object.fromEntries(
    registeredProviders.map((id) => [
      id,
      { running: 0, idle: 0, guardOrExit: 0, readerIdle: 0 },
    ]),
  ) as Record<AgentProviderId, ProviderCoverageBucket>;

  for (const c of cases) {
    if (c.expectedFail === true || !c.backendReplay) continue;
    const initialProvider =
      normalizeAgentProviderId(c.backendReplay.initialSession.terminalState?.agent) ??
      normalizeAgentProviderId(c.backendReplay.initialSession.activeCommand);

    for (const step of c.backendReplay.steps) {
      if (step.expected.unlabelable) continue;
      const expectedAgent = normalizeAgentProviderId(
        step.expected.terminalState.agent,
      );
      const inputAgent =
        "agent" in step.input && typeof step.input.agent === "string"
          ? normalizeAgentProviderId(step.input.agent)
          : null;

      if (
        step.expected.terminalState.state === "agent_running" &&
        expectedAgent &&
        providerCoverage[expectedAgent]
      ) {
        providerCoverage[expectedAgent].running += 1;
      }
      if (
        step.expected.terminalState.state === "agent_idle" &&
        expectedAgent &&
        providerCoverage[expectedAgent]
      ) {
        providerCoverage[expectedAgent].idle += 1;
        // Claude requires a live native registration. A hook alone must not
        // authorize a historical thread when no tmux identity is available.
        if (step.input.kind === "agent_hook" && step.expected.outcome === "applied" &&
            inputAgent === expectedAgent && (expectedAgent === "claude"
              ? step.input.hookEvent === "AgentMetadata" && step.expected.readerThreadId === null
              : step.input.hookEvent === "Stop" && !!step.expected.readerThreadId &&
                step.expected.readerThreadId === step.input.threadId)) {
          providerCoverage[expectedAgent].readerIdle += 1;
        }
      }
      const isGuardOrExit =
        step.expected.outcome === "ignored" ||
        step.expected.outcome === "noop" ||
        step.expected.status === "exited" ||
        step.expected.terminalState.state === "shell_idle";
      if (isGuardOrExit) {
        const provider = inputAgent ?? expectedAgent ?? initialProvider;
        if (provider && providerCoverage[provider]) {
          providerCoverage[provider].guardOrExit += 1;
        }
      }
    }
  }

  const missingBuckets: Array<{ provider: AgentProviderId; missing: string[] }> = [];
  for (const id of registeredProviders) {
    const bucket = providerCoverage[id];
    const missing: string[] = [];
    if (bucket.running < 1) missing.push("running");
    if (bucket.idle < 1) missing.push("idle");
    if (bucket.guardOrExit < 1) missing.push("guardOrExit");
    if (bucket.readerIdle < 1) missing.push("readerIdle");
    if (missing.length > 0) {
      missingBuckets.push({ provider: id, missing });
    }
  }

  return { registeredProviders, providerCoverage, missingBuckets };
}

async function main(): Promise<void> {
  const holdoutPath = getArg("--holdout");
  const requireZeroExpectedFail = hasFlag("--require-zero-expected-fail");
  const corpusPath =
    holdoutPath ??
    path.resolve(
      path.dirname(new URL(import.meta.url).pathname),
      "fixtures/terminal-state/corpus.json",
    );

  const raw = readFileSync(corpusPath, "utf8");
  const corpus = JSON.parse(raw) as CorpusFile;

  let backendTotal = 0;
  let backendPassed = 0;
  let webTotal = 0;
  let webPassed = 0;
  let expectedFailTotal = 0;
  let expectedFailVerified = 0;
  let unexpectedPasses = 0;
  let unexpectedFailures = 0;
  let totalTransitions = 0;
  let labelableTransitions = 0;

  const failures: Array<{ id: string; reason: string }> = [];
  const caseResults: Array<{ id: string; passed: boolean; expectedFail?: boolean }> = [];

  for (const c of corpus.cases) {
    const backendRes = await replayBackendCase(c);
    const webRes = replayWebCase(c);
    totalTransitions += backendRes.transitions;
    labelableTransitions += backendRes.labelableTransitions;

    const allDiffs = [...backendRes.diffs, ...webRes.diffs];
    const isExpectedFail = c.expectedFail === true;

    if (isExpectedFail) {
      expectedFailTotal += 1;
      if (allDiffs.length > 0) {
        expectedFailVerified += 1;
        caseResults.push({ id: c.id, passed: !requireZeroExpectedFail, expectedFail: true });
      } else {
        unexpectedPasses += 1;
        caseResults.push({ id: c.id, passed: false, expectedFail: true });
        failures.push({
          id: c.id,
          reason:
            "Marked expectedFail=true but PASSED on current code; clear expectedFail once fixed!",
        });
      }
      continue;
    }

    if (c.backendReplay) {
      backendTotal += 1;
      if (backendRes.diffs.length === 0) backendPassed += 1;
    }
    if (c.clientReplay) {
      webTotal += 1;
      if (webRes.diffs.length === 0) webPassed += 1;
    }

    caseResults.push({ id: c.id, passed: allDiffs.length === 0 });
    if (allDiffs.length > 0) {
      unexpectedFailures += 1;
      failures.push({ id: c.id, reason: allDiffs.join(" | ") });
    }
  }

  const backendRate =
    backendTotal > 0 ? (backendPassed / backendTotal) * 100 : 100;
  const webRate = webTotal > 0 ? (webPassed / webTotal) * 100 : 100;

  const coverageResult = !holdoutPath
    ? evaluateRegisteredProviderCoverage(corpus.cases)
    : null;
  if (coverageResult) {
    const missingProviders = new Set(coverageResult.missingBuckets.map((gap) => gap.provider));
    for (const provider of coverageResult.registeredProviders) {
      caseResults.push({ id: `provider-coverage:${provider}`, passed: !missingProviders.has(provider) });
    }
  }
  if (coverageResult && coverageResult.missingBuckets.length > 0) {
    for (const gap of coverageResult.missingBuckets) {
      unexpectedFailures += 1;
      failures.push({
        id: `provider-coverage:${gap.provider}`,
        reason: `Registered provider "${gap.provider}" (from AGENT_PROVIDER_MANIFEST_LIST) is missing terminal-state corpus coverage for: ${gap.missing.join(", ")}. Add replay steps in scripts/verify/terminal/fixtures/terminal-state/corpus.json.`,
      });
    }
  }

  const summary = {
    corpusPath,
    totalCases: corpus.cases.length,
    totalTransitions,
    labelableTransitions,
    unlabelableTransitions: totalTransitions - labelableTransitions,
    backend_correctness_rate: Number(backendRate.toFixed(2)),
    web_consistency_rate: Number(webRate.toFixed(2)),
    ...(coverageResult
      ? {
          registeredProviders: coverageResult.registeredProviders,
          providerCoverage: coverageResult.providerCoverage,
        }
      : {}),
    expectedFailTotal,
    expectedFailVerified,
    unexpectedPasses,
    unexpectedFailures,
    failures,
    caseResults,
  };

  console.log(JSON.stringify(summary, null, 2));

  if (requireZeroExpectedFail && expectedFailTotal > 0) {
    console.error(
      `FAIL: --require-zero-expected-fail set but expectedFailTotal=${expectedFailTotal}`,
    );
    process.exitCode = 1;
    return;
  }
  if (unexpectedFailures > 0 || unexpectedPasses > 0) {
    process.exitCode = 1;
  }
}

main()
  .then(() => {
    process.exit(process.exitCode ?? 0);
  })
  .catch((error) => {
    console.error(error instanceof Error ? error.stack ?? error.message : String(error));
    process.exit(1);
  });
