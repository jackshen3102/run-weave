import { clearCodexContext } from "../runtime/codex-context";
import { repairPersistedAgySubagentBindings } from "../runtime/agy-conversation-hierarchy";
import { TerminalFeishuPolicy } from "../completion/feishu-policy";
import type { TerminalMobileReplies } from "../completion/mobile-replies";
import type { TerminalMobilePrompts } from "../questions/origin";
import type { TerminalSessionMetadataSnapshot } from "@runweave/shared/terminal/events";
import type { TerminalAgentKind } from "@runweave/shared/terminal/state";
import { resolveTerminalParentProjectId } from "@runweave/shared/terminal/project-context";
import type { TerminalSessionStore } from "../store/store";
import {
  buildPanelRecord,
  buildPanelWorkspaceRecord,
  buildProjectRecord,
  buildSessionRecord,
  createRuntimeRecord,
  type RuntimeTerminalSessionRecord,
  type TerminalPanelRecord,
  type TerminalPanelWorkspaceRecord,
  type TerminalProjectRecord,
  type TerminalProjectContextRecord,
  type TerminalSessionRecord,
} from "./records";
import { sortTerminalProjects, sortTerminalSessions } from "./ordering";
import {
  AI_COMPLETION_ACTIVE_COMMAND_GRACE_MS,
  AGENT_ACTIVITY_STARTING_MAX_AGE_MS,
  buildRecentAgentActivityKey,
  isCompletionSourceAllowedForCommand,
  type RecentAgentActivityRecord,
} from "../completion/source-gate";
import { WorktreeProjectRegistry } from "../workspace-service/worktree-project-registry";
import type { TerminalBellScanner } from "../runtime/bell-scanner";
import type { TerminalStateCoordinator } from "../state/terminal-state-coordinator";
import type { TerminalStateTraceRecorder } from "../state/terminal-state-trace";

export interface TerminalSessionManagerObserver {
  onCompletionAcknowledged?: (session: TerminalSessionRecord) => void;
  onSessionDoneChanged?: (input: {
    terminalSessionId: string;
    projectId: string | null;
    doneAt: string | null;
  }) => void;
  onSessionExited?: (sessionId: string) => void;
  onSessionDeleted?: (sessionId: string) => Promise<void>;
  onPanelProgramStatusChanged?: (session: TerminalSessionRecord, panel?: TerminalPanelRecord) => void;
  onConversationChanged?: (session: TerminalSessionRecord, panel?: TerminalPanelRecord) => void;
  onBell?: (input: {
    terminalSessionId: string;
    projectId: string;
    count: number;
  }) => void;
  onMetadataChanged?: (input: {
    terminalSessionId: string;
    projectId: string;
    session: TerminalSessionRecord;
    previous: TerminalSessionMetadataSnapshot;
    next: TerminalSessionMetadataSnapshot;
  }) => void;
}

export type TerminalPanelMutationListener = (
  panel: TerminalPanelRecord,
  context?: { operationId?: string | null },
) => void;

export abstract class TerminalManagerBase {
  mobileReplies?: TerminalMobileReplies;
  mobilePrompts?: TerminalMobilePrompts;
  stateTraceRecorder?: TerminalStateTraceRecorder;
  stateCoordinator?: TerminalStateCoordinator;
  readonly feishuNotifications: TerminalFeishuPolicy;
  protected readonly projects = new Map<string, TerminalProjectRecord>();
  protected readonly projectContexts = new WorktreeProjectRegistry();
  protected readonly sessions = new Map<string, RuntimeTerminalSessionRecord>();
  protected readonly panels = new Map<string, TerminalPanelRecord>();
  protected readonly panelWorkspaces = new Map<
    string,
    TerminalPanelWorkspaceRecord
  >();
  protected readonly recentAgentActivities = new Map<
    string,
    RecentAgentActivityRecord
  >();
  protected readonly scrollbackFlushTimers = new Map<string, NodeJS.Timeout>();
  protected readonly pendingScrollbackChunks = new Map<string, string[]>();
  protected activityFlushTimer: NodeJS.Timeout | null = null;
  protected readonly pendingActivityUpdates = new Map<string, Date>();
  protected readonly bellScanners = new Map<string, TerminalBellScanner>();
  private readonly panelMutationListeners = new Map<
    string,
    Set<TerminalPanelMutationListener>
  >();
  private readonly panelAgentPreparations = new Map<
    string,
    {
      operationId: string;
      provider: TerminalAgentKind;
      previousGeneration?: {
        operationId: string;
        provider: TerminalAgentKind;
      };
      previousActivity?: RecentAgentActivityRecord;
    }
  >();
  private readonly panelAgentOperationGenerations = new Map<
    string,
    { operationId: string; provider: TerminalAgentKind }
  >();

  constructor(
    protected readonly sessionStore: TerminalSessionStore,
    protected readonly observer: TerminalSessionManagerObserver = {},
  ) {
    this.feishuNotifications = new TerminalFeishuPolicy(
      (id) => this.sessions.get(id),
      (id, state) => this.sessionStore.updateFeishuNotificationState(id, state),
      (id) => this.panels.get(id)?.status === "running",
    );
  }

  async initialize(): Promise<void> {
    await this.sessionStore.initialize();
    const persistedProjects = await this.sessionStore.listProjects();
    const persistedSessions = await this.sessionStore.listSessionMetadata();
    const persistedPanels = await this.sessionStore.listPanels();
    const persistedPanelWorkspaces =
      await this.sessionStore.listPanelWorkspaces();
    const persistedRecentAgentActivities =
      await this.sessionStore.listRecentAgentActivities();

    for (const persisted of persistedProjects) {
      this.projects.set(persisted.id, buildProjectRecord(persisted));
    }
    for (const persisted of persistedSessions) {
      this.sessions.set(
        persisted.id,
        createRuntimeRecord(buildSessionRecord(persisted), {
          scrollbackLoaded: false,
        }),
      );
    }
    for (const persisted of persistedPanels) {
      if (this.sessions.has(persisted.terminalSessionId)) {
        this.panels.set(persisted.id, buildPanelRecord(persisted));
      }
    }
    await repairPersistedAgySubagentBindings(
      this.sessions.values(),
      this.panels.values(),
      this.sessionStore,
    );
    for (const persisted of persistedPanelWorkspaces) {
      if (this.sessions.has(persisted.terminalSessionId)) {
        this.panelWorkspaces.set(
          persisted.terminalSessionId,
          buildPanelWorkspaceRecord(persisted),
        );
      }
    }
    const now = Date.now();
    const invalidActivities: RecentAgentActivityRecord[] = [];
    for (const activity of persistedRecentAgentActivities) {
      const session = this.sessions.get(activity.terminalSessionId);
      const panel = activity.panelId
        ? this.panels.get(activity.panelId)
        : null;
      const targetActiveCommand = panel
        ? panel.activeCommand
        : session?.activeCommand ?? null;
      const targetExists = Boolean(
        session &&
          (!activity.panelId ||
            (panel?.terminalSessionId === activity.terminalSessionId &&
              panel.status === "running")),
      );
      const activeMatches =
        activity.phase === "active" &&
        isCompletionSourceAllowedForCommand(
          activity.source,
          targetActiveCommand,
        );
      const startingMatches =
        activity.phase === "starting" &&
        activity.operationId !== null &&
        Number.isFinite(activity.observedAt) &&
        now - activity.observedAt >= 0 &&
        now - activity.observedAt <= AGENT_ACTIVITY_STARTING_MAX_AGE_MS;
      const graceMatches =
        activity.phase === "grace" &&
        targetActiveCommand === null &&
        activity.clearedAt !== null &&
        Number.isFinite(activity.clearedAt) &&
        now - activity.clearedAt >= 0 &&
        now - activity.clearedAt <=
          AI_COMPLETION_ACTIVE_COMMAND_GRACE_MS;
      if (
        !targetExists ||
        !isTerminalAgentKind(activity.source) ||
        !Number.isFinite(activity.observedAt) ||
        (!startingMatches && !activeMatches && !graceMatches)
      ) {
        invalidActivities.push(activity);
        continue;
      }
      this.recentAgentActivities.set(
        buildRecentAgentActivityKey(
          activity.terminalSessionId,
          activity.panelId,
        ),
        activity,
      );
      if (panel && activity.operationId) {
        this.panelAgentOperationGenerations.set(
          `${activity.terminalSessionId}\u0000${panel.id}`,
          {
            operationId: activity.operationId,
            provider: activity.source,
          },
        );
      }
    }
    await Promise.all(
      invalidActivities.map((activity) =>
        this.sessionStore.deleteRecentAgentActivity(
          activity.terminalSessionId,
          activity.panelId,
        ),
      ),
    );
    await Promise.all(
      this.listProjects().map((project) =>
        this.projectContexts.refresh(project, this.listSessions()),
      ),
    );
  }

  listProjects(): TerminalProjectRecord[] {
    return sortTerminalProjects(this.projects.values());
  }

  getProject(projectId: string): TerminalProjectRecord | undefined {
    const parentProject = this.projects.get(projectId);
    if (parentProject) {
      return parentProject;
    }
    const context = this.projectContexts.get(projectId);
    return context?.availability === "available" ? context : undefined;
  }

  getProjectContext(
    projectId: string,
  ): TerminalProjectContextRecord | undefined {
    const parentProject = this.projects.get(projectId);
    if (parentProject) {
      return this.projectContexts
        .list(parentProject.id)
        .find((context) => context.isPrimary);
    }
    return this.projectContexts.get(projectId);
  }

  async refreshProjectContexts(
    parentProjectId: string,
  ): Promise<TerminalProjectContextRecord[] | null> {
    const parentProject = this.projects.get(parentProjectId);
    if (!parentProject) {
      return null;
    }
    return this.projectContexts.refresh(parentProject, this.listSessions());
  }

  listProjectContexts(parentProjectId: string): TerminalProjectContextRecord[] {
    const parentProject = this.projects.get(parentProjectId);
    if (!parentProject) {
      return [];
    }
    return this.projectContexts.sort(
      parentProject,
      this.projectContexts.list(parentProjectId),
      this.listSessions(),
    );
  }

  listAllProjectContexts(): TerminalProjectRecord[] {
    return this.listProjects().flatMap((parentProject) =>
      this.listProjectContexts(parentProject.id).filter(
        (context) =>
          context.isPrimary || context.availability === "available",
      ),
    );
  }

  resolveParentProjectId(projectId: string): string {
    return resolveTerminalParentProjectId(projectId);
  }

  listProjectContextIds(parentProjectId: string): string[] {
    const ids = new Set<string>([parentProjectId]);
    for (const context of this.listProjectContexts(parentProjectId)) {
      ids.add(context.projectId);
    }
    for (const session of this.listSessions()) {
      if (this.resolveParentProjectId(session.projectId) === parentProjectId) {
        ids.add(session.projectId);
      }
    }
    return Array.from(ids);
  }

  getSession(terminalSessionId: string): TerminalSessionRecord | undefined {
    return this.sessions.get(terminalSessionId);
  }

  listSessions(): TerminalSessionRecord[] {
    return sortTerminalSessions(this.sessions.values());
  }

  listPanels(terminalSessionId: string): TerminalPanelRecord[] {
    const workspace = this.panelWorkspaces.get(terminalSessionId);
    if (!workspace) {
      return [];
    }
    return workspace.panelIds
      .map((panelId) => this.panels.get(panelId))
      .filter((panel): panel is TerminalPanelRecord => Boolean(panel));
  }

  getPanel(panelId: string): TerminalPanelRecord | undefined {
    return this.panels.get(panelId);
  }

  subscribePanelMutations(
    panelId: string,
    listener: TerminalPanelMutationListener,
  ): () => void {
    const listeners = this.panelMutationListeners.get(panelId) ?? new Set();
    listeners.add(listener);
    this.panelMutationListeners.set(panelId, listeners);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) {
        this.panelMutationListeners.delete(panelId);
      }
    };
  }

  async beginPanelAgentPreparation(
    terminalSessionId: string,
    panelId: string,
    operationId: string,
    provider: TerminalAgentKind,
  ): Promise<boolean> {
    const key = `${terminalSessionId}\u0000${panelId}`;
    if (this.panelAgentPreparations.has(key)) {
      return false;
    }
    clearCodexContext(terminalSessionId, panelId);
    const identity = { operationId, provider };
    const previousGeneration = this.panelAgentOperationGenerations.get(key);
    const activityKey = buildRecentAgentActivityKey(
      terminalSessionId,
      panelId,
    );
    const previousActivity = this.recentAgentActivities.get(activityKey);
    this.panelAgentPreparations.set(key, {
      ...identity,
      previousGeneration,
      previousActivity,
    });
    this.panelAgentOperationGenerations.set(key, identity);
    const activity: RecentAgentActivityRecord = {
      terminalSessionId,
      panelId,
      command: provider,
      source: provider,
      operationId,
      phase: "starting",
      observedAt: Date.now(),
      clearedAt: null,
    };
    this.recentAgentActivities.delete(
      buildRecentAgentActivityKey(terminalSessionId, null),
    );
    this.recentAgentActivities.set(activityKey, activity);
    try {
      await this.sessionStore.deleteRecentAgentActivity(
        terminalSessionId,
        null,
      );
      await this.sessionStore.upsertRecentAgentActivity(activity);
    } catch (error) {
      this.panelAgentPreparations.delete(key);
      if (previousGeneration) {
        this.panelAgentOperationGenerations.set(key, previousGeneration);
      } else {
        this.panelAgentOperationGenerations.delete(key);
      }
      if (previousActivity) {
        this.recentAgentActivities.set(activityKey, previousActivity);
      } else {
        this.recentAgentActivities.delete(activityKey);
      }
      throw error;
    }
    return true;
  }

  async endPanelAgentPreparation(
    terminalSessionId: string,
    panelId: string,
    operationId: string,
  ): Promise<void> {
    const key = `${terminalSessionId}\u0000${panelId}`;
    const preparation = this.panelAgentPreparations.get(key);
    if (preparation?.operationId !== operationId) {
      return;
    }
    this.panelAgentPreparations.delete(key);
    if (
      this.panelAgentOperationGenerations.get(key)?.operationId === operationId
    ) {
      if (preparation.previousGeneration) {
        this.panelAgentOperationGenerations.set(
          key,
          preparation.previousGeneration,
        );
      } else {
        this.panelAgentOperationGenerations.delete(key);
      }
    }
    const activityKey = buildRecentAgentActivityKey(
      terminalSessionId,
      panelId,
    );
    if (preparation.previousActivity) {
      this.recentAgentActivities.set(
        activityKey,
        preparation.previousActivity,
      );
      await this.sessionStore.upsertRecentAgentActivity(
        preparation.previousActivity,
      );
    } else {
      this.recentAgentActivities.delete(activityKey);
      await this.sessionStore.deleteRecentAgentActivity(
        terminalSessionId,
        panelId,
      );
    }
  }

  releasePanelAgentPreparation(
    terminalSessionId: string,
    panelId: string,
    operationId: string,
  ): void {
    const key = `${terminalSessionId}\u0000${panelId}`;
    if (this.panelAgentPreparations.get(key)?.operationId === operationId) {
      this.panelAgentPreparations.delete(key);
    }
  }

  matchesPanelAgentOperationGeneration(
    terminalSessionId: string,
    panelId: string,
    operationId: string,
    provider: TerminalAgentKind,
  ): boolean {
    const active = this.panelAgentOperationGenerations.get(
      `${terminalSessionId}\u0000${panelId}`,
    );
    if (!active || active.operationId !== operationId) {
      return false;
    }
    if (active.provider === "pi") return provider === "pi";
    if (active.provider === "codex") {
      return provider === "codex";
    }
    if (active.provider === "claude") return provider === "claude";
    if (active.provider === "agy") return provider === "agy";
    return (
      provider === "trae" || provider === "traex" || provider === "traecli"
    );
  }

  hasPanelAgentPreparation(
    terminalSessionId: string,
    panelId: string,
  ): boolean {
    return this.panelAgentPreparations.has(
      `${terminalSessionId}\u0000${panelId}`,
    );
  }

  hasPanelAgentOperationGeneration(
    terminalSessionId: string,
    panelId: string,
  ): boolean {
    return this.panelAgentOperationGenerations.has(
      `${terminalSessionId}\u0000${panelId}`,
    );
  }

  getPanelAgentOperationGeneration(
    terminalSessionId: string,
    panelId: string,
  ): { operationId: string; provider: TerminalAgentKind } | null {
    return (
      this.panelAgentOperationGenerations.get(
        `${terminalSessionId}\u0000${panelId}`,
      ) ?? null
    );
  }

  restorePanelAgentOperationGeneration(
    terminalSessionId: string,
    panelId: string,
    operationId: string,
    provider: TerminalAgentKind,
  ): boolean {
    const key = `${terminalSessionId}\u0000${panelId}`;
    const active = this.panelAgentOperationGenerations.get(key);
    if (active) {
      return active.operationId === operationId && active.provider === provider;
    }
    this.panelAgentOperationGenerations.set(key, { operationId, provider });
    return true;
  }

  clearPanelAgentOperationGeneration(
    terminalSessionId: string,
    panelId: string,
  ): void {
    const key = `${terminalSessionId}\u0000${panelId}`;
    this.panelAgentPreparations.delete(key);
    this.panelAgentOperationGenerations.delete(key);
  }

  hasSessionAgentPreparation(terminalSessionId: string): boolean {
    const prefix = `${terminalSessionId}\u0000`;
    return Array.from(this.panelAgentPreparations.keys()).some((key) =>
      key.startsWith(prefix),
    );
  }

  protected clearPanelAgentOperationState(
    terminalSessionId: string,
  ): void {
    const prefix = `${terminalSessionId}\u0000`;
    for (const key of this.panelAgentPreparations.keys()) {
      if (key.startsWith(prefix)) {
        this.panelAgentPreparations.delete(key);
      }
    }
    for (const key of this.panelAgentOperationGenerations.keys()) {
      if (key.startsWith(prefix)) {
        this.panelAgentOperationGenerations.delete(key);
      }
    }
  }

  protected notifyPanelMutation(
    panel: TerminalPanelRecord,
    context?: { operationId?: string | null },
  ): void {
    for (const listener of this.panelMutationListeners.get(panel.id) ?? []) {
      listener(panel, context);
    }
  }

  getPanelWorkspace(
    terminalSessionId: string,
  ): TerminalPanelWorkspaceRecord | undefined {
    return this.panelWorkspaces.get(terminalSessionId);
  }
}

function isTerminalAgentKind(value: string): value is TerminalAgentKind {
  return (
    value === "codex" ||
    value === "claude" ||
    value === "trae" ||
    value === "traecli" ||
    value === "pi" || value === "traex" || value === "agy"
  );
}
