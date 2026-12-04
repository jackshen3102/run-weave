import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open } from "node:fs/promises";
import { StringDecoder } from "node:string_decoder";
import { ProgramStatusStream } from "@runweave/shared/terminal/program-status";
import { logger } from "../../logging/index";
import { createTerminalRuntimeRecorder } from "../runtime/recorder";
import {
  captureScrollbackBufferCursor,
  createScrollbackBuffer,
} from "../scrollback/scrollback-buffer";
import type {
  TerminalSessionManager,
  TerminalSessionRecord,
} from "../manager/manager";
import type { TmuxPaneTarget, TmuxService } from "./service";
import type { TmuxLifecycleCoordinator } from "./lifecycle-coordinator";
import {
  findScrollbackBufferPositionAfterMarker,
  isInteractiveShellLaunch,
  isSamePaneTarget,
  isSameTmuxSessionTarget,
  readScrollbackBufferFromPosition,
  resolvePaneWatcherKey,
  resolveTmuxTarget,
  shouldWatchSession,
  type WatchedTmuxPane,
  waitForPaneOutputBoundary,
} from "./output-watcher-helpers";
import { TmuxOutputPoller } from "./output-poller";
import { TmuxOutputWatcherOperations } from "./output-watcher-operations";
import { beginTerminalInput } from "../runtime/input-admission";
import { recordOscTraceIfChanged, snapshotTraceProjectionForManager } from "../state/terminal-state-trace";

interface TmuxOutputWatcherOptions {
  onPaneObservation?: (sessionId: string, paneId: string) => Promise<void>;
  outputDir: string;
  terminalSessionManager: TerminalSessionManager;
  tmuxService: TmuxService;
  tmuxLifecycleCoordinator?: TmuxLifecycleCoordinator;
  pollIntervalMs?: number;
  reconciliationIntervalMs?: number;
  maxTransportBytes?: number;
  startupMaxSessions?: number;
  startupConcurrency?: number;
}

export interface TmuxPaneOutputCursor {
  terminalSessionId: string;
  paneId: string;
  generation: number;
  sequence: number;
  offset?: number;
}

const DEFAULT_TMUX_OUTPUT_POLL_INTERVAL_MS = 500;
const DEFAULT_TMUX_RECONCILIATION_INTERVAL_MS = 5_000;
const DEFAULT_TMUX_OUTPUT_MAX_TRANSPORT_BYTES = 1024 * 1024;
const DEFAULT_TMUX_OUTPUT_STARTUP_MAX_SESSIONS = 8;
const DEFAULT_TMUX_OUTPUT_STARTUP_CONCURRENCY = 2;
const PANE_OUTPUT_BOUNDARY_TIMEOUT_MS = 2_000;
const tmuxOutputLogger = logger.child({ component: "terminal" });

export class TmuxOutputWatcher {
  private readonly outputDir: string;
  private readonly pollIntervalMs: number;
  private readonly reconciliationIntervalMs: number;
  private readonly maxTransportBytes: number;
  private readonly terminalSessionManager: TerminalSessionManager;
  private readonly tmuxService: TmuxService;
  private readonly tmuxLifecycleCoordinator?: TmuxLifecycleCoordinator;
  private readonly startupMaxSessions: number;
  private readonly startupConcurrency: number;
  private readonly watchedPanes = new Map<string, WatchedTmuxPane>();
  private pollTimer: NodeJS.Timeout | null = null;
  private reconciliationTimer: NodeJS.Timeout | null = null;
  private polling: Promise<void> | null = null;
  private reconciling: Promise<void> | null = null;
  private nextWatcherGeneration = 1;
  private readonly outputPoller: TmuxOutputPoller;
  private readonly operations: TmuxOutputWatcherOperations;
  private disposed = false;

  constructor(options: TmuxOutputWatcherOptions) {
    this.outputDir = options.outputDir;
    this.pollIntervalMs =
      options.pollIntervalMs ?? DEFAULT_TMUX_OUTPUT_POLL_INTERVAL_MS;
    this.reconciliationIntervalMs =
      options.reconciliationIntervalMs ?? DEFAULT_TMUX_RECONCILIATION_INTERVAL_MS;
    this.maxTransportBytes =
      options.maxTransportBytes ?? DEFAULT_TMUX_OUTPUT_MAX_TRANSPORT_BYTES;
    this.startupMaxSessions =
      options.startupMaxSessions ?? DEFAULT_TMUX_OUTPUT_STARTUP_MAX_SESSIONS;
    this.startupConcurrency = Math.max(
      1,
      options.startupConcurrency ?? DEFAULT_TMUX_OUTPUT_STARTUP_CONCURRENCY,
    );
    this.terminalSessionManager = options.terminalSessionManager;
    this.tmuxService = options.tmuxService;
    this.operations = new TmuxOutputWatcherOperations(this.outputDir, this.tmuxService);
    this.tmuxLifecycleCoordinator = options.tmuxLifecycleCoordinator;
    this.outputPoller = new TmuxOutputPoller(
      this.terminalSessionManager,
      this.tmuxService,
      this.tmuxLifecycleCoordinator,
      this.maxTransportBytes,
      this.watchedPanes,
      (terminalSessionId) => this.unwatchSession(terminalSessionId),
      (watched) => this.invalidatePaneCursor(watched),
      () => this.disposed,
      options.onPaneObservation,
    );
  }

  async watchExistingSessions(): Promise<void> {
    const sessions = this.terminalSessionManager
      .listSessions()
      .filter((session) => shouldWatchSession(session))
      .sort((a, b) => b.lastActivityAt.getTime() - a.lastActivityAt.getTime());
    const selectedSessions = sessions.slice(0, this.startupMaxSessions);
    const skippedCount = Math.max(0, sessions.length - selectedSessions.length);
    if (skippedCount > 0) {
      tmuxOutputLogger.info("terminal.tmux.output-watch.startup.limited", {
        message: "Limited tmux output watcher startup recovery",
        selectedCount: selectedSessions.length,
        skippedCount,
        totalCount: sessions.length,
      });
    }

    for (
      let index = 0;
      index < selectedSessions.length;
      index += this.startupConcurrency
    ) {
      await Promise.all(
        selectedSessions
          .slice(index, index + this.startupConcurrency)
          .map((session) => this.watchSession(session)),
      );
    }
    tmuxOutputLogger.info("terminal.tmux.output-watch.startup.recovered", {
      message: "Recovered tmux output watchers for existing sessions",
      selectedCount: selectedSessions.length,
      totalCount: sessions.length,
    });
  }

  async watchSession(session: TerminalSessionRecord): Promise<void> {
    return this.operations.run(session.id, () => this.watchSessionNow(session));
  }

  private async watchSessionNow(session: TerminalSessionRecord): Promise<void> {
    if (this.disposed || !shouldWatchSession(session) || this.terminalSessionManager.getSession(session.id) !== session) {
      return;
    }

    const target = resolveTmuxTarget(session, this.tmuxService);
    const hasSession = await this.tmuxService
      .hasSession(target)
      .catch(() => true);
    if (this.disposed) return;
    if (
      !isInteractiveShellLaunch(session.command, session.args) &&
      !hasSession
    ) {
      await this.terminalSessionManager.updateSessionMetadata(session.id, {
        cwd: session.cwd,
        activeCommand: null,
      });
      const shouldFinalizeExit =
        this.tmuxLifecycleCoordinator?.shouldFinalizeNonInteractiveExit(
          session.id,
        ) ?? true;
      if (shouldFinalizeExit) {
        this.terminalSessionManager.markExited(session.id);
      }
      tmuxOutputLogger.info("terminal.tmux.output-watch.session-missing", {
        message: "Finalized missing non-interactive tmux session",
        terminalSessionId: session.id,
        sessionName: target.sessionName,
        socketPath: target.socketPath,
        finalized: shouldFinalizeExit,
      });
      return;
    }
    if (this.disposed) return;
    const paneId = await this.tmuxService.readSelectedPane(target);
    if (this.disposed) return;
    if (!paneId) {
      tmuxOutputLogger.warn("terminal.tmux.output-watch.pane-missing", {
        message: "Failed to resolve selected tmux pane for output watcher",
        terminalSessionId: session.id,
        sessionName: target.sessionName,
        socketPath: target.socketPath,
      });
      return;
    }
    const paneTarget = { ...target, paneId };
    const existingLifecycleWatcher = Array.from(
      this.watchedPanes.values(),
    ).find(
      (watched) =>
        watched.terminalSessionId === session.id &&
        watched.reconcileSessionLifecycle,
    );
    if (existingLifecycleWatcher && !isSamePaneTarget(existingLifecycleWatcher.target, paneTarget)) {
      existingLifecycleWatcher.reconcileSessionLifecycle = false;
      existingLifecycleWatcher.recordSessionOutput = false;
    }
    await this.ensurePaneWatcherNow(session, paneTarget, {
      reconcileSessionLifecycle: true,
      recordSessionOutput: true,
    });
    for (const panel of this.terminalSessionManager.listPanels(session.id)) {
      if (panel.status === "running" && panel.tmuxPaneId !== paneId) {
        await this.ensurePaneWatcherNow(session, { ...target, paneId: panel.tmuxPaneId }, {
          reconcileSessionLifecycle: false,
          recordSessionOutput: false,
        });
      }
    }
  }

  async watchPane(session: TerminalSessionRecord, target: TmuxPaneTarget): Promise<void> {
    await this.ensurePaneWatcher(session, target, { reconcileSessionLifecycle: false, recordSessionOutput: false });
  }

  async capturePaneOutputCursorAndSendInput(
    session: TerminalSessionRecord,
    target: TmuxPaneTarget,
    input: string,
  ): Promise<TmuxPaneOutputCursor | null> {
    if (this.disposed || !shouldWatchSession(session)) {
      return null;
    }
    const sessionTarget = resolveTmuxTarget(session, this.tmuxService);
    if (!isSameTmuxSessionTarget(sessionTarget, target)) {
      return null;
    }
    const watched = await this.ensurePaneWatcher(session, target, {
      reconcileSessionLifecycle: false,
      recordSessionOutput: false,
    });
    if (!watched) {
      return null;
    }
    const polled = await this.outputPoller.pollPane(watched);
    const current = this.watchedPanes.get(
      resolvePaneWatcherKey(session.id, target.paneId),
    );
    if (!polled || current !== watched) {
      return null;
    }
    const generation = watched.generation;
    const markerSearchCursor = captureScrollbackBufferCursor(
      watched.outputBuffer,
    );
    const markerId = randomUUID();
    const marker = `\u001b]777;runweave-pane-boundary=${markerId}\u0007`;
    const release = beginTerminalInput(session, target.paneId, { kind: "edit", source: "pane-command", submit: true });
    try {
      await this.tmuxService.writePaneOutput(target, marker);
      await this.tmuxService.sendInput(target, `${input}\r`);
    } catch (error) {
      tmuxOutputLogger.debug("terminal.tmux.output-watch.boundary.failed", {
        message: "Failed to establish boundary and send pane input",
        terminalSessionId: session.id,
        sessionName: target.sessionName,
        socketPath: target.socketPath,
        paneId: target.paneId,
        error,
      });
      return null;
    } finally {
      release();
    }
    const deadline = Date.now() + PANE_OUTPUT_BOUNDARY_TIMEOUT_MS;
    while (Date.now() <= deadline) {
      const markerPolled = await this.outputPoller.pollPane(watched);
      const markerWatcher = this.watchedPanes.get(
        resolvePaneWatcherKey(session.id, target.paneId),
      );
      if (
        !markerPolled ||
        markerWatcher !== watched ||
        watched.generation !== generation ||
        !isSamePaneTarget(watched.target, target)
      ) {
        return null;
      }
      const markerPosition = findScrollbackBufferPositionAfterMarker(
        watched.outputBuffer,
        markerSearchCursor,
        marker,
      );
      if (markerPosition) {
        return {
          terminalSessionId: session.id,
          paneId: target.paneId,
          generation: watched.generation,
          sequence: markerPosition.sequence,
          offset: markerPosition.offset,
        };
      }
      await waitForPaneOutputBoundary();
    }
    tmuxOutputLogger.debug("terminal.tmux.output-watch.boundary.timeout", {
      message: "Timed out waiting for pane-local output boundary marker",
      terminalSessionId: session.id,
      sessionName: target.sessionName,
      socketPath: target.socketPath,
      paneId: target.paneId,
    });
    return null;
  }

  async readPaneOutputSince(
    target: TmuxPaneTarget,
    cursor: TmuxPaneOutputCursor,
  ): Promise<string | null> {
    if (this.disposed || cursor.paneId !== target.paneId) {
      return null;
    }
    const watched = this.watchedPanes.get(
      resolvePaneWatcherKey(cursor.terminalSessionId, cursor.paneId),
    );
    if (
      !watched ||
      watched.generation !== cursor.generation ||
      !isSamePaneTarget(watched.target, target)
    ) {
      return null;
    }
    const polled = await this.outputPoller.pollPane(watched);
    const current = this.watchedPanes.get(
      resolvePaneWatcherKey(cursor.terminalSessionId, cursor.paneId),
    );
    if (
      !polled ||
      current !== watched ||
      watched.generation !== cursor.generation ||
      !isSamePaneTarget(watched.target, target)
    ) {
      return null;
    }
    return readScrollbackBufferFromPosition(
      watched.outputBuffer,
      cursor.sequence,
      cursor.offset ?? 0,
    );
  }

  async unwatchPane(terminalSessionId: string, paneId: string, expected?: WatchedTmuxPane): Promise<void> {
    return this.operations.run(terminalSessionId, async () => {
      const key = resolvePaneWatcherKey(terminalSessionId, paneId);
      const watched = this.watchedPanes.get(key);
      if (expected && watched !== expected) return;
      this.watchedPanes.delete(key);
      if (watched) await this.operations.stop(watched);
      else await this.operations.removePaneTransport(terminalSessionId, paneId);
      this.stopPollingIfIdle();
    });
  }

  async unwatchSession(terminalSessionId: string): Promise<void> {
    return this.operations.run(terminalSessionId, async () => {
      const watchedPanes = Array.from(this.watchedPanes.entries()).filter(
        ([, watched]) => watched.terminalSessionId === terminalSessionId,
      );
      watchedPanes.forEach(([key]) => this.watchedPanes.delete(key));
      await this.operations.stopAll(watchedPanes.map(([, watched]) => watched));
      await this.operations.removeSessionTransports(terminalSessionId);
      this.stopPollingIfIdle();
    });
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.stopPolling();
    await Promise.all([this.polling, this.reconciling]);
    await this.operations.drain();
    await Promise.all(
      Array.from(this.watchedPanes.values()).map((watched) => watched.polling),
    );
    await this.operations.stopAll(this.watchedPanes.values(), false);
    await Promise.all(
      Array.from(this.watchedPanes.values()).map((watched) =>
        this.outputPoller.truncateDrainedOnDispose(watched),
      ),
    );
    this.watchedPanes.clear();
  }

  private async ensurePaneWatcher(
    session: TerminalSessionRecord,
    target: TmuxPaneTarget,
    options: { reconcileSessionLifecycle: boolean; recordSessionOutput: boolean },
  ): Promise<WatchedTmuxPane | null> {
    return this.operations.run(session.id, () => this.ensurePaneWatcherNow(session, target, options));
  }

  private async ensurePaneWatcherNow(
    session: TerminalSessionRecord,
    target: TmuxPaneTarget,
    options: {
      reconcileSessionLifecycle: boolean;
      recordSessionOutput: boolean;
    },
  ): Promise<WatchedTmuxPane | null> {
    if (this.disposed || !shouldWatchSession(session) || this.terminalSessionManager.getSession(session.id) !== session) return null;
    const key = resolvePaneWatcherKey(session.id, target.paneId);
    const existing = this.watchedPanes.get(key);
    if (existing && isSamePaneTarget(existing.target, target)) {
      existing.reconcileSessionLifecycle ||= options.reconcileSessionLifecycle;
      existing.recordSessionOutput ||= options.recordSessionOutput;
      return existing;
    }

    if (existing) {
      this.watchedPanes.delete(key);
      await this.operations.stop(existing);
    }

    const filePath = this.operations.outputPath(session.id, target.paneId);
    let liveProgramOutputOffset: number;
    try {
      await mkdir(this.outputDir, { recursive: true, mode: 0o700 });
      const file = await open(filePath, constants.O_CREAT | constants.O_APPEND | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
      try {
        await file.chmod(0o600);
        liveProgramOutputOffset = (await file.stat()).size;
      } finally {
        await file.close();
      }
      await this.tmuxService.pipePaneOutput(target, filePath);
    } catch (error) {
      tmuxOutputLogger.warn("terminal.tmux.output-watch.setup.failed", {
        message: "Failed to enable pane-local tmux output watcher",
        terminalSessionId: session.id,
        sessionName: target.sessionName,
        socketPath: target.socketPath,
        paneId: target.paneId,
        error,
      });
      return null;
    }

    if (this.disposed) {
      await this.tmuxService.stopPaneOutputPipe(target);
      return null;
    }

    const watched: WatchedTmuxPane = {
      decoder: new StringDecoder("utf8"),
      filePath,
      generation: this.nextWatcherGeneration,
      offset: liveProgramOutputOffset > Math.floor(this.maxTransportBytes / 2) ? liveProgramOutputOffset - Math.floor(this.maxTransportBytes / 2) : 0,
      liveProgramOutputOffset,
      programStatusStream: new ProgramStatusStream(),
      programStatusRecords: new Map(),
      outputBuffer: createScrollbackBuffer("", this.maxTransportBytes),
      polling: null,
      recordSessionOutput: options.recordSessionOutput,
      reconcileSessionLifecycle: options.reconcileSessionLifecycle,
      recorder: createTerminalRuntimeRecorder(
        this.terminalSessionManager,
        session.id,
      ),
      target,
      terminalSessionId: session.id,
    };
    this.nextWatcherGeneration += 1;
    this.watchedPanes.set(key, watched);
    this.ensurePolling();
    return watched;
  }

  private ensurePolling(): void {
    if (this.disposed || this.watchedPanes.size === 0) return;
    if (!this.pollTimer) {
      this.pollTimer = setInterval(() => {
        if (this.disposed || this.polling) return;
        this.polling = this.pollAll()
          .catch((reason) => this.logPollingFailures([{ status: "rejected", reason }], "output"))
          .finally(() => { this.polling = null; });
      }, this.pollIntervalMs);
      this.pollTimer.unref?.();
    }
    if (!this.reconciliationTimer) {
      this.reconciliationTimer = setInterval(() => {
        if (this.disposed || this.reconciling) return;
        this.reconciling = this.removeMissingPaneWatchers()
          .catch((reason) => this.logPollingFailures([{ status: "rejected", reason }], "reconciliation"))
          .finally(() => { this.reconciling = null; });
      }, this.reconciliationIntervalMs);
      this.reconciliationTimer.unref?.();
    }
  }

  private stopPolling(): void {
    if (this.pollTimer) clearInterval(this.pollTimer);
    if (this.reconciliationTimer) clearInterval(this.reconciliationTimer);
    this.pollTimer = null;
    this.reconciliationTimer = null;
  }

  private stopPollingIfIdle(): void {
    if (this.watchedPanes.size === 0) this.stopPolling();
  }

  private async pollAll(): Promise<void> {
    const results = await Promise.allSettled(
      Array.from(this.watchedPanes.values()).map((watched) =>
        this.outputPoller.pollPane(watched),
      ),
    );
    this.logPollingFailures(results, "output");
  }

  private logPollingFailures(results: PromiseSettledResult<unknown>[], phase: string): void {
    for (const result of results) {
      if (result.status === "rejected") {
        tmuxOutputLogger.warn("terminal.tmux.output-watch.poll.failed", {
          message: "Tmux output watcher background work failed",
          phase,
          error: result.reason,
        });
      }
    }
  }

  private async removeMissingPaneWatchers(): Promise<void> {
    const watchedBySession = new Map<string, WatchedTmuxPane[]>();
    for (const watched of this.watchedPanes.values()) {
      const sessionWatchers = watchedBySession.get(watched.terminalSessionId);
      if (sessionWatchers) {
        sessionWatchers.push(watched);
      } else {
        watchedBySession.set(watched.terminalSessionId, [watched]);
      }
    }
    const results = await Promise.allSettled(
      Array.from(watchedBySession.entries()).map(
        async ([terminalSessionId, watchedPanes]) => {
          if (this.disposed) return;
          const session =
            this.terminalSessionManager.getSession(terminalSessionId);
          if (!session || !shouldWatchSession(session)) {
            await this.unwatchSession(terminalSessionId);
            return;
          }
          for (const watched of watchedPanes) {
            if (watched.reconcileSessionLifecycle) {
              await this.outputPoller.reconcileSessionLifecycle(watched);
            }
          }
          if (this.disposed || !watchedPanes.some((watched) =>
            this.watchedPanes.get(resolvePaneWatcherKey(terminalSessionId, watched.target.paneId)) === watched,
          )) return;
          let livePaneIds: Set<string>;
          try {
            livePaneIds = new Set(
              (await this.tmuxService.listPanes(watchedPanes[0]!.target)).map(
                (pane) => pane.paneId,
              ),
            );
          } catch {
            return;
          }
          await Promise.all(
            watchedPanes
              .filter((watched) =>
                !this.disposed &&
                this.watchedPanes.get(resolvePaneWatcherKey(terminalSessionId, watched.target.paneId)) === watched &&
                !livePaneIds.has(watched.target.paneId),
              )
              .map((watched) =>
                this.unwatchPane(terminalSessionId, watched.target.paneId, watched),
              ),
          );
        },
      ),
    );
    this.logPollingFailures(results, "reconciliation");
  }

  private invalidatePaneCursor(watched: WatchedTmuxPane): void {
    watched.generation = this.nextWatcherGeneration;
    this.nextWatcherGeneration += 1;
    watched.outputBuffer = createScrollbackBuffer("", this.maxTransportBytes);
    watched.programStatusStream = new ProgramStatusStream();
    watched.programStatusRecords.clear();
    const panel = this.terminalSessionManager.listPanels(watched.terminalSessionId).find(item => item.tmuxPaneId === watched.target.paneId);
    if (panel) { const prev = snapshotTraceProjectionForManager(this.terminalSessionManager, watched.terminalSessionId); this.terminalSessionManager.stateCoordinator?.setPanelProgramStatus(watched.terminalSessionId, panel.id); recordOscTraceIfChanged(this.terminalSessionManager, watched.terminalSessionId, panel.id, { state: "clear", id: "" }, prev); }
  }

}
