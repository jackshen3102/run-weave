/**
 * Read-only terminal state live audit (A1–A9) and sanitized badcase capture.
 *
 * Usage:
 *   pnpm terminal:audit-state -- [--target stable|<url>] [--strict-structural] [--json]
 *   pnpm terminal:capture-state -- --capture <terminalSessionId> [--target stable|<url>] [--out <path>] [--ws-ms 500]
 */
import { isWrapperActiveCommand } from "../../../backend/src/terminal/tmux/node-wrapped-command";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, open, rename } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type WebSocketType from "ws";
import {
  ConfigurationStore,
  resolveConfigurationContext,
} from "../../../packages/config-node/src/index";

const backendRequire = createRequire(
  new URL("../../../backend/package.json", import.meta.url),
);
const WebSocket = backendRequire("ws") as typeof WebSocketType;
import type {
  TerminalEventEnvelope,
  TerminalStateResponse,
  TerminalStateTraceEntry,
} from "../../../packages/shared/src/terminal/runtime/events";
import type { TerminalPanelWorkspace } from "../../../packages/shared/src/terminal/panel";
import type {
  AppHomeOverviewResponse,
  AppHomeOverviewSession,
  TerminalSessionListItem,
} from "../../../packages/shared/src/terminal/runtime/session";
import {
  aggregateProgramStatus,
  type TerminalProgramStatus,
} from "../../../packages/shared/src/terminal/runtime/program-status";
import type { TerminalState } from "../../../packages/shared/src/terminal/runtime/state";

const execFileAsync = promisify(execFile);

export const STATE_PARITY_FIELDS = [
  "status",
  "terminalState.state",
  "terminalState.agent",
  "programStatus.state",
  "programStatus.source",
  "programStatus.kind",
  "displayStatus",
  "displayStatusLabel",
  "doneAt",
  "completionRevision",
  "acknowledgedCompletionRevision",
] as const;

type StructuralFindingCode =
  | "A1_SESSION_PANEL_COMMAND_DRIFT"
  | "A2_FOUR_API_STATE_DRIFT"
  | "A3_EXITED_SESSION_NON_IDLE"
  | "A6_STALE_OSC_AFTER_EXIT_OR_SWITCH"
  | "A7_ORPHAN_PENDING_PROMPT"
  | "A9_SUBAGENT_HIJACK_OR_ORPHAN_WAIT";

type HeuristicFindingCode =
  | "A4_STUCK_STARTING_EXPIRED"
  | "A5_PROCESS_VS_STATE_CONFLICT"
  | "A8_REPEATED_HOOK_IGNORED_STORM";

interface AuditFinding {
  code: StructuralFindingCode | HeuristicFindingCode;
  category: "structural" | "heuristic";
  terminalSessionId: string;
  detail: string;
}

interface TmuxPaneFact {
  socketPath: string;
  sessionName: string;
  paneId: string;
  paneDead: boolean;
  panePid: number | null;
  paneCommand: string;
  processTree: string[];
}

function getArg(flag: string): string | undefined {
  const index = process.argv.indexOf(flag);
  if (index < 0 || index + 1 >= process.argv.length) return undefined;
  return process.argv[index + 1];
}

function hasFlag(flag: string): boolean {
  return process.argv.includes(flag);
}

function isLoopbackUrl(urlString: string): boolean {
  try {
    const parsed = new URL(urlString);
    return (
      parsed.hostname === "127.0.0.1" ||
      parsed.hostname === "localhost" ||
      parsed.hostname === "::1"
    );
  } catch {
    return false;
  }
}

function normalizeBaseUrl(rawTarget: string | undefined): string {
  if (!rawTarget || rawTarget === "stable") {
    return (process.env.RUNWEAVE_BASE_URL || "http://127.0.0.1:5001").replace(
      /\/+$/,
      "",
    );
  }
  return rawTarget.replace(/\/+$/, "");
}

async function resolveAccessTokenFromProfile(
  baseUrl: string,
): Promise<string | undefined> {
  const envToken = process.env.RUNWEAVE_ACCESS_TOKEN?.trim();
  if (envToken) return envToken;
  try {
    const store = new ConfigurationStore(resolveConfigurationContext());
    const snapshot = store.read();
    const cli = snapshot.value.cli as
      | {
          activeProfile?: string;
          profiles?: Record<
            string,
            {
              baseUrl?: string;
              accessToken?: string;
              refreshToken?: string;
              expiresAt?: string;
            }
          >;
        }
      | undefined;
    const profiles = cli?.profiles ?? {};
    const matched =
      Object.values(profiles).find(
        (profile) => profile?.baseUrl?.replace(/\/+$/, "") === baseUrl,
      ) ??
      (cli?.activeProfile ? profiles[cli.activeProfile] : undefined);
    if (!matched) return undefined;
    const expired =
      matched.expiresAt &&
      Number.isFinite(Date.parse(matched.expiresAt)) &&
      Date.parse(matched.expiresAt) - Date.now() < 30_000;
    if (matched.accessToken && !expired) {
      return matched.accessToken;
    }
    if (matched.refreshToken) {
      const refreshed = await fetch(`${baseUrl}/api/auth/refresh`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Auth-Client": "electron",
        },
        body: JSON.stringify({ refreshToken: matched.refreshToken }),
      });
      if (refreshed.ok) {
        const data = (await refreshed.json()) as { accessToken?: string };
        if (data.accessToken) return data.accessToken;
      }
    }
    return matched.accessToken;
  } catch {
    return undefined;
  }
}

async function resolveAuthToken(baseUrl: string): Promise<string | undefined> {
  const cliToken = getArg("--token");
  if (cliToken) return cliToken;
  const profileToken = await resolveAccessTokenFromProfile(baseUrl);
  if (profileToken) return profileToken;

  const username =
    getArg("--username") ?? process.env.RUNWEAVE_DEV_USERNAME ?? process.env.RUNWEAVE_USERNAME;
  const password =
    getArg("--password") ?? process.env.RUNWEAVE_DEV_PASSWORD ?? process.env.RUNWEAVE_PASSWORD;
  if (username && password) {
    const response = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Auth-Client": "electron",
      },
      body: JSON.stringify({ username, password }),
    });
    if (response.ok) {
      const data = (await response.json()) as { accessToken?: string };
      return data.accessToken;
    }
  }
  return undefined;
}

async function fetchJson<T>(
  baseUrl: string,
  pathname: string,
  token?: string,
): Promise<T> {
  const response = await fetch(`${baseUrl}${pathname}`, {
    method: "GET",
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      Accept: "application/json",
    },
  });
  if (!response.ok) {
    throw new Error(
      `GET ${pathname} failed with ${response.status}: ${await response.text().catch(() => "")}`,
    );
  }
  return (await response.json()) as T;
}

function commandBasename(command: string | null | undefined): string | null {
  const trimmed = command?.trim();
  if (!trimmed) return null;
  const first = trimmed.split(/\s+/u)[0]?.replace(/^['"]|['"]$/gu, "") ?? "";
  if (!first) return null;
  return path.posix.basename(first.replace(/\\/gu, "/")) || first;
}

function deriveDisplayStatus(
  status: "running" | "exited",
  terminalState: TerminalState | undefined,
): { displayStatus: string; displayStatusLabel: string } {
  if (status === "exited") {
    return { displayStatus: "exited", displayStatusLabel: "Exited" };
  }
  switch (terminalState?.state) {
    case "agent_running":
      return { displayStatus: "running", displayStatusLabel: "Agent Running" };
    case "agent_starting":
      return {
        displayStatus: "agent-starting",
        displayStatusLabel: "Agent Starting",
      };
    case "agent_idle":
      return { displayStatus: "agent-idle", displayStatusLabel: "Agent Idle" };
    default:
      return { displayStatus: "idle", displayStatusLabel: "Idle" };
  }
}

function deriveHookProgramStatus(
  terminalState: TerminalState | undefined,
): TerminalProgramStatus | undefined {
  if (!terminalState || terminalState.state === "shell_idle") return undefined;
  const map = {
    agent_starting: "starting",
    agent_running: "working",
    agent_idle: "idle",
  } as const;
  return { state: map[terminalState.state], source: "hook" };
}

function extractParityView(params: {
  status: "running" | "exited";
  terminalState?: TerminalState;
  programStatus?: TerminalProgramStatus;
  displayStatus?: string;
  displayStatusLabel?: string;
  doneAt?: string | null;
  completionRevision?: number;
  acknowledgedCompletionRevision?: number;
}) {
  const fallbackDisplay = deriveDisplayStatus(params.status, params.terminalState);
  return {
    status: params.status,
    "terminalState.state": params.terminalState?.state ?? "shell_idle",
    "terminalState.agent": params.terminalState?.agent ?? null,
    "programStatus.state": params.programStatus?.state ?? null,
    "programStatus.source": params.programStatus?.source ?? null,
    "programStatus.kind": params.programStatus?.kind ?? null,
    displayStatus: params.displayStatus ?? fallbackDisplay.displayStatus,
    displayStatusLabel:
      params.displayStatusLabel ?? fallbackDisplay.displayStatusLabel,
    doneAt: params.doneAt ?? null,
    completionRevision: params.completionRevision ?? 0,
    acknowledgedCompletionRevision: params.acknowledgedCompletionRevision ?? 0,
  };
}

function diffParityViews(
  leftName: string,
  left: Record<string, unknown>,
  rightName: string,
  right: Record<string, unknown>,
): string[] {
  const diffs: string[] = [];
  for (const field of STATE_PARITY_FIELDS) {
    if (left[field] !== right[field]) {
      diffs.push(
        `${field}: ${leftName}=${JSON.stringify(left[field])} vs ${rightName}=${JSON.stringify(right[field])}`,
      );
    }
  }
  return diffs;
}

async function readLocalTmuxFacts(
  sessions: readonly TerminalSessionListItem[],
): Promise<Map<string, TmuxPaneFact[]>> {
  const result = new Map<string, TmuxPaneFact[]>();
  const sockets = new Set<string>();
  for (const session of sessions) {
    if (session.tmuxSocketPath) sockets.add(session.tmuxSocketPath);
  }
  for (const socketPath of sockets) {
    try {
      const { stdout } = await execFileAsync(
        "tmux",
        [
          "-S",
          socketPath,
          "list-panes",
          "-a",
          "-F",
          "#{session_name}\t#{pane_id}\t#{pane_dead}\t#{pane_pid}\t#{pane_current_command}",
        ],
        { timeout: 3_000 },
      );
      for (const line of stdout.trim().split("\n").filter(Boolean)) {
        const [sessionName, paneId, deadStr, pidStr, paneCommand] =
          line.split("\t");
        if (!sessionName || !paneId) continue;
        const panePid = Number.isFinite(Number(pidStr)) ? Number(pidStr) : null;
        const processTree = panePid ? await readChildProcessNames(panePid) : [];
        const key = `${socketPath}::${sessionName}`;
        const list = result.get(key) ?? [];
        list.push({
          socketPath,
          sessionName,
          paneId,
          paneDead: deadStr === "1",
          panePid,
          paneCommand: paneCommand ?? "",
          processTree,
        });
        result.set(key, list);
      }
    } catch {
      // Socket might have no live server or be inaccessible.
    }
  }
  return result;
}

async function readChildProcessNames(rootPid: number): Promise<string[]> {
  try {
    const { stdout } = await execFileAsync(
      "ps",
      ["-axo", "pid=,ppid=,comm="],
      { timeout: 2_000 },
    );
    const byPpid = new Map<number, Array<{ pid: number; comm: string }>>();
    const byPid = new Map<number, string>();
    for (const line of stdout.split("\n")) {
      const match = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
      if (!match) continue;
      const pid = Number(match[1]);
      const ppid = Number(match[2]);
      const comm = commandBasename(match[3]) ?? match[3]!;
      byPid.set(pid, comm);
      const list = byPpid.get(ppid) ?? [];
      list.push({ pid, comm });
      byPpid.set(ppid, list);
    }
    const visited = new Set<number>([rootPid]);
    const queue = [rootPid];
    const names: string[] = [];
    const rootComm = byPid.get(rootPid);
    if (rootComm) names.push(rootComm);
    while (queue.length > 0) {
      const current = queue.shift()!;
      for (const child of byPpid.get(current) ?? []) {
        if (visited.has(child.pid)) continue;
        visited.add(child.pid);
        names.push(child.comm);
        queue.push(child.pid);
      }
    }
    return names;
  } catch {
    return [];
  }
}

function hashId(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  if (!trimmed) return null;
  return createHash("sha256").update(trimmed).digest("hex").slice(0, 12);
}

function sanitizeCwd(cwd: string | null | undefined): string {
  if (!cwd) return "<WORKTREE_ROOT>";
  const home = os.homedir();
  if (cwd === home) return "<HOME>";
  if (cwd.startsWith(`${home}/`)) return "<WORKTREE_ROOT>";
  return "<WORKTREE_ROOT>";
}

function sanitizeSessionForCapture(
  session: TerminalSessionListItem,
  index: number,
) {
  return {
    terminalSessionId: `session-${index + 1}`,
    projectId: `project-1`,
    alias: `session-${index + 1}`,
    status: session.status,
    cwd: sanitizeCwd(session.cwd),
    command: commandBasename(session.command),
    activeCommand: commandBasename(session.activeCommand),
    terminalState: session.terminalState ?? null,
    programStatus: session.programStatus ?? null,
    doneAt: session.doneAt ?? null,
    completionRevision: session.completionRevision,
    acknowledgedCompletionRevision: session.acknowledgedCompletionRevision,
    threadIdHash: hashId(session.threadId),
    threadProvider: session.threadProvider ?? null,
    lastThreadIdHash: hashId(session.lastThreadId),
    lastThreadProvider: session.lastThreadProvider ?? null,
    preview: "",
    title: "",
    subtitle: "",
  };
}

function sanitizeOverviewForCapture(
  overview: AppHomeOverviewSession | undefined,
  index: number,
) {
  if (!overview) return null;
  return {
    ...sanitizeSessionForCapture(overview, index),
    displayStatus: overview.displayStatus,
    displayStatusLabel: overview.displayStatusLabel,
  };
}

function sanitizeWorkspaceForCapture(workspace: TerminalPanelWorkspace | null) {
  if (!workspace) return null;
  return {
    terminalSessionId: "session-1",
    activePanelId: workspace.activePanelId,
    renderMode: workspace.renderMode,
    panels: workspace.panels.map((panel, idx) => ({
      panelId: panel.panelId,
      alias: `panel-${idx + 1}`,
      role: panel.role ?? null,
      status: panel.status,
      focused: panel.focused,
      cwd: sanitizeCwd(panel.cwd),
      activeCommand: commandBasename(panel.activeCommand),
      terminalState: panel.terminalState ?? null,
      programStatus: panel.programStatus ?? null,
      threadIdHash: hashId(panel.threadId),
      threadProvider: panel.threadProvider ?? null,
      preview: "",
      tmuxPaneId: panel.tmuxPaneId ?? null,
    })),
  };
}

function sanitizeWsEventForCapture(
  event: TerminalEventEnvelope,
  sessionAliasMap: Map<string, string>,
): Record<string, unknown> {
  const mappedSessionId = event.terminalSessionId
    ? (sessionAliasMap.get(event.terminalSessionId) ?? "session-1")
    : null;
  const payload = event.payload as Record<string, unknown>;
  const sanitizedPayload: Record<string, unknown> = {};
  if (event.kind === "terminal_state_changed") {
    sanitizedPayload.previous = payload.previous;
    sanitizedPayload.next = payload.next;
    sanitizedPayload.reason = payload.reason;
    if (payload.sessionProjection) {
      sanitizedPayload.sessionProjection = payload.sessionProjection;
    }
  } else if (event.kind === "terminal_session_metadata_changed") {
    const prev = payload.previous as { cwd?: string; activeCommand?: string | null } | undefined;
    const next = payload.next as { cwd?: string; activeCommand?: string | null } | undefined;
    sanitizedPayload.previous = {
      cwd: sanitizeCwd(prev?.cwd),
      activeCommand: commandBasename(prev?.activeCommand),
    };
    sanitizedPayload.next = {
      cwd: sanitizeCwd(next?.cwd),
      activeCommand: commandBasename(next?.activeCommand),
    };
    if (payload.sessionProjection) {
      sanitizedPayload.sessionProjection = payload.sessionProjection;
    }
  } else if (
    event.kind === "terminal_panel_created" ||
    event.kind === "terminal_panel_updated" ||
    event.kind === "terminal_panel_deleted"
  ) {
    if (payload.panelId) sanitizedPayload.panelId = payload.panelId;
    if (payload.workspace) {
      sanitizedPayload.workspace = sanitizeWorkspaceForCapture(
        payload.workspace as TerminalPanelWorkspace,
      );
    }
    if (payload.panel) {
      const panel = payload.panel as Record<string, unknown>;
      sanitizedPayload.panel = {
        panelId: panel.panelId,
        status: panel.status,
        focused: panel.focused,
        activeCommand: commandBasename(panel.activeCommand as string | null),
        terminalState: panel.terminalState ?? null,
        programStatus: panel.programStatus ?? null,
        cwd: sanitizeCwd(panel.cwd as string | undefined),
        alias: "panel-1",
        preview: "",
      };
    }
    if (payload.sessionProjection) {
      sanitizedPayload.sessionProjection = payload.sessionProjection;
    }
  } else if (event.kind === "terminal_session_done_changed") {
    sanitizedPayload.doneAt = payload.doneAt ?? null;
  } else if (event.kind === "completion_acknowledged") {
    sanitizedPayload.completionRevision = payload.completionRevision;
    sanitizedPayload.acknowledgedCompletionRevision =
      payload.acknowledgedCompletionRevision;
  }
  return {
    id: event.id,
    kind: event.kind,
    terminalSessionId: mappedSessionId,
    projectId: event.projectId ? "project-1" : null,
    createdAt: event.createdAt,
    payload: sanitizedPayload,
  };
}

async function captureWsEvents(
  baseUrl: string,
  token: string | undefined,
  targetSessionId: string,
  durationMs: number,
): Promise<TerminalEventEnvelope[]> {
  if (durationMs <= 0) return [];
  let wsQuery = "after=";
  try {
    const ticketRes = await fetch(`${baseUrl}/api/terminal/events/ws-ticket`, {
      method: "POST",
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        Accept: "application/json",
      },
    });
    if (ticketRes.ok) {
      const payload = (await ticketRes.json()) as {
        ticket?: string;
        baselineEventId?: string | null;
      };
      if (payload.ticket) {
        const after = encodeURIComponent(payload.baselineEventId ?? "");
        wsQuery = `after=${after}&token=${encodeURIComponent(payload.ticket)}`;
      }
    }
  } catch {
    // Fall back to empty query if ticket issuance fails.
  }
  const wsUrl = `${baseUrl.replace(/^http/i, "ws")}/ws/terminal-events?${wsQuery}`;
  const events: TerminalEventEnvelope[] = [];
  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        ws.close();
      } catch {
        // Ignore close errors.
      }
      resolve();
    };
    const ws = new WebSocket(wsUrl);
    const timer = setTimeout(finish, durationMs);
    ws.on("message", (raw) => {
      try {
        const msg = JSON.parse(String(raw)) as
          | { type: "terminal-event"; event: TerminalEventEnvelope }
          | { type: "terminal-events"; events: TerminalEventEnvelope[] };
        if (
          msg.type === "terminal-event" &&
          msg.event.terminalSessionId === targetSessionId
        ) {
          events.push(msg.event);
        } else if (msg.type === "terminal-events") {
          for (const item of msg.events) {
            if (item.terminalSessionId === targetSessionId) {
              events.push(item);
            }
          }
        }
      } catch {
        // Ignore non-JSON frames.
      }
    });
    ws.on("error", finish);
    ws.on("close", finish);
  });
  return events;
}

async function writeFileMode600(filePath: string, content: string): Promise<void> {
  const dir = path.dirname(filePath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  const handle = await open(tempPath, "w", 0o600);
  try {
    await handle.writeFile(content, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  await chmod(tempPath, 0o600);
  await rename(tempPath, filePath);
  await chmod(filePath, 0o600).catch(() => undefined);
}

async function runAuditLive(): Promise<void> {
  const baseUrl = normalizeBaseUrl(getArg("--target"));
  const strictStructural = hasFlag("--strict-structural");
  const jsonOutput = hasFlag("--json");
  const token = await resolveAuthToken(baseUrl);
  const local = isLoopbackUrl(baseUrl);

  const [sessionListRaw, overviewRes] = await Promise.all([
    fetchJson<TerminalSessionListItem[] | { sessions: TerminalSessionListItem[] }>(
      baseUrl,
      "/api/terminal/session",
      token,
    ),
    fetchJson<AppHomeOverviewResponse>(baseUrl, "/api/app/home/overview", token),
  ]);
  const sessionsList = Array.isArray(sessionListRaw)
    ? sessionListRaw
    : sessionListRaw.sessions ?? [];

  const overviewById = new Map(
    overviewRes.sessions.map((item) => [item.terminalSessionId, item]),
  );
  const tmuxFacts = local
    ? await readLocalTmuxFacts(sessionsList)
    : new Map<string, TmuxPaneFact[]>();

  const findings: AuditFinding[] = [];
  const nowMs = Date.now();

  for (const session of sessionsList) {
    const id = session.terminalSessionId;
    const overview = overviewById.get(id);
    const stateRes = await fetchJson<TerminalStateResponse>(
      baseUrl,
      `/api/terminal/session/${encodeURIComponent(id)}/state?explain=1&trace=1`,
      token,
    );
    let workspace: TerminalPanelWorkspace | null = null;
    if (session.status === "running") {
      try {
        const panelRes = await fetchJson<{ workspace?: TerminalPanelWorkspace } | TerminalPanelWorkspace>(
          baseUrl,
          `/api/terminal/session/${encodeURIComponent(id)}/panels`,
          token,
        );
        workspace =
          "workspace" in panelRes && panelRes.workspace
            ? panelRes.workspace
            : "panels" in panelRes
              ? panelRes
              : null;
      } catch {
        workspace = null;
      }
    }

    const explain = stateRes.explain;
    // /panels can reconcile the stale command. Compare the pre-refresh snapshot.
    const runningPanels = (explain?.panels ?? workspace?.panels ?? []).filter(
      (panel) => panel.status === "running",
    );

    // A1: single-panel command drift or a launch wrapper hiding the Agent.
    if (runningPanels.length === 1) {
      const onlyPanel = runningPanels[0]!;
      const sessionCmd = commandBasename(session.activeCommand);
      const panelCmd = commandBasename(onlyPanel.activeCommand);
      if (sessionCmd !== panelCmd) {
        findings.push({
          code: "A1_SESSION_PANEL_COMMAND_DRIFT",
          category: "structural",
          terminalSessionId: id,
          detail: `single running panel command mismatch: session.activeCommand=${JSON.stringify(sessionCmd)} vs panel.activeCommand=${JSON.stringify(panelCmd)}`,
        });
      } else if (
        isWrapperActiveCommand(sessionCmd) &&
        onlyPanel.terminalState?.agent
      ) {
        findings.push({
          code: "A1_SESSION_PANEL_COMMAND_DRIFT",
          category: "structural",
          terminalSessionId: id,
          detail: `wrapper activeCommand=${JSON.stringify(sessionCmd)} leaked while agent=${onlyPanel.terminalState.agent}`,
        });
      }
    }

    // A2: 4-API parity on STATE_PARITY_FIELDS
    const listView = extractParityView({
      status: session.status,
      terminalState: session.terminalState,
      programStatus: session.programStatus,
      doneAt: session.doneAt,
      completionRevision: session.completionRevision,
      acknowledgedCompletionRevision: session.acknowledgedCompletionRevision,
    });
    const stateProgramStatus =
      session.status === "running"
        ? (workspace && aggregateProgramStatus(workspace.panels)) ??
          deriveHookProgramStatus(stateRes.terminalState)
        : undefined;
    const stateView = extractParityView({
      status: explain?.sessionStatus ?? session.status,
      terminalState: stateRes.terminalState,
      programStatus: stateProgramStatus,
      doneAt: session.doneAt,
      completionRevision: session.completionRevision,
      acknowledgedCompletionRevision: session.acknowledgedCompletionRevision,
    });
    const listVsStateDiffs = diffParityViews("list", listView, "state", stateView);
    if (listVsStateDiffs.length > 0) {
      findings.push({
        code: "A2_FOUR_API_STATE_DRIFT",
        category: "structural",
        terminalSessionId: id,
        detail: listVsStateDiffs.join("; "),
      });
    }
    if (overview) {
      const overviewView = extractParityView({
        status: overview.status,
        terminalState: overview.terminalState,
        programStatus: overview.programStatus,
        displayStatus: overview.displayStatus,
        displayStatusLabel: overview.displayStatusLabel,
        doneAt: overview.doneAt,
        completionRevision: overview.completionRevision,
        acknowledgedCompletionRevision: overview.acknowledgedCompletionRevision,
      });
      const listVsOverviewDiffs = diffParityViews(
        "list",
        listView,
        "overview",
        overviewView,
      );
      if (listVsOverviewDiffs.length > 0) {
        findings.push({
          code: "A2_FOUR_API_STATE_DRIFT",
          category: "structural",
          terminalSessionId: id,
          detail: listVsOverviewDiffs.join("; "),
        });
      }
    }

    // A3: Exited session must be shell_idle with no programStatus
    if (session.status === "exited") {
      if (
        stateRes.terminalState.state !== "shell_idle" ||
        stateRes.terminalState.agent !== null ||
        session.programStatus !== undefined ||
        (overview && overview.displayStatus !== "exited")
      ) {
        findings.push({
          code: "A3_EXITED_SESSION_NON_IDLE",
          category: "structural",
          terminalSessionId: id,
          detail: `exited session has terminalState=${JSON.stringify(stateRes.terminalState)}, programStatus=${JSON.stringify(session.programStatus)}, displayStatus=${JSON.stringify(overview?.displayStatus)}`,
        });
      }
    }

    // A6: Stale OSC after exit or switch away from codex
    for (const panelExplain of explain?.panels ?? []) {
      if (
        panelExplain.oscProgramStatus &&
        (session.status === "exited" ||
          panelExplain.status === "exited" ||
          (panelExplain.terminalState?.agent &&
            panelExplain.terminalState.agent !== "codex"))
      ) {
        findings.push({
          code: "A6_STALE_OSC_AFTER_EXIT_OR_SWITCH",
          category: "structural",
          terminalSessionId: id,
          detail: `panel=${panelExplain.panelId} retains oscProgramStatus=${panelExplain.oscProgramStatus.state} while status=${panelExplain.status} agent=${panelExplain.terminalState?.agent ?? "null"}`,
        });
      }

      // A7: Orphan pending prompt on exited or shell_idle panel
      if (
        (panelExplain.pendingPermissionRequest.pending ||
          panelExplain.pendingQuestion.pending) &&
        (panelExplain.status === "exited" ||
          panelExplain.terminalState?.state === "shell_idle")
      ) {
        findings.push({
          code: "A7_ORPHAN_PENDING_PROMPT",
          category: "structural",
          terminalSessionId: id,
          detail: `panel=${panelExplain.panelId} has pending prompt while status=${panelExplain.status} state=${panelExplain.terminalState?.state ?? "null"}`,
        });
      }
    }

    // A4 (heuristic): Stuck in agent_starting > 90s
    if (
      session.status === "running" &&
      stateRes.terminalState.state === "agent_starting"
    ) {
      const lastActivityMs = Date.parse(session.lastActivityAt);
      if (Number.isFinite(lastActivityMs) && nowMs - lastActivityMs > 90_000) {
        findings.push({
          code: "A4_STUCK_STARTING_EXPIRED",
          category: "heuristic",
          terminalSessionId: id,
          detail: `agent_starting for ${Math.round((nowMs - lastActivityMs) / 1000)}s`,
        });
      }
    }

    // A5 (heuristic): Local tmux process vs state conflict > 30s
    if (
      local &&
      session.status === "running" &&
      session.tmuxSocketPath &&
      session.tmuxSessionName
    ) {
      const panes = tmuxFacts.get(
        `${session.tmuxSocketPath}::${session.tmuxSessionName}`,
      );
      const lastActivityMs = Date.parse(session.lastActivityAt);
      if (
        panes &&
        panes.length === 1 &&
        Number.isFinite(lastActivityMs) &&
        nowMs - lastActivityMs > 30_000
      ) {
        const pane = panes[0]!;
        const shells = new Set(["zsh", "bash", "sh", "fish"]);
        const onlyShellAlive =
          shells.has(commandBasename(pane.paneCommand) ?? "") &&
          pane.processTree.every((name) => shells.has(name));
        if (
          onlyShellAlive &&
          stateRes.terminalState.state !== "shell_idle"
        ) {
          findings.push({
            code: "A5_PROCESS_VS_STATE_CONFLICT",
            category: "heuristic",
            terminalSessionId: id,
            detail: `only shell process alive (${pane.paneCommand}) for >30s while terminalState=${stateRes.terminalState.state}:${stateRes.terminalState.agent}`,
          });
        }
      }
    }

    // A8 (heuristic) & A9 (structural) from trace
    const trace = explain?.trace ?? [];
    let consecutiveIgnored = 0;
    let maxConsecutiveIgnored = 0;
    for (const entry of trace) {
      if (entry.input.kind === "agent_hook" && entry.outcome === "ignored") {
        consecutiveIgnored += 1;
        maxConsecutiveIgnored = Math.max(
          maxConsecutiveIgnored,
          consecutiveIgnored,
        );
      } else if (entry.input.kind === "agent_hook") {
        consecutiveIgnored = 0;
      }
      if (
        entry.outcome === "applied" &&
        (entry.env.agyHierarchy?.isSubagent ||
          entry.env.codexRolloutMeta?.isSubagent)
      ) {
        findings.push({
          code: "A9_SUBAGENT_HIJACK_OR_ORPHAN_WAIT",
          category: "structural",
          terminalSessionId: id,
          detail: `trace seq=${entry.seq} applied hook from subagent`,
        });
      }
    }
    if (maxConsecutiveIgnored >= 5) {
      findings.push({
        code: "A8_REPEATED_HOOK_IGNORED_STORM",
        category: "heuristic",
        terminalSessionId: id,
        detail: `${maxConsecutiveIgnored} consecutive agent_hook entries ignored`,
      });
    }
  }

  const structuralFindings = findings.filter((f) => f.category === "structural");
  const heuristicFindings = findings.filter((f) => f.category === "heuristic");

  const report = {
    target: baseUrl,
    auditedAt: new Date(nowMs).toISOString(),
    localTmuxCheck: local ? "enabled" : "skipped_remote",
    sessionCount: sessionsList.length,
    structuralViolationCount: structuralFindings.length,
    heuristicWarningCount: heuristicFindings.length,
    structuralViolations: structuralFindings,
    heuristicWarnings: heuristicFindings,
  };

  if (jsonOutput) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(
      `Terminal State Audit (${baseUrl}) — sessions=${report.sessionCount}, structural=${report.structuralViolationCount}, heuristic=${report.heuristicWarningCount}, localTmuxCheck=${report.localTmuxCheck}`,
    );
    for (const item of structuralFindings) {
      console.log(
        `  [STRUCTURAL] ${item.code} session=${item.terminalSessionId}: ${item.detail}`,
      );
    }
    for (const item of heuristicFindings) {
      console.log(
        `  [HEURISTIC]  ${item.code} session=${item.terminalSessionId}: ${item.detail}`,
      );
    }
  }

  if (strictStructural && structuralFindings.length > 0) {
    process.exitCode = 1;
  }
}

async function runCapture(terminalSessionId: string): Promise<void> {
  const baseUrl = normalizeBaseUrl(getArg("--target"));
  const outPath =
    getArg("--out") ??
    path.join(
      os.tmpdir(),
      `terminal-state-badcase-${terminalSessionId.slice(0, 8)}-${Date.now()}.json`,
    );
  const wsMs = Number(getArg("--ws-ms") ?? "500");
  const token = await resolveAuthToken(baseUrl);
  const local = isLoopbackUrl(baseUrl);

  const [sessionListRaw, overviewRes, stateRes, wsEvents] = await Promise.all([
    fetchJson<TerminalSessionListItem[] | { sessions: TerminalSessionListItem[] }>(
      baseUrl,
      "/api/terminal/session",
      token,
    ),
    fetchJson<AppHomeOverviewResponse>(baseUrl, "/api/app/home/overview", token),
    fetchJson<TerminalStateResponse>(
      baseUrl,
      `/api/terminal/session/${encodeURIComponent(terminalSessionId)}/state?explain=1&trace=1&flush=1`,
      token,
    ),
    captureWsEvents(
      baseUrl,
      token,
      terminalSessionId,
      Number.isFinite(wsMs) ? wsMs : 500,
    ),
  ]);

  const sessionsList = Array.isArray(sessionListRaw)
    ? sessionListRaw
    : sessionListRaw.sessions ?? [];
  const session = sessionsList.find(
    (item) => item.terminalSessionId === terminalSessionId,
  );
  if (!session) {
    throw new Error(`Terminal session not found: ${terminalSessionId}`);
  }
  const overview = overviewRes.sessions.find(
    (item) => item.terminalSessionId === terminalSessionId,
  );

  let workspace: TerminalPanelWorkspace | null = null;
  if (session.status === "running") {
    try {
      const panelRes = await fetchJson<{ workspace?: TerminalPanelWorkspace } | TerminalPanelWorkspace>(
        baseUrl,
        `/api/terminal/session/${encodeURIComponent(terminalSessionId)}/panels`,
        token,
      );
      workspace =
        "workspace" in panelRes && panelRes.workspace
          ? panelRes.workspace
          : "panels" in panelRes
            ? panelRes
            : null;
    } catch {
      workspace = null;
    }
  }

  const tmuxFacts = local
    ? await readLocalTmuxFacts([session])
    : new Map<string, TmuxPaneFact[]>();
  const paneFacts =
    session.tmuxSocketPath && session.tmuxSessionName
      ? (tmuxFacts.get(`${session.tmuxSocketPath}::${session.tmuxSessionName}`) ??
        [])
      : [];

  const trace: TerminalStateTraceEntry[] = stateRes.explain?.trace ?? [];
  const sessionAliasMap = new Map([[terminalSessionId, "session-1"]]);

  const sanitizedExplain = stateRes.explain
    ? {
        sessionStatus: stateRes.explain.sessionStatus,
        winningSource: stateRes.explain.winningSource,
        panels: stateRes.explain.panels.map((panel, index) => ({
          panelId: panel.panelId,
          alias: `panel-${index + 1}`,
          role: panel.role,
          status: panel.status,
          activeCommand: commandBasename(panel.activeCommand),
          terminalState: panel.terminalState,
          agentLease: panel.agentLease,
          oscProgramStatus: panel.oscProgramStatus,
          pendingPermissionRequest: panel.pendingPermissionRequest,
          pendingQuestion: panel.pendingQuestion,
          piWaitState: panel.piWaitState,
        })),
        attention: {
          activeSlot: stateRes.explain.attention.activeSlot
            ? {
                state: stateRes.explain.attention.activeSlot.state,
                actionKind: stateRes.explain.attention.activeSlot.actionKind,
                panelId: stateRes.explain.attention.activeSlot.panelId,
              }
            : null,
          suppressedCount:
            stateRes.explain.attention.suppressedCandidates.length,
        },
      }
    : null;

  const bundle = {
    schemaVersion: 1,
    capturedAt: new Date().toISOString(),
    localTmuxCheck: local ? "enabled" : "skipped_remote",
    snapshots: {
      listSession: sanitizeSessionForCapture(session, 0),
      homeOverview: sanitizeOverviewForCapture(overview, 0),
      stateResponse: {
        terminalState: stateRes.terminalState,
        explain: sanitizedExplain,
      },
      panelWorkspace: sanitizeWorkspaceForCapture(workspace),
    },
    backendReplay: {
      inputs: trace.map((entry) => ({
        seq: entry.seq,
        at: entry.at,
        input: entry.input,
        env: entry.env,
        outcome: entry.outcome,
        ignoreReason: entry.ignoreReason ?? null,
        reasonDetail: entry.reasonDetail ?? null,
        previousProjection: entry.previousProjection,
        nextProjection: entry.nextProjection,
        emittedEventKinds: entry.emittedEventKinds,
      })),
    },
    clientReplay: {
      wsEvents: wsEvents.map((event) =>
        sanitizeWsEventForCapture(event, sessionAliasMap),
      ),
    },
    externalPhysicalFacts: {
      panes: paneFacts.map((pane) => ({
        paneId: pane.paneId,
        paneDead: pane.paneDead,
        paneCommand: commandBasename(pane.paneCommand),
        processTree: pane.processTree,
      })),
    },
  };

  await writeFileMode600(outPath, JSON.stringify(bundle, null, 2) + "\n");
  console.log(
    JSON.stringify(
      {
        captured: true,
        outPath,
        traceEntries: trace.length,
        wsEvents: wsEvents.length,
        panes: paneFacts.length,
      },
      null,
      2,
    ),
  );
}

async function main(): Promise<void> {
  const captureId = getArg("--capture");
  if (captureId) {
    await runCapture(captureId);
    return;
  }
  await runAuditLive();
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
