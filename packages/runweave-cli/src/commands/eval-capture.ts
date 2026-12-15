import type { ExperienceView } from "@runweave/shared/experience";
import type { RuntimeStatusTriageIncident, RuntimeStatusTriageSnapshot } from "@runweave/shared/runtime-status-triage";
import type { SupervisionDecisionDetail, SupervisionDiscovery, TaskWatch } from "@runweave/shared/task-supervision";
import type { TerminalSessionListItem } from "@runweave/shared/terminal/session";
import { resolveAuthContext, type AuthContext } from "../client/auth-context.js";
import { CliError, HttpError } from "../errors.js";
import {
  atomicWriteFile,
  getSnapshotPath,
  type EvalSourceRef,
  type EvalSuiteName,
} from "./eval-store.js";

export interface CaptureResult {
  kind: "decision" | "experience" | "run" | "review";
  sourceId: string;
  defaultCaseId: string;
  defaultExemplarId: string;
  defaultGroup: string;
  defaultTitle: string;
  defaultRationale: string;
  executionKind: "snapshot_replay" | "live_service" | "live_terminal";
  inputSummary: string;
  candidateOutput: string;
  inputPatch: Record<string, unknown>;
  expectedPatch: Record<string, unknown>;
  snapshot: Record<string, unknown>;
  capturedAt: string;
}

export interface CaptureAuthOptions {
  profileName?: string;
  backendPort?: string;
  target?: string;
  env: NodeJS.ProcessEnv;
}

export async function resolveCaptureAuth(opts: CaptureAuthOptions): Promise<AuthContext> {
  let backendPort = opts.backendPort;
  if (!backendPort && opts.target && opts.target !== "stable") {
    try {
      const parsed = new URL(opts.target);
      if (parsed.port) backendPort = parsed.port;
    } catch {
      throw new CliError(`Invalid --target "${opts.target}". Expected "stable" or an http(s) URL.`, 2);
    }
  }
  return resolveAuthContext({
    profileName: opts.profileName,
    backendPort,
    env: opts.env,
  });
}

function excerpt(text: string | undefined | null, max = 360): string {
  const clean = (text ?? "").replace(/\s+/g, " ").trim();
  if (!clean) return "";
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

function shortToken(value: string): string {
  const cleaned = value.replace(/[^A-Za-z0-9]/g, "");
  return (cleaned.slice(0, 8) || "item").toLowerCase();
}

export async function captureFromDecision(
  auth: AuthContext,
  rawDecisionRef: string,
  explicitWatchId?: string,
): Promise<CaptureResult> {
  let watchId = explicitWatchId?.trim();
  let decisionId = rawDecisionRef.trim();
  if (!watchId && decisionId.includes(":")) {
    const [w, d] = decisionId.split(":", 2);
    if (w && d) {
      watchId = w.trim();
      decisionId = d.trim();
    }
  }
  if (!decisionId) throw new CliError("--from-decision requires a decision ID", 2);

  let detail: SupervisionDecisionDetail | null = null;
  let watch: TaskWatch | null = null;

  if (watchId) {
    detail = await auth.requestJson<SupervisionDecisionDetail>(
      `/api/task-supervision/${encodeURIComponent(watchId)}/decisions/${encodeURIComponent(decisionId)}`,
    );
    watch = await auth
      .requestJson<TaskWatch>(`/api/task-supervision/${encodeURIComponent(watchId)}`)
      .catch(() => null);
  } else {
    const sessions = await auth.requestJson<TerminalSessionListItem[]>("/api/terminal/session");
    const seenWatches = new Set<string>();
    for (const session of sessions) {
      const terminalId = session.terminalSessionId;
      if (!terminalId) continue;
      let discovery: SupervisionDiscovery | null = null;
      try {
        discovery = await auth.requestJson<SupervisionDiscovery>(
          `/api/task-supervision?terminalSessionId=${encodeURIComponent(terminalId)}`,
        );
      } catch {
        continue;
      }
      const candidateWatch = discovery?.watch;
      if (!candidateWatch?.watchId || seenWatches.has(candidateWatch.watchId)) continue;
      seenWatches.add(candidateWatch.watchId);
      try {
        detail = await auth.requestJson<SupervisionDecisionDetail>(
          `/api/task-supervision/${encodeURIComponent(candidateWatch.watchId)}/decisions/${encodeURIComponent(decisionId)}`,
        );
        watchId = candidateWatch.watchId;
        watch = candidateWatch;
        break;
      } catch (error) {
        if (error instanceof HttpError && error.status === 404) continue;
        throw error;
      }
    }
  }

  if (!detail || !watchId) {
    throw new CliError(
      `Supervision decision "${decisionId}" was not found on active terminal watches at ${auth.baseUrl}. ` +
        `If the terminal is closed, pass --watch-id <watchId> (or --from-decision <watchId>:<decisionId>).`,
      2,
    );
  }

  const capturedAt = new Date().toISOString();
  const token = shortToken(decisionId);
  const taskText = excerpt(detail.input?.task?.text, 240);
  const goalText = excerpt(detail.input?.goal, 240);
  const replyText = excerpt(detail.input?.currentReply?.text, 300);
  const inputSummary = [
    goalText ? `Goal: ${goalText}` : "",
    taskText ? `Task: ${taskText}` : "",
    replyText ? `CurrentReply: ${replyText}` : "",
  ]
    .filter(Boolean)
    .join(" | ");

  const candidateOutput = JSON.stringify({
    outcome: detail.outcome,
    scores: detail.scores,
    reason: detail.reason,
    ...(detail.guidance ? { guidance: detail.guidance } : {}),
    ...(detail.assessment ? { assessment: { disposition: detail.assessment.disposition, holdReason: detail.assessment.holdReason } } : {}),
  });

  return {
    kind: "decision",
    sourceId: decisionId,
    defaultCaseId: `TS-DEC-${token}`,
    defaultExemplarId: `EX-TS-${token}`,
    defaultGroup: `supervision-watch-${shortToken(watchId)}`,
    defaultTitle: `Captured supervision decision ${token} (was ${detail.outcome})`,
    defaultRationale: `Captured from live supervision decision ${decisionId} (original outcome: ${detail.outcome}; reason: ${excerpt(detail.reason, 180)}).`,
    executionKind: "snapshot_replay",
    inputSummary: inputSummary || `Supervision decision ${decisionId}`,
    candidateOutput,
    inputPatch: {
      userPrompt: detail.input?.task?.text ?? detail.input?.goal ?? "",
      snapshotData: {
        watchId,
        decisionId,
        threadId: detail.threadId ?? watch?.target?.threadId ?? null,
        originalOutcome: detail.outcome,
        originalReason: detail.reason,
        originalModel: detail.model,
        currentReplyId: detail.currentReplyId,
      },
    },
    expectedPatch: {
      expectedOutcome: detail.outcome,
    },
    snapshot: {
      kind: "decision",
      capturedAt,
      baseUrl: auth.baseUrl,
      watchId,
      decisionId,
      watch,
      decision: detail,
    },
    capturedAt,
  };
}

export async function captureFromExperience(
  auth: AuthContext,
  experienceId: string,
  cwd: string,
): Promise<CaptureResult> {
  const id = experienceId.trim();
  if (!id) throw new CliError("--from-experience requires an experience ID", 2);
  const query = new URLSearchParams({ cwd });
  const view = await auth.requestJson<ExperienceView>(
    `/api/experience/records/${encodeURIComponent(id)}?${query}`,
  );
  const learningStatus = await auth
    .requestJson<Record<string, unknown>>(`/api/experience/status?${query}`)
    .catch(() => null);

  const capturedAt = new Date().toISOString();
  const token = shortToken(id);
  const rec = view.record;
  const triggerText = rec.triggers.map((group) => group.join(" + ")).join("; ");
  const inputSummary = [
    `Title: ${rec.title}`,
    triggerText ? `Triggers: ${excerpt(triggerText, 200)}` : "",
    rec.applicability ? `Applicability: ${excerpt(rec.applicability, 160)}` : "",
  ]
    .filter(Boolean)
    .join(" | ");

  const candidateOutput = JSON.stringify({
    id: rec.id,
    revision: rec.revision,
    state: rec.state,
    available: view.available,
    avoid: rec.avoid,
    actions: rec.actions,
  });

  return {
    kind: "experience",
    sourceId: id,
    defaultCaseId: `EM-EXP-${token}`,
    defaultExemplarId: `EX-EM-${token}`,
    defaultGroup: `experience-${shortToken(rec.id)}`,
    defaultTitle: `Captured experience ${rec.title.slice(0, 80)}`,
    defaultRationale: `Captured from live experience record ${rec.id} (${rec.title}).`,
    executionKind: "snapshot_replay",
    inputSummary,
    candidateOutput,
    inputPatch: {
      userPrompt: rec.title,
      snapshotData: {
        experienceId: rec.id,
        repositoryId: rec.repositoryId,
        revision: rec.revision,
        state: rec.state,
        available: view.available,
        triggers: rec.triggers,
      },
    },
    expectedPatch: {
      postChecks: [{ kind: "experience_check", expectInjectedIds: [rec.id] }],
    },
    snapshot: {
      kind: "experience",
      capturedAt,
      baseUrl: auth.baseUrl,
      cwd,
      experienceId: rec.id,
      view,
      learningStatus,
    },
    capturedAt,
  };
}

export async function captureFromRun(
  auth: AuthContext,
  runId: string,
  suite: EvalSuiteName,
): Promise<CaptureResult> {
  const id = runId.trim();
  if (!id) throw new CliError("--from-run requires a run ID", 2);

  let scheduledRun: Record<string, unknown> | null = null;
  let runOutput: Record<string, unknown> | null = null;
  let triageSnapshot: RuntimeStatusTriageSnapshot | null = null;
  let triageIncident: RuntimeStatusTriageIncident | null = null;
  let runtimeStatus: Record<string, unknown> | null = null;

  const fetchScheduledRun = async (
    targetRunId: string,
  ): Promise<{ run: Record<string, unknown> | null; output: Record<string, unknown> | null }> => {
    try {
      const run = await auth.requestJson<Record<string, unknown>>(
        `/api/scheduled-tasks/runs/${encodeURIComponent(targetRunId)}`,
      );
      const output = await auth
        .requestJson<Record<string, unknown>>(
          `/api/scheduled-tasks/runs/${encodeURIComponent(targetRunId)}/output`,
        )
        .catch(() => null);
      return { run, output };
    } catch (error) {
      if (!(error instanceof HttpError) || (error.status !== 404 && error.status !== 400)) {
        throw error;
      }
      return { run: null, output: null };
    }
  };

  if (suite === "runtime-status-triage") {
    triageSnapshot = await auth
      .requestJson<RuntimeStatusTriageSnapshot>("/api/runtime-status/triage")
      .catch(() => null);
    runtimeStatus = await auth
      .requestJson<Record<string, unknown>>("/api/runtime-status")
      .catch(() => null);
    triageIncident =
      triageSnapshot?.incidents.find(
        (inc) => inc.id === id || inc.activeRunId === id || inc.lastRunId === id,
      ) ?? null;
    const linkedRunId = triageIncident?.activeRunId ?? triageIncident?.lastRunId ?? id;
    const fetched = await fetchScheduledRun(linkedRunId);
    scheduledRun = fetched.run;
    runOutput = fetched.output;
  } else {
    const fetched = await fetchScheduledRun(id);
    scheduledRun = fetched.run;
    runOutput = fetched.output;
    if (!scheduledRun) {
      triageSnapshot = await auth
        .requestJson<RuntimeStatusTriageSnapshot>("/api/runtime-status/triage")
        .catch(() => null);
      triageIncident =
        triageSnapshot?.incidents.find(
          (inc) => inc.id === id || inc.activeRunId === id || inc.lastRunId === id,
        ) ?? null;
    }
  }

  if (!scheduledRun && !triageIncident) {
    throw new CliError(
      `Run "${id}" was not found via /api/scheduled-tasks/runs or /api/runtime-status/triage at ${auth.baseUrl}.`,
      2,
    );
  }

  const capturedAt = new Date().toISOString();
  const token = shortToken(id);
  const suitePrefix = suite === "runtime-status-triage" ? "RST" : suite === "experience-memory" ? "EM" : "TS";
  const summaryText = triageIncident
    ? `Incident ${triageIncident.id} (${triageIncident.label}, state=${triageIncident.state}, summary=${excerpt(triageIncident.lastSummary, 220)})`
    : `ScheduledRun ${id} (status=${String(scheduledRun?.status ?? "unknown")}, summary=${excerpt(String(scheduledRun?.summary ?? ""), 220)})`;

  const candidateOutput = JSON.stringify({
    ...(triageIncident
      ? {
          incidentId: triageIncident.id,
          state: triageIncident.state,
          lastRunOutcome: triageIncident.lastRunOutcome,
          lastRunSummary: triageIncident.lastRunSummary,
          confirmation: triageIncident.confirmation,
        }
      : {}),
    ...(scheduledRun
      ? {
          runId: scheduledRun.id ?? id,
          status: scheduledRun.status,
          outcome: scheduledRun.outcome,
          summary: scheduledRun.summary,
        }
      : {}),
  });

  return {
    kind: "run",
    sourceId: id,
    defaultCaseId: `${suitePrefix}-RUN-${token}`,
    defaultExemplarId: `EX-${suitePrefix}-${token}`,
    defaultGroup: triageIncident ? `triage-${shortToken(triageIncident.itemId)}` : `run-${token}`,
    defaultTitle: `Captured run ${token}`,
    defaultRationale: `Captured from live run ${id}: ${excerpt(summaryText, 200)}`,
    executionKind: suite === "runtime-status-triage" ? "live_service" : "snapshot_replay",
    inputSummary: summaryText,
    candidateOutput,
    inputPatch: {
      snapshotData: {
        runId: id,
        triageIncidentId: triageIncident?.id ?? null,
        itemId: triageIncident?.itemId ?? null,
        runStatus: scheduledRun?.status ?? triageIncident?.state ?? null,
      },
    },
    expectedPatch: {},
    snapshot: {
      kind: "run",
      capturedAt,
      baseUrl: auth.baseUrl,
      runId: id,
      scheduledRun,
      runOutput,
      triageIncident,
      triageSnapshot,
      runtimeStatus,
    },
    capturedAt,
  };
}

export async function writeCapturedSnapshot(
  evalHome: string,
  suite: EvalSuiteName,
  targetId: string,
  capture: CaptureResult,
): Promise<EvalSourceRef> {
  const filePath = getSnapshotPath(evalHome, suite, targetId);
  await atomicWriteFile(filePath, `${JSON.stringify(capture.snapshot, null, 2)}\n`, true);
  return {
    kind: capture.kind,
    id: capture.sourceId,
    snapshotPath: filePath,
    capturedAt: capture.capturedAt,
  };
}

export { captureFromReview } from "./eval-capture-review.js";
