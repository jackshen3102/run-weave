import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { StringDecoder } from "node:string_decoder";
import { resolveProgramStatus, updateProgramStatusRecords, type ProgramStatusReport } from "@runweave/shared/terminal/program-status";
import { logger } from "../../logging/index";
import type { TerminalSessionManager } from "../manager/manager";
import { appendToScrollbackBuffer } from "../scrollback/scrollback-buffer";
import type { TmuxLifecycleCoordinator } from "./lifecycle-coordinator";
import {
  isInteractiveShellLaunch,
  resolvePaneWatcherKey,
  shouldWatchSession,
  type WatchedTmuxPane,
} from "./output-watcher-helpers";
import type { TmuxService } from "./service";
import { lockTmuxOutputTransport } from "./output-transport";
import { isCodexActiveCommand } from "../state/terminal-state-service";
import {
  projectionsEqualForTrace,
  recordSessionStateTrace,
  snapshotTraceProjectionForManager,
} from "../state/terminal-state-trace";

const FORCE_TRUNCATE_TRANSPORT_BYTES_MULTIPLIER = 2;
const COMPACT_TRANSPORT_MAX_BYTES = 64 * 1024;
const NATIVE_SETTLE_GRACE_MS = 750;
const PROGRAM_STATUS_METADATA_RECHECK_MS = 3_000;
const tmuxOutputLogger = logger.child({ component: "terminal" });

export class TmuxOutputPoller {
  private readonly lastProgramStatusCheckAt = new WeakMap<
    WatchedTmuxPane,
    number
  >();
  constructor(
    private readonly terminalSessionManager: TerminalSessionManager,
    private readonly tmuxService: TmuxService,
    private readonly tmuxLifecycleCoordinator:
      | TmuxLifecycleCoordinator
      | undefined,
    private readonly maxTransportBytes: number,
    private readonly watchedPanes: Map<string, WatchedTmuxPane>,
    private readonly unwatchSession: (
      terminalSessionId: string,
    ) => Promise<void>,
    private readonly invalidatePaneCursor: (watched: WatchedTmuxPane) => void,
    private readonly isDisposed: () => boolean,
    private readonly onPaneObservation?: (sessionId: string, paneId: string) => Promise<void>,
  ) {}

  private get compactTransportThreshold(): number {
    return Math.min(
      COMPACT_TRANSPORT_MAX_BYTES,
      Math.max(1, Math.floor(this.maxTransportBytes / 4)),
    );
  }

  async truncateDrainedOnDispose(watched: WatchedTmuxPane): Promise<void> {
    if (watched.offset <= 0) return;
    await this.truncateTransportIfDrained(
      watched.terminalSessionId,
      watched,
    ).catch(() => undefined);
  }

  async pollPane(watched: WatchedTmuxPane): Promise<boolean> {
    if (this.isDisposed()) return false;
    if (watched.polling) {
      return watched.polling;
    }
    watched.polling = this.pollPaneNow(watched).finally(() => {
      watched.polling = null;
    });
    return watched.polling;
  }

  private async pollPaneNow(watched: WatchedTmuxPane): Promise<boolean> {
    const isCurrent = () => this.watchedPanes.get(
      resolvePaneWatcherKey(watched.terminalSessionId, watched.target.paneId),
    ) === watched;
    if (!isCurrent()) return false;
    const terminalSessionId = watched.terminalSessionId;
    const session = this.terminalSessionManager.getSession(terminalSessionId);
    if (!session || !shouldWatchSession(session)) {
      return false;
    }

    try {
      await this.onPaneObservation?.(terminalSessionId, watched.target.paneId);
      if (!isCurrent() || this.isDisposed()) return false;
      const fileStat = await stat(watched.filePath);
      if (!isCurrent()) return false;
      if (fileStat.size < watched.offset) {
        watched.offset = 0;
        watched.liveProgramOutputOffset = 0;
        this.invalidatePaneCursor(watched);
      }
      if (fileStat.size === watched.offset) {
        const now = Date.now();
        if (
          watched.programStatusRecords.size > 0 &&
          now - (this.lastProgramStatusCheckAt.get(watched) ?? 0) >=
            PROGRAM_STATUS_METADATA_RECHECK_MS
        ) {
          this.lastProgramStatusCheckAt.set(watched, now);
          await this.observeProgramStatus(watched, [], isCurrent);
          if (!isCurrent()) return false;
        }
        this.settleProgramStatus(watched);
        // A preceding poll may have found the writer holding the lock. Retry
        // compaction even if no new output arrives after that poll.
        if (watched.offset >= this.compactTransportThreshold) {
          await this.truncateTransportIfDrained(terminalSessionId, watched);
        }
        return true;
      }
      if (fileStat.size - watched.offset > this.maxTransportBytes) {
        tmuxOutputLogger.warn(
          "terminal.tmux.output-watch.transport-truncated",
          {
            message:
              "Tmux output transport exceeded quota; older output will be skipped",
            terminalSessionId,
            bytes: fileStat.size,
            maxBytes: this.maxTransportBytes,
          },
        );
        watched.offset = Math.max(0, fileStat.size - this.maxTransportBytes);
        watched.decoder.end();
        watched.decoder = new StringDecoder("utf8");
        this.invalidatePaneCursor(watched);
      }

      const reports: ProgramStatusReport[] = [];
      let offset = watched.offset;
      await new Promise<void>((resolve, reject) => {
        const stream = createReadStream(watched.filePath, {
          start: watched.offset,
          end: fileStat.size - 1,
        });
        stream.on("data", (chunk) => {
          if (!isCurrent()) return;
          const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          const historicalBytes = Math.min(bytes.length, Math.max(0, watched.liveProgramOutputOffset - offset));
          offset += bytes.length;
          let output = "";
          if (historicalBytes > 0) {
            output = watched.programStatusStream.write(watched.decoder.write(bytes.subarray(0, historicalBytes)), () => {});
          }
          if (historicalBytes < bytes.length) {
            output += watched.programStatusStream.write(watched.decoder.write(bytes.subarray(historicalBytes)), report => reports.push(report));
          }
          if (output) {
            appendToScrollbackBuffer(watched.outputBuffer, output);
            if (watched.recordSessionOutput) {
              watched.recorder.onData(output);
            }
          }
        });
        stream.on("error", reject);
        stream.on("end", resolve);
      });
      if (!isCurrent()) return false;
      watched.offset = fileStat.size;
      if (watched.offset >= this.compactTransportThreshold) {
        await this.truncateTransportIfDrained(terminalSessionId, watched);
      }
      const now = Date.now();
      const shouldRecheckProgramStatus =
        reports.length > 0 ||
        (watched.programStatusRecords.size > 0 &&
          now - (this.lastProgramStatusCheckAt.get(watched) ?? 0) >=
            PROGRAM_STATUS_METADATA_RECHECK_MS);
      if (shouldRecheckProgramStatus) {
        this.lastProgramStatusCheckAt.set(watched, now);
        await this.observeProgramStatus(watched, reports, isCurrent);
      }
      if (!isCurrent()) return false;
      this.settleProgramStatus(watched);
      return true;
    } catch (error) {
      const key = resolvePaneWatcherKey(
        watched.terminalSessionId,
        watched.target.paneId,
      );
      if (this.watchedPanes.get(key) === watched) {
        this.invalidatePaneCursor(watched);
      }
      tmuxOutputLogger.debug("terminal.tmux.output-watch.failed", {
        message: "Tmux output watch poll failed",
        terminalSessionId,
        sessionName: watched.target.sessionName,
        socketPath: watched.target.socketPath,
        error,
      });
      return false;
    }
  }

  private async observeProgramStatus(watched: WatchedTmuxPane, reports: ProgramStatusReport[], isCurrent: () => boolean): Promise<void> {
    const pane = await this.tmuxService.readPaneMetadata(watched.target).catch(() => null);
    if (!isCurrent()) return;
    const panel = this.findProgramPanel(watched);
    if (!panel) return;
    const managed = panel.codexContext;
    const primary = !managed || (!managed.closed && managed.primaryThreadId === managed.displayedThreadId);
    const codex = isCodexActiveCommand(pane?.paneCommand ?? null) ||
      (pane?.paneCommand === "node" && Boolean(managed?.primaryThreadId && !managed.closed));
    if (!codex || !primary) {
      const previousProjection = snapshotTraceProjectionForManager(
        this.terminalSessionManager,
        watched.terminalSessionId,
      );
      const hadRecords = watched.programStatusRecords.size > 0 || Boolean(panel.oscProgramStatus);
      watched.programStatusRecords.clear();
      this.terminalSessionManager.stateCoordinator?.setPanelProgramStatus(watched.terminalSessionId, panel.id);
      if (hadRecords || reports.length > 0) {
        const nextProjection = snapshotTraceProjectionForManager(
          this.terminalSessionManager,
          watched.terminalSessionId,
        );
        recordSessionStateTrace({
          manager: this.terminalSessionManager,
          terminalSessionId: watched.terminalSessionId,
          input: {
            kind: "osc_program_status",
            panelId: panel.id,
            report: reports[0] ?? { state: "clear", id: "" },
          },
          env: { nowMs: Date.now() },
          outcome: !projectionsEqualForTrace(previousProjection, nextProjection)
            ? "applied"
            : "ignored",
          ignoreReason: !codex ? "non_codex_foreground" : !primary ? "codex_context_mismatch" : null,
          previousProjection,
          nextProjection,
          emittedEventKinds: !projectionsEqualForTrace(previousProjection, nextProjection)
            ? ["terminal_panel_updated"]
            : [],
        });
      }
      return;
    }
    if (reports.length) {
      // A new native prompt may have cleared the previous turn's projection.
      if (!panel.oscProgramStatus) watched.programStatusRecords.clear();
      for (const report of reports) {
        const previousProjection = snapshotTraceProjectionForManager(
          this.terminalSessionManager,
          watched.terminalSessionId,
        );
        let clearedChildOsc = false;
        if (
          report.id === "" &&
          (report.state === "done" || report.state === "error" || report.state === "idle" || report.state === "clear")
        ) {
          for (const key of Array.from(watched.programStatusRecords.keys())) {
            if (key !== "") {
              watched.programStatusRecords.delete(key);
              clearedChildOsc = true;
            }
          }
        }
        updateProgramStatusRecords(watched.programStatusRecords, report);
        this.terminalSessionManager.stateCoordinator?.setPanelProgramStatus(watched.terminalSessionId, panel.id, resolveProgramStatus(watched.programStatusRecords));
        const nextProjection = snapshotTraceProjectionForManager(
          this.terminalSessionManager,
          watched.terminalSessionId,
        );
        const changed = !projectionsEqualForTrace(previousProjection, nextProjection);
        recordSessionStateTrace({
          manager: this.terminalSessionManager,
          terminalSessionId: watched.terminalSessionId,
          input: {
            kind: "osc_program_status",
            panelId: panel.id,
            report,
          },
          env: { nowMs: Date.now() },
          outcome: changed ? "applied" : "noop",
          ...(clearedChildOsc ? { reasonDetail: "osc_child_cleared" as const } : {}),
          previousProjection,
          nextProjection,
          emittedEventKinds: changed ? ["terminal_panel_updated"] : [],
        });
      }
    }
  }

  private settleProgramStatus(watched: WatchedTmuxPane): void {
    const panel = this.findProgramPanel(watched);
    const endedAt = panel?.oscNativeTurnEndedAt;
    if (!panel || endedAt === undefined || Date.now() - endedAt < NATIVE_SETTLE_GRACE_MS) return;
    delete panel.oscNativeTurnEndedAt;
    if (panel.oscProgramStatus?.state === "working" || panel.oscProgramStatus?.state === "blocked") {
      const previousProjection = snapshotTraceProjectionForManager(
        this.terminalSessionManager,
        watched.terminalSessionId,
      );
      const hadChildRecords = Array.from(watched.programStatusRecords.keys()).some(Boolean);
      watched.programStatusRecords.clear();
      this.terminalSessionManager.stateCoordinator?.setPanelProgramStatus(watched.terminalSessionId, panel.id);
      const nextProjection = snapshotTraceProjectionForManager(
        this.terminalSessionManager,
        watched.terminalSessionId,
      );
      recordSessionStateTrace({
        manager: this.terminalSessionManager,
        terminalSessionId: watched.terminalSessionId,
        input: {
          kind: "osc_program_status",
          panelId: panel.id,
          report: { state: "clear", id: "" },
        },
        env: { nowMs: Date.now() },
        outcome: !projectionsEqualForTrace(previousProjection, nextProjection)
          ? "applied"
          : "noop",
        reasonDetail: hadChildRecords ? "osc_child_cleared" : null,
        previousProjection,
        nextProjection,
        emittedEventKinds: !projectionsEqualForTrace(previousProjection, nextProjection)
          ? ["terminal_panel_updated"]
          : [],
      });
    }
  }

  private findProgramPanel(watched: WatchedTmuxPane) {
    return this.terminalSessionManager.listPanels(watched.terminalSessionId)
      .find(item => item.status === "running" && item.tmuxPaneId === watched.target.paneId);
  }

  async reconcileSessionLifecycle(watched: WatchedTmuxPane): Promise<boolean> {
    const isCurrent = () => !this.isDisposed() &&
      this.watchedPanes.get(resolvePaneWatcherKey(watched.terminalSessionId, watched.target.paneId)) === watched;
    const session = this.terminalSessionManager.getSession(watched.terminalSessionId);
    if (
      !isCurrent() || !session || !shouldWatchSession(session) ||
      !session.activeCommand ||
      isInteractiveShellLaunch(session.command, session.args)
    ) {
      return false;
    }

    let metadata: Awaited<ReturnType<TmuxService["readPaneMetadata"]>>;
    try {
      metadata = await this.tmuxService.readPaneMetadata(
        watched.target,
        session.command,
      );
    } catch {
      const hasSession = await this.tmuxService
        .hasSession(watched.target)
        .catch(() => true);
      if (hasSession) {
        return false;
      }
      metadata = null;
    }
    if (!isCurrent() || metadata?.activeCommand) {
      return false;
    }

    // Drain the final output before exit handling removes this watcher.
    await this.pollPane(watched);
    if (!isCurrent() || !shouldWatchSession(session)) return false;
    await this.terminalSessionManager.updateSessionMetadata(session.id, {
      cwd: session.cwd,
      activeCommand: null,
    });
    if (!isCurrent()) return false;
    const shouldFinalizeExit =
      this.tmuxLifecycleCoordinator?.shouldFinalizeNonInteractiveExit(
        session.id,
      ) ?? true;
    if (!shouldFinalizeExit) {
      await this.unwatchSession(session.id);
      return true;
    }
    this.terminalSessionManager.markExited(session.id);
    await this.unwatchSession(session.id);
    return true;
  }

  private async truncateTransportIfDrained(
    terminalSessionId: string,
    watched: WatchedTmuxPane,
  ): Promise<void> {
    const file = await lockTmuxOutputTransport(watched.filePath);
    if (!file) return;
    try {
      const latestStat = await file.stat();
      if (latestStat.size !== watched.offset) {
        if (
          latestStat.size <=
          this.maxTransportBytes * FORCE_TRUNCATE_TRANSPORT_BYTES_MULTIPLIER
        ) {
          return;
        }
        tmuxOutputLogger.warn("terminal.tmux.output-watch.transport-reset", {
          message:
            "Tmux output transport exceeded hard quota; pending output will be dropped",
          terminalSessionId,
          bytes: latestStat.size,
          maxBytes: this.maxTransportBytes,
        });
        await file.truncate(0);
        watched.offset = 0;
        watched.liveProgramOutputOffset = 0;
        this.invalidatePaneCursor(watched);
        watched.decoder.end();
        watched.decoder = new StringDecoder("utf8");
        return;
      }

      await file.truncate(0);
      watched.offset = 0;
      watched.liveProgramOutputOffset = 0;
      // Draining a transport file is not the end of the byte stream. Preserve a
      // partial UTF-8 character for the next writer append / poll.
    } finally {
      await file.close();
    }
  }
}
