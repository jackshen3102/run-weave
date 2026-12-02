import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import type {
  KillOrphanedTmuxSessionsOptions,
  TmuxCommand,
  TmuxLaunchCommand,
  TmuxRebuildAttempt,
  TmuxSessionInfo,
  TmuxTarget,
  TmuxPaneTarget,
} from "./types";
import { TMUX_PROMPT_READY_OPTION, TmuxRebuildLimitError } from "./types";
import { recordTerminalRebuildAttempt, TerminalRebuildLimitError } from "../runtime/recovery-policy";
import {
  INHERITED_OUTER_AGENT_ENV_KEYS,
  isNpmProcessEnvName,
} from "../runtime/env";
import { TmuxProcess } from "./process";
import {
  RUNWEAVE_TMUX_PREFIX,
  TMUX_RUNTIME_OPTION_ARGS,
  TMUX_SANITIZE_ENV_ARGS,
  formatShellCommand,
  isProcessExitCode,
  parsePositiveInteger,
  tmuxLogger,
} from "./internals";

export class TmuxSessionService extends TmuxProcess {
  async readPaneProcessId(target: TmuxPaneTarget): Promise<number> {
    const pane = await this.runTmux(["display-message", "-p", "-t", target.paneId, "#{pane_pid}"], target, { sensitiveOutput: true });
    return Number(pane.stdout.trim());
  }

  async textAttachmentProcessIdentity(target: TmuxPaneTarget): Promise<{ panePid: number; clientPids: number[] }> {
    const pane = await this.runTmux(["display-message", "-p", "-t", target.paneId, "#{pane_pid}"], target, { sensitiveOutput: true });
    const clients = await this.runTmux(["list-clients", "-t", target.sessionName, "-F", "#{client_pid}"], target, { sensitiveOutput: true });
    return { panePid: Number(pane.stdout.trim()), clientPids: clients.stdout.trim().split(/\s+/).filter(Boolean).map(Number) };
  }


  buildSessionName(terminalSessionId: string): string {
    const safeId = terminalSessionId
      .trim()
      .replace(/\.\.+/g, "-")
      .replace(/[^A-Za-z0-9_-]+/g, "-")
      .replace(/-+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 120);
    return `${RUNWEAVE_TMUX_PREFIX}${safeId || "terminal"}`;
  }

  buildTarget(terminalSessionId: string): TmuxTarget {
    return {
      sessionName: this.buildSessionName(terminalSessionId),
      socketPath: this.socketPath,
    };
  }

  async withSessionLock<T>(
    terminalSessionId: string,
    action: () => Promise<T>,
  ): Promise<T> {
    const previous =
      this.sessionLocks.get(terminalSessionId) ?? Promise.resolve();
    let releaseCurrent: () => void = () => undefined;
    const current = new Promise<void>((resolve) => {
      releaseCurrent = resolve;
    });
    const chained = previous.catch(() => undefined).then(() => current);
    this.sessionLocks.set(terminalSessionId, chained);

    await previous.catch(() => undefined);
    try {
      return await action();
    } finally {
      releaseCurrent();
      if (this.sessionLocks.get(terminalSessionId) === chained) {
        this.sessionLocks.delete(terminalSessionId);
      }
    }
  }

  async hasSession(target: TmuxTarget): Promise<boolean> {
    try {
      await this.runTmux(["has-session", "-t", target.sessionName], target);
      return true;
    } catch (error) {
      if (isProcessExitCode(error, 1)) {
        return false;
      }
      tmuxLogger.error("terminal.tmux.has-session.failed", {
        message: "Tmux has-session failed",
        sessionName: target.sessionName,
        socketPath: target.socketPath,
        error,
      });
      throw error;
    }
  }

  async sanitizeGlobalEnvironment(target: TmuxTarget): Promise<void> {
    let output: string;
    try {
      output = (
        await this.runTmux(["show-environment", "-g"], target)
      ).stdout;
    } catch (error) {
      if (isProcessExitCode(error, 1)) {
        return;
      }
      throw error;
    }

    const outerKeys: ReadonlySet<string> = new Set(INHERITED_OUTER_AGENT_ENV_KEYS);
    const names = output
      .split(/\r?\n/)
      .map((line) => {
        const separatorIndex = line.indexOf("=");
        return separatorIndex < 0 ? "" : line.slice(0, separatorIndex);
      })
      .filter((name) => isNpmProcessEnvName(name) || outerKeys.has(name));
    const args = names.flatMap((name) => [
      "set-environment",
      "-g",
      "-u",
      name,
      ";",
    ]);
    if (args.length > 0) {
      await this.runTmux(args.slice(0, -1), target);
    }
  }

  buildAttachCommand(
    target: TmuxTarget,
    cwd: string,
    launchCommand?: TmuxLaunchCommand,
    options?: { ignoreSize?: boolean },
  ): TmuxCommand {
    return {
      command: this.binary,
      args: [
        ...this.buildServerArgs(target.socketPath),
        // Both xterm.js and SwiftTerm consume OSC 8. Declare this on our VT
        // client so tmux preserves link targets through redraws and copy mode.
        "-T",
        "hyperlinks",
        ...TMUX_SANITIZE_ENV_ARGS,
        ...TMUX_RUNTIME_OPTION_ARGS,
        ";",
        "new-session",
        "-A",
        ...(options?.ignoreSize ? ["-f", "ignore-size"] : []),
        "-s",
        target.sessionName,
        "-c",
        cwd,
        ...(launchCommand ? [formatShellCommand(launchCommand)] : []),
      ],
    };
  }

  async createDetachedSession(
    target: TmuxTarget,
    cwd: string,
    launchCommand: TmuxLaunchCommand,
    beforeCommandLaunch?: () => Promise<void>,
  ): Promise<TmuxLaunchCommand & { fallbackReason?: string }> {
    const fallback = this.shellFallback(launchCommand);
    const shellIntegration = this.prepareShellIntegration(launchCommand);
    await this.runTmux(
      [
        ...TMUX_SANITIZE_ENV_ARGS,
        ...TMUX_RUNTIME_OPTION_ARGS,
        ";",
        "new-session",
        "-d",
        "-s",
        target.sessionName,
        ...shellIntegration.envArgs,
        ...this.buildLaunchEnvArgs(launchCommand.env),
        ...this.buildExtraEnvArgs(),
        "-c",
        cwd,
        // A bounded staging process keeps the pane alive while its startup
        // retention is installed; no user shell or queued input runs here.
        ...(fallback || beforeCommandLaunch ? ["/bin/sleep", "30"] : [formatShellCommand(launchCommand)]),
        ...(!fallback && !beforeCommandLaunch && shellIntegration.signalsPromptReady
          ? [";", "set-option", "-p", "-q", "-o", "-t", target.sessionName, TMUX_PROMPT_READY_OPTION, "pending"]
          : []),
      ],
      target,
    );
    try {
      if (!fallback) {
        if (beforeCommandLaunch) {
          await beforeCommandLaunch();
          await this.runTmux([
            ...(shellIntegration.signalsPromptReady
              ? ["set-option", "-p", "-q", "-t", target.sessionName, TMUX_PROMPT_READY_OPTION, "pending", ";"]
              : ["set-option", "-p", "-q", "-u", "-t", target.sessionName, TMUX_PROMPT_READY_OPTION, ";"]),
            "respawn-pane", "-k", "-t", target.sessionName, "-c", cwd, formatShellCommand(launchCommand),
          ], target);
        }
        return launchCommand;
      }
      const pane = await this.runTmux(["display-message", "-p", "-t", target.sessionName, "#{pane_id}"], target);
      return await this.startShellInPane({ ...target, paneId: pane.stdout.trim() }, cwd, launchCommand, fallback);
    } catch (error) {
      await this.killSession(target);
      throw error;
    }
  }

  async syncSessionEnvironment(
    target: TmuxTarget,
    env: Record<string, string | undefined>,
  ): Promise<void> {
    const args = Object.entries(env).flatMap(([key, value]) =>
      value
        ? ["set-environment", "-t", target.sessionName, key, value, ";"]
        : ["set-environment", "-t", target.sessionName, "-u", key, ";"],
    );
    if (args.length === 0) {
      return;
    }
    await this.runTmux(args.slice(0, -1), target);
  }

  async readSessionEnvironment(
    target: TmuxTarget,
  ): Promise<Record<string, string>> {
    const result = await this.runTmux(
      ["show-environment", "-t", target.sessionName],
      target,
    );
    return Object.fromEntries(
      result.stdout
        .split(/\r?\n/)
        .filter((line) => line && !line.startsWith("-"))
        .map((line) => {
          const separatorIndex = line.indexOf("=");
          return separatorIndex < 0
            ? [line, ""]
            : [line.slice(0, separatorIndex), line.slice(separatorIndex + 1)];
        }),
    );
  }

  async killSession(target: TmuxTarget): Promise<void> {
    try {
      await this.runTmux(["kill-session", "-t", target.sessionName], target);
    } catch (error) {
      if (isProcessExitCode(error, 1)) {
        return;
      }
      tmuxLogger.error("terminal.tmux.kill-session.failed", {
        message: "Tmux kill-session failed",
        sessionName: target.sessionName,
        socketPath: target.socketPath,
        error,
      });
    }
  }

  async killServer(socketPath = this.socketPath): Promise<void> {
    if (!existsSync(socketPath)) {
      return;
    }
    let stopped = false;
    try {
      await this.runTmux(["kill-server"], {
        sessionName: "server",
        socketPath,
      });
      stopped = true;
    } catch (error) {
      if (isProcessExitCode(error, 1)) {
        stopped = true;
      } else {
        tmuxLogger.error("terminal.tmux.kill-server.failed", {
          message: "Tmux kill-server failed",
          socketPath,
          error,
        });
      }
    }
    if (stopped) {
      try {
        await rm(socketPath, { force: true });
      } catch (error) {
        tmuxLogger.error("terminal.tmux.socket.remove.failed", {
          message: "Tmux socket removal failed",
          socketPath,
          error,
        });
      }
    }
  }

  async listSessions(socketPath = this.socketPath): Promise<TmuxSessionInfo[]> {
    try {
      const result = await this.runTmux(
        [
          "list-sessions",
          "-F",
          ["#{session_name}", "#{session_attached}", "#{session_windows}"].join(
            "\t",
          ),
        ],
        { sessionName: "server", socketPath },
      );
      return result.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => {
          const [sessionName = "", rawAttached = "0", rawWindows = "0"] =
            line.split("\t");
          return {
            sessionName,
            attachedClients: parsePositiveInteger(rawAttached),
            windows: parsePositiveInteger(rawWindows),
          };
        })
        .filter((session) =>
          session.sessionName.startsWith(RUNWEAVE_TMUX_PREFIX),
        );
    } catch (error) {
      if (isProcessExitCode(error, 1)) {
        return [];
      }
      throw error;
    }
  }

  async listOrphanedSessions(
    knownSessionNames: ReadonlySet<string>,
  ): Promise<TmuxSessionInfo[]> {
    const sessions = await this.listSessions();
    return sessions.filter(
      (session) => !knownSessionNames.has(session.sessionName),
    );
  }

  async killOrphanedSessions(
    knownSessionNames: ReadonlySet<string>,
    options?: KillOrphanedTmuxSessionsOptions,
  ): Promise<TmuxSessionInfo[]> {
    const orphanedSessions = (
      await this.listOrphanedSessions(knownSessionNames)
    ).filter(
      (session) => options?.includeAttached || session.attachedClients === 0,
    );
    for (const session of orphanedSessions) {
      await this.killSession({
        sessionName: session.sessionName,
        socketPath: this.socketPath,
      });
    }
    return orphanedSessions;
  }

  recordRebuildAttempt(terminalSessionId: string): TmuxRebuildAttempt {
    try {
      return recordTerminalRebuildAttempt(this.rebuildAttempts, terminalSessionId, this.now());
    } catch (error) {
      if (error instanceof TerminalRebuildLimitError)
        throw new TmuxRebuildLimitError(error.terminalSessionId, error.count, error.windowMs, error.maxAttempts);
      throw error;
    }
  }
}
