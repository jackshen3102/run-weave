import { TmuxScrollService } from "./scroll-service";
import type { TmuxTarget } from "./types";

export type {
  KillOrphanedTmuxSessionsOptions,
  TmuxAvailability,
  TmuxCommand,
  TmuxExecFile,
  TmuxKeySequenceItem,
  TmuxLaunchCommand,
  TmuxPaneInfo,
  TmuxPaneMetadata,
  TmuxPaneTarget,
  TmuxRebuildAttempt,
  TmuxServiceOptions,
  TmuxSessionInfo,
  TmuxTarget,
} from "./types";
export {
  TMUX_AGENT_PREPARE_COMMAND_OPTION,
  TMUX_AGENT_PREPARE_EXIT_OPTION,
  TMUX_FALLBACK_CWD_OPTION,
  TMUX_MISSING_CWD_OPTION,
  TmuxRebuildLimitError,
} from "./types";

export class TmuxService extends TmuxScrollService {
  async readWindowLayout(target: TmuxTarget): Promise<string | null> {
    try {
      const result = await this.runTmux(
        ["display-message", "-p", "-t", target.sessionName, "#{window_layout}"],
        target,
      );
      const layout = result.stdout.trim();
      return layout || null;
    } catch {
      return null;
    }
  }

  async applyWindowLayout(target: TmuxTarget, layout: string): Promise<void> {
    const trimmed = layout.trim();
    if (!trimmed) {
      await this.applyMainVerticalLayout(target);
      return;
    }
    try {
      await this.runTmux(
        ["select-layout", "-t", target.sessionName, trimmed],
        target,
      );
    } catch {
      await this.applyMainVerticalLayout(target);
    }
  }
}
