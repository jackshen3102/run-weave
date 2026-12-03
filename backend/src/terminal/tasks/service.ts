import { createHash } from "node:crypto";
import type { AppServerThreadDetailTurn } from "@runweave/shared/app-server-events";
import type { TerminalSessionSource } from "@runweave/shared/terminal/session";
import type {
  ControlTerminalTaskRequest, CreateTerminalTaskRequest, InterruptTerminalTaskRequest,
  ListTerminalTasksQuery, ReviewTerminalTaskRequest, SendTerminalTaskRequest,
  StartTerminalTaskRequest, TaskDispatchSourceDelivery, TerminalTask,
  TerminalTaskDispatch, TerminalTaskObservation, TerminalTaskProvider,
} from "@runweave/shared/terminal/task";
import { AgentProfileResolutionError, type AgentProfilesService } from "../../agent-profiles/service";
import { AppServerHistoryGateway } from "../../work-history/app-server-history-gateway";
import { prepareTerminalAgent } from "../application/agent-preparation";
import { resolveConversationTarget } from "../application/conversation";
import { createTerminalSession, type TerminalSessionCreationOptions } from "../application/create-session";
import { deleteTerminalSession } from "../application/delete-session";
import { sendInputToSession } from "../application/input-dispatcher";
import { buildPaneTarget } from "../application/panel-common";
import type { TerminalSessionManager } from "../manager/manager";
import { beginSupervisorDelivery, observeTerminalInput, TerminalInputBusyError } from "../runtime/input-admission";
import { resolveTmuxTarget } from "../runtime/launcher";
import type { PtyRuntime } from "../runtime/pty-service";
import type { BoundSourceReply } from "../source-reply";
import { conflict, type TaskSourceDeliveryHook, TerminalTaskError } from "./contracts";
import { buildTaskDispatchMarker, writeTaskDispatchBrief } from "./receipt";
import { TerminalTaskStore } from "./store";
import {
  assertSubtaskConcurrencyQuota, bindParentReplyForTask, buildPtyLaunchEnvOverrides,
  hasActiveDeliverToSourceChildren, isDeliverToSourceChild, markTaskDispatchesManualOnly,
  matchesExistingTaskCreation, prepareRoundSourceDelivery,
  resolveControlledSubtaskLaunchSpec, validateCreateSubtaskRequest,
} from "./subtask-policy";
import { readNativeTaskTurns, reconcileTaskDispatchesWithTurns } from "./turn-observation";

export { TerminalTaskError } from "./contracts";

function digest(value: unknown): string { return createHash("sha256").update(JSON.stringify(value)).digest("hex"); }

export class TerminalTaskService {
  private readonly pending = new Map<string, Promise<unknown>>();
  private readonly sourceCreateLocks = new Map<string, Promise<unknown>>();
  private readonly observers = new Map<string, () => void>();
  private readonly ptyTargets = new Map<string, PtyRuntime>();
  private sourceDelivery?: TaskSourceDeliveryHook;
  private closing = false;

  constructor(
    readonly store: TerminalTaskStore,
    private readonly manager: TerminalSessionManager,
    private readonly options: TerminalSessionCreationOptions,
    private readonly history = new AppServerHistoryGateway(),
    private readonly agentProfiles?: AgentProfilesService,
  ) {}

  attachSourceDelivery(sourceDelivery: TaskSourceDeliveryHook): void {
    this.sourceDelivery = sourceDelivery;
  }

  async initialize(): Promise<void> {
    await this.store.initialize();
    for (const task of this.store.tasks.values()) this.watchInput(task);
  }

  private isSessionAlive(id: string | null | undefined): boolean {
    return Boolean(id && this.manager.getSession(id));
  }

  private projectTask(task: TerminalTask): TerminalTask {
    const cloned = structuredClone(task);
    cloned.terminalSessionAlive = this.isSessionAlive(task.terminalSessionId);
    const recycleAt = this.sourceDelivery?.getProjectedIdleRecycleAt(task.taskId);
    if (recycleAt !== undefined) cloned.idleRecycleAt = recycleAt;
    return cloned;
  }

  list(query?: ListTerminalTasksQuery): TerminalTask[] {
    this.sourceDelivery?.reconcileAllBoundRepliesSync();
    return [...this.store.tasks.values()]
      .filter((t) => (!query?.sourceTerminalSessionId || t.sourceTerminalSessionId === query.sourceTerminalSessionId) &&
        (query?.deliverToSource === undefined || Boolean(t.deliverToSource) === query.deliverToSource))
      .map((t) => this.projectTask(t));
  }

  isDeliverToSourceChildTerminal(terminalSessionId: string): boolean {
    return isDeliverToSourceChild(this.store, terminalSessionId);
  }

  hasActiveDeliverToSourceChildTasks(sourceTerminalSessionId: string): boolean {
    return hasActiveDeliverToSourceChildren(this.store, this.manager, this.options.terminalStateService, sourceTerminalSessionId);
  }

  hasHumanControlHandoff(terminalId: string): boolean {
    return [...this.store.tasks.values()].some((task) => task.terminalSessionId === terminalId &&
      task.control === "human" && task.controlReason !== "terminal_input");
  }

  unwatchTaskSession(taskId: string): void {
    this.observers.get(taskId)?.();
    this.observers.delete(taskId);
    this.ptyTargets.delete(taskId);
  }

  mutateTask<T>(id: string, mutator: (task: TerminalTask) => Promise<{ changed: boolean; result: T }> | { changed: boolean; result: T }): Promise<T | undefined> {
    if (this.closing) return Promise.resolve(undefined);
    return this.exclusive(id, async () => {
      const task = this.store.tasks.get(id);
      if (!task) return undefined;
      const outcome = await mutator(task);
      if (outcome.changed) await this.touch(task);
      return outcome.result;
    });
  }

  private get(id: string): TerminalTask {
    const task = this.store.tasks.get(id);
    if (!task) throw new TerminalTaskError(404, "task_not_found", "Terminal task not found");
    return task;
  }

  private touch(task: TerminalTask): Promise<void> {
    task.revision += 1;
    task.updatedAt = new Date().toISOString();
    return this.store.save();
  }

  private exclusive<T>(id: string, action: () => Promise<T>): Promise<T> {
    if (this.closing) return Promise.reject(new TerminalTaskError(503, "service_closed", "Terminal task service is closing"));
    const work = (this.pending.get(id) ?? Promise.resolve()).catch(() => undefined).then(action);
    this.pending.set(id, work);
    void work.finally(() => { if (this.pending.get(id) === work) this.pending.delete(id); }).catch(() => undefined);
    return work;
  }

  private exclusiveSourceCreate<T>(sourceTerminalSessionId: string, work: () => Promise<T>): Promise<T> {
    if (this.closing) return Promise.reject(new TerminalTaskError(503, "service_closed", "Terminal task service is closing"));
    const run = (this.sourceCreateLocks.get(sourceTerminalSessionId) ?? Promise.resolve()).catch(() => undefined).then(work);
    this.sourceCreateLocks.set(sourceTerminalSessionId, run);
    void run.finally(() => { if (this.sourceCreateLocks.get(sourceTerminalSessionId) === run) this.sourceCreateLocks.delete(sourceTerminalSessionId); }).catch(() => undefined);
    return run;
  }

  private watchInput(task: TerminalTask): void {
    const session = task.terminalSessionId ? this.manager.getSession(task.terminalSessionId) : null;
    if (!session || this.observers.has(task.taskId)) return;
    this.observers.set(task.taskId, observeTerminalInput(session, () => {
      if (task.control === "human") return;
      task.control = "human";
      task.controlReason = "terminal_input";
      if (task.deliverToSource === true) {
        task.idleRecycleAt = null;
        markTaskDispatchesManualOnly(task, "child_human_control");
        this.sourceDelivery?.onChildHumanControl(task.taskId);
      }
      try { void this.touch(task).catch(() => undefined); } catch { /* Human input stays available if storage failed. */ }
    }));
  }

  private checkRevision(task: TerminalTask, revision: number): void {
    this.store.assertWritable();
    if (task.revision !== revision) conflict("revision_conflict", "Task changed; observe again before writing");
  }

  private target(task: TerminalTask) {
    const session = task.terminalSessionId ? this.manager.getSession(task.terminalSessionId) : null;
    const owner = this.ptyTargets.get(task.taskId);
    if (owner && session?.runtimeKind === "pty" && session.status === "running" &&
        this.options.runtimeRegistry?.getSessionRuntime(session.id) === owner)
      return { session, panel: null, pane: undefined };
    const panel = task.panelId ? this.manager.getPanel(task.panelId) : null;
    if (!session || session.status !== "running" || session.runtimeKind !== "tmux" ||
        !panel || panel.terminalSessionId !== session.id || panel.status !== "running" || !this.options.tmuxService)
      conflict("terminal_unavailable", "Original terminal or panel is unavailable; no replacement was created");
    return { session, panel, pane: buildPaneTarget(session, this.options.tmuxService, panel) };
  }

  private taskProvider(task: TerminalTask): TerminalTaskProvider { return task.provider === "agy" ? "agy" : "codex"; }

  private assertIdentity(task: TerminalTask): void {
    const { session, panel } = this.target(task);
    const expectedProvider = this.taskProvider(task);
    const identity = resolveConversationTarget(this.manager, session.id, panel?.id).target;
    if (task.threadId && (identity?.threadId !== task.threadId || identity.provider !== expectedProvider ||
        (!panel && (identity.panelId !== null || session.terminalState?.agent !== expectedProvider))))
      conflict("target_changed", `Original ${expectedProvider} thread changed; automatic input disabled`);
    if (panel && task.launchOperationId && !this.manager.matchesPanelAgentOperationGeneration(session.id, panel.id, task.launchOperationId, expectedProvider))
      conflict("target_changed", "Agent launch generation changed");
  }

  private assertControl(task: TerminalTask): void {
    if (task.control !== "supervisor") conflict("human_control", "User has control; observe and explicitly return control before sending");
    this.assertIdentity(task);
  }

  private bootstrap(task: TerminalTask): string { return `RW_TASK_READY_${digest(task.taskId).slice(0, 20)}`; }
  private bootstrapPrompt(task: TerminalTask): string { return `初始化任务终端。只回复 ${this.bootstrap(task)}，不要执行其他工作。`; }

  private async resolveTaskSelection(input: {
    profileId?: string | null; provider?: TerminalTaskProvider | null; model?: string | null; reasoningEffort?: string | null;
  }) {
    if (input.provider !== undefined && input.provider !== null && input.provider !== "codex" && input.provider !== "agy") {
      throw new TerminalTaskError(400, "invalid_provider", `Unsupported task provider: ${String(input.provider)}`);
    }
    if (!this.agentProfiles) {
      if (input.profileId) throw new TerminalTaskError(400, "profile_not_found", `未找到指定的 Agent 预设：${input.profileId}`);
      return { provider: (input.provider ?? "codex") as TerminalTaskProvider, profileId: null, model: input.model?.trim() || null, reasoningEffort: input.reasoningEffort?.trim() || null };
    }
    try { return await this.agentProfiles.resolveExecutionSelection(input); }
    catch (error) {
      if (error instanceof AgentProfileResolutionError) throw new TerminalTaskError(error.status, error.code, error.message);
      throw error;
    }
  }

  private async syncSubtaskDepthEnv(sessionId: string, deliverToSource: boolean): Promise<void> {
    const session = this.options.tmuxService ? this.manager.getSession(sessionId) : null;
    if (!session || session.runtimeKind !== "tmux" || !this.options.tmuxService) return;
    await this.options.tmuxService.syncSessionEnvironment(resolveTmuxTarget(session, this.options.tmuxService),
      { RUNWEAVE_SUBTASK_DEPTH: deliverToSource ? "1" : undefined }).catch(() => undefined);
  }

  create(request: CreateTerminalTaskRequest, ptyLaunch?: { command: string; args: string[]; env?: NodeJS.ProcessEnv }, sessionSource?: TerminalSessionSource): Promise<TerminalTask> {
    const deliverToSource = request.deliverToSource === true;
    const sourceTerminalSessionId = request.sourceTerminalSessionId?.trim() || undefined;
    const normalized = sourceTerminalSessionId === request.sourceTerminalSessionId ? request : { ...request, sourceTerminalSessionId };
    const runCreate = () => this.exclusive(request.taskId, async () => {
      this.store.assertWritable();
      validateCreateSubtaskRequest(normalized);
      if (sourceTerminalSessionId && this.isDeliverToSourceChildTerminal(sourceTerminalSessionId)) {
        throw new TerminalTaskError(403, "subtask_nested_forbidden", "同工作区自动回传子终端禁止再次创建二级子任务；请将结果回传父终端统一编排");
      }
      const selection = await this.resolveTaskSelection({ profileId: request.profileId, provider: request.provider, model: request.model, reasoningEffort: request.reasoningEffort });
      const existing = this.store.tasks.get(request.taskId);
      if (existing) {
        if (!matchesExistingTaskCreation(existing, normalized, selection)) conflict("task_conflict", "Task key already exists with different creation arguments");
        return this.projectTask(existing);
      }
      let boundReply: BoundSourceReply | undefined;
      if (deliverToSource && sourceTerminalSessionId) {
        assertSubtaskConcurrencyQuota(this.store, this.manager, sourceTerminalSessionId);
        boundReply = bindParentReplyForTask({
          manager: this.manager, options: this.options, sourceTerminalSessionId,
          replyTo: request.replyTo, hasHumanControl: () => this.hasHumanControlHandoff(sourceTerminalSessionId),
        });
      }
      const now = new Date().toISOString();
      const task: TerminalTask = {
        taskId: request.taskId, projectId: request.projectId, cwd: request.cwd, goal: request.goal,
        ...(sourceTerminalSessionId ? { sourceTerminalSessionId } : {}),
        ...(deliverToSource ? { deliverToSource: true, sourceReplyTarget: boundReply?.target ?? null, idleRecycleAt: null } : {}),
        terminalSessionId: null, panelId: null, provider: selection.provider, profileId: selection.profileId,
        model: selection.model, reasoningEffort: selection.reasoningEffort, threadId: null, launchOperationId: null,
        phase: "creating", control: "supervisor", controlReason: "created", revision: 0, createdAt: now, updatedAt: now,
        dispatches: [], reviews: [],
      };
      this.store.tasks.set(task.taskId, task);
      await this.touch(task);
      try {
        const launch = ptyLaunch ? {
          runtimePreference: "pty" as const, command: ptyLaunch.command,
          args: selection.provider === "agy" ? [...ptyLaunch.args, "-i", this.bootstrapPrompt(task)]
            : ["-c", "check_for_update_on_startup=false", ...ptyLaunch.args, this.bootstrapPrompt(task)],
        } : { runtimePreference: "tmux" as const };
        const source: TerminalSessionSource | undefined = sessionSource ?? (sourceTerminalSessionId
          ? { type: "terminal", terminalSessionId: sourceTerminalSessionId, relation: "task" } : undefined);
        const session = await createTerminalSession(this.manager, { projectId: task.projectId, cwd: task.cwd, ...launch }, {
          ...this.options, launchEnv: buildPtyLaunchEnvOverrides(ptyLaunch, selection.provider, deliverToSource),
          strictDefaultPanel: true, onSessionCreated: async (id) => { task.terminalSessionId = id; await this.touch(task); },
        }, source);
        await this.syncSubtaskDepthEnv(session.id, deliverToSource);
        if (ptyLaunch) {
          const runtime = this.options.runtimeRegistry?.getSessionRuntime(session.id);
          if (runtime) { this.ptyTargets.set(task.taskId, runtime); runtime.onExit(() => this.ptyTargets.delete(task.taskId)); }
        }
        task.panelId = this.manager.getPanelWorkspace(session.id)?.activePanelId ?? null;
        this.target(task);
        task.phase = ptyLaunch ? "starting" : "created";
        this.watchInput(task);
      } catch (error) { task.phase = "unavailable"; task.error = String(error); }
      if (deliverToSource && task.phase === "unavailable") {
        const msg = task.error || "无法创建可用的子任务终端";
        this.unwatchTaskSession(task.taskId);
        if (task.terminalSessionId) await deleteTerminalSession(task.terminalSessionId, { ...this.options, terminalSessionManager: this.manager }).catch(() => undefined);
        this.store.tasks.delete(task.taskId);
        await this.store.save();
        throw new TerminalTaskError(503, "terminal_unavailable", msg);
      }
      if (deliverToSource && request.initialDispatch && boundReply) {
        const parentStatus = boundReply.status();
        const sourceDelivery: TaskDispatchSourceDelivery = parentStatus === "ready" || parentStatus === "busy"
          ? { state: "not_ready" }
          : { state: "manual_only", manualReason: parentStatus === "human" ? "parent_had_input" : "parent_target_changed" };
        const verifyCommands = request.initialDispatch.verifyCommands?.map((c) => c.trim()).filter(Boolean);
        task.dispatches.push({
          dispatchId: request.initialDispatch.dispatchId, text: request.initialDispatch.text,
          ...(verifyCommands?.length ? { verifyCommands } : {}), wireText: "", delivery: "when_idle",
          status: "queued", createdAt: now, sentAt: null, turnId: null, turnStatus: null, sourceDelivery,
        });
        if (sourceDelivery.state === "not_ready") this.sourceDelivery?.registerDispatchBinding(task.taskId, request.initialDispatch.dispatchId, boundReply);
      }
      await this.touch(task);
      if (deliverToSource) this.sourceDelivery?.notifyTaskUpdated(task.taskId);
      return this.projectTask(task);
    });
    return deliverToSource && sourceTerminalSessionId ? this.exclusiveSourceCreate(sourceTerminalSessionId, runCreate) : runCreate();
  }

  start(id: string, request: StartTerminalTaskRequest, internal?: { command: string; args: string[] }): Promise<TerminalTask> {
    return this.exclusive(id, async () => {
      const task = this.get(id);
      if (task.phase !== "created") return this.projectTask(task);
      this.checkRevision(task, request.expectedRevision);
      this.assertControl(task);
      const { session, panel } = this.target(task);
      if (!panel || panel.terminalState?.state !== "shell_idle") conflict("agent_not_idle", "Task terminal is no longer an idle shell");
      const provider = this.taskProvider(task);
      if (task.profileId || task.model || task.reasoningEffort) {
        await this.resolveTaskSelection({ profileId: task.profileId ?? undefined, provider, model: task.model ?? undefined, reasoningEffort: task.reasoningEffort ?? undefined });
      }
      const launchSpec = internal ?? (!request.commandLine?.trim() ? await resolveControlledSubtaskLaunchSpec(task, provider) : undefined);
      await this.syncSubtaskDepthEnv(session.id, task.deliverToSource === true);
      const release = beginSupervisorDelivery(session);
      try {
        task.phase = "starting"; await this.touch(task);
        const prepared = await prepareTerminalAgent(this.manager, session, this.options, {
          agent: provider, panelId: panel.id, cwd: task.cwd, ...(launchSpec ?? {}), prompt: this.bootstrapPrompt(task),
          ...(request.commandLine ? { commandLine: request.commandLine } : {}),
        }, { supervisorInput: true, stageResumeCommand: process.platform !== "win32", validateSupervisorTarget: () => this.assertControl(task) });
        task.launchOperationId = prepared.operationId;
        await this.touch(task);
      } catch (error) {
        task.error = String(error); await this.touch(task);
      } finally { await release(); }
      return this.projectTask(task);
    });
  }

  sendQueuedInitialDispatch(id: string, dispatchId: string): Promise<{ status: "written" | "dispatch_failed" | "skipped"; task?: TerminalTask; error?: string }> {
    return this.exclusive(id, async () => {
      const task = this.store.tasks.get(id);
      const dispatch = task?.dispatches.find((item) => item.dispatchId === dispatchId);
      if (!task || task.control !== "supervisor" || task.phase !== "ready" || !dispatch || dispatch.status !== "queued") {
        return { status: "skipped" };
      }
      let resolvedTarget;
      try { this.assertControl(task); resolvedTarget = this.target(task); }
      catch (error) { return { status: "skipped", error: error instanceof Error ? error.message : String(error) }; }
      const { session, panel, pane } = resolvedTarget;
      if ((panel ?? session).terminalState?.state !== "agent_idle") return { status: "skipped" };
      const release = beginSupervisorDelivery(session);
      try {
        this.assertControl(task);
        const { briefPath, wireText } = await writeTaskDispatchBrief({
          baseDirectory: this.store.directory, task, dispatchId: dispatch.dispatchId, text: dispatch.text, verifyCommands: dispatch.verifyCommands,
        });
        dispatch.briefPath = briefPath; dispatch.wireText = wireText;
        dispatch.status = "delivery_unknown"; dispatch.sentAt = new Date().toISOString();
        await this.touch(task);
        this.assertControl(task);
        try {
          await sendInputToSession(this.manager, { ...this.options, supervisorInput: true, validateSupervisorTarget: () => {
            this.assertControl(task);
            const current = this.target(task);
            if ((current.panel ?? current.session).terminalState?.state !== "agent_idle") conflict("agent_busy", "Agent changed before input");
          } }, session, wireText, "prompt_paste", dispatch.dispatchId, pane);
          dispatch.status = "written"; await this.touch(task);
          return { status: "written", task: this.projectTask(task) };
        } catch (caught) {
          const err = String(caught); dispatch.error = err; await this.touch(task);
          return { status: "dispatch_failed", task: this.projectTask(task), error: err };
        }
      } finally { await release(); }
    });
  }

  observe(id: string, afterTurnId?: string): Promise<TerminalTaskObservation> {
    return this.exclusive(id, () => this.observeNow(this.get(id), afterTurnId));
  }

  private async observeNow(task: TerminalTask, afterTurnId?: string): Promise<TerminalTaskObservation> {
    let changed = Boolean(this.sourceDelivery?.reconcileTaskBoundRepliesSync(task, { persist: false }));
    let turns: AppServerThreadDetailTurn[] = [];
    let availability: TerminalTaskObservation["availability"] = "starting";
    let error: string | undefined;
    let partial = false;
    let terminalState = null;
    try {
      const { session, panel } = this.target(task);
      terminalState = (panel ?? session).terminalState ?? null;
      this.assertIdentity(task);
      const expectedProvider = this.taskProvider(task);
      const identity = resolveConversationTarget(this.manager, session.id, panel?.id).target;
      if (identity?.provider === expectedProvider && (panel ? task.launchOperationId : identity.panelId === null)) {
        const nativeRead = await readNativeTaskTurns({
          history: this.history, manager: this.manager, task, expectedProvider,
          sessionId: session.id, panelId: panel?.id, threadId: identity.threadId,
          assertIdentity: () => this.assertIdentity(task),
        });
        turns = nativeRead.turns; partial = nativeRead.partial;
        const bootstrap = turns.find((turn) => turn.messages.some((m) => m.role === "user" && m.text.includes(this.bootstrap(task))));
        const bootstrapReady = bootstrap?.status === "completed" &&
          (expectedProvider === "codex" || bootstrap.messages.some((m) => m.role === "assistant" && m.phase === "final" && m.text.trim()));
        if (task.phase === "starting" && bootstrapReady && (panel ? panel.terminalState : session.terminalState)?.state === "agent_idle") {
          task.threadId = identity.threadId; task.phase = "ready"; delete task.error; changed = true;
        }
        availability = task.phase === "ready" ? "available" : "starting";
        if (reconcileTaskDispatchesWithTurns(task, turns)) changed = true;
      }
    } catch (caught) {
      error = String(caught);
      availability = caught instanceof TerminalTaskError && caught.code === "target_changed" ? "target_changed"
        : caught instanceof TerminalTaskError && caught.code === "terminal_unavailable" ? "terminal_unavailable" : "source_unavailable";
    }
    if (changed) await this.touch(task);
    if (afterTurnId && availability === "available") {
      const index = turns.findIndex((turn) => turn.id === afterTurnId);
      if (index < 0) conflict("cursor_missing", "Turn cursor not found; request a full observation");
      turns = turns.slice(index);
    }
    const snapshot = this.projectTask(task);
    return { task: snapshot, terminalUrl: task.terminalSessionId ? `/terminal/${task.terminalSessionId}` : null,
      terminalState, availability, turns, partial, error, readAt: new Date().toISOString(),
      cursor: digest({ task: snapshot, terminalState, availability, turns, partial, error }) };
  }

  send(id: string, request: SendTerminalTaskRequest): Promise<TerminalTaskObservation> {
    return this.exclusive(id, async () => {
      const task = this.get(id);
      const old = task.dispatches.find((item) => item.dispatchId === request.dispatchId);
      if (old) {
        if (old.text !== request.text || old.delivery !== request.delivery) conflict("dispatch_conflict", "Dispatch key already exists with different content or delivery mode");
        return this.observeNow(task);
      }
      this.checkRevision(task, request.expectedRevision);
      this.assertControl(task);
      const observation = await this.observeNow(task);
      this.assertControl(task);
      if (observation.availability !== "available" || task.phase !== "ready") conflict("agent_not_ready", "Agent bootstrap and native history must be ready before business input");
      if (task.dispatches.some((item) => item.status !== "received" && item.status !== "failed_before_send"))
        conflict("delivery_unresolved", "Reconcile the previous dispatch before sending another");
      const { session, panel, pane } = this.target(task);
      const state = (panel ?? session).terminalState?.state;
      if (state !== "agent_idle" && !(request.delivery === "queue" && state === "agent_running"))
        conflict("agent_busy", "Agent is busy; explicitly request queue delivery or wait for idle");

      const deliverToSource = task.deliverToSource === true;
      let boundReply: BoundSourceReply | undefined;
      let roundDelivery: TaskDispatchSourceDelivery | undefined;
      if (deliverToSource) {
        this.sourceDelivery?.cancelIdleRecycle(task.taskId);
        task.idleRecycleAt = null;
        const prepared = prepareRoundSourceDelivery({
          task, manager: this.manager, options: this.options, replyTo: request.replyTo,
          hasHumanControl: () => task.sourceTerminalSessionId ? this.hasHumanControlHandoff(task.sourceTerminalSessionId) : false,
        });
        boundReply = prepared.boundReply;
        roundDelivery = prepared.sourceDelivery;
      }

      const release = beginSupervisorDelivery(session);
      try {
        this.assertControl(task);
        const now = new Date().toISOString();
        const verifyCommands = request.verifyCommands?.map((c) => c.trim()).filter(Boolean);
        const written = deliverToSource
          ? await writeTaskDispatchBrief({ baseDirectory: this.store.directory, task, dispatchId: request.dispatchId, text: request.text, verifyCommands })
          : null;
        const wireText = written ? written.wireText : `${buildTaskDispatchMarker(id, request.dispatchId)}\n\n${request.text}`;
        const dispatch: TerminalTaskDispatch = {
          dispatchId: request.dispatchId, text: request.text, ...(verifyCommands?.length ? { verifyCommands } : {}),
          ...(written ? { briefPath: written.briefPath } : {}), wireText, delivery: request.delivery, status: "delivery_unknown",
          createdAt: now, sentAt: now, turnId: null, turnStatus: null, ...(roundDelivery ? { sourceDelivery: roundDelivery } : {}),
        };
        task.dispatches.push(dispatch);
        if (deliverToSource && boundReply && roundDelivery?.state === "not_ready") {
          this.sourceDelivery?.registerDispatchBinding(task.taskId, dispatch.dispatchId, boundReply);
        }
        await this.touch(task);
        this.assertControl(task);
        try {
          await sendInputToSession(this.manager, { ...this.options, supervisorInput: true, validateSupervisorTarget: () => {
            this.assertControl(task);
            const current = this.target(task);
            if (request.delivery === "when_idle" && (current.panel ?? current.session).terminalState?.state !== "agent_idle")
              conflict("agent_busy", "Agent changed before input; no business text written");
          } }, session, dispatch.wireText, "prompt_paste", request.dispatchId, pane);
          dispatch.status = "written";
        } catch (caught) {
          dispatch.error = String(caught);
          if (deliverToSource) {
            dispatch.status = "delivery_unknown";
            dispatch.sourceDelivery = { state: "manual_only", manualReason: "delivery_unknown", attemptedAt: dispatch.sourceDelivery?.attemptedAt ?? null, deliveredAt: null, receipt: null };
            this.sourceDelivery?.clearDispatchBinding(task.taskId, dispatch.dispatchId);
            await this.touch(task);
            if (caught instanceof TerminalTaskError || caught instanceof TerminalInputBusyError) throw caught;
            throw new TerminalTaskError(503, "dispatch_failed", caught instanceof Error ? caught.message : String(caught));
          }
        }
        await this.touch(task);
      } finally { await release(); }
      if (deliverToSource) this.sourceDelivery?.notifyTaskUpdated(task.taskId);
      return this.observeNow(task);
    });
  }

  control(id: string, request: ControlTerminalTaskRequest): Promise<TerminalTaskObservation> {
    return this.exclusive(id, async () => {
      const task = this.get(id);
      this.checkRevision(task, request.expectedRevision);
      if (request.control === "supervisor") {
        this.assertIdentity(task);
        if (task.control === "human" && request.draftCleared !== true)
          conflict("draft_confirmation_required", "Finish or clear the TUI draft, then explicitly confirm draftCleared");
      }
      task.control = request.control;
      task.controlReason = "explicit_handoff";
      if (task.deliverToSource === true && request.control === "human") {
        task.idleRecycleAt = null;
        markTaskDispatchesManualOnly(task, "child_human_control");
        this.sourceDelivery?.onChildHumanControl(task.taskId);
      }
      await this.touch(task);
      if (task.deliverToSource === true) this.sourceDelivery?.notifyTaskUpdated(task.taskId);
      return this.observeNow(task);
    });
  }

  review(id: string, request: ReviewTerminalTaskRequest): Promise<TerminalTaskObservation> {
    return this.exclusive(id, async () => {
      const task = this.get(id);
      const { expectedRevision, ...review } = request;
      const old = task.reviews.find((item) => item.reviewId === review.reviewId);
      if (old) {
        if (old.dispatchId !== review.dispatchId || old.outcome !== review.outcome || old.summary !== review.summary ||
          JSON.stringify(old.evidence) !== JSON.stringify(review.evidence)) conflict("review_conflict", "Review key already exists with different content");
        return this.observeNow(task);
      }
      this.checkRevision(task, expectedRevision);
      const observation = await this.observeNow(task);
      const dispatch = task.dispatches.find((item) => item.dispatchId === review.dispatchId);
      if (observation.availability !== "available" || observation.terminalState?.state !== "agent_idle" ||
        !dispatch?.turnId || !dispatch.turnStatus || dispatch.turnStatus === "inProgress")
        conflict("result_not_settled", "An idle Agent and matching native terminal turn are required before review");
      if (review.outcome === "accepted" && (dispatch.turnStatus !== "completed" || review.evidence.length === 0))
        conflict("evidence_required", "Acceptance requires a completed turn and independently checked evidence references");
      task.reviews.push({ ...review, createdAt: new Date().toISOString() });
      await this.touch(task);
      return this.observeNow(task);
    });
  }

  interrupt(id: string, request: InterruptTerminalTaskRequest): Promise<TerminalTaskObservation> {
    return this.exclusive(id, async () => {
      const task = this.get(id);
      this.checkRevision(task, request.expectedRevision);
      this.assertControl(task);
      if (request.scope !== "terminal") conflict("terminal_unavailable", "Explicit terminal scope and available original thread are required");
      const observation = await this.observeNow(task);
      const { session, panel, pane } = this.target(task);
      const liveState = (panel ?? session).terminalState?.state;
      const deliverToSource = task.deliverToSource === true;
      const hasPending = deliverToSource && task.dispatches.some((d) => d.sourceDelivery?.state === "not_ready" || d.sourceDelivery?.state === "pending");
      if (observation.availability !== "available" && !(deliverToSource && observation.availability === "starting"))
        conflict("terminal_unavailable", "Explicit terminal scope and available original thread are required");
      if (liveState !== "agent_running" && !(deliverToSource && (liveState === "agent_starting" || hasPending)))
        conflict("turn_not_running", "Original Agent is no longer running");
      const release = beginSupervisorDelivery(session);
      try {
        this.assertControl(task);
        task.interruptRequestedAt = new Date().toISOString();
        if (deliverToSource) {
          for (const d of task.dispatches) if (d.status === "queued") { d.status = "failed_before_send"; d.sentAt = null; }
          markTaskDispatchesManualOnly(task, "interrupted_or_closed");
          this.sourceDelivery?.onTaskInterrupted(task.taskId);
        }
        await this.touch(task);
        if (liveState === "agent_running" || (deliverToSource && liveState === "agent_starting")) {
          const escPromise = sendInputToSession(this.manager, { ...this.options, supervisorInput: true, validateSupervisorTarget: () => this.assertControl(task) }, session, "\u001b", "raw", undefined, pane);
          if (deliverToSource) await escPromise.catch(() => undefined);
          else await escPromise;
        }
      } finally { await release(); }
      return this.observeNow(task);
    });
  }

  async dispose(): Promise<void> {
    this.closing = true;
    await Promise.allSettled([...this.sourceCreateLocks.values(), ...this.pending.values()]);
    for (const unwatch of this.observers.values()) unwatch();
    this.observers.clear();
    this.ptyTargets.clear();
    await this.store.close();
  }
}
