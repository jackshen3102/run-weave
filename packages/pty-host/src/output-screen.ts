import headless from "@xterm/headless";
import serialize from "@xterm/addon-serialize";
import unicode11 from "@xterm/addon-unicode11";
import type { Terminal } from "@xterm/headless";
import type { TerminalModeState, TerminalOutputCursor } from "@runweave/shared/terminal/websocket";
import { RESUME_MAX_BYTES, type TerminalOutputFrame } from "./output-recovery";
import {
  serializeOutputScreen,
  screenParserIsIdle,
} from "./output-screen-state";

export interface TerminalScreenSnapshot {
  data: string;
  modes?: TerminalModeState;
  cursor: TerminalOutputCursor;
  cols: number;
  rows: number;
}

export interface TerminalMirrorFailure {
  code: "HOST_MIRROR_PENDING_LIMIT" | "HOST_MIRROR_QUEUE_LIMIT" | "HOST_MIRROR_CONTROL_LIMIT";
  bufferedBytes: number;
  limitBytes: number;
  queuedOperations: number;
}

type Operation =
  | { frame: TerminalOutputFrame }
  | { cols: number; rows: number };

const MAX_QUEUED_OPERATIONS = 8192;
const MAX_ACTIVE_SNAPSHOTS = 2;
const MAX_PENDING_SNAPSHOTS = 8;
const SNAPSHOT_TIMEOUT_MS = 2000;

/** A mirror of the SAME output stream, never another tmux client. */
export class TerminalOutputScreen {
  // Only the first two screens may capture. Waiting shares the same 2s deadline.
  private static readonly pendingSnapshots: TerminalOutputScreen[] = [];
  private readonly terminal: Terminal;
  private readonly serializer = new serialize.SerializeAddon();
  private queue: Operation[] = [];
  private pendingBytes = 0;
  private writing = false;
  private partialControlBytes = 0;
  private disposed = false;
  private backpressured = false;
  private cursor: TerminalOutputCursor;
  private snapshotFlight?: Promise<TerminalScreenSnapshot>;
  private completeSnapshot?: () => void;
  private rejectSnapshot?: (error: Error) => void;

  constructor(
    cursor: TerminalOutputCursor,
    private readonly onFailure: (failure: TerminalMirrorFailure) => void,
    scrollback = 0,
    onResponse?: (data: string) => void,
    private readonly onBackpressure?: (paused: boolean) => void,
  ) {
    this.cursor = cursor;
    this.terminal = new headless.Terminal({
      cols: 80,
      rows: 24,
      scrollback,
      allowProposedApi: true,
    });
    this.terminal.loadAddon(this.serializer);
    // Match the Web renderer's character widths, including modern emoji.
    this.terminal.loadAddon(new unicode11.Unicode11Addon());
    this.terminal.unicode.activeVersion = "11";
    if (onResponse) this.terminal.onData(onResponse);
  }

  append(frame: TerminalOutputFrame): void {
    if (this.disposed) return;
    this.pendingBytes += frame.range.toOffset - frame.range.fromOffset;
    if (this.pendingBytes > RESUME_MAX_BYTES || this.queue.length >= MAX_QUEUED_OPERATIONS) {
      const failure: TerminalMirrorFailure = {
        code: this.pendingBytes > RESUME_MAX_BYTES ? "HOST_MIRROR_PENDING_LIMIT" : "HOST_MIRROR_QUEUE_LIMIT",
        bufferedBytes: this.pendingBytes, limitBytes: RESUME_MAX_BYTES, queuedOperations: this.queue.length,
      };
      this.dispose();
      this.onFailure(failure);
      return;
    }
    this.queue.push({ frame });
    this.updateBackpressure();
    this.drain();
  }

  resize(cols: number, rows: number): void {
    if (this.disposed) return;
    // Bound cells as well as output bytes. The PTY uses the same validated grid.
    if (
      !Number.isInteger(cols) ||
      !Number.isInteger(rows) ||
      cols < 2 ||
      rows < 1 ||
      cols > 500 ||
      rows > 200
    ) {
      throw new Error(
        "Terminal size must be within 2..500 columns and 1..200 rows",
      );
    }
    if (this.queue.length >= MAX_QUEUED_OPERATIONS)
      throw new Error("Terminal resize queue is full");
    this.queue.push({ cols, rows });
    this.updateBackpressure();
    this.drain();
  }

  snapshot(): Promise<TerminalScreenSnapshot> {
    if (this.disposed)
      return Promise.reject(new Error("Terminal mirror unavailable"));
    if (this.snapshotFlight) return this.snapshotFlight;
    const pending = TerminalOutputScreen.pendingSnapshots;
    if (pending.length >= MAX_PENDING_SNAPSHOTS)
      return Promise.reject(new Error("Terminal snapshot capacity reached"));
    pending.push(this);
    const flight = new Promise<TerminalScreenSnapshot>((resolve, reject) => {
      const deadline = performance.now() + SNAPSHOT_TIMEOUT_MS;
      const expire = () => finish(new Error("Terminal snapshot timed out"));
      const timeout = setTimeout(expire, SNAPSHOT_TIMEOUT_MS);
      const finish = (error?: Error) => {
        clearTimeout(timeout);
        this.completeSnapshot = undefined;
        this.rejectSnapshot = undefined;
        if (error) {
          reject(error);
          return;
        }
        try {
          let scrollback = this.terminal.buffer.normal.baseY;
          let data = serializeOutputScreen(this.terminal, this.serializer, scrollback);
          // Trim parsed history, never raw ANSI bytes or the current screen.
          while (Buffer.byteLength(data, "utf8") > RESUME_MAX_BYTES && scrollback > 0) {
            scrollback = Math.floor(scrollback / 2);
            data = serializeOutputScreen(this.terminal, this.serializer, scrollback);
          }
          if (Buffer.byteLength(data, "utf8") > RESUME_MAX_BYTES)
            throw new Error("Terminal snapshot exceeds 512 KiB");
          resolve({
            data,
            modes: { bracketedPasteMode: this.terminal.modes.bracketedPasteMode },
            cursor: { ...this.cursor },
            cols: this.terminal.cols,
            rows: this.terminal.rows,
          });
        } catch (cause) {
          reject(cause);
        }
      };
      this.rejectSnapshot = finish;
      this.completeSnapshot = () => {
        if (this.writing || this.queue.length || pending.indexOf(this) >= MAX_ACTIVE_SNAPSHOTS)
          return;
        // Promotion runs in a microtask, possibly before an already due timer.
        if (performance.now() >= deadline) return expire();
        // A partial CSI/OSC/DCS cannot be reconstructed by SerializeAddon. Wait
        // for a real parser boundary; never silently lose its pending prefix.
        try {
          if (screenParserIsIdle(this.terminal)) finish();
        } catch (cause) {
          finish(cause instanceof Error ? cause : new Error(String(cause)));
        }
      };
      this.completeSnapshot();
    });
    this.snapshotFlight = flight;
    const release = () => {
      this.snapshotFlight = undefined;
      const index = pending.indexOf(this);
      pending.splice(index, 1);
      // The promoted screen may already be idle with no further writes to wake it.
      if (index < MAX_ACTIVE_SNAPSHOTS)
        pending[MAX_ACTIVE_SNAPSHOTS - 1]?.completeSnapshot?.();
    };
    void flight.then(release, release);
    return flight;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.rejectSnapshot?.(new Error("Terminal mirror disposed"));
    this.queue = [];
    this.pendingBytes = 0;
    this.updateBackpressure();
    this.terminal.dispose();
  }

  private updateBackpressure(): void {
    // Pause the producer before reaching the hard limits, leaving room for the
    // current native read. Resume below a lower watermark to avoid oscillation.
    const divisor = this.backpressured ? 4 : 2;
    const paused = !this.disposed && (
      this.pendingBytes >= RESUME_MAX_BYTES / divisor ||
      this.queue.length >= MAX_QUEUED_OPERATIONS / divisor
    );
    if (paused === this.backpressured) return;
    this.backpressured = paused;
    this.onBackpressure?.(paused);
  }

  private drain(): void {
    if (this.writing || this.disposed) return;
    while (this.queue.length) {
      const operation = this.queue.shift()!;
      if (!("frame" in operation)) {
        this.terminal.resize(operation.cols, operation.rows);
        continue;
      }
      const { frame } = operation;
      this.writing = true;
      this.terminal.write(frame.data, () => {
        if (this.disposed) return;
        this.pendingBytes -= frame.range.toOffset - frame.range.fromOffset;
        this.updateBackpressure();
        this.cursor = {
          streamId: frame.range.streamId,
          offset: frame.range.toOffset,
        };
        this.writing = false;
        this.partialControlBytes = screenParserIsIdle(this.terminal)
          ? 0
          : this.partialControlBytes +
            frame.range.toOffset -
            frame.range.fromOffset;
        if (this.partialControlBytes > RESUME_MAX_BYTES) {
          const failure: TerminalMirrorFailure = { code: "HOST_MIRROR_CONTROL_LIMIT", bufferedBytes: this.partialControlBytes,
            limitBytes: RESUME_MAX_BYTES, queuedOperations: this.queue.length };
          this.dispose();
          this.onFailure(failure);
          return;
        }
        this.completeSnapshot?.();
        this.drain();
      });
      return;
    }
    this.updateBackpressure();
    this.completeSnapshot?.();
  }
}
