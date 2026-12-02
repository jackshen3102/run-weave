import {
  InteractivePaneReadyMinWaitMs,
  InteractivePaneReadyShellTimeoutMs,
  InteractivePaneReadyStableMs,
  InteractivePaneReadyTimeoutMs,
  delay,
  tmuxLogger,
} from "./internals";
import type { TmuxTarget } from "./types";

export async function waitForZshPrompt(
  operationId: string,
  readPromptOperation: () => Promise<{ stdout: string }>,
): Promise<void> {
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    const result = await readPromptOperation();
    if (result.stdout.trim() === operationId) return;
    await delay(250);
  }
  throw new Error("Timed out waiting for the terminal zsh prompt before Agent launch");
}

export async function waitForTmuxPaneReady(
  target: TmuxTarget,
  probePromptState: () => Promise<{ promptReady: string; paneDead: boolean }>,
  capturePaneText: () => Promise<string>,
): Promise<void> {
  const startedAt = Date.now();
  let lastCapture = "";
  let stableSince = 0;
  let waitingForShellPrompt = false;
  let effectiveTimeoutMs = InteractivePaneReadyTimeoutMs;

  while (Date.now() - startedAt < effectiveTimeoutMs) {
    try {
      const state = await probePromptState();
      if (state.promptReady === "1" || state.paneDead) {
        return;
      }
      if (state.promptReady === "pending") {
        waitingForShellPrompt = true;
        effectiveTimeoutMs = InteractivePaneReadyShellTimeoutMs;
        await delay(100);
        continue;
      }
    } catch {
      // Fall through to capture stability probing when option probing fails.
    }

    if (waitingForShellPrompt) {
      await delay(100);
      continue;
    }

    try {
      const currentCapture = (await capturePaneText()).trimEnd();
      if (currentCapture && currentCapture === lastCapture) {
        if (stableSince === 0) {
          stableSince = Date.now();
        }
        if (
          Date.now() - startedAt >= InteractivePaneReadyMinWaitMs &&
          Date.now() - stableSince >= InteractivePaneReadyStableMs
        ) {
          return;
        }
      } else {
        lastCapture = currentCapture;
        stableSince = 0;
      }
    } catch {
      stableSince = 0;
    }
    await delay(100);
  }
  tmuxLogger.warn("terminal.tmux.wait-pane-ready.timeout", {
    message: "Tmux pane ready wait timed out",
    sessionName: target.sessionName,
    socketPath: target.socketPath,
    timeoutMs: effectiveTimeoutMs,
    waitingForShellPrompt,
  });
}
