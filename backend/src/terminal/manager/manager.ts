import { v4 as uuidv4 } from "uuid";
import { TRAJECTORY_ID_PREFIX } from "@runweave/shared/trajectory";
import { rotateTerminalBrowserGroupTrajectory } from "../../trajectory/browser-attribution";
import { applyProjectOrder, applySessionOrder } from "./ordering";
import {
  createRuntimeRecord,
  toPersistedProject,
  toPersistedSession,
  type CreateTerminalSessionOptions,
  type TerminalProjectRecord,
  type TerminalProjectContextRecord,
  type TerminalSessionRecord,
} from "./records";
import { getInitialTerminalActiveCommand } from "../runtime/session-launch";
import { createUniqueTerminalSessionId } from "../runtime/session-id";
import { TerminalManagerPanelOperations } from "./panel-operations";
import { recordThreadTrajectoryMapping } from "./trajectory-binding";
import type { TerminalBrowserBindingOwner } from "../store/store";

export type {
  CreateTerminalSessionOptions,
  TerminalPanelRecord,
  TerminalPanelWorkspaceRecord,
  TerminalProjectRecord,
  TerminalProjectContextRecord,
  TerminalSessionRecord,
} from "./records";
export type {
  TerminalPanelMutationListener,
  TerminalSessionManagerObserver,
} from "./base";

export class TerminalSessionManager extends TerminalManagerPanelOperations {
  private pendingSessionMove: Promise<void> = Promise.resolve();

  async updateSessionBrowserBinding(terminalSessionId: string, owner: TerminalBrowserBindingOwner): Promise<void> {
    const session = this.sessions.get(terminalSessionId);
    if (!session) throw new Error("Terminal session not found");
    const browserBinding = structuredClone(owner);
    await this.sessionStore.updateSessionBrowserBinding(terminalSessionId, browserBinding);
    session.browserBinding = browserBinding;
  }

  moveSession(terminalSessionId: string, projectId: string): Promise<{
    session: TerminalSessionRecord; previousProjectId: string;
  } | undefined> {
    // Serialize moves so concurrent clients append against the latest target order.
    const operation = this.pendingSessionMove.then(async () => {
      const session = this.sessions.get(terminalSessionId);
      if (!session) return undefined;
      if (!this.projects.has(projectId)) throw new Error("Target project not found");
      const previousProjectId = session.projectId;
      if (previousProjectId === projectId) return { session, previousProjectId };
      const orderedIds = this.listSessions()
        .filter((record) => record.projectId === projectId)
        .map((record) => record.id);
      orderedIds.push(terminalSessionId);
      await this.sessionStore.moveSession(terminalSessionId, projectId, orderedIds);
      // Publish only after persistence. Runtime identity, cwd, history and panels stay intact.
      session.projectId = projectId;
      applySessionOrder(this.sessions.values(), projectId, orderedIds);
      return { session, previousProjectId };
    });
    this.pendingSessionMove = operation.then(() => undefined, () => undefined);
    return operation;
  }

  async createProject(
    name: string,
    projectPath?: string | null,
  ): Promise<TerminalProjectRecord> {
    const project: TerminalProjectRecord = {
      id: uuidv4(),
      name: name.trim(),
      path: projectPath?.trim() || null,
      createdAt: new Date(),
      isDefault: this.projects.size === 0,
      pinnedChildProjectIds: [],
    };

    await this.sessionStore.insertProject(toPersistedProject(project));
    this.projects.set(project.id, project);
    if (project.isDefault) {
      await this.sessionStore.setDefaultProject(project.id);
    }
    await this.projectContexts.refresh(project, this.listSessions());
    return project;
  }

  async updateProject(
    projectId: string,
    patch: { name?: string; path?: string | null; mainBranch?: string | null },
  ): Promise<TerminalProjectRecord | undefined> {
    const project = this.projects.get(projectId);
    if (!project) {
      return undefined;
    }

    if (patch.name !== undefined) {
      project.name = patch.name.trim();
    }
    if ("path" in patch) {
      project.path = patch.path?.trim() || null;
    }
    await this.sessionStore.updateProject({
      projectId,
      name: project.name,
      path: project.path,
      ...("mainBranch" in patch ? { mainBranch: patch.mainBranch ?? null } : {}),
    });
    if ("mainBranch" in patch) {
      project.mainBranch = patch.mainBranch ?? null;
    }
    this.projectContexts.clear(projectId);
    await this.projectContexts.refresh(project, this.listSessions());
    return project;
  }

  async setProjectContextPinned(
    parentProjectId: string,
    childProjectId: string,
    pinned: boolean,
  ): Promise<TerminalProjectContextRecord | undefined> {
    const parent = this.projects.get(parentProjectId);
    if (!parent || childProjectId === parentProjectId) {
      return undefined;
    }
    await this.projectContexts.refresh(parent, this.listSessions());
    const context = this.projectContexts.get(childProjectId);
    if (!context || context.parentProjectId !== parentProjectId) {
      return undefined;
    }
    const nextPinnedIds = parent.pinnedChildProjectIds.filter(
      (projectId) => projectId !== childProjectId,
    );
    if (pinned) {
      nextPinnedIds.push(childProjectId);
    }
    parent.pinnedChildProjectIds = nextPinnedIds;
    await this.sessionStore.updateProject({
      projectId: parentProjectId,
      pinnedChildProjectIds: nextPinnedIds,
    });
    const contexts = await this.projectContexts.refresh(
      parent,
      this.listSessions(),
    );
    return contexts.find((candidate) => candidate.projectId === childProjectId);
  }

  async removeProjectContextMetadata(
    parentProjectId: string,
    childProjectId: string,
  ): Promise<void> {
    const parent = this.projects.get(parentProjectId);
    if (!parent) {
      return;
    }
    const nextPinnedIds = parent.pinnedChildProjectIds.filter(
      (projectId) => projectId !== childProjectId,
    );
    if (nextPinnedIds.length !== parent.pinnedChildProjectIds.length) {
      parent.pinnedChildProjectIds = nextPinnedIds;
      await this.sessionStore.updateProject({
        projectId: parentProjectId,
        pinnedChildProjectIds: nextPinnedIds,
      });
    }
    await this.projectContexts.refresh(parent, this.listSessions());
  }

  async deleteProject(projectId: string): Promise<boolean> {
    const project = this.projects.get(projectId);
    if (!project) {
      return false;
    }

    const childSessionIds = this.listSessions()
      .filter(
        (session) => this.resolveParentProjectId(session.projectId) === projectId,
      )
      .map((session) => session.id);
    for (const sessionId of childSessionIds) {
      await this.destroySession(sessionId);
    }

    this.projects.delete(projectId);
    this.projectContexts.clear(projectId);
    await this.sessionStore.deleteProject(projectId);

    if (this.projects.size === 0) {
      await this.createProject("Default Project");
      return true;
    }

    if (project.isDefault) {
      const nextDefault = this.listProjects()[0];
      if (nextDefault) {
        for (const candidate of this.projects.values()) {
          candidate.isDefault = candidate.id === nextDefault.id;
        }
        await this.sessionStore.setDefaultProject(nextDefault.id);
      }
    }

    return true;
  }

  async reorderProjects(orderedIds: string[]): Promise<void> {
    applyProjectOrder(this.projects.values(), orderedIds);
    await this.sessionStore.reorderProjects(orderedIds);
  }

  async reorderSessions(
    projectId: string,
    orderedIds: string[],
  ): Promise<void> {
    applySessionOrder(this.sessions.values(), projectId, orderedIds);
    await this.sessionStore.reorderSessions(projectId, orderedIds);
  }

  private getDefaultProjectId(): string {
    const currentDefault = this.listProjects().find(
      (project) => project.isDefault,
    );
    if (currentDefault) {
      return currentDefault.id;
    }

    const fallback = this.listProjects()[0];
    if (fallback) {
      fallback.isDefault = true;
      void this.sessionStore.setDefaultProject(fallback.id);
      return fallback.id;
    }

    throw new Error("[viewer-be] terminal default project not initialized");
  }

  async createSession(
    options: CreateTerminalSessionOptions,
  ): Promise<TerminalSessionRecord> {
    const now = new Date();
    const projectId = options.projectId ?? this.getDefaultProjectId();
    const trajectoryId =
      options.trajectoryId?.trim() || `${TRAJECTORY_ID_PREFIX}${uuidv4()}`;
    const parentTrajectorySpanId =
      options.parentTrajectorySpanId?.trim() || undefined;
    const session = createRuntimeRecord({
      source: options.source,
      id: createUniqueTerminalSessionId((candidate) =>
        this.sessions.has(candidate),
      ),
      projectId,
      trajectoryId,
      trajectoryStartedAt: now,
      ...(parentTrajectorySpanId ? { parentTrajectorySpanId } : {}),
      alias: null,
      command: options.command,
      args: options.args ?? [],
      cwd: options.cwd,
      activeCommand: getInitialTerminalActiveCommand(options.command),
      scrollback: "",
      status: "running",
      createdAt: now,
      lastActivityAt: now,
      runtimeKind: "pty",
      recoverable: false,
      completionRevision: 0,
      acknowledgedCompletionRevision: 0,
      panelSplitEnabled: false,
    });

    await this.sessionStore.insertSession(toPersistedSession(session));
    this.sessions.set(session.id, session);
    await this.observeActiveCommand(session.id, null, session.activeCommand);
    return session;
  }

  async ensureSessionTrajectoryId(
    terminalSessionId: string,
  ): Promise<string | undefined> {
    const session = this.sessions.get(terminalSessionId);
    if (!session) return undefined;
    if (session.trajectoryId?.trim()) {
      return session.trajectoryId.trim();
    }
    const inheritedTrajectoryId =
      session.source?.type === "terminal"
        ? this.sessions
            .get(session.source.terminalSessionId)
            ?.trajectoryId?.trim()
        : undefined;
    const trajectoryId =
      inheritedTrajectoryId || `${TRAJECTORY_ID_PREFIX}${uuidv4()}`;
    const startedAt = session.trajectoryStartedAt ?? session.createdAt;
    session.trajectoryId = trajectoryId;
    session.trajectoryStartedAt = startedAt;
    await this.sessionStore
      .updateSessionTrajectory?.(
        terminalSessionId,
        trajectoryId,
        session.parentTrajectorySpanId,
        {
          trajectoryStartedAt: startedAt.toISOString(),
        },
      )
      .catch(() => undefined);
    return trajectoryId;
  }

  resolveTrajectoryIdForThread(
    terminalSessionId: string,
    threadId?: string | null,
  ): string | undefined {
    const session = this.sessions.get(terminalSessionId);
    if (!session) return undefined;
    const normalizedThreadId = threadId?.trim();
    if (normalizedThreadId) {
      const mapped = session.trajectoryHistoryByThread?.[normalizedThreadId]?.trim();
      if (mapped) return mapped;
    }
    return session.trajectoryId?.trim() || undefined;
  }

  async preserveTrajectoryForNextThread(
    terminalSessionId: string,
  ): Promise<string | undefined> {
    const session = this.sessions.get(terminalSessionId);
    if (!session) return undefined;
    const trajectoryId =
      session.trajectoryId?.trim() ||
      (await this.ensureSessionTrajectoryId(terminalSessionId));
    if (!trajectoryId) return undefined;
    session.inheritTrajectoryOnNextThread = true;
    return trajectoryId;
  }

  async syncSessionThreadTrajectory(
    terminalSessionId: string,
    threadId: string,
    options?: { at?: Date; priorThreadHint?: string | null },
  ): Promise<
    { trajectoryId: string; rotated: boolean; restored: boolean } | undefined
  > {
    const session = this.sessions.get(terminalSessionId);
    const normalizedThreadId = threadId.trim();
    if (!session || !normalizedThreadId) return undefined;

    const now = options?.at ?? new Date();
    const currentTrajId =
      session.trajectoryId?.trim() ||
      (await this.ensureSessionTrajectoryId(terminalSessionId));
    if (!currentTrajId) return undefined;

    if (session.trajectoryThreadId === normalizedThreadId) {
      if (session.trajectoryHistoryByThread?.[normalizedThreadId] !== currentTrajId) {
        const history = recordThreadTrajectoryMapping(
          session,
          normalizedThreadId,
          currentTrajId,
        );
        await this.sessionStore
          .updateSessionTrajectory?.(
            terminalSessionId,
            currentTrajId,
            session.parentTrajectorySpanId,
            {
              trajectoryThreadId: normalizedThreadId,
              trajectoryStartedAt: (
                session.trajectoryStartedAt ?? session.createdAt
              ).toISOString(),
              trajectoryHistoryByThread: history,
            },
          )
          .catch(() => undefined);
      }
      return { trajectoryId: currentTrajId, rotated: false, restored: false };
    }

    if (session.inheritTrajectoryOnNextThread) {
      delete session.inheritTrajectoryOnNextThread;
      session.trajectoryThreadId = normalizedThreadId;
      const history = recordThreadTrajectoryMapping(
        session,
        normalizedThreadId,
        currentTrajId,
      );
      await this.sessionStore
        .updateSessionTrajectory?.(
          terminalSessionId,
          currentTrajId,
          session.parentTrajectorySpanId,
          {
            trajectoryThreadId: normalizedThreadId,
            trajectoryStartedAt: (
              session.trajectoryStartedAt ?? session.createdAt
            ).toISOString(),
            trajectoryHistoryByThread: history,
          },
        )
        .catch(() => undefined);
      return { trajectoryId: currentTrajId, rotated: false, restored: false };
    }

    const mappedHistorical =
      session.trajectoryHistoryByThread?.[normalizedThreadId]?.trim();
    if (mappedHistorical) {
      const changed = mappedHistorical !== currentTrajId;
      if (changed) {
        rotateTerminalBrowserGroupTrajectory(
          this,
          session,
          mappedHistorical,
          now.getTime(),
        );
        session.trajectoryId = mappedHistorical;
      }
      session.trajectoryThreadId = normalizedThreadId;
      const history = recordThreadTrajectoryMapping(
        session,
        normalizedThreadId,
        mappedHistorical,
      );
      await this.sessionStore
        .updateSessionTrajectory?.(
          terminalSessionId,
          mappedHistorical,
          session.parentTrajectorySpanId,
          {
            trajectoryThreadId: normalizedThreadId,
            trajectoryHistoryByThread: history,
          },
        )
        .catch(() => undefined);
      return {
        trajectoryId: mappedHistorical,
        rotated: false,
        restored: changed,
      };
    }

    const existingHistoryCount = Object.keys(
      session.trajectoryHistoryByThread ?? {},
    ).length;
    const priorBoundThreadId =
      session.trajectoryThreadId?.trim() ||
      (existingHistoryCount === 0
        ? options?.priorThreadHint?.trim() ||
          session.threadId?.trim() ||
          session.lastThreadId?.trim() ||
          undefined
        : undefined);

    if (!priorBoundThreadId || priorBoundThreadId === normalizedThreadId) {
      session.trajectoryThreadId = normalizedThreadId;
      const startedAt = session.trajectoryStartedAt ?? session.createdAt;
      session.trajectoryStartedAt = startedAt;
      const history = recordThreadTrajectoryMapping(
        session,
        normalizedThreadId,
        currentTrajId,
      );
      await this.sessionStore
        .updateSessionTrajectory?.(
          terminalSessionId,
          currentTrajId,
          session.parentTrajectorySpanId,
          {
            trajectoryThreadId: normalizedThreadId,
            trajectoryStartedAt: startedAt.toISOString(),
            trajectoryHistoryByThread: history,
          },
        )
        .catch(() => undefined);
      return { trajectoryId: currentTrajId, rotated: false, restored: false };
    }

    // Reused terminal switching to a brand-new root thread: preserve prior
    // thread -> trajectory mapping for /resume, then rotate to a clean trajectory.
    if (!session.trajectoryHistoryByThread?.[priorBoundThreadId]) {
      recordThreadTrajectoryMapping(session, priorBoundThreadId, currentTrajId);
    }
    const nextTrajId = `${TRAJECTORY_ID_PREFIX}${uuidv4()}`;
    rotateTerminalBrowserGroupTrajectory(
      this,
      session,
      nextTrajId,
      now.getTime(),
    );
    session.trajectoryId = nextTrajId;
    session.trajectoryThreadId = normalizedThreadId;
    session.trajectoryStartedAt = now;
    delete session.parentTrajectorySpanId;
    const history = recordThreadTrajectoryMapping(
      session,
      normalizedThreadId,
      nextTrajId,
    );
    await this.sessionStore
      .updateSessionTrajectory?.(terminalSessionId, nextTrajId, undefined, {
        trajectoryThreadId: normalizedThreadId,
        trajectoryStartedAt: now.toISOString(),
        trajectoryHistoryByThread: history,
        clearParentTrajectorySpanId: true,
      })
      .catch(() => undefined);
    return { trajectoryId: nextTrajId, rotated: true, restored: false };
  }
}
