import { useMemoizedFn } from "ahooks";
import { useEffect, useRef, type Dispatch, type SetStateAction } from "react";
import type { TerminalOutputDelivery } from "../../../features/terminal/connection/output-recovery";
import { recordPerfTelemetry } from "../../../features/diagnostic-logs/quality-uploader";
import type { Terminal } from "@xterm/xterm";
import { isTerminalAtBottom, writeTerminalOutput } from "@runweave/common/terminal";
import type { TerminalModeState } from "@runweave/shared/terminal/websocket";
import {
  logTerminalPerf,
  summarizeTerminalChunk,
} from "../../../features/terminal/output/performance";
import { filterBrowserHandledTerminalOutput } from "../../../features/terminal/output/filter";
import {
  DEFERRED_OUTPUT_BACKGROUND_FLUSH_CHARS,
  isTerminalPerfProbeEnabled,
  recordTerminalPerfProbeEvent,
} from "./surface-utils";

type MutableRef<T> = {
  current: T;
};

const SYNCHRONIZED_OUTPUT_START = "\u001b[?2026h";
const SYNCHRONIZED_OUTPUT_END = "\u001b[?2026l";
const BRACKETED_PASTE_MODE_ENABLE = "\u001b[?2004h";
const BRACKETED_PASTE_MODE_DISABLE = "\u001b[?2004l";
const OUTPUT_PAINT_SAMPLE_INTERVAL_MS = 60_000;
const OUTPUT_PAINT_MAX_WAIT_MS = 5_000;
let lastOutputPaintSampleAt = 0;

interface DeferredTerminalSnapshot {
  data: string;
  modes?: TerminalModeState;
}

function wrapSynchronizedOutput(data: string): string {
  return `${SYNCHRONIZED_OUTPUT_START}${data}${SYNCHRONIZED_OUTPUT_END}`;
}

function preserveTerminalFrame(
  terminal: Terminal,
  terminalSessionId: string,
  terminalFrameRef: MutableRef<HTMLElement | null>,
): () => void {
  const screen = terminal.element?.querySelector<HTMLElement>(".xterm-screen");
  const rows = screen?.querySelector<HTMLElement>(
    ".xterm-rows:not([data-terminal-frame-overlay])",
  );
  if (rows?.textContent) {
    terminalFrameRef.current = rows.cloneNode(true) as HTMLElement;
  }
  const sourceRows = rows?.textContent ? rows : terminalFrameRef.current;
  if (!screen || !sourceRows?.textContent) {
    logTerminalPerf("terminal.frame.preserve.skipped", {
      terminalSessionId,
      hasScreen: Boolean(screen),
      rowTextLength: rows?.textContent?.length ?? 0,
    });
    return () => undefined;
  }

  const overlay = sourceRows.cloneNode(true) as HTMLElement;
  overlay.dataset.terminalFrameOverlay = "true";
  overlay.setAttribute("aria-hidden", "true");
  Object.assign(overlay.style, {
    position: "absolute",
    inset: "0",
    zIndex: "4",
    width: "100%",
    height: "100%",
    overflow: "hidden",
    pointerEvents: "none",
    backgroundColor: terminal.options.theme?.background ?? "#0b1220",
  });
  screen.appendChild(overlay);
  logTerminalPerf("terminal.frame.preserved", {
    terminalSessionId,
    rowTextLength: sourceRows.textContent.length,
  });

  return () => {
    overlay.remove();
  };
}

function releaseTerminalFrameAfterPaint(release: () => void): void {
  requestAnimationFrame(() => {
    requestAnimationFrame(release);
  });
}

interface UseTerminalOutputStreamOptions {
  apiBase?: string;
  onLocalReset: () => void;
  activeRef: MutableRef<boolean>;
  deferredOutputRef: MutableRef<string>;
  deferredSnapshotRef: MutableRef<DeferredTerminalSnapshot | null>;
  hasDeferredOutputRef: MutableRef<boolean>;
  hasRenderedSnapshotRef: MutableRef<boolean>;
  lastInputSentAtRef: MutableRef<number | null>;
  outputSequenceRef: MutableRef<number>;
  refreshTerminalViewportRef: MutableRef<(() => void) | null>;
  requiresSnapshotRestoreRef: MutableRef<boolean>;
  setHasNewOutputBelow: Dispatch<SetStateAction<boolean>>;
  setTerminalAtBottom: Dispatch<SetStateAction<boolean>>;
  setTmuxScrollbackActive: Dispatch<SetStateAction<boolean>>;
  terminalRef: MutableRef<Terminal | null>;
  terminalFrameRef: MutableRef<HTMLElement | null>;
  terminalSessionId: string;
  websocketContentVersionRef: MutableRef<number>;
}

export function useTerminalOutputStream({
  apiBase,
  onLocalReset,
  activeRef,
  deferredOutputRef,
  deferredSnapshotRef,
  hasDeferredOutputRef,
  hasRenderedSnapshotRef,
  lastInputSentAtRef,
  outputSequenceRef,
  refreshTerminalViewportRef,
  requiresSnapshotRestoreRef,
  setHasNewOutputBelow,
  setTerminalAtBottom,
  setTmuxScrollbackActive,
  terminalRef,
  terminalFrameRef,
  terminalSessionId,
  websocketContentVersionRef,
}: UseTerminalOutputStreamOptions) {
  const networkWrites = useRef(Promise.resolve());
  const unmountedRef = useRef(false);
  const paintSamplePendingRef = useRef(false);
  const paintSampleGenerationRef = useRef(0);
  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      paintSamplePendingRef.current = false;
      paintSampleGenerationRef.current += 1;
    };
  }, []);
  const maybeSampleOutputPaint = useMemoizedFn(
    (renderStartedAt: number, renderedAt: number) => {
      if (
        !apiBase ||
        unmountedRef.current ||
        paintSamplePendingRef.current ||
        !activeRef.current ||
        document.visibilityState !== "visible"
      ) {
        return;
      }
      const now = Date.now();
      if (now - lastOutputPaintSampleAt < OUTPUT_PAINT_SAMPLE_INTERVAL_MS) {
        return;
      }
      lastOutputPaintSampleAt = now;
      paintSamplePendingRef.current = true;
      const generation = ++paintSampleGenerationRef.current;
      const writeMs = Math.max(0, Math.round(renderedAt - renderStartedAt));
      const cancelIfInvalid = () =>
        unmountedRef.current ||
        paintSampleGenerationRef.current !== generation ||
        !activeRef.current ||
        document.visibilityState !== "visible";
      requestAnimationFrame(() => {
        if (cancelIfInvalid()) {
          paintSamplePendingRef.current = false;
          return;
        }
        requestAnimationFrame(() => {
          paintSamplePendingRef.current = false;
          if (cancelIfInvalid()) return;
          const totalMs = Math.round(performance.now() - renderStartedAt);
          if (totalMs < 0 || totalMs > OUTPUT_PAINT_MAX_WAIT_MS) return;
          recordPerfTelemetry(apiBase, {
            kind: "terminal_output_paint",
            terminalSessionId,
            writeMs,
            paintMs: Math.max(writeMs, totalMs),
          });
        });
      });
    },
  );
  const enqueueNetworkWrite = useMemoizedFn((work: () => Promise<void>) => {
    networkWrites.current = networkWrites.current.then(work, work);
  });
  const enqueueResize = useMemoizedFn((resize: () => void) => {
    // A fit must not change the grid while a snapshot/output write is pending.
    // Include legacy writes in the barrier, as they do not use networkWrites.
    enqueueNetworkWrite(
      () => new Promise<void>((resolve) => {
        const terminal = terminalRef.current;
        if (!terminal) {
          resolve();
          return;
        }
        terminal.write("", () => {
          try {
            resize();
          } finally {
            resolve();
          }
        });
      }),
    );
  });
  const renderTerminalSnapshot = useMemoizedFn(
    (
      data: string,
      modes?: TerminalModeState,
      delivery?: TerminalOutputDelivery,
    ) => {
      if (!delivery) onLocalReset();
      const nextChunk = filterBrowserHandledTerminalOutput(data);
      const terminal = terminalRef.current;
      if (!terminal) {
        delivery?.commit(false);
        return;
      }
      setTerminalAtBottom(true);
      setHasNewOutputBelow(false);
      setTmuxScrollbackActive(false);

      logTerminalPerf("terminal.snapshot.received", {
        terminalSessionId,
        ...summarizeTerminalChunk(nextChunk),
      });

      hasRenderedSnapshotRef.current = true;
      hasDeferredOutputRef.current = false;
      deferredOutputRef.current = "";
      deferredSnapshotRef.current = null;
      requiresSnapshotRestoreRef.current = false;

      const releaseTerminalFrame = preserveTerminalFrame(
        terminal,
        terminalSessionId,
        terminalFrameRef,
      );
      const bracketedPasteMode =
        modes?.bracketedPasteMode ?? terminal.modes.bracketedPasteMode;
      terminal.reset();
      const localSize = { cols: terminal.cols, rows: terminal.rows };
      if (delivery?.cols && delivery.rows)
        terminal.resize(delivery.cols, delivery.rows);
      const renderStartedAt = performance.now();
      writeTerminalOutput(
        terminal,
        `${wrapSynchronizedOutput(nextChunk)}${
          bracketedPasteMode
            ? BRACKETED_PASTE_MODE_ENABLE
            : BRACKETED_PASTE_MODE_DISABLE
        }`,
        () => {
          if (delivery?.cols && delivery.rows && delivery.resizeMode !== "ordered")
            terminal.resize(localSize.cols, localSize.rows);
          delivery?.commit();
          logTerminalPerf("terminal.snapshot.rendered", {
            terminalSessionId,
            renderDurationMs: Number(
              (performance.now() - renderStartedAt).toFixed(2),
            ),
            ...summarizeTerminalChunk(nextChunk),
          });
          terminal.scrollToBottom();
          setTerminalAtBottom(true);
          setHasNewOutputBelow(false);
          setTmuxScrollbackActive(false);
          refreshTerminalViewportRef.current?.();
          releaseTerminalFrameAfterPaint(releaseTerminalFrame);
        },
      );
    },
  );

  const flushDeferredOutputInBackground = useMemoizedFn((data: string) => {
    const terminal = terminalRef.current;
    if (!terminal) {
      deferredOutputRef.current += data;
      return;
    }

    const deferredSnapshot = deferredSnapshotRef.current;
    const deferredOutput = `${deferredOutputRef.current}${data}`;
    deferredOutputRef.current = "";
    deferredSnapshotRef.current = null;
    hasDeferredOutputRef.current = false;

    if (deferredSnapshot !== null) {
      renderTerminalSnapshot(deferredSnapshot.data, deferredSnapshot.modes);
    }

    const renderStartedAt = performance.now();
    writeTerminalOutput(terminal, wrapSynchronizedOutput(deferredOutput), () => {
      logTerminalPerf("terminal.background-output.rendered", {
        terminalSessionId,
        renderDurationMs: Number(
          (performance.now() - renderStartedAt).toFixed(2),
        ),
        ...summarizeTerminalChunk(deferredOutput),
      });
    });
  });

  const markDeferredOutput = useMemoizedFn((data: string) => {
    hasDeferredOutputRef.current = true;

    if (requiresSnapshotRestoreRef.current) {
      return;
    }

    if (
      deferredOutputRef.current.length + data.length >
      DEFERRED_OUTPUT_BACKGROUND_FLUSH_CHARS
    ) {
      flushDeferredOutputInBackground(data);
      return;
    }

    deferredOutputRef.current += data;
  });

  const replayDeferredOutput = useMemoizedFn(() => {
    const terminal = terminalRef.current;
    const deferredSnapshot = deferredSnapshotRef.current;
    const deferredOutput = deferredOutputRef.current;
    if (
      !terminal ||
      (deferredSnapshot === null && deferredOutput.length === 0)
    ) {
      return false;
    }

    deferredOutputRef.current = "";
    deferredSnapshotRef.current = null;
    hasDeferredOutputRef.current = false;

    if (deferredSnapshot !== null) {
      renderTerminalSnapshot(deferredSnapshot.data, deferredSnapshot.modes);
    }

    if (!deferredOutput) {
      return true;
    }

    const releaseTerminalFrame = preserveTerminalFrame(
      terminal,
      terminalSessionId,
      terminalFrameRef,
    );
    const renderStartedAt = performance.now();
    writeTerminalOutput(terminal, wrapSynchronizedOutput(deferredOutput), () => {
      logTerminalPerf("terminal.deferred-output.rendered", {
        terminalSessionId,
        renderDurationMs: Number(
          (performance.now() - renderStartedAt).toFixed(2),
        ),
        ...summarizeTerminalChunk(deferredOutput),
      });
      refreshTerminalViewportRef.current?.();
      releaseTerminalFrameAfterPaint(releaseTerminalFrame);
    });

    return true;
  });

  const onSnapshot = useMemoizedFn(
    (
      data: string,
      modes?: TerminalModeState,
      delivery?: TerminalOutputDelivery,
    ) => {
      websocketContentVersionRef.current += 1;
      if (delivery) {
        // Serialize reset + write with preceding output, even in a hidden panel.
        // New-protocol data is committed only by the actual xterm callback.
        enqueueNetworkWrite(
          () =>
            new Promise<void>((resolve) => {
              const terminal = terminalRef.current;
              if (!terminal) {
                delivery.commit(false);
                resolve();
                return;
              }
              terminal.write("", () =>
                renderTerminalSnapshot(data, modes, {
                  ...delivery,
                  commit: (accepted) => {
                    delivery.commit(accepted);
                    resolve();
                  },
                }),
              );
            }),
        );
        return;
      }
      if (!activeRef.current) {
        deferredSnapshotRef.current = { data, modes };
        deferredOutputRef.current = "";
        hasDeferredOutputRef.current = true;
        requiresSnapshotRestoreRef.current = false;
        return;
      }

      renderTerminalSnapshot(data, modes);
    },
  );

  const recordOutputReceivedProbe = useMemoizedFn(
    (nextChunk: string, outputSequence: number, receivedAtEpochMs: number) => {
      if (!isTerminalPerfProbeEnabled()) {
        return;
      }
      recordTerminalPerfProbeEvent("terminal.output.received", nextChunk, {
        terminalSessionId,
        seq: outputSequence,
        sinceLastInputMs:
          lastInputSentAtRef.current === null
            ? null
            : receivedAtEpochMs - lastInputSentAtRef.current,
        ...summarizeTerminalChunk(nextChunk),
      });
    },
  );

  const recordOutputRenderedAndPaintedProbe = useMemoizedFn(
    (
      nextChunk: string,
      outputSequence: number,
      renderStartedAt: number,
      renderedAt: number,
      sinceLastInputMs: number | null,
    ) => {
      if (!isTerminalPerfProbeEnabled()) {
        return;
      }
      const chunkSummary = summarizeTerminalChunk(nextChunk);
      recordTerminalPerfProbeEvent("terminal.output.rendered", nextChunk, {
        terminalSessionId,
        seq: outputSequence,
        sinceLastInputMs,
        renderDurationMs: Number((renderedAt - renderStartedAt).toFixed(2)),
        ...chunkSummary,
      });
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          const paintDelayMs = Number(
            (performance.now() - renderedAt).toFixed(2),
          );
          const paintedSinceLastInputMs =
            lastInputSentAtRef.current === null
              ? null
              : Date.now() - lastInputSentAtRef.current;
          recordTerminalPerfProbeEvent("terminal.output.painted", nextChunk, {
            terminalSessionId,
            seq: outputSequence,
            sinceLastInputMs: paintedSinceLastInputMs,
            paintDelayMs,
            ...chunkSummary,
          });
        });
      });
    },
  );

  const onOutput = useMemoizedFn(
    (data: string, delivery?: TerminalOutputDelivery) => {
      const nextChunk = filterBrowserHandledTerminalOutput(data);
      if (delivery) {
        websocketContentVersionRef.current += 1;
        const isOrderedResize =
          delivery.resizeMode === "ordered" &&
          Boolean(delivery.cols && delivery.rows);
        let outputSequence = outputSequenceRef.current;
        if (!isOrderedResize && nextChunk) {
          outputSequenceRef.current += 1;
          outputSequence = outputSequenceRef.current;
          recordOutputReceivedProbe(nextChunk, outputSequence, Date.now());
        }
        enqueueNetworkWrite(
          () =>
            new Promise<void>((resolve) => {
              const terminal = terminalRef.current;
              if (!terminal || requiresSnapshotRestoreRef.current) {
                delivery.commit(false);
                resolve();
                return;
              }
              if (delivery.resizeMode === "ordered" && delivery.cols && delivery.rows) {
                terminal.resize(delivery.cols, delivery.rows);
                delivery.commit();
                resolve();
                return;
              }
              if (!isTerminalAtBottom(terminal)) setHasNewOutputBelow(true);
              const renderStartedAt = performance.now();
              writeTerminalOutput(terminal, nextChunk, () => {
                delivery.commit();
                resolve();
                if (nextChunk) {
                  const renderedAt = performance.now();
                  const sinceLastInputMs =
                    lastInputSentAtRef.current === null
                      ? null
                      : Date.now() - lastInputSentAtRef.current;
                  recordOutputRenderedAndPaintedProbe(
                    nextChunk,
                    outputSequence,
                    renderStartedAt,
                    renderedAt,
                    sinceLastInputMs,
                  );
                  maybeSampleOutputPaint(renderStartedAt, renderedAt);
                }
              });
            }),
        );
        return;
      }
      if (!nextChunk) {
        return;
      }
      websocketContentVersionRef.current += 1;

      const now = Date.now();
      outputSequenceRef.current += 1;
      const outputSequence = outputSequenceRef.current;
      logTerminalPerf("terminal.output.received", {
        terminalSessionId,
        seq: outputSequence,
        sinceLastInputMs:
          lastInputSentAtRef.current === null
            ? null
            : now - lastInputSentAtRef.current,
        ...summarizeTerminalChunk(nextChunk),
      });
      recordOutputReceivedProbe(nextChunk, outputSequence, now);

      if (!activeRef.current) {
        markDeferredOutput(nextChunk);
        return;
      }

      const terminal = terminalRef.current;
      if (!terminal) {
        return;
      }

      const wasAtBottom = isTerminalAtBottom(terminal);
      if (!wasAtBottom) {
        setHasNewOutputBelow(true);
      }
      const renderStartedAt = performance.now();
      writeTerminalOutput(terminal, nextChunk, () => {
        const renderedAt = performance.now();
        const sinceLastInputMs =
          lastInputSentAtRef.current === null
            ? null
            : Date.now() - lastInputSentAtRef.current;
        logTerminalPerf("terminal.output.rendered", {
          terminalSessionId,
          seq: outputSequence,
          sinceLastInputMs,
          renderDurationMs: Number((renderedAt - renderStartedAt).toFixed(2)),
          ...summarizeTerminalChunk(nextChunk),
        });
        recordOutputRenderedAndPaintedProbe(
          nextChunk,
          outputSequence,
          renderStartedAt,
          renderedAt,
          sinceLastInputMs,
        );
        maybeSampleOutputPaint(renderStartedAt, renderedAt);
      });
    },
  );

  return {
    enqueueResize,
    onOutput,
    onSnapshot,
    renderTerminalSnapshot,
    replayDeferredOutput,
  };
}
