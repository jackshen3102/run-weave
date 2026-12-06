import crypto from "node:crypto";
import { scheduledBrowserGroupId } from "@runweave/shared/scheduled-tasks";
import type {
  TerminalSessionManager,
  TerminalSessionRecord,
} from "../terminal/manager/manager";

const TERMINAL_BROWSER_GROUP_PREFIX = "browser-group-terminal-";
const SCHEDULED_BROWSER_GROUP_PREFIX = "browser-group-scheduled-";

export function deriveTerminalBrowserGroupId(terminalSessionId: string): string {
  const digest = crypto
    .createHash("sha256")
    .update(terminalSessionId)
    .digest("hex")
    .slice(0, 16);
  return `${TERMINAL_BROWSER_GROUP_PREFIX}${digest}`;
}

export function resolveTerminalBrowserGroupIds(
  terminalSessionId: string,
  session?: Pick<TerminalSessionRecord, "source">,
): string[] {
  const groups = [deriveTerminalBrowserGroupId(terminalSessionId)];
  if (session?.source?.type === "scheduled-task" && session.source.runId) {
    const scheduled = scheduledBrowserGroupId(session.source.runId);
    if (!groups.includes(scheduled)) {
      groups.push(scheduled);
    }
  }
  return groups;
}

export function resolveTerminalSessionForBrowserEvent(
  manager: Pick<TerminalSessionManager, "getSession" | "listSessions">,
  scope: { terminalSessionId?: string; browserGroupId?: string },
): TerminalSessionRecord | undefined {
  if (scope.terminalSessionId) {
    const direct = manager.getSession(scope.terminalSessionId);
    if (direct) return direct;
  }
  const browserGroupId = scope.browserGroupId?.trim();
  if (!browserGroupId) return undefined;
  if (browserGroupId.startsWith(TERMINAL_BROWSER_GROUP_PREFIX)) {
    for (const session of manager.listSessions()) {
      if (deriveTerminalBrowserGroupId(session.id) === browserGroupId) {
        return session;
      }
    }
    return undefined;
  }
  if (browserGroupId.startsWith(SCHEDULED_BROWSER_GROUP_PREFIX)) {
    for (const session of manager.listSessions()) {
      if (
        session.source?.type === "scheduled-task" &&
        session.source.runId &&
        scheduledBrowserGroupId(session.source.runId) === browserGroupId
      ) {
        return session;
      }
    }
  }
  return undefined;
}
