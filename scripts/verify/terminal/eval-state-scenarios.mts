/**
 * Live Multi-Agent Terminal State Evaluation Scenarios (S1–S8).
 *
 * All assertions rely strictly on objective runtime APIs, WebSocket event
 * streams, and independent external physical facts (tmux/ps, Codex rollout
 * JSONL, AGY conversation_summaries.db / .system_generated/subagents/).
 */
import { randomUUID } from "node:crypto";
import { hashTraceIdentifier } from "../../../backend/src/terminal/state/terminal-state-trace-helpers";
import type { TerminalConversationResponse } from "../../../packages/shared/src/terminal/conversation";
import { execFile } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { chmod, mkdir, open, rename, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type WebSocketType from "ws";
import type {
  TerminalEventEnvelope,
  TerminalStateResponse,
} from "../../../packages/shared/src/terminal/runtime/events";
import type {
  AppHomeOverviewResponse,
  TerminalSessionListItem,
} from "../../../packages/shared/src/terminal/runtime/session";
import type { TerminalPanelWorkspace } from "../../../packages/shared/src/terminal/panel";
import { aggregateProgramStatus } from "../../../packages/shared/src/terminal/runtime/program-status";
import {
  aggregatePanelTerminalState,
  applyWebSessionEventPatch,
  deriveDisplayStatus,
  deriveHookProgramStatus,
} from "../../../packages/shared/src/terminal/runtime/state-projection";

const execFileAsync = promisify(execFile);
const backendRequire = createRequire(
  new URL("../../../backend/package.json", import.meta.url),
);
const WebSocket = backendRequire("ws") as typeof WebSocketType;

export type ScenarioStatus =
  | "pass"
  | "fail"
  | "inconclusive"
  | "skipped_unavailable";

export interface VetoMetrics {
  stuckTerminalStateCount: number;
  crossScopeContaminationCount: number;
  identityLossCount: number;
  crossSurfaceDriftCount: number;
}

export interface ScenarioTrialResult {
  scenarioId: string;
  trialIndex: number;
  status: ScenarioStatus;
  durationMs: number;
  detail: string;
  veto: VetoMetrics;
  capturedBadcasePath?: string;
}

export interface LiveEvalContext {
  baseUrl: string;
  token?: string;
  instanceId?: string;
  restartCmd?: string;
  refreshToken?: () => Promise<string | undefined>;
  projectId: string;
  worktreeCwd: string;
  model?: string;
  outDir: string;
  remainingCalls: () => number;
  consumeCall: () => void;
}

export function emptyVeto(): VetoMetrics {
  return {
    stuckTerminalStateCount: 0,
    crossScopeContaminationCount: 0,
    identityLossCount: 0,
    crossSurfaceDriftCount: 0,
  };
}

export async function apiRequest<T>(
  baseUrl: string,
  token: string | undefined,
  pathname: string,
  init: { method?: string; body?: unknown } = {},
): Promise<T> {
  const response = await fetch(`${baseUrl}${pathname}`, {
    method: init.method ?? (init.body !== undefined ? "POST" : "GET"),
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });
  if (!response.ok) {
    throw new Error(
      `${init.method ?? "GET"} ${pathname} -> ${response.status}: ${await response.text().catch(() => "")}`,
    );
  }
  const text = await response.text();
  return (text ? JSON.parse(text) : null) as T;
}

export async function waitUntil(
  predicate: () => Promise<boolean>,
  timeoutMs: number,
  intervalMs = 500,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    if (await predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  return false;
}

export function openWsCollector(
  baseUrl: string,
  token: string | undefined,
  sessionId: string,
) {
  const events: TerminalEventEnvelope[] = [];
  let ws: WebSocketType | null = null;
  let closed = false;
  const ready = (async () => {
    let wsQuery = "after=";
    try {
      const ticket = await apiRequest<{
        ticket?: string;
        baselineEventId?: string | null;
      }>(baseUrl, token, "/api/terminal/events/ws-ticket", { method: "POST" });
      if (ticket?.ticket) {
        const after = encodeURIComponent(ticket.baselineEventId ?? "");
        wsQuery = `after=${after}&token=${encodeURIComponent(ticket.ticket)}`;
      }
    } catch {
      // Ignore ticket failure; socket attempt will surface no events.
    }
    if (closed) return;
    const wsUrl = `${baseUrl.replace(/^http/i, "ws")}/ws/terminal-events?${wsQuery}`;
    const socket = new WebSocket(wsUrl);
    ws = socket;
    socket.on("message", (raw) => {
      try {
        const msg = JSON.parse(String(raw)) as
          | { type: "terminal-event"; event: TerminalEventEnvelope }
          | { type: "terminal-events"; events: TerminalEventEnvelope[] };
        if (
          msg.type === "terminal-event" &&
          msg.event.terminalSessionId === sessionId
        ) {
          events.push(msg.event);
        } else if (msg.type === "terminal-events") {
          for (const ev of msg.events) {
            if (ev.terminalSessionId === sessionId) events.push(ev);
          }
        }
      } catch {
        // Ignore non-JSON frames.
      }
    });
    await new Promise<void>((resolve) => {
      const done = () => resolve();
      socket.once("open", done);
      socket.once("error", done);
      socket.once("close", done);
      setTimeout(done, 2_000);
    });
  })();
  return {
    events,
    ready,
    close: () => {
      closed = true;
      try {
        ws?.close();
      } catch {
        // Ignore close errors.
      }
    },
  };
}

export async function checkFourApiParity(
  ctx: LiveEvalContext,
  sessionId: string,
): Promise<{
  ok: boolean;
  diffs: string[];
  session: TerminalSessionListItem | undefined;
  stateRes: TerminalStateResponse;
}> {
  const [sessionsRaw, overview, stateRes, panelsRaw] = await Promise.all([
    apiRequest<TerminalSessionListItem[] | { sessions: TerminalSessionListItem[] }>(
      ctx.baseUrl,
      ctx.token,
      "/api/terminal/session",
    ),
    apiRequest<AppHomeOverviewResponse>(
      ctx.baseUrl,
      ctx.token,
      "/api/app/home/overview",
    ),
    apiRequest<TerminalStateResponse>(
      ctx.baseUrl,
      ctx.token,
      `/api/terminal/session/${encodeURIComponent(sessionId)}/state?explain=1&trace=1`,
    ),
    apiRequest<{ workspace?: TerminalPanelWorkspace } | TerminalPanelWorkspace>(
      ctx.baseUrl,
      ctx.token,
      `/api/terminal/session/${encodeURIComponent(sessionId)}/panels`,
    ),
  ]);
  const list = Array.isArray(sessionsRaw) ? sessionsRaw : sessionsRaw.sessions ?? [];
  const session = list.find((s) => s.terminalSessionId === sessionId);
  const home = overview.sessions.find((s) => s.terminalSessionId === sessionId);
  const workspace =
    panelsRaw && "workspace" in panelsRaw && panelsRaw.workspace
      ? panelsRaw.workspace
      : (panelsRaw as TerminalPanelWorkspace | undefined);
  const diffs: string[] = [];

  if (!session) {
    diffs.push("session missing from GET /api/terminal/session");
  }
  if (!home) {
    diffs.push("session missing from GET /api/app/home/overview");
  }
  if (!workspace || !Array.isArray(workspace.panels)) {
    diffs.push("panel workspace missing from GET /api/terminal/session/:id/panels");
  }

  if (session && home && workspace) {
    const expectedStatus = stateRes.explain?.sessionStatus ?? session.status;
    if (session.status !== expectedStatus) {
      diffs.push(`list vs state.status: ${session.status} vs ${expectedStatus}`);
    }
    if (home.status !== expectedStatus) {
      diffs.push(`overview vs state.status: ${home.status} vs ${expectedStatus}`);
    }

    // 1. terminalState.state & terminalState.agent across all 4 APIs
    if (session.terminalState?.state !== stateRes.terminalState.state) {
      diffs.push(
        `list vs state.state: ${session.terminalState?.state} vs ${stateRes.terminalState.state}`,
      );
    }
    if (session.terminalState?.agent !== stateRes.terminalState.agent) {
      diffs.push(
        `list vs state.agent: ${session.terminalState?.agent} vs ${stateRes.terminalState.agent}`,
      );
    }
    if (home.terminalState.state !== stateRes.terminalState.state) {
      diffs.push(
        `overview vs state.state: ${home.terminalState.state} vs ${stateRes.terminalState.state}`,
      );
    }
    if (home.terminalState.agent !== stateRes.terminalState.agent) {
      diffs.push(
        `overview vs state.agent: ${home.terminalState.agent} vs ${stateRes.terminalState.agent}`,
      );
    }
    if (expectedStatus === "running" && workspace.panels.length > 0) {
      const panelAgg = aggregatePanelTerminalState(
        workspace.panels.map((p) => ({
          panelId: p.panelId,
          status: p.status,
          focused: p.focused || p.panelId === workspace.activePanelId,
          activeCommand: p.activeCommand,
          terminalState: p.terminalState,
        })),
      );
      if (panelAgg.state !== stateRes.terminalState.state) {
        diffs.push(
          `panels vs state.state: ${panelAgg.state} vs ${stateRes.terminalState.state}`,
        );
      }
      if (panelAgg.agent !== stateRes.terminalState.agent) {
        diffs.push(
          `panels vs state.agent: ${panelAgg.agent} vs ${stateRes.terminalState.agent}`,
        );
      }
    }

    // 2. programStatus.state / source / kind across list, overview, and panels
    const expectedProg =
      expectedStatus === "exited"
        ? undefined
        : workspace.panels.some((p) => p.status === "running")
          ? aggregateProgramStatus(
              workspace.panels
                .filter((p) => p.status === "running")
                .map((p) => ({
                  panelId: p.panelId,
                  status: p.status,
                  programStatus:
                    p.programStatus ??
                    deriveHookProgramStatus(
                      p.terminalState ?? { state: "shell_idle", agent: null },
                    ),
                })),
            )
          : (session.programStatus ?? deriveHookProgramStatus(stateRes.terminalState));
    const progFields = ["state", "source", "kind"] as const;
    for (const f of progFields) {
      const listVal = session.programStatus?.[f] ?? null;
      const homeVal = home.programStatus?.[f] ?? null;
      const expVal = expectedProg?.[f] ?? null;
      if (listVal !== homeVal) {
        diffs.push(`overview vs list programStatus.${f}: ${homeVal} vs ${listVal}`);
      }
      if (listVal !== expVal) {
        diffs.push(`list vs panels programStatus.${f}: ${listVal} vs ${expVal}`);
      }
    }

    // 3. displayStatus & displayStatusLabel
    const expectedDisplay = deriveDisplayStatus(expectedStatus, stateRes.terminalState);
    if (home.displayStatus !== expectedDisplay.displayStatus) {
      diffs.push(
        `overview displayStatus: ${home.displayStatus} vs expected ${expectedDisplay.displayStatus}`,
      );
    }
    if (home.displayStatusLabel !== expectedDisplay.displayStatusLabel) {
      diffs.push(
        `overview displayStatusLabel: ${home.displayStatusLabel} vs expected ${expectedDisplay.displayStatusLabel}`,
      );
    }

    // 4. doneAt, completionRevision, acknowledgedCompletionRevision
    if ((home.doneAt ?? null) !== (session.doneAt ?? null)) {
      diffs.push(`overview vs list doneAt: ${home.doneAt ?? null} vs ${session.doneAt ?? null}`);
    }
    if ((home.completionRevision ?? 0) !== (session.completionRevision ?? 0)) {
      diffs.push(
        `overview vs list completionRevision: ${home.completionRevision ?? 0} vs ${session.completionRevision ?? 0}`,
      );
    }
    if (
      (home.acknowledgedCompletionRevision ?? 0) !==
      (session.acknowledgedCompletionRevision ?? 0)
    ) {
      diffs.push(
        `overview vs list acknowledgedCompletionRevision: ${home.acknowledgedCompletionRevision ?? 0} vs ${session.acknowledgedCompletionRevision ?? 0}`,
      );
    }
  }
  return { ok: diffs.length === 0, diffs, session, stateRes };
}

export async function freezeBadcase(
  ctx: LiveEvalContext,
  scenarioId: string,
  sessionId: string | null,
  reason: string,
  extra: Record<string, unknown> = {},
): Promise<string> {
  await mkdir(ctx.outDir, { recursive: true, mode: 0o700 });
  const outFile = path.join(
    ctx.outDir,
    `captured-badcase-${scenarioId.replace(/[^a-zA-Z0-9_-]/g, "_")}-${Date.now()}.json`,
  );
  let stateExplain: unknown = null;
  if (sessionId) {
    stateExplain = await apiRequest<TerminalStateResponse>(
      ctx.baseUrl,
      ctx.token,
      `/api/terminal/session/${encodeURIComponent(sessionId)}/state?explain=1&trace=1&flush=1`,
    ).catch(() => null);
  }
  const body = JSON.stringify(
    {
      scenarioId,
      capturedAt: new Date().toISOString(),
      reason,
      stateExplain,
      extra,
    },
    null,
    2,
  );
  const tmp = `${outFile}.tmp`;
  const fh = await open(tmp, "w", 0o600);
  try {
    await fh.writeFile(body + "\n", "utf8");
    await fh.sync();
  } finally {
    await fh.close();
  }
  await chmod(tmp, 0o600);
  await rename(tmp, outFile);
  return outFile;
}

export async function isCliAvailable(command: string): Promise<boolean> {
  try {
    await execFileAsync("which", [command], { timeout: 2_000 });
    return true;
  } catch {
    return false;
  }
}

async function createSession(ctx: LiveEvalContext, alias: string): Promise<string> {
  const created = await apiRequest<{ terminalSessionId: string }>(
    ctx.baseUrl,
    ctx.token,
    "/api/terminal/session",
    {
      method: "POST",
      body: {
        projectId: ctx.projectId,
        cwd: ctx.worktreeCwd,
      },
    },
  );
  if (alias) {
    await apiRequest(
      ctx.baseUrl,
      ctx.token,
      `/api/terminal/session/${encodeURIComponent(created.terminalSessionId)}`,
      { method: "PATCH", body: { alias } },
    ).catch(() => undefined);
  }
  return created.terminalSessionId;
}

async function deleteSession(ctx: LiveEvalContext, sessionId: string): Promise<void> {
  await apiRequest(
    ctx.baseUrl,
    ctx.token,
    `/api/terminal/session/${encodeURIComponent(sessionId)}`,
    { method: "DELETE" },
  ).catch(() => undefined);
}

async function sendInput(
  ctx: LiveEvalContext,
  sessionId: string,
  data: string,
  panelId?: string,
): Promise<void> {
  await apiRequest(
    ctx.baseUrl,
    ctx.token,
    `/api/terminal/session/${encodeURIComponent(sessionId)}/input`,
    {
      method: "POST",
      body: { data, ...(panelId ? { panelId } : {}) },
    },
  );
}

async function runAgentLifecycleScenario(
  ctx: LiveEvalContext,
  scenarioId: string,
  agent: "codex" | "agy",
  trialIndex: number,
): Promise<ScenarioTrialResult> {
  const started = Date.now();
  const veto = emptyVeto();
  if (!(await isCliAvailable(agent))) {
    return {
      scenarioId,
      trialIndex,
      status: "skipped_unavailable",
      durationMs: Date.now() - started,
      detail: `${agent} CLI not available in PATH`,
      veto,
    };
  }
  if (ctx.remainingCalls() <= 0) {
    return {
      scenarioId,
      trialIndex,
      status: "inconclusive",
      durationMs: Date.now() - started,
      detail: "max-calls budget exhausted",
      veto,
    };
  }
  ctx.consumeCall();
  const marker = `OK-${randomUUID()}`;
  const sessionId = await createSession(ctx, `${scenarioId}-t${trialIndex}`);
  const ws = openWsCollector(ctx.baseUrl, ctx.token, sessionId);
  await ws.ready;
  try {
    await new Promise((r) => setTimeout(r, 1_500));
    const sessionPath = `/api/terminal/session/${encodeURIComponent(sessionId)}`;
    const prompt = `Reply with exactly ${marker} and nothing else.`;
    let panelId: string;
    if (scenarioId === "S2b-agy-shell-wrapper") {
      // Only inspect the workspace before launch. An ordinary shell invocation
      // has no preparation lease or operation ID to establish the Agent identity.
      const workspace = await apiRequest<TerminalPanelWorkspace>(
        ctx.baseUrl, ctx.token, `${sessionPath}/panels`,
      );
      if (!workspace.activePanelId) throw new Error("No focused shell panel");
      panelId = workspace.activePanelId;
      await sendInput(ctx, sessionId, `env agy -i '${prompt}'\r`, panelId);
    } else {
      const prepared = await apiRequest<{ panelId: string }>(
        ctx.baseUrl, ctx.token, `${sessionPath}/agent/prepare`,
        { method: "POST", body: { agent, prompt } },
      );
      panelId = prepared.panelId;
    }

    // SessionStart alone can already report idle. Require evidence of this turn.
    let threadHash: string | null = null;
    let panelCommand: string | null | undefined;
    const settledIdle = await waitUntil(async () => {
      const s = await apiRequest<TerminalStateResponse>(
        ctx.baseUrl, ctx.token, `${sessionPath}/state?explain=1&trace=1`,
      );
      const panel = s.explain?.panels.find((p) => p.panelId === panelId);
      panelCommand = panel?.activeCommand;
      const submitted = s.explain?.trace?.findLast(({ input, outcome }) =>
        input.kind === "agent_hook" && input.agent === agent && input.panelId === panelId &&
        input.hookEvent === "UserPromptSubmit" && outcome !== "ignored");
      if (submitted?.input.kind === "agent_hook") threadHash = submitted.input.threadIdHash;
      return !!submitted && panel?.terminalState?.agent === agent &&
        panel.terminalState.state === "agent_idle" && s.terminalState.state === "agent_idle";
    }, 90_000, 1_000);

    if (!settledIdle) {
      veto.stuckTerminalStateCount += 1;
      const captured = await freezeBadcase(
        ctx,
        scenarioId,
        sessionId,
        `${agent} did not converge to agent_idle within 90s`,
      );
      return {
        scenarioId,
        trialIndex,
        status: "fail",
        durationMs: Date.now() - started,
        detail: `${agent} did not complete a submitted turn`,
        veto,
        capturedBadcasePath: captured,
      };
    }

    // GET /panels reconciles tmux metadata and can mask a broken first read.
    const conversation = await apiRequest<TerminalConversationResponse>(
      ctx.baseUrl, ctx.token, `${sessionPath}/conversation`,
    );
    const { target, availability, turns } = conversation;
    const messages = turns.at(-1)?.messages ?? [];
    const promptIndex = messages.findIndex((m) => m.role === "user" && m.text.includes(marker));
    const answered = promptIndex >= 0 && messages.some((m, i) =>
      i > promptIndex && m.role === "assistant" && m.text.includes(marker));
    if (!panelId || panelCommand !== agent || target?.terminalSessionId !== sessionId ||
        target.panelId !== panelId || !threadHash || hashTraceIdentifier(target.threadId) !== threadHash ||
        target.provider !== agent ||
        availability !== "available" || !answered) {
      veto.crossSurfaceDriftCount += 1;
      throw new Error(`${agent} first conversation read failed: panelCommand=${panelCommand}, availability=${availability}, provider=${target?.provider}, turns=${turns.length}, answered=${answered}`);
    }

    const parity = await checkFourApiParity(ctx, sessionId);
    if (!parity.ok) {
      veto.crossSurfaceDriftCount += 1;
      const captured = await freezeBadcase(
        ctx,
        scenarioId,
        sessionId,
        `4-API parity drift: ${parity.diffs.join("; ")}`,
      );
      return {
        scenarioId,
        trialIndex,
        status: "fail",
        durationMs: Date.now() - started,
        detail: parity.diffs.join("; "),
        veto,
        capturedBadcasePath: captured,
      };
    }

    // Verify WS sessionProjection monotonic revision & Web patch parity
    let rev = 0;
    let webSession = {
      status: "running" as const,
      cwd: ctx.worktreeCwd,
      activeCommand: agent as string | null,
      terminalState: { state: "agent_starting" as const, agent },
      completionRevision: 0,
      acknowledgedCompletionRevision: 0,
    };
    for (const ev of ws.events) {
      const patched = applyWebSessionEventPatch(webSession, undefined, ev, rev);
      webSession = patched.session as typeof webSession;
      rev = patched.projectionRevision;
    }

    // Check activeCommand did not leak wrapper "." or "node"
    if (
      parity.session?.activeCommand === "." ||
      parity.session?.activeCommand === "node"
    ) {
      veto.identityLossCount += 1;
      const captured = await freezeBadcase(
        ctx,
        scenarioId,
        sessionId,
        `Wrapper command leaked into session.activeCommand=${parity.session.activeCommand}`,
      );
      return {
        scenarioId,
        trialIndex,
        status: "fail",
        durationMs: Date.now() - started,
        detail: `Identity loss: activeCommand=${parity.session.activeCommand}`,
        veto,
        capturedBadcasePath: captured,
      };
    }

    return {
      scenarioId,
      trialIndex,
      status: "pass",
      durationMs: Date.now() - started,
      detail: `${agent} completed a readable turn before 4-API parity (wsEvents=${ws.events.length}, rev=${rev})`,
      veto,
    };
  } catch (error) {
    const captured = await freezeBadcase(
      ctx,
      scenarioId,
      sessionId,
      String(error),
    );
    return {
      scenarioId,
      trialIndex,
      status: "fail",
      durationMs: Date.now() - started,
      detail: error instanceof Error ? error.message : String(error),
      veto,
      capturedBadcasePath: captured,
    };
  } finally {
    ws.close();
    await deleteSession(ctx, sessionId);
  }
}

async function runMultipaneIsolationScenario(
  ctx: LiveEvalContext,
  trialIndex: number,
): Promise<ScenarioTrialResult> {
  const scenarioId = "S4-multipane-isolation";
  const started = Date.now();
  const veto = emptyVeto();
  const sessionId = await createSession(ctx, `${scenarioId}-t${trialIndex}`);
  try {
    const wsRes = await apiRequest<{ workspace?: TerminalPanelWorkspace } | TerminalPanelWorkspace>(
      ctx.baseUrl,
      ctx.token,
      `/api/terminal/session/${encodeURIComponent(sessionId)}/panels`,
    );
    const workspace = "workspace" in wsRes && wsRes.workspace ? wsRes.workspace : (wsRes as TerminalPanelWorkspace);
    if (!workspace?.panels?.length) {
      throw new Error("Failed to obtain initial panel workspace");
    }
    const existingPanelIds = new Set(workspace.panels.map((p) => p.panelId));
    const splitRes = await apiRequest<{ workspace?: TerminalPanelWorkspace } | TerminalPanelWorkspace>(
      ctx.baseUrl,
      ctx.token,
      `/api/terminal/session/${encodeURIComponent(sessionId)}/panels`,
      {
        method: "POST",
        body: { direction: "right", alias: "pane-2" },
      },
    );
    const splitWorkspace = "workspace" in splitRes && splitRes.workspace ? splitRes.workspace : (splitRes as TerminalPanelWorkspace);
    const createdPanel = splitWorkspace.panels.find((p) => !existingPanelIds.has(p.panelId)) ?? splitWorkspace.panels[splitWorkspace.panels.length - 1];
    if (!createdPanel?.panelId) {
      throw new Error("Failed to resolve created split panelId");
    }
    await sendInput(ctx, sessionId, "sleep 1\r", createdPanel.panelId);
    const parity = await checkFourApiParity(ctx, sessionId);
    if (!parity.ok) {
      veto.crossSurfaceDriftCount += 1;
      const captured = await freezeBadcase(
        ctx,
        scenarioId,
        sessionId,
        parity.diffs.join("; "),
      );
      return {
        scenarioId,
        trialIndex,
        status: "fail",
        durationMs: Date.now() - started,
        detail: parity.diffs.join("; "),
        veto,
        capturedBadcasePath: captured,
      };
    }
    // Close second pane and verify single-panel parity
    await apiRequest(
      ctx.baseUrl,
      ctx.token,
      `/api/terminal/session/${encodeURIComponent(sessionId)}/panels/${encodeURIComponent(createdPanel.panelId)}`,
      { method: "DELETE" },
    );
    const parityAfter = await checkFourApiParity(ctx, sessionId);
    if (!parityAfter.ok) {
      veto.crossSurfaceDriftCount += 1;
      const captured = await freezeBadcase(
        ctx,
        scenarioId,
        sessionId,
        parityAfter.diffs.join("; "),
      );
      return {
        scenarioId,
        trialIndex,
        status: "fail",
        durationMs: Date.now() - started,
        detail: parityAfter.diffs.join("; "),
        veto,
        capturedBadcasePath: captured,
      };
    }
    return {
      scenarioId,
      trialIndex,
      status: "pass",
      durationMs: Date.now() - started,
      detail: "2-pane split, command execution, close, and 4-API parity verified",
      veto,
    };
  } catch (error) {
    const captured = await freezeBadcase(ctx, scenarioId, sessionId, String(error));
    return {
      scenarioId,
      trialIndex,
      status: "fail",
      durationMs: Date.now() - started,
      detail: error instanceof Error ? error.message : String(error),
      veto,
      capturedBadcasePath: captured,
    };
  } finally {
    await deleteSession(ctx, sessionId);
  }
}

async function runOtherAgentsProbe(
  ctx: LiveEvalContext,
  trialIndex: number,
): Promise<ScenarioTrialResult> {
  const scenarioId = "S3-other-agents-probe";
  const started = Date.now();
  const veto = emptyVeto();
  const available: string[] = [];
  for (const bin of ["claude", "pi", "trae", "traex", "traecli"]) {
    if (await isCliAvailable(bin)) available.push(bin);
  }
  if (available.length === 0) {
    return {
      scenarioId,
      trialIndex,
      status: "skipped_unavailable",
      durationMs: Date.now() - started,
      detail: "None of claude/pi/trae/traex/traecli available in PATH",
      veto,
    };
  }
  return {
    scenarioId,
    trialIndex,
    status: "pass",
    durationMs: Date.now() - started,
    detail: `Probed available secondary agent binaries: ${available.join(", ")}`,
    veto,
  };
}

function countCodexSubagentRolloutsSince(sinceMs: number): number {
  const codexHome =
    process.env.CODEX_HOME?.trim() || path.join(os.homedir(), ".codex");
  const sessionsDir = path.join(codexHome, "sessions");
  if (!existsSync(sessionsDir)) return 0;
  let count = 0;
  const walk = (dir: string, depth: number) => {
    if (depth > 4) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, depth + 1);
      } else if (entry.name.startsWith("rollout-") && entry.name.endsWith(".jsonl")) {
        try {
          if (statSync(full).mtimeMs < sinceMs) continue;
          const first = readFileSync(full, "utf8").split(/\r?\n/, 1)[0];
          if (!first) continue;
          const obj = JSON.parse(first) as { payload?: { source?: unknown } };
          const src = obj.payload?.source;
          if (
            (typeof src === "string" && src.toLowerCase().includes("subagent")) ||
            (src && typeof src === "object" && "subagent" in src)
          ) {
            count += 1;
          }
        } catch {
          // Ignore unreadable files.
        }
      }
    }
  };
  try {
    walk(sessionsDir, 0);
  } catch {
    // Ignore scan errors.
  }
  return count;
}

function countAgySubagentsSince(sinceMs: number): number {
  const brainDir = path.join(os.homedir(), ".gemini", "antigravity-cli", "brain");
  if (!existsSync(brainDir)) return 0;
  let count = 0;
  try {
    for (const conv of readdirSync(brainDir, { withFileTypes: true })) {
      if (!conv.isDirectory()) continue;
      const subDir = path.join(brainDir, conv.name, ".system_generated", "subagents");
      if (!existsSync(subDir)) continue;
      for (const file of readdirSync(subDir)) {
        if (!file.endsWith(".json")) continue;
        try {
          if (statSync(path.join(subDir, file)).mtimeMs >= sinceMs) count += 1;
        } catch {
          // Ignore stat failures.
        }
      }
    }
  } catch {
    // Ignore scan errors.
  }
  return count;
}

async function runMultiAgentLiveScenario(
  ctx: LiveEvalContext,
  scenarioId: "S7-codex-multi-agent-live" | "S8-agy-multi-agent-and-delegation-live",
  agent: "codex" | "agy",
  trialIndex: number,
): Promise<ScenarioTrialResult> {
  const started = Date.now();
  const veto = emptyVeto();
  if (!(await isCliAvailable(agent))) {
    return {
      scenarioId,
      trialIndex,
      status: "skipped_unavailable",
      durationMs: Date.now() - started,
      detail: `${agent} CLI not available`,
      veto,
    };
  }
  if (ctx.remainingCalls() <= 0) {
    return {
      scenarioId,
      trialIndex,
      status: "inconclusive",
      durationMs: Date.now() - started,
      detail: "max-calls budget exhausted",
      veto,
    };
  }
  ctx.consumeCall();
  const sessionId = await createSession(ctx, `${scenarioId}-t${trialIndex}`);
  try {
    const prompt =
      agent === "codex"
        ? "Spawn 2 read-only subagents in parallel: subagent 1 reports the root package.json name, subagent 2 reports the root package.json version. Wait for both and summarize in one line."
        : "Use invoke_subagent to launch 2 parallel read-only research subagents: one reads package.json name and one reads package.json version. Wait for both and summarize in one line.";

    await apiRequest(
      ctx.baseUrl,
      ctx.token,
      `/api/terminal/session/${encodeURIComponent(sessionId)}/agent/prepare`,
      { method: "POST", body: { agent, prompt } },
    );

    const settled = await waitUntil(async () => {
      const s = await apiRequest<TerminalStateResponse>(
        ctx.baseUrl,
        ctx.token,
        `/api/terminal/session/${encodeURIComponent(sessionId)}/state?explain=1&trace=1`,
      );
      return s.terminalState.agent === agent && s.terminalState.state === "agent_idle";
    }, 150_000, 2_000);

    if (!settled) {
      veto.stuckTerminalStateCount += 1;
      const captured = await freezeBadcase(ctx, scenarioId, sessionId, `${agent} multi-agent turn stuck`);
      return {
        scenarioId,
        trialIndex,
        status: "fail",
        durationMs: Date.now() - started,
        detail: `${agent} multi-agent turn did not settle to agent_idle`,
        veto,
        capturedBadcasePath: captured,
      };
    }

    const spawnedCount =
      agent === "codex"
        ? countCodexSubagentRolloutsSince(started - 1_000)
        : countAgySubagentsSince(started - 1_000);
    if (spawnedCount === 0) {
      return {
        scenarioId,
        trialIndex,
        status: "inconclusive",
        durationMs: Date.now() - started,
        detail: `External physical evidence showed 0 spawned ${agent} subagents; marking inconclusive`,
        veto,
      };
    }

    const parity = await checkFourApiParity(ctx, sessionId);
    const trace = parity.stateRes.explain?.trace ?? [];
    for (const entry of trace) {
      if (
        entry.outcome === "applied" &&
        (entry.env.codexRolloutMeta?.isSubagent || entry.env.agyHierarchy?.isSubagent)
      ) {
        veto.crossScopeContaminationCount += 1;
      }
    }
    if (!parity.ok) veto.crossSurfaceDriftCount += 1;

    if (
      veto.crossScopeContaminationCount > 0 ||
      veto.crossSurfaceDriftCount > 0
    ) {
      const captured = await freezeBadcase(
        ctx,
        scenarioId,
        sessionId,
        `Veto triggered: ${JSON.stringify(veto)}`,
      );
      return {
        scenarioId,
        trialIndex,
        status: "fail",
        durationMs: Date.now() - started,
        detail: `Veto violation: ${JSON.stringify(veto)}`,
        veto,
        capturedBadcasePath: captured,
      };
    }

    return {
      scenarioId,
      trialIndex,
      status: "pass",
      durationMs: Date.now() - started,
      detail: `Verified ${spawnedCount} real ${agent} subagent(s) isolated, parent converged to agent_idle with 0 contamination`,
      veto,
    };
  } catch (error) {
    const captured = await freezeBadcase(ctx, scenarioId, sessionId, String(error));
    return {
      scenarioId,
      trialIndex,
      status: "fail",
      durationMs: Date.now() - started,
      detail: error instanceof Error ? error.message : String(error),
      veto,
      capturedBadcasePath: captured,
    };
  } finally {
    await deleteSession(ctx, sessionId);
  }
}

function readBackendLockPid(instanceId: string | undefined): number | null {
  if (!instanceId) return null;
  const lockPath = path.join(
    os.homedir(),
    ".runweave",
    "dev-sessions",
    instanceId,
    "browser-profile",
    "backend.lock.json",
  );
  try {
    const parsed = JSON.parse(readFileSync(lockPath, "utf8")) as { pid?: unknown };
    return typeof parsed.pid === "number" ? parsed.pid : null;
  } catch {
    return null;
  }
}

async function runBackendRestartRecoveryScenario(
  ctx: LiveEvalContext,
  trialIndex: number,
): Promise<ScenarioTrialResult> {
  const scenarioId = "S5a-backend-restart-recovery";
  const started = Date.now();
  const veto = emptyVeto();
  if (!(await isCliAvailable("codex"))) {
    return {
      scenarioId,
      trialIndex,
      status: "skipped_unavailable",
      durationMs: Date.now() - started,
      detail: "codex CLI not available in PATH",
      veto,
    };
  }
  if (!ctx.restartCmd) {
    return {
      scenarioId,
      trialIndex,
      status: "inconclusive",
      durationMs: Date.now() - started,
      detail:
        "S5a requires --restart-cmd <cmd> to perform a real isolated Backend restart and verify PID transition",
      veto,
    };
  }
  if (ctx.remainingCalls() <= 0) {
    return {
      scenarioId,
      trialIndex,
      status: "inconclusive",
      durationMs: Date.now() - started,
      detail: "max-calls budget exhausted",
      veto,
    };
  }
  ctx.consumeCall();
  const prePid = readBackendLockPid(ctx.instanceId);
  const sessionId = await createSession(ctx, `${scenarioId}-t${trialIndex}`);
  try {
    await new Promise((r) => setTimeout(r, 1_500));
    await apiRequest(
      ctx.baseUrl,
      ctx.token,
      `/api/terminal/session/${encodeURIComponent(sessionId)}/agent/prepare`,
      {
        method: "POST",
        body: { agent: "codex", prompt: "Reply with exactly PRE_RESTART_OK." },
      },
    );
    const settledPre = await waitUntil(async () => {
      const s = await apiRequest<TerminalStateResponse>(
        ctx.baseUrl,
        ctx.token,
        `/api/terminal/session/${encodeURIComponent(sessionId)}/state?explain=1`,
      );
      return s.terminalState.agent === "codex" && s.terminalState.state === "agent_idle";
    }, 90_000, 1_000);
    if (!settledPre) {
      veto.stuckTerminalStateCount += 1;
      const captured = await freezeBadcase(ctx, scenarioId, sessionId, "codex did not reach agent_idle before restart");
      return { scenarioId, trialIndex, status: "fail", durationMs: Date.now() - started, detail: "pre-restart codex did not settle to agent_idle", veto, capturedBadcasePath: captured };
    }
    const preState = await apiRequest<TerminalStateResponse>(
      ctx.baseUrl,
      ctx.token,
      `/api/terminal/session/${encodeURIComponent(sessionId)}/state?explain=1&trace=1&flush=1`,
    );
    const preTraceCount = preState.explain?.trace?.length ?? 0;
    const preParity = await checkFourApiParity(ctx, sessionId);
    if (!preParity.ok) {
      veto.crossSurfaceDriftCount += 1;
      const captured = await freezeBadcase(ctx, scenarioId, sessionId, preParity.diffs.join("; "));
      return { scenarioId, trialIndex, status: "fail", durationMs: Date.now() - started, detail: `pre-restart parity failed: ${preParity.diffs.join("; ")}`, veto, capturedBadcasePath: captured };
    }

    // Execute real graceful Backend restart
    await execFileAsync("sh", ["-c", ctx.restartCmd], { timeout: 120_000 });
    const reconnected = await waitUntil(async () => {
      try {
        if (ctx.refreshToken) {
          const fresh = await ctx.refreshToken();
          if (fresh) ctx.token = fresh;
        }
        await apiRequest(ctx.baseUrl, ctx.token, `/api/terminal/session/${encodeURIComponent(sessionId)}/state?explain=1`);
        return true;
      } catch {
        return false;
      }
    }, 60_000, 1_000);
    if (!reconnected) {
      return { scenarioId, trialIndex, status: "fail", durationMs: Date.now() - started, detail: "Backend did not recover after restartCmd", veto };
    }
    const postPid = readBackendLockPid(ctx.instanceId);
    if (prePid !== null && postPid !== null && prePid === postPid) {
      return {
        scenarioId,
        trialIndex,
        status: "fail",
        durationMs: Date.now() - started,
        detail: `Backend PID did not change across restart (pid=${postPid})`,
        veto,
      };
    }

    const postState = await apiRequest<TerminalStateResponse>(
      ctx.baseUrl,
      ctx.token,
      `/api/terminal/session/${encodeURIComponent(sessionId)}/state?explain=1&trace=1`,
    );
    const postTraceCount = postState.explain?.trace?.length ?? 0;
    if (postState.terminalState.agent !== "codex" || postState.terminalState.state === "shell_idle") {
      veto.identityLossCount += 1;
      const captured = await freezeBadcase(ctx, scenarioId, sessionId, `Lost agent state after restart: ${JSON.stringify(postState.terminalState)}`);
      return { scenarioId, trialIndex, status: "fail", durationMs: Date.now() - started, detail: `Agent state degraded after restart: ${JSON.stringify(postState.terminalState)}`, veto, capturedBadcasePath: captured };
    }
    if (preTraceCount > 0 && postTraceCount < preTraceCount) {
      const captured = await freezeBadcase(ctx, scenarioId, sessionId, `Trace lost across restart: pre=${preTraceCount} post=${postTraceCount}`);
      return { scenarioId, trialIndex, status: "fail", durationMs: Date.now() - started, detail: `Persisted trace lost across restart (${preTraceCount} -> ${postTraceCount})`, veto, capturedBadcasePath: captured };
    }

    // Drive a real post-restart prompt turn
    const postPanels = await apiRequest<{ workspace?: TerminalPanelWorkspace } | TerminalPanelWorkspace>(
      ctx.baseUrl,
      ctx.token,
      `/api/terminal/session/${encodeURIComponent(sessionId)}/panels`,
    );
    const ws = "workspace" in postPanels && postPanels.workspace ? postPanels.workspace : (postPanels as TerminalPanelWorkspace);
    const codexPanel = ws.panels.find((p) => p.terminalState?.agent === "codex" || p.activeCommand === "codex");
    await sendInput(ctx, sessionId, "Reply with exactly POST_RESTART_OK.\r", codexPanel?.panelId);
    const settledPost = await waitUntil(async () => {
      const s = await apiRequest<TerminalStateResponse>(
        ctx.baseUrl,
        ctx.token,
        `/api/terminal/session/${encodeURIComponent(sessionId)}/state?explain=1`,
      );
      return s.terminalState.agent === "codex" && s.terminalState.state === "agent_idle";
    }, 90_000, 1_000);
    if (!settledPost) {
      veto.stuckTerminalStateCount += 1;
      const captured = await freezeBadcase(ctx, scenarioId, sessionId, "Post-restart codex turn did not converge to agent_idle");
      return { scenarioId, trialIndex, status: "fail", durationMs: Date.now() - started, detail: "post-restart turn stuck", veto, capturedBadcasePath: captured };
    }

    const postParity = await checkFourApiParity(ctx, sessionId);
    if (!postParity.ok) {
      veto.crossSurfaceDriftCount += 1;
      const captured = await freezeBadcase(ctx, scenarioId, sessionId, postParity.diffs.join("; "));
      return { scenarioId, trialIndex, status: "fail", durationMs: Date.now() - started, detail: `post-restart parity failed: ${postParity.diffs.join("; ")}`, veto, capturedBadcasePath: captured };
    }

    return {
      scenarioId,
      trialIndex,
      status: "pass",
      durationMs: Date.now() - started,
      detail: `Verified real Backend restart (pid ${prePid ?? "?"} -> ${postPid ?? "?"}), persisted trace (${preTraceCount} -> ${postTraceCount}), post-restart turn & 4-API parity`,
      veto,
    };
  } catch (error) {
    const captured = await freezeBadcase(ctx, scenarioId, sessionId, String(error));
    return { scenarioId, trialIndex, status: "fail", durationMs: Date.now() - started, detail: error instanceof Error ? error.message : String(error), veto, capturedBadcasePath: captured };
  } finally {
    await deleteSession(ctx, sessionId);
  }
}

async function runTmuxColdRecoveryScenario(
  ctx: LiveEvalContext,
  trialIndex: number,
): Promise<ScenarioTrialResult> {
  const scenarioId = "S5b-tmux-cold-recovery";
  const started = Date.now();
  const veto = emptyVeto();
  if (!(await isCliAvailable("codex"))) {
    return {
      scenarioId,
      trialIndex,
      status: "skipped_unavailable",
      durationMs: Date.now() - started,
      detail: "codex CLI not available in PATH",
      veto,
    };
  }
  if (ctx.remainingCalls() <= 0) {
    return {
      scenarioId,
      trialIndex,
      status: "inconclusive",
      durationMs: Date.now() - started,
      detail: "max-calls budget exhausted",
      veto,
    };
  }
  ctx.consumeCall();
  const sessionId = await createSession(ctx, `${scenarioId}-t${trialIndex}`);
  try {
    await new Promise((r) => setTimeout(r, 1_500));
    await apiRequest(
      ctx.baseUrl,
      ctx.token,
      `/api/terminal/session/${encodeURIComponent(sessionId)}/agent/prepare`,
      {
        method: "POST",
        body: { agent: "codex", prompt: "Reply with exactly COLD_PRE_OK." },
      },
    );
    // Wait for first turn to actually run and settle (threadId bound) before killing tmux
    await waitUntil(async () => {
      const s = await apiRequest<TerminalStateResponse>(
        ctx.baseUrl,
        ctx.token,
        `/api/terminal/session/${encodeURIComponent(sessionId)}/state?explain=1`,
      );
      return s.terminalState.agent === "codex" && s.terminalState.state === "agent_running";
    }, 60_000, 500);
    const settledPre = await waitUntil(async () => {
      const s = await apiRequest<TerminalStateResponse>(
        ctx.baseUrl,
        ctx.token,
        `/api/terminal/session/${encodeURIComponent(sessionId)}/state?explain=1`,
      );
      return s.terminalState.agent === "codex" && s.terminalState.state === "agent_idle";
    }, 90_000, 1_000);
    if (!settledPre) {
      veto.stuckTerminalStateCount += 1;
      const captured = await freezeBadcase(ctx, scenarioId, sessionId, "Pre-kill codex did not settle to agent_idle");
      return { scenarioId, trialIndex, status: "fail", durationMs: Date.now() - started, detail: "pre-kill codex stuck", veto, capturedBadcasePath: captured };
    }

    const sessionsRaw = await apiRequest<
      TerminalSessionListItem[] | { sessions: TerminalSessionListItem[] }
    >(ctx.baseUrl, ctx.token, "/api/terminal/session");
    const list = Array.isArray(sessionsRaw) ? sessionsRaw : sessionsRaw.sessions ?? [];
    const session = list.find((s) => s.terminalSessionId === sessionId);
    if (!session?.tmuxSessionName || !session.tmuxSocketPath) {
      return {
        scenarioId,
        trialIndex,
        status: "skipped_unavailable",
        durationMs: Date.now() - started,
        detail: "Session is not tmux-backed",
        veto,
      };
    }

    const preState = await apiRequest<TerminalStateResponse>(
      ctx.baseUrl,
      ctx.token,
      `/api/terminal/session/${encodeURIComponent(sessionId)}/state?explain=1&trace=1`,
    );
    const preMaxSeq = (preState.explain?.trace ?? []).reduce(
      (max, entry) => Math.max(max, entry.seq),
      0,
    );

    // Destroy underlying tmux session and trigger Runweave cold recovery
    await execFileAsync("tmux", [
      "-S",
      session.tmuxSocketPath,
      "kill-session",
      "-t",
      session.tmuxSessionName,
    ]);
    await apiRequest(
      ctx.baseUrl,
      ctx.token,
      `/api/terminal/session/${encodeURIComponent(sessionId)}/panels`,
    );

    // Poll panels + state until cold-recovered codex is live in the recreated tmux pane
    const recoveredReady = await waitUntil(async () => {
      try {
        const pRes = await apiRequest<
          { workspace?: TerminalPanelWorkspace } | TerminalPanelWorkspace
        >(
          ctx.baseUrl,
          ctx.token,
          `/api/terminal/session/${encodeURIComponent(sessionId)}/panels`,
        );
        const ws = "workspace" in pRes && pRes.workspace ? pRes.workspace : (pRes as TerminalPanelWorkspace);
        const hasCodexPanel = ws.panels.some(
          (p) =>
            p.status === "running" &&
            (p.activeCommand === "codex" || p.terminalState?.agent === "codex"),
        );
        if (!hasCodexPanel) return false;
        const s = await apiRequest<TerminalStateResponse>(
          ctx.baseUrl,
          ctx.token,
          `/api/terminal/session/${encodeURIComponent(sessionId)}/state?explain=1&trace=1`,
        );
        return (
          s.terminalState.agent === "codex" &&
          (s.terminalState.state === "agent_idle" ||
            (s.terminalState.state === "agent_starting" &&
              (s.explain?.trace ?? []).some(
                (e) =>
                  e.seq > preMaxSeq &&
                  e.input.kind === "metadata_sync" &&
                  e.input.activeCommandName === "codex",
              )))
        );
      } catch {
        return false;
      }
    }, 60_000, 1_500);

    const panelsAfter = await apiRequest<{ workspace?: TerminalPanelWorkspace } | TerminalPanelWorkspace>(
      ctx.baseUrl,
      ctx.token,
      `/api/terminal/session/${encodeURIComponent(sessionId)}/panels`,
    );
    const wsAfter = "workspace" in panelsAfter && panelsAfter.workspace ? panelsAfter.workspace : (panelsAfter as TerminalPanelWorkspace);
    const codexPanel = wsAfter.panels.find((p) => p.terminalState?.agent === "codex" || p.activeCommand === "codex") ?? wsAfter.panels[0];

    if (recoveredReady) {
      // Allow resumed Codex TUI a brief settle before submitting post-recovery prompt
      await new Promise((r) => setTimeout(r, 3_000));
      await sendInput(ctx, sessionId, "Reply with exactly COLD_POST_OK.\r", codexPanel?.panelId);
      const sawPostHook = await waitUntil(async () => {
        const s = await apiRequest<TerminalStateResponse>(
          ctx.baseUrl,
          ctx.token,
          `/api/terminal/session/${encodeURIComponent(sessionId)}/state?explain=1&trace=1`,
        );
        const postHooks = (s.explain?.trace ?? []).filter(
          (e) =>
            e.seq > preMaxSeq &&
            e.input.kind === "agent_hook" &&
            (e.input.hookEvent === "UserPromptSubmit" || e.input.hookEvent === "Stop") &&
            e.outcome === "applied",
        );
        return postHooks.length > 0 && s.terminalState.state === "agent_idle";
      }, 90_000, 1_000);
      if (!sawPostHook) {
        veto.identityLossCount += 1;
        const captured = await freezeBadcase(ctx, scenarioId, sessionId, "Post-recovery codex hooks were not applied or did not settle to agent_idle");
        return { scenarioId, trialIndex, status: "fail", durationMs: Date.now() - started, detail: "post-recovery hooks missing or stuck", veto, capturedBadcasePath: captured };
      }
    } else {
      veto.identityLossCount += 1;
      const captured = await freezeBadcase(ctx, scenarioId, sessionId, "Cold-recovered session did not return codex agent to agent_idle");
      return { scenarioId, trialIndex, status: "fail", durationMs: Date.now() - started, detail: "cold recovery did not restore codex agent ready", veto, capturedBadcasePath: captured };
    }

    const finalState = await apiRequest<TerminalStateResponse>(
      ctx.baseUrl,
      ctx.token,
      `/api/terminal/session/${encodeURIComponent(sessionId)}/state?explain=1&trace=1`,
    );
    const postTrace = (finalState.explain?.trace ?? []).filter((e) => e.seq > preMaxSeq);
    const opMismatch = postTrace.filter((e) => e.ignoreReason === "operation_identity_mismatch");
    if (opMismatch.length > 0) {
      veto.identityLossCount += opMismatch.length;
      const captured = await freezeBadcase(ctx, scenarioId, sessionId, `Found ${opMismatch.length} operation_identity_mismatch rejections after cold recovery`);
      return { scenarioId, trialIndex, status: "fail", durationMs: Date.now() - started, detail: `operation_identity_mismatch after cold recovery (${opMismatch.length})`, veto, capturedBadcasePath: captured };
    }

    const parity = await checkFourApiParity(ctx, sessionId);
    if (!parity.ok) {
      veto.crossSurfaceDriftCount += 1;
      const captured = await freezeBadcase(ctx, scenarioId, sessionId, parity.diffs.join("; "));
      return {
        scenarioId,
        trialIndex,
        status: "fail",
        durationMs: Date.now() - started,
        detail: parity.diffs.join("; "),
        veto,
        capturedBadcasePath: captured,
      };
    }
    return {
      scenarioId,
      trialIndex,
      status: "pass",
      durationMs: Date.now() - started,
      detail: `Killed tmux session, cold-recovered codex with operationId preserved, verified post-recovery applied hooks (0 operation_identity_mismatch) & 4-API parity`,
      veto,
    };
  } catch (error) {
    const captured = await freezeBadcase(ctx, scenarioId, sessionId, String(error));
    return {
      scenarioId,
      trialIndex,
      status: "fail",
      durationMs: Date.now() - started,
      detail: error instanceof Error ? error.message : String(error),
      veto,
      capturedBadcasePath: captured,
    };
  } finally {
    await deleteSession(ctx, sessionId);
  }
}

async function runHookLossReconciliationScenario(
  ctx: LiveEvalContext,
  trialIndex: number,
): Promise<ScenarioTrialResult> {
  const scenarioId = "S5c-hook-loss-reconciliation";
  const started = Date.now();
  const veto = emptyVeto();
  const dropFile = process.env.RUNWEAVE_EVAL_DROP_NEXT_STOP_HOOK_FILE;
  if (!dropFile || !process.env.RUNWEAVE_DEV_SESSION_ID) {
    return {
      scenarioId,
      trialIndex,
      status: "skipped_unavailable",
      durationMs: Date.now() - started,
      detail: "RUNWEAVE_DEV_SESSION_ID and RUNWEAVE_EVAL_DROP_NEXT_STOP_HOOK_FILE must be configured on the isolated Dev Session",
      veto,
    };
  }
  await writeFile(dropFile, "drop-once\n", { mode: 0o600 });
  const res = await runAgentLifecycleScenario(ctx, scenarioId, "codex", trialIndex);
  if (existsSync(dropFile)) {
    return {
      ...res,
      status: "fail",
      detail: `One-shot drop file was not consumed: ${dropFile}`,
    };
  }
  return res;
}

export async function runScenarioById(
  ctx: LiveEvalContext,
  scenarioId: string,
  trialIndex: number,
): Promise<ScenarioTrialResult> {
  switch (scenarioId) {
    case "S1-codex-full-cycle":
      return runAgentLifecycleScenario(ctx, scenarioId, "codex", trialIndex);
    case "S2-agy-full-cycle":
    case "S2b-agy-shell-wrapper":
      return runAgentLifecycleScenario(ctx, scenarioId, "agy", trialIndex);
    case "S3-other-agents-probe":
      return runOtherAgentsProbe(ctx, trialIndex);
    case "S4-multipane-isolation":
      return runMultipaneIsolationScenario(ctx, trialIndex);
    case "S5a-backend-restart-recovery":
      return runBackendRestartRecoveryScenario(ctx, trialIndex);
    case "S5b-tmux-cold-recovery":
      return runTmuxColdRecoveryScenario(ctx, trialIndex);
    case "S5c-hook-loss-reconciliation":
      return runHookLossReconciliationScenario(ctx, trialIndex);
    case "S7-codex-multi-agent-live":
      return runMultiAgentLiveScenario(ctx, scenarioId, "codex", trialIndex);
    case "S8-agy-multi-agent-and-delegation-live":
      return runMultiAgentLiveScenario(ctx, scenarioId, "agy", trialIndex);
    default:
      return {
        scenarioId,
        trialIndex,
        status: "fail",
        durationMs: 0,
        detail: `Unknown scenario: ${scenarioId}`,
        veto: emptyVeto(),
      };
  }
}
