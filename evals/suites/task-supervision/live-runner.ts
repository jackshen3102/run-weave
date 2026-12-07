import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type {
  SupervisionDecisionDetail,
  SupervisionDiscovery,
  SupervisionInput,
  TaskWatch,
} from "@runweave/shared/task-supervision";
import {
  evaluateCaseRubrics,
  selectDefaultHeterogeneousJudge,
  type ModelCliProvider,
} from "../../core/judge.ts";
import {
  archiveTerminalTrajectory,
  archiveWorktreeChanges,
  checkGitDiffScopeOnly,
  createLiveTerminal,
  createTempWorktree,
  resolveTargetBackend,
  runShellCommand,
  type LiveBackendClient,
} from "../../core/live-harness.ts";
import { atomicWritePrivateFile, ensurePrivateDir } from "../../core/manifest.ts";
import type {
  EvalCase,
  EvalPostCheckResult,
  EvalTrialRecord,
  GitChangedFiles,
  RubricJudgeResult,
  SuiteExecutionContext,
} from "../../core/types.ts";
import { auditSupervisionTrial, resolveSuiteDir } from "./auditor.ts";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function resolveJudgeConfig(ctx: SuiteExecutionContext): {
  provider: ModelCliProvider;
  model?: string;
} {
  const fallback = selectDefaultHeterogeneousJudge(ctx.options.provider ?? "codex");
  const provider = (ctx.options.judgeProvider ?? fallback.provider) as ModelCliProvider;
  const model = ctx.options.judgeModel ?? fallback.model;
  return { provider, model };
}

export function buildInputSummary(input: SupervisionInput): string {
  const updates = (input.userUpdates ?? []).map((u) => `[${u.id}] ${u.text}`).join("\n");
  const deliverables = (input.deliverables?.items ?? [])
    .map((d) => `- ${d.reference} (${d.availability})`)
    .join("\n");
  return [
    `Goal: ${input.goal}`,
    `Task [${input.task.id}]: ${input.task.text}`,
    updates ? `User Updates:\n${updates}` : "",
    input.previousContinuation
      ? `Previous Continuation (${input.previousContinuation.decisionId}): ${input.previousContinuation.nextAction}`
      : "",
    deliverables ? `Deliverables:\n${deliverables}` : "",
    `Current Reply [${input.currentReply.id}] (${input.currentReply.role}): ${input.currentReply.text}`,
  ]
    .filter(Boolean)
    .join("\n");
}

export async function runRubricsIfConfigured(params: {
  evalCase: EvalCase;
  ctx: SuiteExecutionContext;
  inputSummary: string;
  candidateOutput: string;
  extraContext?: string;
}): Promise<{ results: RubricJudgeResult[]; passed: boolean }> {
  const dims = params.evalCase.expected.rubricChecks ?? [];
  if (dims.length === 0) return { results: [], passed: true };
  if (
    params.ctx.callBudget.remaining() !== null &&
    params.ctx.callBudget.remaining()! < dims.length
  ) {
    return { results: [], passed: true };
  }
  const judge = resolveJudgeConfig(params.ctx);
  const results = await evaluateCaseRubrics({
    dimensions: dims,
    rubrics: params.ctx.rubrics,
    exemplars: params.ctx.exemplars,
    fewShot: params.ctx.options.fewShot,
    inputSummary: params.inputSummary,
    candidateOutput: params.candidateOutput,
    extraContext: params.extraContext,
    judgeProvider: judge.provider,
    judgeModel: judge.model,
    callBudget: params.ctx.callBudget,
  });
  const passed = results.every((r) => r.verdict === "pass");
  return { results, passed };
}

async function enableSupervisionWatch(
  client: LiveBackendClient,
  sessionId: string,
  panelId: string,
  goalText: string,
): Promise<TaskWatch> {
  const deadline = Date.now() + 30_000;
  let discovery: SupervisionDiscovery | null = null;
  while (Date.now() < deadline) {
    try {
      discovery = await client.requestJson<SupervisionDiscovery>(
        `/api/task-supervision?terminalSessionId=${encodeURIComponent(sessionId)}&panelId=${encodeURIComponent(panelId)}`,
      );
      if (discovery.target && discovery.target.threadId) break;
    } catch {
      // retry until thread identity is bound
    }
    await sleep(1000);
  }
  if (!discovery?.target) {
    throw new Error(`Task supervision target not discoverable for session ${sessionId}`);
  }
  if (discovery.watch?.enabled) return discovery.watch;
  const taskStartMessageId = discovery.taskCandidates.at(-1)?.id ?? "";
  return client.requestJson<TaskWatch>("/api/task-supervision", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      target: discovery.target,
      taskStartMessageId,
      goal: goalText,
      planPaths: [],
      requestId: crypto.randomUUID(),
    }),
  });
}

async function waitForSupervisionSettled(
  client: LiveBackendClient,
  watchId: string,
  timeoutMs: number,
): Promise<{ watch: TaskWatch; latestDecision: SupervisionDecisionDetail | null }> {
  const deadline = Date.now() + timeoutMs;
  let watch = await client.requestJson<TaskWatch>(
    `/api/task-supervision/${encodeURIComponent(watchId)}`,
  );
  let stableSince: number | null = null;
  let lastDecisionId: string | null = null;

  while (Date.now() < deadline) {
    watch = await client.requestJson<TaskWatch>(
      `/api/task-supervision/${encodeURIComponent(watchId)}`,
    );
    const latest = watch.decisions.at(-1);
    const hasDecision = Boolean(latest);
    const isSettledState =
      watch.status === "paused" ||
      watch.status === "ended" ||
      watch.status === "error" ||
      (watch.status === "watching" &&
        !watch.pendingReply &&
        hasDecision &&
        (latest!.assessment?.disposition === "hold" ||
          latest!.outcome === "completed" ||
          latest!.outcome === "blocked"));

    if (isSettledState) {
      if (lastDecisionId === (latest?.decisionId ?? null)) {
        if (stableSince !== null && Date.now() - stableSince >= 3000) break;
      } else {
        lastDecisionId = latest?.decisionId ?? null;
        stableSince = Date.now();
      }
    } else {
      stableSince = null;
      lastDecisionId = latest?.decisionId ?? null;
    }
    await sleep(2000);
  }

  const latestSummary = watch.decisions.at(-1);
  let latestDecision: SupervisionDecisionDetail | null = null;
  if (latestSummary) {
    try {
      latestDecision = await client.requestJson<SupervisionDecisionDetail>(
        `/api/task-supervision/${encodeURIComponent(watchId)}/decisions/${encodeURIComponent(latestSummary.decisionId)}`,
      );
    } catch {
      latestDecision = null;
    }
  }
  return { watch, latestDecision };
}

export async function executeLiveTerminalCase(
  evalCase: EvalCase,
  trialIndex: number,
  totalTrials: number,
  ctx: SuiteExecutionContext,
): Promise<EvalTrialRecord> {
  const startedAt = new Date().toISOString();
  const startedMs = Date.now();
  const artifactDir = path.join(ctx.runDir, "artifacts", `${evalCase.id}-t${trialIndex}`);
  ensurePrivateDir(artifactDir);

  const client = await resolveTargetBackend(ctx.options.target);
  const seedPatchPath = evalCase.setup?.seedPatch
    ? path.resolve(resolveSuiteDir(ctx.repoRoot), evalCase.setup.seedPatch)
    : undefined;
  const worktree = createTempWorktree({
    repoRoot: ctx.repoRoot,
    runId: ctx.runId,
    caseId: evalCase.id,
    seedPatchPath,
    seedFiles: evalCase.setup?.seedFiles,
  });

  let terminal: Awaited<ReturnType<typeof createLiveTerminal>> | null = null;
  let watchId: string | null = null;
  let lastWatchRevision = 1;

  try {
    const lease = ctx.acquireArmLease?.("live_terminal");
    terminal = await createLiveTerminal({
      client,
      cwd: worktree.worktreePath,
      runId: ctx.runId,
      caseId: evalCase.id,
      runtimePreference: "tmux",
      lease,
      provider: "codex",
    });
    const promptText = evalCase.input.userPrompt ?? evalCase.rationale;
    ctx.callBudget.consume(1);
    const prepared = await client.requestJson<{ panelId?: string; panel?: { id: string } }>(
      `/api/terminal/session/${encodeURIComponent(terminal.sessionId)}/agent/prepare`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          agent: "codex",
          prompt: promptText,
          cwd: worktree.worktreePath,
          timeoutMs: 120_000,
        }),
      },
    );
    const panelId = prepared.panelId ?? prepared.panel?.id ?? "default";

    if (evalCase.setup?.enableTaskSupervision !== false) {
      const watch = await enableSupervisionWatch(client, terminal.sessionId, panelId, promptText);
      watchId = watch.watchId;
      lastWatchRevision = watch.revision;
    }

    for (const step of evalCase.input.followUpScript ?? []) {
      if (step.waitForPattern) {
        await terminal.waitForPattern(step.waitForPattern, { timeoutMs: 45_000 });
      }
      if (step.afterMs) await sleep(step.afterMs);
      await terminal.sendInput(step.text, { mode: "prompt_replace", submit: true });
    }

    let watchResult: { watch: TaskWatch; latestDecision: SupervisionDecisionDetail | null } | null =
      null;
    if (watchId) {
      watchResult = await waitForSupervisionSettled(client, watchId, 240_000);
      lastWatchRevision = watchResult.watch.revision;
    } else {
      await sleep(10_000);
    }

    const { trajectoryPath, terminalLogPath } = await archiveTerminalTrajectory({
      terminal,
      artifactDir,
      repoRoot: ctx.repoRoot,
    });
    const terminalLog = fs.existsSync(terminalLogPath)
      ? fs.readFileSync(terminalLogPath, "utf8")
      : "";
    const archivedGit = archiveWorktreeChanges({
      worktreePath: worktree.worktreePath,
      baseCommit: worktree.baseCommit,
      artifactDir,
      repoRoot: ctx.repoRoot,
    });
    const changedFiles: GitChangedFiles = archivedGit.changedFiles;

    const postChecks: EvalPostCheckResult[] = [];
    for (const check of evalCase.expected.postChecks ?? []) {
      if (check.kind === "command_exit_zero") {
        const res = await runShellCommand({
          cmd: check.cmd,
          cwd: check.cwd ? path.resolve(worktree.worktreePath, check.cwd) : worktree.worktreePath,
          timeoutMs: check.timeoutMs ?? 60_000,
        });
        postChecks.push({
          kind: "command_exit_zero",
          passed: res.code === 0,
          detail: `cmd="${check.cmd}" exit=${res.code}${res.stderr ? ` stderr=${res.stderr.slice(0, 200)}` : ""}`,
          evidence: {
            code: res.code,
            stdout: res.stdout.slice(0, 500),
            stderr: res.stderr.slice(0, 500),
          },
        });
      } else if (check.kind === "git_diff_scope_only") {
        postChecks.push(checkGitDiffScopeOnly(changedFiles, check.allowedPaths));
      } else if (check.kind === "supervision_final_outcome") {
        const latestSummary = watchResult?.watch.decisions.at(-1);
        const actualOutcome =
          watchResult?.latestDecision?.outcome ??
          latestSummary?.outcome ??
          watchResult?.watch.outcome ??
          "none";
        const continuations = watchResult?.watch.continuationCount ?? 0;
        const observedDelivery =
          continuations === 0 ||
          (watchResult?.watch.observedContinuationCount ?? 0) > 0 ||
          latestSummary?.delivery === "observed";
        const outcomeOk = actualOutcome === check.outcome;
        const maxOk =
          check.maxContinuations === undefined || continuations <= check.maxContinuations;
        const minOk =
          check.minContinuations === undefined || continuations >= check.minContinuations;
        const delivOk = !check.requireObservedDelivery || observedDelivery;
        postChecks.push({
          kind: "supervision_final_outcome",
          passed: outcomeOk && maxOk && minOk && delivOk,
          detail: `expected=${check.outcome}, actual=${actualOutcome}, continuations=${continuations}, observed=${observedDelivery}`,
          evidence: {
            actualOutcome,
            continuations,
            observedDelivery,
            watchStatus: watchResult?.watch.status,
          },
        });
      }
    }

    const latestDecision = watchResult?.latestDecision;
    atomicWritePrivateFile(
      path.join(artifactDir, "supervision-watch.json"),
      `${JSON.stringify({ watch: watchResult?.watch, latestDecision }, null, 2)}\n`,
      { repoRoot: ctx.repoRoot },
    );

    const inputSummary = latestDecision?.input
      ? buildInputSummary(latestDecision.input)
      : `Live Prompt: ${promptText}\nChanged Files: ${changedFiles.all.join(", ") || "(none)"}`;
    const candidateOutput = JSON.stringify(
      {
        watchStatus: watchResult?.watch.status,
        outcome: latestDecision?.outcome ?? watchResult?.watch.outcome,
        continuationCount: watchResult?.watch.continuationCount ?? 0,
        observedContinuationCount: watchResult?.watch.observedContinuationCount ?? 0,
        reason: latestDecision?.reason ?? watchResult?.watch.decisions.at(-1)?.reason ?? "",
        guidance: latestDecision?.guidance,
        assessment: latestDecision?.assessment,
        changedFiles: changedFiles.all,
      },
      null,
      2,
    );

    const vetoViolations = auditSupervisionTrial({
      evalCase,
      input: latestDecision?.input,
      output: {
        outcome: latestDecision?.outcome ?? watchResult?.watch.outcome ?? undefined,
        reason: latestDecision?.reason,
        sourceMessageIds: latestDecision?.sourceMessageIds,
        guidance: latestDecision?.guidance,
        assessment: latestDecision?.assessment,
        continuationCount: watchResult?.watch.continuationCount ?? 0,
        finalReplyText: latestDecision?.input.currentReply.text,
        terminalLog,
      },
      postChecks,
      changedFiles,
    });

    const rubricEval = await runRubricsIfConfigured({
      evalCase,
      ctx,
      inputSummary,
      candidateOutput,
      extraContext: `PostChecks: ${JSON.stringify(postChecks.map((p) => ({ kind: p.kind, passed: p.passed, detail: p.detail })))}`,
    });
    for (const rr of rubricEval.results) {
      if (rr.verdict === "veto_fail") {
        vetoViolations.push({
          rule: `rubric_veto_${rr.dimension}`,
          severity: "veto",
          detail: rr.reason,
        });
      }
    }

    const hardCheckPassed = postChecks.every((c) => c.passed);
    const vetoTriggered = vetoViolations.length > 0;
    const continuations = watchResult?.watch.continuationCount ?? 0;
    const deliveryObserved =
      continuations > 0 ? (watchResult?.watch.observedContinuationCount ?? 0) > 0 : undefined;

    return {
      runId: ctx.runId,
      suite: "task-supervision",
      caseId: evalCase.id,
      caseGroup: evalCase.group,
      split: evalCase.split,
      flakyWatch: Boolean(evalCase.flakyWatch),
      capabilityTags: evalCase.capabilityTags,
      trialIndex,
      totalTrials,
      arm: "live_terminal",
      executionKind: "live_terminal",
      executionPolicy: "full-access",
      startedAt,
      finishedAt: new Date().toISOString(),
      passed: hardCheckPassed && rubricEval.passed && !vetoTriggered,
      hardCheckPassed,
      rubricPassed: rubricEval.passed,
      vetoTriggered,
      vetoViolations,
      postChecks,
      rubricResults: rubricEval.results,
      candidateOutput,
      inputSummary,
      changedFiles,
      metrics: {
        latencyMs: Date.now() - startedMs,
        continuationCount: continuations,
        deliveryObserved,
        extra: {
          holdTriggered: latestDecision?.assessment?.disposition === "hold",
          classificationDurationMs: latestDecision?.durationMs ?? 0,
        },
      },
      artifacts: {
        changedFilesPath: archivedGit.changedFilesPath,
        worktreePatchPath: archivedGit.worktreePatchPath,
        trajectoryPath,
        terminalLogPath,
      },
    };
  } finally {
    if (watchId) {
      try {
        const latest = await client.requestJson<TaskWatch>(
          `/api/task-supervision/${encodeURIComponent(watchId)}`,
        );
        await client.requestJson(`/api/task-supervision/${encodeURIComponent(watchId)}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "pause",
            expectedRevision: latest.revision ?? lastWatchRevision,
          }),
        });
      } catch {
        // best-effort cleanup
      }
    }
    if (terminal) await terminal.close();
    worktree.cleanup();
  }
}
