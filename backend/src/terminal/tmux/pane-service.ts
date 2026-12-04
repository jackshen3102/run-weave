import { open } from "node:fs/promises";
import { aiDiagnosticLog } from "../../diagnostic-logs/recorder";
import { logTerminalPerf } from "../runtime/perf-logging";
import type {
  TmuxKeySequenceItem,
  TmuxPaneInfo,
  TmuxPaneMetadata,
  TmuxPaneTarget,
  TmuxTarget,
} from "./types";
import {
  TMUX_AGENT_PREPARE_COMMAND_OPTION,
  TMUX_AGENT_PREPARE_EXIT_OPTION,
  TMUX_FALLBACK_CWD_OPTION,
  TMUX_MISSING_CWD_OPTION,
  TMUX_PROMPT_READY_OPTION,
} from "./types";
import { TmuxSessionService } from "./session-service";
import { waitForTmuxPaneReady, waitForZshPrompt } from "./zsh-prompt-readiness";
import { resolveTmuxOutputWriter } from "./output-transport";
import {
  CaptureHistoryLines,
  TMUX_METADATA_FIELD_SEPARATOR,
  delayAfterTmuxKey,
  describeTmuxInputChunk,
  formatShellCommand,
  normalizePaneCommand,
  parseNonNegativeInteger,
  parsePositiveInteger,
  resolvePaneActiveCommand,
  resolveTmuxTargetName,
  shellQuote,
  splitInputForSendKeys,
  tmuxLogger,
  truncateAnsiScrollbackToLimit,
} from "./internals";

// Hex arguments expand each byte; bound each command for tmux's IPC size limit.
const LiteralInputChunkBytes = 512;

export class TmuxPaneService extends TmuxSessionService {
  private readonly ansiHistoryInFlight = new Map<string, Promise<{ paneId: string; data: string; lineCount: number; sourceCols: number; durationMs: number }>>();
  async listPanes(target: TmuxTarget): Promise<TmuxPaneInfo[]> {
    const result = await this.runTmux(
      [
        "list-panes", "-t", target.sessionName, "-F",
        [
          "#{pane_id}", "#{pane_index}", "#{pane_current_path}",
          `#{${TMUX_MISSING_CWD_OPTION}}`, `#{${TMUX_FALLBACK_CWD_OPTION}}`,
          "#{@runweave_command}", "#{@runweave_panel_id}",
          `#{${TMUX_AGENT_PREPARE_COMMAND_OPTION}}`, `#{${TMUX_AGENT_PREPARE_EXIT_OPTION}}`,
          "#{pane_current_command}", "#{pane_active}",
          "#{pane_left}", "#{pane_top}", "#{pane_width}", "#{pane_height}",
          "#{window_width}", "#{window_height}", "#{pane_dead}",
        ].join(TMUX_METADATA_FIELD_SEPARATOR),
      ],
      target,
    );
    return result.stdout
      .split(/\r?\n/)
      .map((line) => line.trimEnd())
      .filter(Boolean)
      .flatMap((line) => {
        const [
          paneId = "", rawPaneIndex = "0", rawCwd = "", rawMissingCwd = "", rawFallbackCwd = "",
          rawRunweaveCommand = "", rawRunweavePanelId = "",
          rawAgentPrepareCommand = "", rawAgentPrepareExit = "",
          rawCommand = "", rawActive = "0",
          rawPaneLeft = "0", rawPaneTop = "0", rawPaneWidth = "0", rawPaneHeight = "0",
          rawWindowWidth = "0", rawWindowHeight = "0", rawPaneDead = "0",
        ] = line.split(TMUX_METADATA_FIELD_SEPARATOR);
        if (!paneId.startsWith("%") || rawPaneDead.trim() === "1") {
          return [];
        }
        const liveCwd = rawCwd.trim();
        const missingCwd = rawMissingCwd.trim() || null;
        const fallbackCwd = rawFallbackCwd.trim() || null;
        const cwd = missingCwd && fallbackCwd && liveCwd === fallbackCwd ? missingCwd : liveCwd;
        const activeCommand = resolvePaneActiveCommand(rawRunweaveCommand, rawCommand);
        return [{
          paneId,
          runweavePanelId: rawRunweavePanelId.trim() || null,
          agentPrepareCommand: rawAgentPrepareCommand.trim() || null,
          agentPrepareExit: rawAgentPrepareExit.trim() || null,
          paneIndex: parsePositiveInteger(rawPaneIndex),
          cwd,
          liveCwd,
          missingCwd,
          fallbackCwd,
          activeCommand: activeCommand.command,
          activeCommandSource: activeCommand.source,
          paneCommand: normalizePaneCommand(rawCommand),
          active: rawActive === "1",
          paneLeft: parseNonNegativeInteger(rawPaneLeft),
          paneTop: parseNonNegativeInteger(rawPaneTop),
          paneWidth: parseNonNegativeInteger(rawPaneWidth),
          paneHeight: parseNonNegativeInteger(rawPaneHeight),
          windowWidth: parseNonNegativeInteger(rawWindowWidth),
          windowHeight: parseNonNegativeInteger(rawWindowHeight),
        }];
      });
  }

  async splitPane(
    target: TmuxPaneTarget,
    params: {
      direction: "right" | "down";
      cwd: string;
      command?: string;
      args?: string[];
      env?: Record<string, string | undefined>;
    },
  ): Promise<TmuxPaneTarget & { launch?: { command: string; args: string[] } }> {
    const launch = params.command ? { command: params.command, args: params.args ?? [], env: params.env } : undefined;
    const fallback = launch ? this.shellFallback(launch) : null;
    const shellIntegration = launch ? this.prepareShellIntegration(launch) : { envArgs: [], signalsPromptReady: false };
    const result = await this.runTmux(
      [
        "split-window",
        ...(fallback ? ["-d"] : []),
        params.direction === "right" ? "-h" : "-v",
        "-P",
        "-F",
        "#{pane_id}",
        ...shellIntegration.envArgs,
        "-t",
        target.paneId,
        "-c",
        params.cwd,
        ...(fallback ? [""] : launch ? [formatShellCommand(launch)] : []),
      ],
      target,
    );
    const paneId = result.stdout.trim();
    if (!paneId.startsWith("%")) {
      throw new Error(`tmux split did not return a pane id: ${paneId}`);
    }
    const launchTarget = { ...target, paneId };
    if (!fallback && shellIntegration.signalsPromptReady) {
      await this.runTmux(["set-option", "-p", "-q", "-o", "-t", paneId, TMUX_PROMPT_READY_OPTION, "pending"], target).catch(() => undefined);
    }
    const actual = fallback && launch ? await this.startShellInPane(launchTarget, params.cwd, launch, fallback) : undefined;
    return { ...launchTarget, ...(actual ? { launch: { command: actual.command, args: actual.args } } : {}) };
  }

  async respawnPane(
    target: TmuxPaneTarget,
    params: {
      cwd: string;
      command: string;
      args?: string[];
      env?: Record<string, string | undefined>;
    },
  ): Promise<void> {
    const shellIntegration = this.prepareShellIntegration({ command: params.command, args: params.args ?? [], env: params.env });
    await this.runTmux(
      [
        ...(shellIntegration.signalsPromptReady
          ? ["set-option", "-p", "-q", "-t", target.paneId, TMUX_PROMPT_READY_OPTION, "pending", ";"]
          : ["set-option", "-p", "-q", "-u", "-t", target.paneId, TMUX_PROMPT_READY_OPTION, ";"]),
        "respawn-pane",
        "-k",
        "-t",
        target.paneId,
        "-c",
        params.cwd,
        ...shellIntegration.envArgs,
        formatShellCommand({
          command: params.command,
          args: params.args ?? [],
          env: params.env,
        }),
      ],
      target,
    );
  }

  async readSelectedPane(target: TmuxTarget): Promise<string | null> {
    try {
      const result = await this.runTmux(
        ["display-message", "-p", "-t", target.sessionName, "#{pane_id}"],
        target,
      );
      const paneId = result.stdout.trim();
      return paneId.startsWith("%") ? paneId : null;
    } catch {
      return null;
    }
  }

  async selectPane(target: TmuxPaneTarget): Promise<void> {
    await this.runTmux(["select-pane", "-t", target.paneId], target);
  }

  async setPanePanelId(target: TmuxPaneTarget, panelId: string): Promise<void> {
    await this.runTmux(
      ["set-option", "-p", "-t", target.paneId, "@runweave_panel_id", panelId],
      target,
    );
  }

  async setPaneOption(
    target: TmuxPaneTarget,
    name: string,
    value: string,
  ): Promise<void> {
    await this.runTmux(
      ["set-option", "-p", "-t", target.paneId, name, value],
      target,
    );
  }

  async unsetPaneOption(
    target: TmuxPaneTarget,
    name: string,
  ): Promise<void> {
    await this.runTmux(
      ["set-option", "-p", "-u", "-t", target.paneId, name],
      target,
    );
  }

  async readPaneOption(
    target: TmuxPaneTarget,
    name: string,
  ): Promise<string | null> {
    try {
      const result = await this.runTmux(
        ["show-options", "-p", "-v", "-t", target.paneId, name],
        target,
      );
      return result.stdout.trim() || null;
    } catch {
      return null;
    }
  }

  async killPane(target: TmuxPaneTarget): Promise<void> {
    await this.runTmux(["kill-pane", "-t", target.paneId], target);
  }

  /**
   * Nudge a pane's shared divider by `cells` cells. `-R`/`-L` grow/shrink the
   * target pane's right edge (vertical divider) and `-D`/`-U` its bottom edge
   * (horizontal divider) - the dividers the frontend resize handles drag in a
   * main-vertical layout.
   */
  async resizePane(
    target: TmuxPaneTarget,
    params: { direction: "left" | "right" | "up" | "down"; cells: number },
  ): Promise<void> {
    const cells = Math.trunc(params.cells);
    if (cells <= 0) {
      return;
    }
    const resizeFlag = {
      right: "-R",
      left: "-L",
      down: "-D",
      up: "-U",
    }[params.direction];
    await this.runTmux(
      ["resize-pane", "-t", target.paneId, resizeFlag, String(cells)],
      target,
    );
  }

  /**
   * Normalize a window into a main-vertical layout: the main pane (index 0)
   * on the left at `mainPaneWidthPercent`, remaining panes stacked evenly on
   * the right. Used after pane splits so the main terminal keeps
   * a stable 50% width instead of the uneven residue left by sequential splits.
   */
  async applyMainVerticalLayout(
    target: TmuxTarget,
    mainPaneWidthPercent = 50,
  ): Promise<void> {
    await this.runTmux(
      [
        "set-window-option",
        "-t",
        target.sessionName,
        "main-pane-width",
        `${mainPaneWidthPercent}%`,
      ],
      target,
    );
    await this.runTmux(
      ["select-layout", "-t", target.sessionName, "main-vertical"],
      target,
    );
  }

  async sendInput(
    target: TmuxTarget | TmuxPaneTarget,
    data: string,
  ): Promise<void> {
    const chunks = splitInputForSendKeys(data);
    const tmuxTarget = resolveTmuxTargetName(target);
    aiDiagnosticLog("terminal tmux send-input started", {
      tmuxSessionName: target.sessionName,
      socketPath: target.socketPath,
      tmuxTarget,
      chunkCount: chunks.length,
      inputByteLength: Buffer.byteLength(data, "utf8"),
      inputCharLength: data.length,
      isEscapeOnly: data === "\u001b",
    });
    for (const chunk of chunks) {
      if (chunk.type === "enter") {
        aiDiagnosticLog("terminal tmux send-key", {
          tmuxSessionName: target.sessionName,
          keyMode: "key",
          key: "Enter",
          chunk: describeTmuxInputChunk(chunk),
        });
        await this.runTmux(["send-keys", "-t", tmuxTarget, "Enter"], target);
        continue;
      }
      if (chunk.value) {
        aiDiagnosticLog("terminal tmux send-key", {
          tmuxSessionName: target.sessionName,
          keyMode: "literal",
          chunk: describeTmuxInputChunk(chunk),
        });
        await this.runTmux(
          ["send-keys", "-t", tmuxTarget, "-l", "--", chunk.value],
          target,
        );
      }
    }
  }

  async writePaneOutput(
    target: TmuxPaneTarget,
    data: string,
  ): Promise<void> {
    const result = await this.runTmux(
      ["display-message", "-p", "-t", target.paneId, "#{pane_tty}"],
      target,
    );
    const ttyPath = result.stdout.trim();
    if (!ttyPath.startsWith("/dev/")) {
      throw new Error(`tmux pane tty is unavailable: ${target.paneId}`);
    }
    const tty = await open(ttyPath, "w");
    try {
      await tty.writeFile(data);
    } finally {
      await tty.close();
    }
  }

  async sendKeySequence(
    target: TmuxTarget | TmuxPaneTarget,
    sequence: TmuxKeySequenceItem[],
  ): Promise<void> {
    const tmuxTarget = resolveTmuxTargetName(target);
    aiDiagnosticLog("terminal tmux send-key-sequence started", {
      tmuxSessionName: target.sessionName,
      socketPath: target.socketPath,
      tmuxTarget,
      itemCount: sequence.length,
    });
    for (const item of sequence) {
      if (item.type === "key") {
        aiDiagnosticLog("terminal tmux send-key", {
          tmuxSessionName: target.sessionName,
          keyMode: "key",
          key: item.key,
        });
        await this.runTmux(["send-keys", "-t", tmuxTarget, item.key], target);
        await delayAfterTmuxKey(item.delayAfterMs);
        continue;
      }
      if (item.value) {
        aiDiagnosticLog("terminal tmux send-key", {
          tmuxSessionName: target.sessionName,
          keyMode: "literal",
          chunk: describeTmuxInputChunk({
            type: "text",
            value: item.value,
          }),
        });
        // -l still passes characters through extended-key encoding, which can
        // discard LF. -H marks each UTF-8 byte literal, including paste markers.
        const bytes = Buffer.from(item.value, "utf8");
        for (let offset = 0; offset < bytes.length; offset += LiteralInputChunkBytes) {
          const chunk = bytes.subarray(offset, offset + LiteralInputChunkBytes);
          await this.runTmux(
            ["send-keys", "-t", tmuxTarget, "-H",
              ...Array.from(chunk, (byte) => byte.toString(16).padStart(2, "0"))],
            target,
          );
        }
      }
      await delayAfterTmuxKey(item.delayAfterMs);
    }
  }

  async cancelCopyMode(
    target: TmuxTarget | TmuxPaneTarget,
    options: { strict?: boolean } = {},
  ): Promise<void> {
    const tmuxTarget = resolveTmuxTargetName(target);
    aiDiagnosticLog("terminal tmux cancel-copy-mode requested", {
      tmuxSessionName: target.sessionName,
      socketPath: target.socketPath,
      tmuxTarget,
    });
    try {
      await this.runTmux(
        ["send-keys", "-t", tmuxTarget, "-X", "cancel"],
        target,
      );
    } catch (error) {
      if (
        /not in a mode/i.test(
          error instanceof Error ? error.message : String(error),
        )
      ) {
        return;
      }
      tmuxLogger.warn("terminal.tmux.cancel-copy-mode.failed", {
        message: "Failed to cancel tmux copy mode",
        sessionName: target.sessionName,
        socketPath: target.socketPath,
        tmuxTarget,
        error,
      });
      if (options.strict) throw error;
    }
  }

  /** Capture all retained history of this exact pane, without ANSI output. */
  async capturePaneSnapshot(target: TmuxPaneTarget): Promise<string> {
    if (!/^%\d+$/.test(target.paneId)) throw new Error("Invalid pane target");
    const result = await this.runTmux(
      ["capture-pane", "-p", "-J", "-S", "-", "-t", target.paneId],
      target,
      { sensitiveOutput: true },
    );
    return result.stdout.replace(/\r\n/g, "\n").replace(/\n$/, "");
  }

  /** Capture bounded history with ANSI styles and joined soft wraps (-e -J -p), singleflight per pane. */
  async capturePaneAnsiHistory(target: TmuxPaneTarget, historyLines = CaptureHistoryLines) {
    if (!/^%\d+$/.test(target.paneId)) throw new Error("Invalid pane target");
    const flightKey = `${target.socketPath ?? "default"}:${target.paneId}:${historyLines}`;
    const existing = this.ansiHistoryInFlight.get(flightKey);
    if (existing) return existing;
    const operation = (async () => {
      const startedAt = performance.now();
      const [result, rawCols] = await Promise.all([
        this.runTmux(["capture-pane", "-e", "-J", "-p", "-S", `-${historyLines}`, "-t", target.paneId], target, { sensitiveOutput: true }),
        this.readPaneWidth(target),
      ]);
      const sourceCols = rawCols ?? 80;
      const truncated = truncateAnsiScrollbackToLimit(result.stdout, undefined, historyLines);
      const durationMs = Number((performance.now() - startedAt).toFixed(2));
      logTerminalPerf("terminal.tmux.capture-pane-ansi", {
        sessionName: target.sessionName, paneId: target.paneId, durationMs, historyLines, sourceCols, lineCount: truncated.lineCount,
        bytes: Buffer.byteLength(truncated.data, "utf8"),
      });
      return { paneId: target.paneId, data: truncated.data, lineCount: truncated.lineCount, sourceCols, durationMs };
    })();
    this.ansiHistoryInFlight.set(flightKey, operation);
    try { return await operation; } finally { if (this.ansiHistoryInFlight.get(flightKey) === operation) this.ansiHistoryInFlight.delete(flightKey); }
  }

  async capturePane(
    target: TmuxTarget | TmuxPaneTarget,
    historyLines = CaptureHistoryLines,
    options?: { joinWrappedLines?: boolean },
  ): Promise<{ data: string; durationMs: number; sourceCols?: number }> {
    const startedAt = performance.now();
    const tmuxTarget = resolveTmuxTargetName(target);
    const joinWrappedLines = options?.joinWrappedLines !== false;
    const [result, sourceCols] = await Promise.all([
      this.runTmux(
        [
          "capture-pane",
          "-p",
          ...(joinWrappedLines ? ["-J"] : []),
          "-S",
          `-${historyLines}`,
          "-t",
          tmuxTarget,
        ],
        target,
      ),
      this.readPaneWidth(target),
    ]);
    const durationMs = Number((performance.now() - startedAt).toFixed(2));
    logTerminalPerf("terminal.tmux.capture-pane", {
      sessionName: target.sessionName, durationMs, historyLines, sourceCols, bytes: Buffer.byteLength(result.stdout, "utf8"),
    });
    return { data: result.stdout, durationMs, sourceCols };
  }

  async readPaneMetadata(
    target: TmuxTarget | TmuxPaneTarget,
    shellCommand?: string,
  ): Promise<TmuxPaneMetadata | null> {
    const tmuxTarget = resolveTmuxTargetName(target);
    const result = await this.runTmux(
      [
        "display-message", "-p", "-t", tmuxTarget,
        [
          "#{pane_current_path}", `#{${TMUX_MISSING_CWD_OPTION}}`, `#{${TMUX_FALLBACK_CWD_OPTION}}`,
          "#{@runweave_command}", "#{pane_current_command}",
        ].join(TMUX_METADATA_FIELD_SEPARATOR),
      ],
      target,
    );
    const [rawCwd = "", rawMissingCwd = "", rawFallbackCwd = "", rawRunweaveCommand = "", rawCommand = ""] =
      result.stdout.replace(/\r?\n$/, "").split(TMUX_METADATA_FIELD_SEPARATOR);
    const liveCwd = rawCwd.trim();
    if (!liveCwd) return null;
    const missingCwd = rawMissingCwd.trim() || null;
    const fallbackCwd = rawFallbackCwd.trim() || null;
    const cwd = missingCwd && fallbackCwd && liveCwd === fallbackCwd ? missingCwd : liveCwd;
    const activeCommand = resolvePaneActiveCommand(rawRunweaveCommand, rawCommand, shellCommand);
    return {
      cwd, liveCwd, missingCwd, fallbackCwd,
      activeCommand: activeCommand.command, activeCommandSource: activeCommand.source,
      paneCommand: normalizePaneCommand(rawCommand),
    };
  }

  async pipePaneOutput(
    target: TmuxTarget | TmuxPaneTarget,
    outputPath: string,
  ): Promise<void> {
    const tmuxTarget = resolveTmuxTargetName(target);
    const writer = await resolveTmuxOutputWriter();
    await this.runTmux(
      ["pipe-pane", "-t", tmuxTarget, `exec ${shellQuote(writer)} ${shellQuote(outputPath)}`],
      target,
    );
  }

  async stopPaneOutputPipe(target: TmuxTarget | TmuxPaneTarget): Promise<void> {
    await this.runTmux(
      ["pipe-pane", "-t", resolveTmuxTargetName(target)],
      target,
    );
  }

  private async readPaneWidth(
    target: TmuxTarget | TmuxPaneTarget,
  ): Promise<number | undefined> {
    try {
      const tmuxTarget = resolveTmuxTargetName(target);
      const result = await this.runTmux(
        ["display-message", "-p", "-t", tmuxTarget, "#{pane_width}"],
        target,
      );
      const width = Number.parseInt(result.stdout.trim(), 10);
      return Number.isFinite(width) && width > 0 ? width : undefined;
    } catch {
      return undefined;
    }
  }

  waitForZshPrompt(target: TmuxPaneTarget, operationId: string): Promise<void> {
    return waitForZshPrompt(operationId, () => this.runTmux(["display-message", "-p", "-t", target.paneId, "#{@runweave_zsh_prompt_operation}"], target));
  }
  waitForPaneReady(target: TmuxTarget): Promise<void> {
    const tmuxTarget = resolveTmuxTargetName(target);
    return waitForTmuxPaneReady(
      target,
      async () => {
        const result = await this.runTmux(["display-message", "-p", "-t", tmuxTarget, `#{${TMUX_PROMPT_READY_OPTION}}\t#{pane_dead}`], target, { sensitiveOutput: true });
        const [promptReady = "", paneDead = "0"] = result.stdout.trimEnd().split("\t");
        return { promptReady: promptReady.trim(), paneDead: paneDead.trim() === "1" };
      },
      async () =>
        (
          await this.runTmux(
            ["capture-pane", "-p", "-S", "-80", "-t", tmuxTarget],
            target,
            { sensitiveOutput: true },
          )
        ).stdout,
    );
  }
}
