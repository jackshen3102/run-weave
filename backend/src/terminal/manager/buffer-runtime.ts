import {
  TERMINAL_CLIENT_SCROLLBACK_LINES,
  TERMINAL_LIVE_SCROLLBACK_BYTES,
} from "@runweave/shared/terminal-limits";
import {
  appendToScrollbackBuffer,
  captureScrollbackBufferCursor,
  createScrollbackBuffer,
  readScrollbackBuffer,
  readScrollbackBufferSince,
  readScrollbackBufferTailLines,
} from "../scrollback/scrollback-buffer";
import type { RuntimeTerminalSessionRecord } from "./records";
import { TerminalBellScanner } from "../runtime/bell-scanner";
import { TerminalManagerBase } from "./base";

const SCROLLBACK_FLUSH_DELAY_MS = 1_000;
const ACTIVITY_FLUSH_DELAY_MS = 30_000;
const ESC = String.fromCharCode(0x1b);
const BRACKETED_PASTE_ON = `${ESC}[?2004h`;
const BRACKETED_PASTE_OFF = `${ESC}[?2004l`;
const MODIFY_OTHER_KEYS_PREFIX = `${ESC}[>4;`;

// Idle TUIs (such as AGY) periodically re-assert bracketed paste / modifyOtherKeys
// terminal modes without producing visible output; skip metadata disk churn for those.
function isTerminalModeHeartbeatOnly(chunk: string): boolean {
  if (!chunk || chunk.charCodeAt(0) !== 0x1b) {
    return false;
  }
  let index = 0;
  while (index < chunk.length) {
    if (
      chunk.startsWith(BRACKETED_PASTE_ON, index) ||
      chunk.startsWith(BRACKETED_PASTE_OFF, index)
    ) {
      index += BRACKETED_PASTE_ON.length;
      continue;
    }
    if (chunk.startsWith(MODIFY_OTHER_KEYS_PREFIX, index)) {
      const digitsStart = index + MODIFY_OTHER_KEYS_PREFIX.length;
      let cursor = digitsStart;
      while (
        cursor < chunk.length &&
        chunk.charCodeAt(cursor) >= 0x30 &&
        chunk.charCodeAt(cursor) <= 0x39
      ) {
        cursor += 1;
      }
      if (cursor > digitsStart && chunk[cursor] === "m") {
        index = cursor + 1;
        continue;
      }
    }
    return false;
  }
  return true;
}

export class TerminalManagerBufferRuntime extends TerminalManagerBase {
  getScrollback(terminalSessionId: string): string {
    const session = this.sessions.get(terminalSessionId);
    if (!session?.scrollbackLoaded) {
      return "";
    }

    return session.scrollback;
  }

  async readScrollback(terminalSessionId: string): Promise<string> {
    const session = this.sessions.get(terminalSessionId);
    if (!session) {
      return "";
    }

    if (!session.scrollbackLoaded) {
      await this.flushScrollback(terminalSessionId);
      session.scrollbackBuffer = createScrollbackBuffer(
        await this.sessionStore.readSessionScrollback(terminalSessionId),
      );
      session.scrollbackLoaded = true;
    }

    return session.scrollback;
  }

  getLiveScrollback(terminalSessionId: string): string {
    const session = this.sessions.get(terminalSessionId);
    if (!session?.scrollbackLoaded) {
      return "";
    }

    return readScrollbackBuffer(
      createScrollbackBuffer(
        readScrollbackBufferTailLines(
          session.scrollbackBuffer,
          TERMINAL_CLIENT_SCROLLBACK_LINES,
        ),
        TERMINAL_LIVE_SCROLLBACK_BYTES,
      ),
    );
  }

  async readLiveScrollback(terminalSessionId: string): Promise<string> {
    const session = this.sessions.get(terminalSessionId);
    if (!session) {
      return "";
    }

    if (!session.scrollbackLoaded) {
      await this.flushScrollback(terminalSessionId);
      return this.sessionStore.readSessionLiveScrollback(terminalSessionId);
    }

    return this.getLiveScrollback(terminalSessionId);
  }

  async captureOutputCursor(terminalSessionId: string): Promise<number | null> {
    const session = this.sessions.get(terminalSessionId);
    if (!session) {
      return null;
    }
    await this.readScrollback(terminalSessionId);
    return captureScrollbackBufferCursor(session.scrollbackBuffer);
  }

  readOutputSince(terminalSessionId: string, cursor: number): string | null {
    const session = this.sessions.get(terminalSessionId);
    if (!session?.scrollbackLoaded) {
      return null;
    }
    return readScrollbackBufferSince(session.scrollbackBuffer, cursor);
  }

  appendOutput(terminalSessionId: string, chunk: string): void {
    if (!chunk) {
      return;
    }

    const session = this.sessions.get(terminalSessionId);
    if (!session) {
      return;
    }

    let scanner = this.bellScanners.get(terminalSessionId);
    if (!scanner) {
      scanner = new TerminalBellScanner();
      this.bellScanners.set(terminalSessionId, scanner);
    }
    const bellCount = scanner.countBells(chunk);
    if (bellCount !== 0) {
      this.observer.onBell?.({
        terminalSessionId,
        projectId: session.projectId,
        count: bellCount,
      });
    }

    appendToScrollbackBuffer(session.scrollbackBuffer, chunk);
    if (!isTerminalModeHeartbeatOnly(chunk)) {
      this.touchSessionActivity(session, "deferred");
    }
    const pendingChunks = this.pendingScrollbackChunks.get(terminalSessionId);
    if (pendingChunks) {
      pendingChunks.push(chunk);
    } else {
      this.pendingScrollbackChunks.set(terminalSessionId, [chunk]);
    }
    this.scheduleScrollbackFlush(terminalSessionId);
  }

  async dispose(): Promise<void> {
    this.bellScanners.clear();
    await this.flushAllPendingScrollback();
    await this.flushAllPendingActivity();
    await this.sessionStore.dispose();
  }

  protected touchSessionActivity(
    session: RuntimeTerminalSessionRecord,
    persistence: "deferred" | "immediate",
  ): Date {
    const lastActivityAt = new Date();
    session.lastActivityAt = lastActivityAt;
    if (persistence === "immediate") {
      this.clearPendingActivityFlush(session.id);
      this.pendingActivityUpdates.delete(session.id);
      return lastActivityAt;
    }
    this.pendingActivityUpdates.set(session.id, lastActivityAt);
    this.scheduleActivityFlush();
    return lastActivityAt;
  }

  private scheduleActivityFlush(): void {
    if (this.activityFlushTimer) {
      return;
    }

    this.activityFlushTimer = setTimeout(() => {
      this.activityFlushTimer = null;
      void this.flushPendingActivities();
    }, ACTIVITY_FLUSH_DELAY_MS);
  }

  protected clearPendingActivityFlush(terminalSessionId: string): void {
    this.pendingActivityUpdates.delete(terminalSessionId);
    if (this.pendingActivityUpdates.size === 0 && this.activityFlushTimer) {
      clearTimeout(this.activityFlushTimer);
      this.activityFlushTimer = null;
    }
  }

  private async flushPendingActivities(): Promise<void> {
    const updates: Array<{ terminalSessionId: string; lastActivityAt: string }> =
      [];
    for (const [terminalSessionId, lastActivityAt] of this.pendingActivityUpdates) {
      if (this.sessions.has(terminalSessionId)) {
        updates.push({
          terminalSessionId,
          lastActivityAt: lastActivityAt.toISOString(),
        });
      }
    }
    this.pendingActivityUpdates.clear();
    if (updates.length === 0) {
      return;
    }

    if (this.sessionStore.updateSessionsActivity) {
      await this.sessionStore.updateSessionsActivity(updates);
      return;
    }
    for (const update of updates) {
      await this.sessionStore.updateSessionActivity(update);
    }
  }

  private scheduleScrollbackFlush(terminalSessionId: string): void {
    // Flush from the first pending chunk; continuous output must not postpone
    // persistence indefinitely or keep growing the pending chunk array.
    if (this.scrollbackFlushTimers.has(terminalSessionId)) return;

    const timer = setTimeout(() => {
      this.scrollbackFlushTimers.delete(terminalSessionId);
      void this.flushScrollback(terminalSessionId);
    }, SCROLLBACK_FLUSH_DELAY_MS);
    this.scrollbackFlushTimers.set(terminalSessionId, timer);
  }

  protected clearPendingScrollbackFlush(terminalSessionId: string): void {
    const timer = this.scrollbackFlushTimers.get(terminalSessionId);
    if (!timer) {
      return;
    }

    clearTimeout(timer);
    this.scrollbackFlushTimers.delete(terminalSessionId);
  }

  protected async flushScrollback(terminalSessionId: string): Promise<void> {
    if (!this.sessions.has(terminalSessionId)) {
      this.pendingScrollbackChunks.delete(terminalSessionId);
      return;
    }

    const pendingChunks = this.pendingScrollbackChunks.get(terminalSessionId);
    if (!pendingChunks?.length) {
      return;
    }
    this.pendingScrollbackChunks.delete(terminalSessionId);

    await this.sessionStore.appendSessionScrollback({
      terminalSessionId,
      chunk: pendingChunks.join(""),
    });
  }

  private async flushAllPendingScrollback(): Promise<void> {
    const pendingSessionIds = Array.from(this.scrollbackFlushTimers.keys());
    pendingSessionIds.forEach((terminalSessionId) =>
      this.clearPendingScrollbackFlush(terminalSessionId),
    );
    await Promise.all(
      pendingSessionIds.map((terminalSessionId) =>
        this.flushScrollback(terminalSessionId),
      ),
    );
  }

  private async flushAllPendingActivity(): Promise<void> {
    if (this.activityFlushTimer) {
      clearTimeout(this.activityFlushTimer);
      this.activityFlushTimer = null;
    }
    await this.flushPendingActivities();
  }
}
