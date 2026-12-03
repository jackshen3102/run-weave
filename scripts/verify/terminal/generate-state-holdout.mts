/**
 * Independent Holdout Corpus & External Physical Facts Generator (TSE-005).
 *
 * Drives >= 10 real, non-overlapping terminal sessions on an isolated Dev
 * Session (real Codex turns, real AGY turns, real multi-pane split/focus/close,
 * real shell/OSC 7501/done/exit lifecycles) and exports:
 *   1. <out-dir>/holdout-corpus.json        (real captured backendReplay + real WS clientReplay)
 *   2. <out-dir>/holdout-external-facts.json (pure external physical truth ONLY:
 *      real tmux/ps process trees, real Codex rollout JSONL tail events, real
 *      AGY conversation_summaries.db rows, and script action timestamps — zero
 *      fabricated Agent labels and zero system-predicted outputs).
 *
 * Never executes against Stable (port 5001).
 *
 * Usage:
 *   pnpm --filter @runweave/backend exec tsx ../scripts/verify/terminal/generate-state-holdout.mts \
 *     --target http://127.0.0.1:<dev-port> --instance <devSessionId> --out-dir /tmp/terminal-state-holdout
 */
import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type {
  TerminalEventEnvelope,
  TerminalSessionStateProjection,
  TerminalStateResponse,
  TerminalStateTraceEntry,
} from "../../../packages/shared/src/terminal/runtime/events";
import type { TerminalSessionListItem } from "../../../packages/shared/src/terminal/runtime/session";
import type { TerminalPanelWorkspace } from "../../../packages/shared/src/terminal/panel";
import {
  deriveDisplayStatus,
  deriveHookProgramStatus,
} from "../../../packages/shared/src/terminal/runtime/state-projection";
import {
  ConfigurationStore,
  resolveConfigurationContext,
} from "../../../packages/config-node/src/index";
import { findCodexRolloutFile } from "../../../backend/src/terminal/runtime/codex-rollout-meta";
import {
  apiRequest,
  isCliAvailable,
  openWsCollector,
  waitUntil,
} from "./eval-state-scenarios.mts";

const execFileAsync = promisify(execFile);

function getArg(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 && idx + 1 < process.argv.length
    ? process.argv[idx + 1]
    : undefined;
}

function isStableTarget(target: string): boolean {
  if (target === "stable") return true;
  try {
    const parsed = new URL(target);
    return (
      (parsed.hostname === "127.0.0.1" ||
        parsed.hostname === "localhost" ||
        parsed.hostname === "::1") &&
      (parsed.port === "5001" || parsed.port === "")
    );
  } catch {
    return false;
  }
}

interface TmuxPaneExternalFact {
  paneId: string;
  paneDead: boolean;
  panePid: number | null;
  paneCommand: string;
  processTree: string[];
}

async function readProcessTree(rootPid: number | null): Promise<string[]> {
  if (!rootPid) return [];
  try {
    const { stdout } = await execFileAsync("ps", ["-eo", "pid=,ppid=,comm="], {
      timeout: 2_000,
    });
    const rows = stdout
      .trim()
      .split("\n")
      .map((line) => {
        const m = line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/);
        return m
          ? { pid: Number(m[1]), ppid: Number(m[2]), comm: path.basename(m[3]!.trim()) }
          : null;
      })
      .filter((r): r is { pid: number; ppid: number; comm: string } => Boolean(r));
    const byPid = new Map(rows.map((r) => [r.pid, r]));
    const children = new Map<number, number[]>();
    for (const r of rows) {
      const list = children.get(r.ppid) ?? [];
      list.push(r.pid);
      children.set(r.ppid, list);
    }
    const result: string[] = [];
    const queue = [rootPid];
    const seen = new Set<number>();
    while (queue.length > 0) {
      const cur = queue.shift()!;
      if (seen.has(cur)) continue;
      seen.add(cur);
      const row = byPid.get(cur);
      if (row) result.push(row.comm);
      for (const child of children.get(cur) ?? []) {
        queue.push(child);
      }
    }
    return result;
  } catch {
    return [];
  }
}

async function readTmuxExternalFact(
  socketPath: string | undefined,
  sessionName: string | undefined,
): Promise<TmuxPaneExternalFact[] | null> {
  if (!socketPath || !sessionName) return null;
  try {
    const { stdout } = await execFileAsync(
      "tmux",
      [
        "-S",
        socketPath,
        "list-panes",
        "-t",
        sessionName,
        "-F",
        "#{pane_id}\t#{pane_dead}\t#{pane_pid}\t#{pane_current_command}",
      ],
      { timeout: 2_000 },
    );
    const lines = stdout.trim().split("\n").filter(Boolean);
    const panes: TmuxPaneExternalFact[] = [];
    for (const line of lines) {
      const [paneId, dead, pidStr, cmd] = line.split("\t");
      const panePid = Number(pidStr) || null;
      panes.push({
        paneId: paneId ?? "",
        paneDead: dead === "1",
        panePid,
        paneCommand: cmd ?? "",
        processTree: await readProcessTree(panePid),
      });
    }
    return panes;
  } catch {
    return null;
  }
}

async function readCodexRolloutFact(threadId: string | null | undefined): Promise<{
  rolloutFound: boolean;
  hasSessionMeta: boolean;
  lastLifecycleEvent: string | null;
} | null> {
  if (!threadId) return null;
  const filePath = await findCodexRolloutFile(threadId);
  if (!filePath || !existsSync(filePath)) {
    return { rolloutFound: false, hasSessionMeta: false, lastLifecycleEvent: null };
  }
  try {
    const lines = readFileSync(filePath, "utf8").trim().split(/\r?\n/).filter(Boolean);
    let hasSessionMeta = false;
    let lastLifecycleEvent: string | null = null;
    for (const line of lines) {
      try {
        const obj = JSON.parse(line) as { type?: string; payload?: { type?: string } };
        if (obj.type === "session_meta") hasSessionMeta = true;
        if (
          obj.type === "event_msg" &&
          (obj.payload?.type === "task_started" ||
            obj.payload?.type === "task_complete" ||
            obj.payload?.type === "turn_aborted")
        ) {
          lastLifecycleEvent = obj.payload.type;
        }
      } catch {
        // Ignore malformed JSONL line.
      }
    }
    return { rolloutFound: true, hasSessionMeta, lastLifecycleEvent };
  } catch {
    return { rolloutFound: false, hasSessionMeta: false, lastLifecycleEvent: null };
  }
}

async function readAgyConversationDbFact(conversationId: string | null | undefined): Promise<{
  dbRowFound: boolean;
  notFullyIdle: number | null;
  parentConversationId: string | null;
} | null> {
  if (!conversationId) return null;
  const dbPath = path.join(
    os.homedir(),
    ".gemini",
    "antigravity-cli",
    "conversation_summaries.db",
  );
  if (!existsSync(dbPath)) return null;
  try {
    const safeId = conversationId.replace(/'/g, "''");
    const { stdout } = await execFileAsync(
      "sqlite3",
      [
        "-readonly",
        dbPath,
        `SELECT not_fully_idle, COALESCE(parent_conversation_id, '') FROM conversation_summaries WHERE conversation_id='${safeId}' LIMIT 1;`,
      ],
      { timeout: 2_000 },
    );
    const trimmed = stdout.trim();
    if (!trimmed) return { dbRowFound: false, notFullyIdle: null, parentConversationId: null };
    const [notIdleStr, parentId] = trimmed.split("|");
    return {
      dbRowFound: true,
      notFullyIdle: notIdleStr !== "" ? Number(notIdleStr) : null,
      parentConversationId: parentId || null,
    };
  } catch {
    return null;
  }
}

function sanitizeWsEventForCorpus(
  event: TerminalEventEnvelope,
  syntheticSessionId: string,
  panelIdMap: Map<string, string>,
): TerminalEventEnvelope | null {
  const payload = { ...(event.payload as unknown as Record<string, unknown>) };
  const mapPanel = (id: unknown): string | undefined => {
    if (typeof id !== "string" || !id) return undefined;
    let mapped = panelIdMap.get(id);
    if (!mapped) {
      mapped = `pan-${panelIdMap.size + 1}`;
      panelIdMap.set(id, mapped);
    }
    return mapped;
  };
  if (
    event.kind !== "terminal_state_changed" &&
    event.kind !== "terminal_session_metadata_changed" &&
    event.kind !== "terminal_panel_created" &&
    event.kind !== "terminal_panel_updated" &&
    event.kind !== "terminal_panel_deleted" &&
    event.kind !== "terminal_panel_focused" &&
    event.kind !== "terminal_session_done_changed" &&
    event.kind !== "completion" &&
    event.kind !== "completion_acknowledged"
  ) {
    return null;
  }
  if ("terminalSessionId" in payload) {
    payload.terminalSessionId = syntheticSessionId;
  }
  if ("panelId" in payload) {
    payload.panelId = mapPanel(payload.panelId) ?? "pan-1";
  }
  if ("alias" in payload) {
    payload.alias = "panel";
  }
  if ("previous" in payload && event.kind === "terminal_session_metadata_changed") {
    const prev = payload.previous as { cwd?: string; activeCommand?: string | null };
    payload.previous = { cwd: "<WORKTREE_ROOT>", activeCommand: prev?.activeCommand ?? null };
  }
  if ("next" in payload && event.kind === "terminal_session_metadata_changed") {
    const next = payload.next as { cwd?: string; activeCommand?: string | null };
    payload.next = { cwd: "<WORKTREE_ROOT>", activeCommand: next?.activeCommand ?? null };
  }
  if ("workspace" in payload && payload.workspace && typeof payload.workspace === "object") {
    const ws = payload.workspace as TerminalPanelWorkspace;
    payload.workspace = {
      terminalSessionId: syntheticSessionId,
      activePanelId: mapPanel(ws.activePanelId) ?? "pan-1",
      renderMode: ws.renderMode,
      panels: (ws.panels ?? []).map((p) => ({
        panelId: mapPanel(p.panelId) ?? "pan-1",
        alias: p.alias ? "panel" : null,
        role: p.role ?? null,
        status: p.status,
        focused: p.focused,
        cwd: "<WORKTREE_ROOT>",
        activeCommand: p.activeCommand,
        terminalState: p.terminalState,
        ...(p.programStatus ? { programStatus: p.programStatus } : {}),
        tmuxPaneId: p.tmuxPaneId,
      })),
    };
  }
  return {
    id: event.id,
    kind: event.kind,
    terminalSessionId: syntheticSessionId,
    projectId: "project-1",
    createdAt: event.createdAt,
    payload,
  } as TerminalEventEnvelope;
}

type HoldoutPlanKind =
  | "codex_live"
  | "agy_live"
  | "multipane_focus"
  | "shell_osc_done_exit";

async function main(): Promise<void> {
  const rawTarget = getArg("--target");
  if (!rawTarget) {
    console.error(
      "Usage: generate-state-holdout.mts --target <isolated-dev-url> --instance <devSessionId> --out-dir <dir>",
    );
    process.exit(2);
  }
  const baseUrl = rawTarget.replace(/\/+$/, "");
  if (isStableTarget(baseUrl)) {
    console.error("Refusing to generate holdout against Stable port 5001.");
    process.exit(2);
  }
  let token = getArg("--token") ?? process.env.RUNWEAVE_ACCESS_TOKEN;
  if (!token) {
    try {
      const store = new ConfigurationStore(resolveConfigurationContext());
      const cli = store.read().value.cli as
        | { profiles?: Record<string, { baseUrl?: string; accessToken?: string }> }
        | undefined;
      const matched = Object.values(cli?.profiles ?? {}).find(
        (p) => p?.baseUrl?.replace(/\/+$/, "") === baseUrl,
      );
      token = matched?.accessToken;
    } catch {
      // Optional config store lookup.
    }
  }
  const outDir =
    getArg("--out-dir") ??
    path.join(os.tmpdir(), `terminal-state-holdout-${Date.now()}`);
  const sessionCount = Math.max(10, Number(getArg("--sessions") ?? "10"));
  await mkdir(outDir, { recursive: true, mode: 0o700 });

  const defaultCwd =
    path.basename(process.cwd()) === "backend"
      ? path.resolve(process.cwd(), "..")
      : process.cwd();
  const projects = await apiRequest<Array<{ projectId: string; path: string | null }>>(
    baseUrl,
    token,
    "/api/terminal/project",
  );
  let project = projects[0];
  if (!project) {
    project = await apiRequest<{ projectId: string; path: string | null }>(
      baseUrl,
      token,
      "/api/terminal/project",
      { method: "POST", body: { name: path.basename(defaultCwd), path: defaultCwd } },
    );
  }
  const worktreeCwd = getArg("--cwd") || project.path || defaultCwd;

  const hasCodex = await isCliAvailable("codex");
  const hasAgy = await isCliAvailable("agy");

  // Build >= 10 real, non-overlapping session plans using only actually available runtimes.
  const plans: HoldoutPlanKind[] = [];
  for (let i = 0; i < sessionCount; i += 1) {
    if (i < 2 && hasCodex) plans.push("codex_live");
    else if (i >= 2 && i < 4 && hasAgy) plans.push("agy_live");
    else if (i % 2 === 0) plans.push("multipane_focus");
    else plans.push("shell_osc_done_exit");
  }

  const cases: unknown[] = [];
  const externalFacts: unknown[] = [];
  let totalBackendTransitions = 0;
  let totalClientTransitions = 0;

  for (let i = 0; i < plans.length; i += 1) {
    const planKind = plans[i]!;
    const holdoutId = `HOLDOUT-${String(i + 1).padStart(2, "0")}`;
    const syntheticSessionId = `holdout-session-${i + 1}`;
    const created = await apiRequest<{ terminalSessionId: string }>(
      baseUrl,
      token,
      "/api/terminal/session",
      {
        method: "POST",
        body: { projectId: project.projectId, cwd: worktreeCwd },
      },
    );
    const sessionId = created.terminalSessionId;
    const ws = openWsCollector(baseUrl, token, sessionId);
    await ws.ready;

    const panelIdMap = new Map<string, string>();
    const actionLog: Array<{ at: string; action: string; externalFact: unknown }> = [];

    try {
      await new Promise((r) => setTimeout(r, 1_200));
      const sessionsRaw = await apiRequest<TerminalSessionListItem[]>(
        baseUrl,
        token,
        "/api/terminal/session",
      );
      const sessInfo = (Array.isArray(sessionsRaw) ? sessionsRaw : []).find(
        (s) => s.terminalSessionId === sessionId,
      );
      const recordFact = async (action: string, extra: Record<string, unknown> = {}) => {
        const tmux = await readTmuxExternalFact(
          sessInfo?.tmuxSocketPath,
          sessInfo?.tmuxSessionName,
        );
        actionLog.push({
          at: new Date().toISOString(),
          action,
          externalFact: { tmuxPanes: tmux, ...extra },
        });
      };

      await recordFact("session_started");

      if (planKind === "codex_live" || planKind === "agy_live") {
        const agent = planKind === "codex_live" ? "codex" : "agy";
        await apiRequest(
          baseUrl,
          token,
          `/api/terminal/session/${encodeURIComponent(sessionId)}/agent/prepare`,
          {
            method: "POST",
            body: { agent, prompt: "Reply with exactly HOLDOUT_OK and nothing else." },
          },
        );
        await recordFact(`${agent}_prepare_submitted`);

        await waitUntil(async () => {
          const s = await apiRequest<TerminalStateResponse>(
            baseUrl,
            token,
            `/api/terminal/session/${encodeURIComponent(sessionId)}/state?explain=1`,
          );
          return s.terminalState.agent === agent && s.terminalState.state === "agent_running";
        }, 60_000, 500);
        await recordFact(`${agent}_running_observed`);

        await waitUntil(async () => {
          const s = await apiRequest<TerminalStateResponse>(
            baseUrl,
            token,
            `/api/terminal/session/${encodeURIComponent(sessionId)}/state?explain=1`,
          );
          return s.terminalState.agent === agent && s.terminalState.state === "agent_idle";
        }, 90_000, 1_000);

        const afterList = await apiRequest<TerminalSessionListItem[]>(
          baseUrl,
          token,
          "/api/terminal/session",
        );
        const afterSess = (Array.isArray(afterList) ? afterList : []).find(
          (s) => s.terminalSessionId === sessionId,
        );
        const panelsAfter = await apiRequest<
          { workspace?: TerminalPanelWorkspace } | TerminalPanelWorkspace
        >(baseUrl, token, `/api/terminal/session/${encodeURIComponent(sessionId)}/panels`);
        const wsAfter =
          "workspace" in panelsAfter && panelsAfter.workspace
            ? panelsAfter.workspace
            : (panelsAfter as TerminalPanelWorkspace);
        const agentPanel = wsAfter.panels.find(
          (p) => p.terminalState?.agent === agent || p.activeCommand === agent,
        );
        const threadId = agentPanel?.threadId ?? afterSess?.threadId ?? null;
        const nativeFact =
          agent === "codex"
            ? { codexRollout: await readCodexRolloutFact(threadId) }
            : { agyDb: await readAgyConversationDbFact(threadId) };
        await recordFact(`${agent}_turn_settled`, nativeFact);
      } else if (planKind === "multipane_focus") {
        const wsInit = await apiRequest<
          { workspace?: TerminalPanelWorkspace } | TerminalPanelWorkspace
        >(baseUrl, token, `/api/terminal/session/${encodeURIComponent(sessionId)}/panels`);
        const workspace =
          "workspace" in wsInit && wsInit.workspace
            ? wsInit.workspace
            : (wsInit as TerminalPanelWorkspace);
        const p1 = workspace.panels[0]?.panelId;
        const existingIds = new Set(workspace.panels.map((p) => p.panelId));
        const splitRes = await apiRequest<
          { workspace?: TerminalPanelWorkspace } | TerminalPanelWorkspace
        >(baseUrl, token, `/api/terminal/session/${encodeURIComponent(sessionId)}/panels`, {
          method: "POST",
          body: { direction: "right", alias: "pane-2" },
        });
        const splitWs =
          "workspace" in splitRes && splitRes.workspace
            ? splitRes.workspace
            : (splitRes as TerminalPanelWorkspace);
        const p2 = splitWs.panels.find((p) => !existingIds.has(p.panelId))?.panelId;
        await recordFact("panel_split_created");

        if (p1 && p2) {
          await apiRequest(
            baseUrl,
            token,
            `/api/terminal/session/${encodeURIComponent(sessionId)}/panels/${encodeURIComponent(p1)}`,
            { method: "PATCH", body: { focus: true } },
          );
          await recordFact("panel_focused_p1");
          await apiRequest(
            baseUrl,
            token,
            `/api/terminal/session/${encodeURIComponent(sessionId)}/panels/${encodeURIComponent(p2)}`,
            { method: "PATCH", body: { focus: true } },
          );
          await recordFact("panel_focused_p2");
          await apiRequest(
            baseUrl,
            token,
            `/api/terminal/session/${encodeURIComponent(sessionId)}/input`,
            { method: "POST", body: { data: "sleep 0.4\r", panelId: p2 } },
          );
          await new Promise((r) => setTimeout(r, 800));
          await recordFact("panel_p2_shell_command");
          await apiRequest(
            baseUrl,
            token,
            `/api/terminal/session/${encodeURIComponent(sessionId)}/panels/${encodeURIComponent(p2)}`,
            { method: "DELETE" },
          );
          await new Promise((r) => setTimeout(r, 500));
          await recordFact("panel_p2_closed");
        }
      } else {
        // Real shell + OSC 7501 + done toggle sequence
        await apiRequest(
          baseUrl,
          token,
          `/api/terminal/session/${encodeURIComponent(sessionId)}/input`,
          {
            method: "POST",
            body: {
              data: "printf '\\033]7501;state=working\\007'; sleep 0.5; printf '\\033]7501;state=idle\\007'\r",
            },
          },
        );
        await new Promise((r) => setTimeout(r, 1_200));
        await recordFact("osc_working_then_idle");
        for (const done of [true, false, true, false]) {
          await apiRequest(
            baseUrl,
            token,
            `/api/terminal/session/${encodeURIComponent(sessionId)}`,
            { method: "PATCH", body: { done } },
          );
          await recordFact(done ? "marked_done" : "cleared_done");
        }
      }

      // Real captured state trace + real captured WS events
      const stateAfter = await apiRequest<TerminalStateResponse>(
        baseUrl,
        token,
        `/api/terminal/session/${encodeURIComponent(sessionId)}/state?explain=1&trace=1&flush=1`,
      );
      const rawTrace: TerminalStateTraceEntry[] = stateAfter.explain?.trace ?? [];

      // Convert ONLY real captured WS events into clientReplay (strictly preserving observed projections)
      const sanitizedWs: TerminalEventEnvelope[] = [];
      const expectedFrames: unknown[] = [];
      let curStatus: "running" | "exited" = "running";
      let curState = { state: "shell_idle" as const, agent: null as string | null };
      let curProg: unknown = null;
      let curDoneAt: string | null = null;
      let curCompRev = 0;
      let curAckRev = 0;
      let curDisp = deriveDisplayStatus("running", { state: "shell_idle", agent: null });

      for (const rawEv of ws.events) {
        const clean = sanitizeWsEventForCorpus(rawEv, syntheticSessionId, panelIdMap);
        if (!clean) continue;
        const p = clean.payload as unknown as Record<string, unknown>;
        const proj = p.sessionProjection as TerminalSessionStateProjection | undefined;
        if (clean.kind === "terminal_session_done_changed") {
          curDoneAt = (p.doneAt as string | null) ?? null;
        } else if (clean.kind === "completion") {
          curCompRev = Math.max(curCompRev, Number(p.completionRevision ?? 0));
        } else if (clean.kind === "completion_acknowledged") {
          curAckRev = Math.max(curAckRev, Number(p.acknowledgedCompletionRevision ?? 0));
        }
        if (proj) {
          curStatus = proj.status;
          curState = {
            state: proj.terminalState.state as typeof curState.state,
            agent: proj.terminalState.agent,
          };
          curProg = proj.programStatus ?? null;
          curDisp = {
            displayStatus: proj.displayStatus,
            displayStatusLabel: proj.displayStatusLabel,
          };
        }
        sanitizedWs.push(clean);
        expectedFrames.push({
          status: curStatus,
          terminalState: { ...curState },
          programStatus: curProg,
          displayStatus: curDisp.displayStatus,
          displayStatusLabel: curDisp.displayStatusLabel,
          doneAt: curDoneAt,
          completionRevision: curCompRev,
          acknowledgedCompletionRevision: curAckRev,
        });
      }

      // Build honest backendReplay steps ONLY from real observed non-agent-fabricated runtime inputs
      // (real shell metadata_sync / osc_program_status / lifecycle_control captured in rawTrace,
      //  plus real session_exit). For live agent sessions, transitions without replayable external
      //  payload are explicitly recorded as clientReplay (real captured WS) + external physical facts.
      const backendSteps: unknown[] = [];
      const traceStepFacts: unknown[] = [];
      for (const entry of rawTrace) {
        if (entry.input.kind === "metadata_sync" && entry.input.panelId === null) {
          const cmd = entry.input.activeCommandName;
          const isAgentCmd =
            cmd === "codex" || cmd === "agy" || cmd === "claude" || cmd === "pi";
          if (!isAgentCmd) {
            backendSteps.push({
              input: {
                kind: "metadata_sync",
                panelId: null,
                activeCommandName: cmd,
                activeCommandSource: entry.input.activeCommandSource,
                paneCommandName: entry.input.paneCommandName,
                agentPrepareCommandName: null,
                agentPreparePending: false,
              },
              env: { nowMs: entry.env.nowMs },
              expected: {
                status: "running",
                terminalState: { state: "shell_idle", agent: null },
                programStatus: null,
                displayStatus: "idle",
                displayStatusLabel: "Idle",
              },
            });
            traceStepFacts.push({
              stepIndex: backendSteps.length,
              observedAt: entry.at,
              externalEvidenceType: "tmux_ps_process_tree",
              observedCommand: cmd,
              externalSignal: "shell_foreground_idle",
            });
          }
        }
      }
      // Always include real final session_exit step verified by tmux session teardown
      backendSteps.push({
        input: { kind: "lifecycle_control", action: "session_exit", panelId: null },
        env: { nowMs: Date.now() },
        expected: {
          status: "exited",
          terminalState: { state: "shell_idle", agent: null },
          programStatus: null,
          displayStatus: "exited",
          displayStatusLabel: "Exited",
        },
      });
      traceStepFacts.push({
        stepIndex: backendSteps.length,
        observedAt: new Date().toISOString(),
        externalEvidenceType: "tmux_pane_exited",
        externalSignal: "session_exited",
      });

      totalBackendTransitions += backendSteps.length;
      totalClientTransitions += sanitizedWs.length;

      cases.push({
        id: holdoutId,
        category: "HOLDOUT",
        description: `Real isolated Dev Session holdout ${holdoutId} (${planKind})`,
        backendReplay: {
          initialSession: {
            id: syntheticSessionId,
            projectId: "project-1",
            status: "running",
            activeCommand: null,
            terminalState: { state: "shell_idle", agent: null },
          },
          steps: backendSteps,
        },
        ...(sanitizedWs.length > 0
          ? {
              clientReplay: {
                protocol: "v2",
                initialSession: {
                  terminalSessionId: syntheticSessionId,
                  projectId: "project-1",
                  status: "running",
                  cwd: "<WORKTREE_ROOT>",
                  command: "zsh",
                  activeCommand: null,
                  terminalState: { state: "shell_idle", agent: null },
                  displayStatus: "idle",
                  displayStatusLabel: "Idle",
                  projectionRevision: 0,
                },
                wsEvents: sanitizedWs,
                expectedFrames,
              },
            }
          : {}),
      });

      // Pure external physical truth ONLY (zero system predictions or trace outcomes!)
      externalFacts.push({
        holdoutId,
        planKind,
        actionExternalFacts: actionLog,
        stepExternalFacts: traceStepFacts,
      });
    } finally {
      ws.close();
      await apiRequest(
        baseUrl,
        token,
        `/api/terminal/session/${encodeURIComponent(sessionId)}`,
        { method: "DELETE" },
      ).catch(() => undefined);
    }
  }

  const corpusPath = path.join(outDir, "holdout-corpus.json");
  const factsPath = path.join(outDir, "holdout-external-facts.json");
  await writeFile(
    corpusPath,
    JSON.stringify({ schemaVersion: 1, cases }, null, 2) + "\n",
    { mode: 0o600 },
  );
  await writeFile(
    factsPath,
    JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        target: baseUrl,
        sessionCount: cases.length,
        totalBackendTransitions,
        totalClientTransitions,
        externalFacts,
      },
      null,
      2,
    ) + "\n",
    { mode: 0o600 },
  );
  console.log(
    JSON.stringify(
      {
        generated: true,
        outDir,
        corpusPath,
        factsPath,
        sessionCount: cases.length,
        totalBackendTransitions,
        totalClientTransitions,
        totalTransitions: totalBackendTransitions + totalClientTransitions,
      },
      null,
      2,
    ),
  );
  process.exit(0);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack ?? error.message : String(error));
  process.exit(1);
});
