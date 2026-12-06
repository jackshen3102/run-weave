import { v4 as uuidv4 } from "uuid";
import { TRAJECTORY_ID_PREFIX } from "@runweave/shared/trajectory";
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
    session.trajectoryId = trajectoryId;
    await this.sessionStore
      .updateSessionTrajectory?.(
        terminalSessionId,
        trajectoryId,
        session.parentTrajectorySpanId,
      )
      .catch(() => undefined);
    return trajectoryId;
  }
}
