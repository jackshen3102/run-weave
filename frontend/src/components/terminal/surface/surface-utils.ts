export const TERMINAL_RESIZE_DEBOUNCE_MS = 120;
export const DEFERRED_OUTPUT_BACKGROUND_FLUSH_CHARS = 128 * 1024;
export const IME_COMMIT_WINDOW_MS = 250;

export interface TerminalImeCommit {
  data: string;
  at: number;
  forwarded: boolean;
}



export interface TerminalSearchResults {
  resultCount: number;
  resultIndex: number;
}

export interface TerminalSearchOptions {
  caseSensitive: boolean;
  wholeWord: boolean;
  regex: boolean;
}

export type SearchDirection = "next" | "previous";

export function isTerminalPerfProbeEnabled(): boolean {
  const target = window as unknown as {
    __terminalPerfProbeEvents?: unknown[];
  };
  return Array.isArray(target.__terminalPerfProbeEvents);
}

export function recordTerminalPerfProbeEvent(
  event: string,
  data: string,
  details: Record<string, unknown>,
): void {
  const target = window as unknown as {
    __terminalPerfProbeEvents?: Array<{
      event: string;
      at: number;
      details: Record<string, unknown>;
    }>;
  };
  if (!target.__terminalPerfProbeEvents) {
    return;
  }

  const matches = data.match(/BV_[A-Za-z0-9_-]+/g);
  if (!matches) {
    return;
  }

  const seen = new Set<string>();
  const at = performance.now();
  for (const probeText of matches) {
    if (seen.has(probeText)) {
      continue;
    }
    seen.add(probeText);
    target.__terminalPerfProbeEvents.push({
      event,
      at,
      details: {
        ...details,
        probeText,
      },
    });
  }
}

export function resolveMobileBeforeInputData(
  event: InputEvent,
  helperTextarea: HTMLTextAreaElement,
): string | null {
  if (
    event.inputType === "insertText" ||
    event.inputType === "insertReplacementText" ||
    event.inputType === "insertCompositionText" ||
    event.inputType === "insertFromPaste"
  ) {
    return (event.data ?? helperTextarea.value) || null;
  }

  if (
    event.inputType === "insertLineBreak" ||
    event.inputType === "insertParagraph"
  ) {
    return "\r";
  }

  if (event.inputType === "deleteContentBackward") {
    return "\u007f";
  }

  if (event.inputType === "deleteContentForward") {
    return "\u001b[3~";
  }

  return null;
}
