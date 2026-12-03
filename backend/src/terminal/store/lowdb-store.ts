import type { FeishuNotificationState } from "../completion/feishu-state";
import type {
  PersistedTerminalProjectRecord,
  PersistedTerminalSessionMetadataRecord,
  PersistedTerminalSessionRecord,
  TerminalSessionStore,
  TerminalBrowserBindingOwner,
  UpdateTerminalProjectParams,
  UpdateTerminalSessionActivityParams,
  UpdateTerminalSessionAliasParams,
  UpdateTerminalSessionCompletionParams,
  UpdateTerminalSessionExitParams,
  UpdateTerminalSessionLastThreadParams,
  UpdateTerminalSessionLaunchParams,
  UpdateTerminalSessionMetadataParams,
  UpdateTerminalSessionPanelSplitEnabledParams,
  UpdateTerminalSessionPreviewParams,
  UpdateTerminalSessionRuntimeMetadataParams,
  UpdateTerminalSessionStatusParams,
  UpdateTerminalSessionTerminalStateParams,
  UpdateTerminalSessionThreadIdParams,
} from "./store";
import { LowDbPanelStore } from "./lowdb-panel-store";
import { toMetadataRecord } from "./lowdb-records";

export class LowDbTerminalSessionStore
  extends LowDbPanelStore
  implements TerminalSessionStore
{
  async updateSessionBrowserBinding(terminalSessionId: string, owner: TerminalBrowserBindingOwner): Promise<void> {
    const browserBinding = structuredClone(owner);
    await this.enqueueWrite(async () => {
      const database = this.getDatabase();
      if (!database.data.sessions.some((session) => session.id === terminalSessionId))
        throw new Error("Terminal session not found");
      const sessions = database.data.sessions.map((session) => session.id === terminalSessionId
        ? { ...session, browserBinding } : session);
      await database.adapter.write({ ...database.data, sessions });
      database.data.sessions = sessions;
    });
  }

  async moveSession(terminalSessionId: string, projectId: string, orderedIds: string[]): Promise<void> {
    await this.enqueueWrite(async () => {
      const database = this.getDatabase();
      if (!database.data.projects.some((project) => project.id === projectId)) {
        throw new Error("Target project not found");
      }
      const session = database.data.sessions.find((record) => record.id === terminalSessionId);
      if (!session) throw new Error("Terminal session not found");
      const order = new Map(orderedIds.map((id, index) => [id, index]));
      const sessions = database.data.sessions.map((record) => {
        if (record.id === terminalSessionId) return { ...record, projectId, order: order.get(record.id) };
        if (record.projectId === projectId && order.has(record.id)) return { ...record, order: order.get(record.id) };
        return record;
      });
      await database.adapter.write({ ...database.data, sessions });
      database.data.sessions = sessions;
    });
  }

  async listSessions(): Promise<PersistedTerminalSessionRecord[]> {
    return this.getSessions();
  }

  async listSessionMetadata(): Promise<
    PersistedTerminalSessionMetadataRecord[]
  > {
    return this.getSessionMetadataRecords();
  }

  async listProjects(): Promise<PersistedTerminalProjectRecord[]> {
    return this.getProjects();
  }

  async getProject(
    projectId: string,
  ): Promise<PersistedTerminalProjectRecord | null> {
    return (
      this.getProjects().find((project) => project.id === projectId) ?? null
    );
  }

  async getSession(
    terminalSessionId: string,
  ): Promise<PersistedTerminalSessionRecord | null> {
    const metadata =
      this.getSessionMetadataRecords().find(
        (session) => session.id === terminalSessionId,
      ) ?? null;
    if (!metadata) {
      return null;
    }

    return {
      ...metadata,
      scrollback: await this.readSessionScrollback(terminalSessionId),
    };
  }

  async insertSession(session: PersistedTerminalSessionRecord): Promise<void> {
    await this.enqueueWrite(async () => {
      const database = this.getDatabase();
      if (session.scrollback) {
        await this.writeScrollbackFile(session.id, session.scrollback);
      }
      database.data.sessions.push(toMetadataRecord(session));
      await database.write();
    });
  }

  async insertProject(project: PersistedTerminalProjectRecord): Promise<void> {
    await this.enqueueWrite(async () => {
      const database = this.getDatabase();
      database.data.projects.push(structuredClone(project));
      await database.write();
    });
  }

  async updateProject(params: UpdateTerminalProjectParams): Promise<void> {
    await this.enqueueWrite(async () => {
      const database = this.getDatabase();
      const project = database.data.projects.find(
        (candidate) => candidate.id === params.projectId,
      );
      if (!project) {
        return;
      }

      if (params.name !== undefined) {
        project.name = params.name;
      }
      if ("path" in params) {
        project.path = params.path ?? null;
      }
      if ("mainBranch" in params) {
        project.mainBranch = params.mainBranch ?? null;
      }
      if (params.pinnedChildProjectIds !== undefined) {
        project.pinnedChildProjectIds = [...params.pinnedChildProjectIds];
      }
      await database.write();
    });
  }

  async deleteProject(projectId: string): Promise<void> {
    await this.enqueueWrite(async () => {
      const database = this.getDatabase();
      const childSessionIds = database.data.sessions
        .filter((session) => session.projectId === projectId)
        .map((session) => session.id);
      database.data.projects = database.data.projects.filter(
        (project) => project.id !== projectId,
      );
      database.data.sessions = database.data.sessions.filter(
        (session) => session.projectId !== projectId,
      );
      database.data.panels = database.data.panels.filter(
        (panel) => !childSessionIds.includes(panel.terminalSessionId),
      );
      database.data.panelWorkspaces = database.data.panelWorkspaces.filter(
        (workspace) => !childSessionIds.includes(workspace.terminalSessionId),
      );
      database.data.recentAgentActivities =
        database.data.recentAgentActivities.filter(
          (activity) => !childSessionIds.includes(activity.terminalSessionId),
        );
      await Promise.all(
        childSessionIds.map((terminalSessionId) =>
          this.deleteScrollbackFile(terminalSessionId),
        ),
      );
      await database.write();
    });
  }

  async setDefaultProject(projectId: string): Promise<void> {
    await this.enqueueWrite(async () => {
      const database = this.getDatabase();
      for (const project of database.data.projects) {
        project.isDefault = project.id === projectId;
      }
      await database.write();
    });
  }

  async updateSessionMetadata(
    params: UpdateTerminalSessionMetadataParams,
  ): Promise<void> {
    await this.enqueueWrite(async () => {
      const database = this.getDatabase();
      const session = database.data.sessions.find(
        (candidate) => candidate.id === params.terminalSessionId,
      );
      if (!session) {
        return;
      }

      session.cwd = params.cwd;
      session.activeCommand = params.activeCommand;
      if (params.lastActivityAt !== undefined) {
        session.lastActivityAt = params.lastActivityAt;
      }
      await database.write();
    });
  }

  async updateSessionActivity(
    params: UpdateTerminalSessionActivityParams,
  ): Promise<void> {
    await this.updateSessionsActivity([params]);
  }

  async updateSessionsActivity(
    updates: UpdateTerminalSessionActivityParams[],
  ): Promise<void> {
    if (updates.length === 0) {
      return;
    }
    await this.enqueueWrite(async () => {
      const database = this.getDatabase();
      let changed = false;
      for (const params of updates) {
        const session = database.data.sessions.find(
          (candidate) => candidate.id === params.terminalSessionId,
        );
        if (!session || session.lastActivityAt === params.lastActivityAt) {
          continue;
        }
        session.lastActivityAt = params.lastActivityAt;
        changed = true;
      }
      if (!changed) {
        return;
      }
      await database.write();
    });
  }

  async updateSessionLaunch(
    params: UpdateTerminalSessionLaunchParams,
  ): Promise<void> {
    await this.enqueueWrite(async () => {
      const database = this.getDatabase();
      const session = database.data.sessions.find(
        (candidate) => candidate.id === params.terminalSessionId,
      );
      if (!session) {
        return;
      }

      session.command = params.command;
      session.args = [...params.args];
      await database.write();
    });
  }

  async updateSessionAlias(
    params: UpdateTerminalSessionAliasParams,
  ): Promise<void> {
    await this.enqueueWrite(async () => {
      const database = this.getDatabase();
      const session = database.data.sessions.find(
        (candidate) => candidate.id === params.terminalSessionId,
      );
      if (!session) {
        return;
      }

      // Publish metadata only after the queued durable write succeeds.
      await database.adapter.write({
        ...database.data,
        sessions: database.data.sessions.map((record) =>
          record === session ? { ...record, alias: params.alias } : record,
        ),
      });
      session.alias = params.alias;
    });
  }

  async clearSessionSource(terminalSessionId: string): Promise<void> {
    await this.enqueueWrite(async () => {
      const database = this.getDatabase();
      const session = database.data.sessions.find((c) => c.id === terminalSessionId);
      if (!session || session.source === undefined) return;
      const sessions = database.data.sessions.map((record) => {
        if (record !== session) return record;
        const nextRecord = { ...record };
        delete nextRecord.source;
        return nextRecord;
      });
      await database.adapter.write({ ...database.data, sessions });
      database.data.sessions = sessions;
    });
  }

  async setSessionPinned(
    terminalSessionId: string,
    pinned: boolean,
  ): Promise<string | null> {
    let pinnedAt: string | null = null;
    await this.enqueueWrite(async () => {
      const database = this.getDatabase();
      const session = database.data.sessions.find(
        (candidate) => candidate.id === terminalSessionId,
      );
      if (!session) throw new Error("Terminal session not found");
      pinnedAt = pinned ? (session.pinnedAt ?? new Date().toISOString()) : null;
      if ((session.pinnedAt ?? null) === pinnedAt) return;
      await database.adapter.write({
        ...database.data,
        sessions: database.data.sessions.map((record) =>
          record === session ? { ...record, pinnedAt } : record,
        ),
      });
      session.pinnedAt = pinnedAt;
    });
    return pinnedAt;
  }

  async setSessionDone(
    terminalSessionId: string,
    doneAt: string | null,
  ): Promise<string | null> {
    let persistedDoneAt: string | null = null;
    await this.enqueueWrite(async () => {
      const database = this.getDatabase();
      const session = database.data.sessions.find(
        (candidate) => candidate.id === terminalSessionId,
      );
      if (!session) throw new Error("Terminal session not found");
      persistedDoneAt = doneAt;
      if ((session.doneAt ?? null) === persistedDoneAt) return;
      await database.adapter.write({
        ...database.data,
        sessions: database.data.sessions.map((record) =>
          record === session ? { ...record, doneAt: persistedDoneAt } : record,
        ),
      });
      session.doneAt = persistedDoneAt;
    });
    return persistedDoneAt;
  }

  async updateSessionThreadId(
    params: UpdateTerminalSessionThreadIdParams,
  ): Promise<void> {
    await this.enqueueWrite(async () => {
      const database = this.getDatabase();
      const session = database.data.sessions.find(
        (candidate) => candidate.id === params.terminalSessionId,
      );
      if (!session) {
        return;
      }

      if (params.pi) session.pi = params.pi;
      if (params.claude) session.claude = params.claude;
      if (params.agy) session.agy = params.agy;
      if (params.threadId) {
        session.threadId = params.threadId;
        session.threadProvider = params.provider ?? undefined;
      } else {
        delete session.threadId;
        delete session.threadProvider;
      }
      await database.write();
    });
  }

  async updateSessionPreview(
    params: UpdateTerminalSessionPreviewParams,
  ): Promise<void> {
    await this.enqueueWrite(async () => {
      const database = this.getDatabase();
      const session = database.data.sessions.find(
        (candidate) => candidate.id === params.terminalSessionId,
      );
      if (!session) {
        return;
      }

      if (params.preview) {
        session.preview = params.preview;
      } else {
        delete session.preview;
      }
      await database.write();
    });
  }

  async updateSessionLastThread(
    params: UpdateTerminalSessionLastThreadParams,
  ): Promise<void> {
    await this.enqueueWrite(async () => {
      const database = this.getDatabase();
      const session = database.data.sessions.find(
        (candidate) => candidate.id === params.terminalSessionId,
      );
      if (!session) {
        return;
      }
      session.lastThreadId = params.threadId;
      session.lastThreadProvider = params.provider;
      session.lastThreadStatus = params.status;
      session.lastThreadUpdatedAt = params.updatedAt;
      await database.write();
    });
  }

  async clearSessionConversation(terminalSessionId: string): Promise<void> {
    await this.enqueueWrite(async () => {
      const database = this.getDatabase();
      const session = database.data.sessions.find(
        (candidate) => candidate.id === terminalSessionId,
      );
      if (!session) {
        return;
      }
      delete session.threadId;
      delete session.threadProvider;
      delete session.preview;
      delete session.lastThreadId;
      delete session.lastThreadProvider;
      delete session.lastThreadStatus;
      delete session.lastThreadUpdatedAt;
      delete session.latestReply;
      await database.write();
    });
  }

  async updateSessionRuntimeMetadata(
    params: UpdateTerminalSessionRuntimeMetadataParams,
  ): Promise<void> {
    await this.enqueueWrite(async () => {
      const database = this.getDatabase();
      const session = database.data.sessions.find(
        (candidate) => candidate.id === params.terminalSessionId,
      );
      if (!session) {
        return;
      }

      session.ptyHost = params.ptyHost;
      session.runtimeKind = params.runtimeKind;
      session.tmuxSessionName = params.tmuxSessionName;
      session.tmuxSocketPath = params.tmuxSocketPath;
      session.tmuxUnavailableReason = params.tmuxUnavailableReason;
      session.recoverable = params.recoverable;
      await database.write();
    });
  }

  async updateSessionTerminalState(
    params: UpdateTerminalSessionTerminalStateParams,
  ): Promise<void> {
    await this.enqueueWrite(async () => {
      const database = this.getDatabase();
      const session = database.data.sessions.find(
        (candidate) => candidate.id === params.terminalSessionId,
      );
      if (!session) {
        return;
      }

      session.terminalState = params.terminalState;
      await database.write();
    });
  }

  async updateFeishuNotificationState(id: string, state: FeishuNotificationState): Promise<void> {
    const snapshot = structuredClone(state);
    await this.enqueueWrite(async () => {
      const database = this.getDatabase();
      const session = database.data.sessions.find((value) => value.id === id);
      if (!session) return;
      session.feishuNotificationState = snapshot;
      await database.write();
    });
  }

  async updateSessionCompletion(
    params: UpdateTerminalSessionCompletionParams,
  ): Promise<void> {
    await this.enqueueWrite(async () => {
      const database = this.getDatabase();
      const session = database.data.sessions.find(
        (candidate) => candidate.id === params.terminalSessionId,
      );
      if (!session) {
        return;
      }

      session.completionRevision = params.completionRevision;
      session.acknowledgedCompletionRevision =
        params.acknowledgedCompletionRevision;
      await database.write();
    });
  }

  async updateSessionPanelSplitEnabled(
    params: UpdateTerminalSessionPanelSplitEnabledParams,
  ): Promise<void> {
    await this.enqueueWrite(async () => {
      const database = this.getDatabase();
      const session = database.data.sessions.find(
        (candidate) => candidate.id === params.terminalSessionId,
      );
      if (!session) {
        return;
      }

      session.panelSplitEnabled = params.panelSplitEnabled;
      await database.write();
    });
  }

  async updateSessionStatus(
    params: UpdateTerminalSessionStatusParams,
  ): Promise<void> {
    await this.enqueueWrite(async () => {
      const database = this.getDatabase();
      const session = database.data.sessions.find(
        (candidate) => candidate.id === params.terminalSessionId,
      );
      if (!session) {
        return;
      }

      session.status = params.status;
      session.exitCode = params.exitCode;
      if (params.lastActivityAt !== undefined) {
        session.lastActivityAt = params.lastActivityAt;
      }
      await database.write();
    });
  }

  async updateSessionExit(
    params: UpdateTerminalSessionExitParams,
  ): Promise<void> {
    await this.updateSessionStatus(params);
  }

  async reorderProjects(orderedIds: string[]): Promise<void> {
    await this.enqueueWrite(async () => {
      const database = this.getDatabase();
      for (const project of database.data.projects) {
        const index = orderedIds.indexOf(project.id);
        project.order = index >= 0 ? index : project.order;
      }
      await database.write();
    });
  }

  async reorderSessions(
    projectId: string,
    orderedIds: string[],
  ): Promise<void> {
    await this.enqueueWrite(async () => {
      const database = this.getDatabase();
      for (const session of database.data.sessions) {
        if (session.projectId !== projectId) {
          continue;
        }
        const index = orderedIds.indexOf(session.id);
        session.order = index >= 0 ? index : session.order;
      }
      await database.write();
    });
  }

  async deleteSession(terminalSessionId: string): Promise<void> {
    await this.enqueueWrite(async () => {
      const database = this.getDatabase();
      database.data.sessions = database.data.sessions.filter(
        (session) => session.id !== terminalSessionId,
      );
      database.data.panels = database.data.panels.filter(
        (panel) => panel.terminalSessionId !== terminalSessionId,
      );
      database.data.panelWorkspaces = database.data.panelWorkspaces.filter(
        (workspace) => workspace.terminalSessionId !== terminalSessionId,
      );
      database.data.recentAgentActivities =
        database.data.recentAgentActivities.filter(
          (activity) => activity.terminalSessionId !== terminalSessionId,
        );
      await database.write();
    });
    await this.enqueueScrollbackWrite(async () => {
      await this.deleteScrollbackFile(terminalSessionId);
    });
  }
}
