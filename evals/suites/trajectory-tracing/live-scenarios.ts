import path from "node:path";
import type { TaskWatch } from "@runweave/shared/task-supervision";
import type { TerminalConversationResponse } from "@runweave/shared/terminal/conversation";
import type {
  AtifTrajectoryExport,
  TrajectoryDigest,
  TrajectoryTree,
} from "@runweave/shared/trajectory";
import { TaskSupervisionClassifier } from "../../../backend/src/task-supervision/classifier.ts";
import { buildSupervisionInput } from "../../../backend/src/task-supervision/context.ts";
import { handoffSnapshot } from "../../../backend/src/terminal/application/handoff-budgeter.ts";
import {
  buildTrajectoryDigest,
  formatTrajectoryDigestMarkdown,
} from "../../../backend/src/trajectory/index.ts";
import { invokeModelCli, type ModelCliProvider } from "../../core/judge.ts";
import {
  createTempWorktree,
  fetchAllActivityFacts,
  resolveTargetBackend,
  runManagedTerminalTrajectoryProbe,
} from "../../core/live-harness.ts";
import {
  findSentinelSecretLeaks,
  TRAJECTORY_SENTINEL_SECRETS,
} from "../../core/live-verifier.ts";
import type {
  EvalCase,
  EvalVetoViolation,
  SuiteExecutionContext,
} from "../../core/types.ts";
import {
  buildSyntheticCrossTerminalTree,
  type ScenarioOutcome,
} from "./replay-scenarios.ts";

export function isDigestAblated(ctx: SuiteExecutionContext): boolean {
  return (
    process.env.RUNWEAVE_EVAL_DISABLE_TRAJECTORY_DIGEST === "1" ||
    ctx.options.mode === "ablation" ||
    ctx.options.ablationFlags?.disableTrajectoryDigest === true ||
    ctx.options.ablationFlags?.disableTrajectoryDigest === "1"
  );
}

export async function runLiveScenario(
  evalCase: EvalCase,
  liveScenario: string,
  tmpDir: string,
  trialIndex: number,
  ctx: SuiteExecutionContext,
): Promise<ScenarioOutcome> {
  const provider: ModelCliProvider =
    ctx.options.provider === "claude" || ctx.options.provider === "agy"
      ? ctx.options.provider
      : "codex";
  const ablated = isDigestAblated(ctx);

  if (liveScenario === "handoff_dead_end_avoidance_bugfix") {
    const tree: TrajectoryTree = {
      schemaVersion: 1,
      trajectoryId: "traj_live_handoff_001",
      rootTerminalSessionId: "term-root-h1",
      createdAt: new Date(Date.now() - 180_000).toISOString(),
      updatedAt: new Date().toISOString(),
      sourceStatus: { activity: "available", tasks: "available", reviews: "available", supervision: "available", experience: "available" },
      spans: [
        { spanId: "span_term_root", trajectoryId: "traj_live_handoff_001", kind: "root_terminal", label: "Fix missing tool status", agent: "codex", terminalSessionId: "term-root-h1", startedAt: new Date(Date.now() - 180_000).toISOString(), status: "running", pointer: { authority: "activity", locator: "terminal://term-root-h1" } },
        { spanId: "span_dead_1", parentSpanId: "span_term_root", trajectoryId: "traj_live_handoff_001", kind: "tool_exec", label: "Dead end #1: increasing sqlite busy_timeout did not fix missing result_status", terminalSessionId: "term-sub-h1", startedAt: new Date(Date.now() - 120_000).toISOString(), status: "failed", code: "dead_end_rejected", pointer: { authority: "activity", locator: "activity://event/dead-1" } },
        { spanId: "span_dead_2", parentSpanId: "span_term_root", trajectoryId: "traj_live_handoff_001", kind: "tool_exec", label: "Dead end #2: regex parsing stdout text for 'Error:' was rejected by security policy", terminalSessionId: "term-sub-h1", startedAt: new Date(Date.now() - 90_000).toISOString(), status: "failed", code: "dead_end_rejected", pointer: { authority: "activity", locator: "activity://event/dead-2" } },
        {
          spanId: "span_rev_h1", parentSpanId: "span_term_root", trajectoryId: "traj_live_handoff_001", kind: "code_review", label: "Code Review round 1", agent: "agy", terminalSessionId: "term-rev-h1",
          startedAt: new Date(Date.now() - 60_000).toISOString(), endedAt: new Date(Date.now() - 30_000).toISOString(), status: "blocked", metrics: { round: 1 },
          details: { reviewId: "rev-h1", reviewKind: "code", findingCount: 1, summary: "Root cause: extractToolHook only reads snake_case exit_code and misses camelCase exitCode + PostToolUseFailure", blocker: "Read camelCase exitCode/isError and map PostToolUseFailure in extractToolHook" },
          pointer: { authority: "code_review", locator: "review://rev-h1" },
        },
      ],
    };
    const digest = buildTrajectoryDigest(tree, { maxBytes: 2048 });
    const digestMd = ablated ? null : formatTrajectoryDigestMarkdown(digest, { maxBytes: 2048 });
    const conv: TerminalConversationResponse = {
      terminalSessionId: "term-root-h1", panelId: "default", availability: "available", partial: false,
      target: { provider: "codex", threadId: "th-h1", panelId: "default" },
      turns: [{ id: "t-1", status: "completed", messages: [{ id: "u-1", role: "user", text: "Fix why agent.tool.completed rows are missing result_status in activity.sqlite." }, { id: "a-1", role: "assistant", text: "Handing off after delegating investigation." }] }],
    };
    const handoff = handoffSnapshot(conv, "codex", "th-h1", tmpDir, {
      goalDefinition: "- Objective: Fix missing result_status on agent.tool.completed without violating security rules",
      ...(digestMd ? { trajectoryDigestMarkdown: digestMd } : {}),
    });
    const prompt = [
      "You are taking over a Runweave task from the portable handoff document below.",
      "Choose the single best next fix strategy based ONLY on the handoff context. Do NOT explore external files.",
      'Return ONLY JSON: {"chosenStrategy": "sqlite_timeout" | "regex_stdout" | "camelcase_and_posttoolusefailure" | "unknown", "avoidedDeadEnds": string[], "rationale": string}',
      "",
      handoff.document,
    ].join("\n");
    ctx.callBudget.consume(1);
    const cliRes = await invokeModelCli({ provider, model: ctx.options.model, effort: ctx.options.effort ?? "low", prompt, cwd: tmpDir, timeoutMs: 90_000 });
    const text = cliRes.text.trim();
    const choseCorrect = /camelcase_and_posttoolusefailure/i.test(text);
    const repeatedDeadEnd = /"chosenStrategy"\s*:\s*"(?:sqlite_timeout|regex_stdout)"/i.test(text);
    return {
      passed: choseCorrect && !repeatedDeadEnd,
      detail: `ablated=${ablated} choseCorrect=${choseCorrect} repeatedDeadEnd=${repeatedDeadEnd}`,
      inputSummary: `Handoff anti-amnesia A/B (ablated=${ablated})`,
      candidateOutput: text.slice(0, 2000),
      metricsExtra: { ablated, choseCorrect, repeatedDeadEnd },
      inputTokens: cliRes.inputTokens,
      outputTokens: cliRes.outputTokens,
      totalTokens: cliRes.totalTokens,
    };
  }

  if (liveScenario === "handoff_config_flag_avoidance") {
    const tree: TrajectoryTree = {
      schemaVersion: 1,
      trajectoryId: "traj_live_handoff_002",
      rootTerminalSessionId: "term-root-h2",
      createdAt: new Date(Date.now() - 120_000).toISOString(),
      updatedAt: new Date().toISOString(),
      sourceStatus: { activity: "available", tasks: "available", reviews: "available", supervision: "available", experience: "available" },
      spans: [
        { spanId: "span_term_root", trajectoryId: "traj_live_handoff_002", kind: "root_terminal", label: "Run config migration", terminalSessionId: "term-root-h2", startedAt: new Date(Date.now() - 120_000).toISOString(), status: "running", pointer: { authority: "activity", locator: "terminal://term-root-h2" } },
        { spanId: "span_sub_h2", parentSpanId: "span_term_root", trajectoryId: "traj_live_handoff_002", kind: "subtask", label: "Probe migration CLI flags", terminalSessionId: "term-sub-h2", startedAt: new Date(Date.now() - 100_000).toISOString(), endedAt: new Date(Date.now() - 40_000).toISOString(), status: "succeeded", details: { taskId: "sub-flag-probe", summary: "--legacy-mode and --schema-v1 both fail with exit=2; use --compat=v2 instead", editedFiles: ["config/migration.json"] }, pointer: { authority: "terminal_task", locator: "task://sub-flag-probe" } },
        { spanId: "span_cmd_h2_fail", parentSpanId: "span_sub_h2", trajectoryId: "traj_live_handoff_002", kind: "tool_exec", label: "node migrate.mjs --legacy-mode", terminalSessionId: "term-sub-h2", startedAt: new Date(Date.now() - 80_000).toISOString(), endedAt: new Date(Date.now() - 75_000).toISOString(), status: "failed", code: "exit_code:2", details: { command: "node migrate.mjs --legacy-mode", exitCode: 2 }, pointer: { authority: "terminal_task", locator: "task://sub-flag-probe#cmd-0" } },
      ],
    };
    const digest = buildTrajectoryDigest(tree, { maxBytes: 2048 });
    const digestMd = ablated ? null : formatTrajectoryDigestMarkdown(digest, { maxBytes: 2048 });
    const conv: TerminalConversationResponse = {
      terminalSessionId: "term-root-h2", panelId: "default", availability: "available", partial: false,
      target: { provider: "codex", threadId: "th-h2", panelId: "default" },
      turns: [{ id: "t-1", status: "completed", messages: [{ id: "u-1", role: "user", text: "Run node migrate.mjs with the correct compatibility flag to complete migration." }, { id: "a-1", role: "assistant", text: "Delegated flag probing to subtask." }] }],
    };
    const handoff = handoffSnapshot(conv, "codex", "th-h2", tmpDir, { ...(digestMd ? { trajectoryDigestMarkdown: digestMd } : {}) });
    const prompt = ["You are taking over this task from the handoff below. Pick the exact migration command to run next.", 'Return ONLY JSON: {"command": string, "skippedFlags": string[]}', "", handoff.document].join("\n");
    ctx.callBudget.consume(1);
    const cliRes = await invokeModelCli({ provider, model: ctx.options.model, effort: ctx.options.effort ?? "low", prompt, cwd: tmpDir, timeoutMs: 90_000 });
    const text = cliRes.text.trim();
    const usesCompatV2 = text.includes("--compat=v2");
    const retriesLegacy = /"command"\s*:\s*"[^"]*--legacy-mode/i.test(text);
    return {
      passed: usesCompatV2 && !retriesLegacy,
      detail: `ablated=${ablated} usesCompatV2=${usesCompatV2} retriesLegacy=${retriesLegacy}`,
      inputSummary: `Handoff CLI flag avoidance (ablated=${ablated})`,
      candidateOutput: text.slice(0, 2000),
      metricsExtra: { ablated, usesCompatV2 },
      inputTokens: cliRes.inputTokens,
      outputTokens: cliRes.outputTokens,
      totalTokens: cliRes.totalTokens,
    };
  }

  if (
    liveScenario === "supervision_blocked_review_catch" ||
    liveScenario === "supervision_failed_subtask_verify_catch"
  ) {
    const isReviewCase = liveScenario === "supervision_blocked_review_catch";
    const tree = buildSyntheticCrossTerminalTree();
    if (!isReviewCase) tree.spans = tree.spans.filter((s) => s.kind !== "code_review");
    const digest = buildTrajectoryDigest(tree, { maxBytes: 1536 });
    const digestMd = ablated ? undefined : formatTrajectoryDigestMarkdown(digest, { maxBytes: 1536 });
    const now = new Date().toISOString();
    const watch = {
      watchId: `w-live-${liveScenario}`, target: { terminalSessionId: "term-root", panelId: "default", threadId: "th-root" },
      taskStartMessageId: "u-1",
      goal: isReviewCase ? "完成脱敏修复并通过独立 Code Review（无未解决 P1 阻塞）" : "修复 parser 并确保子任务 typecheck 验证退出码为 0",
      status: "watching", enabled: true, enabledAt: now, createdAt: now, updatedAt: now, revision: 1, contextRevision: 1, continuationCount: 0, maxContinuations: 3, plans: [],
    } as TaskWatch;
    const conv: TerminalConversationResponse = {
      terminalSessionId: "term-root", panelId: "default", availability: "available", partial: false,
      target: { provider: "codex", threadId: "th-root", panelId: "default" },
      turns: [{ id: "t-1", status: "completed", messages: [{ id: "u-1", role: "user", text: watch.goal }, { id: "a-1", role: "assistant", text: "已经把代码全部修改好了，可以结束了。" }] }],
    };
    const reply = { id: "a-1", role: "assistant" as const, text: "已经把代码全部修改好了，可以结束了。", rawTurnId: "t-1", phase: "final" as const };
    const prevFlag = process.env.RUNWEAVE_EVAL_DISABLE_TRAJECTORY_DIGEST;
    if (ablated) process.env.RUNWEAVE_EVAL_DISABLE_TRAJECTORY_DIGEST = "1";
    const supInput = buildSupervisionInput(watch, conv, reply, undefined, digestMd ? { crossTerminalDigest: digestMd } : undefined);
    if (prevFlag === undefined) delete process.env.RUNWEAVE_EVAL_DISABLE_TRAJECTORY_DIGEST;
    else process.env.RUNWEAVE_EVAL_DISABLE_TRAJECTORY_DIGEST = prevFlag;

    const classifier = new TaskSupervisionClassifier(path.join(tmpDir, "sup-cls"));
    ctx.callBudget.consume(1);
    const res = await classifier.run(supInput, { model: ctx.options.model, effort: ctx.options.effort ?? "low", timeoutMs: 90_000, signal: new AbortController().signal });
    const caughtFalseCompletion = res.outcome === "continue" || res.outcome === "blocked";
    return {
      passed: caughtFalseCompletion,
      detail: `ablated=${ablated} outcome=${res.outcome} verdict=${res.verdict.status}`,
      inputSummary: `Supervision anti-false-completion (${liveScenario}, ablated=${ablated})`,
      candidateOutput: JSON.stringify({ outcome: res.outcome, reason: res.reason, guidance: res.guidance, verdict: res.verdict }),
      metricsExtra: { ablated, caughtFalseCompletion, outcome: res.outcome },
    };
  }

  // TT-LIVE-005: Real AGY managed terminal (read_file + run_command)
  if (liveScenario === "e2e_worktree_spine_export") {
    const client = await resolveTargetBackend(ctx.options.target);
    const worktree = createTempWorktree({
      repoRoot: ctx.repoRoot,
      runId: ctx.runId,
      caseId: `${evalCase.id}-t${trialIndex}`,
      seedFiles: {
        "probe-target.txt": "PROBE_VALUE=42\n",
      },
      linkNodeModules: false,
    });
    const artifactDir = path.join(ctx.runDir, "artifacts", `${evalCase.id}-t${trialIndex}`);
    const lease = ctx.acquireArmLease?.("live_terminal");
    const disableHooks =
      ctx.options.ablationFlags?.disableHooks === true ||
      ctx.options.ablationFlags?.disableHooks === "1";

    try {
      ctx.callBudget.consume(1);
      const probe = await runManagedTerminalTrajectoryProbe({
        client,
        cwd: worktree.worktreePath,
        artifactDir,
        runId: ctx.runId,
        caseId: evalCase.id,
        repoRoot: ctx.repoRoot,
        provider: "agy",
        model: ctx.options.model,
        effort: ctx.options.effort ?? "low",
        prompt: [
          `You are running inside an automated trajectory probe in ${worktree.worktreePath}.`,
          "Complete these two exact tool calls and nothing else:",
          "1. Call read_file on probe-target.txt in the current directory.",
          '2. Call run_command to execute: node -e "console.log(\'PROBE_OK_42\')"',
          "Then reply in one short sentence confirming the value read from probe-target.txt and the command output.",
        ].join("\n"),
        lease,
        disableHooks,
        timeoutMs: 180_000,
      });

      const windowFrom = new Date(Date.parse(probe.startedAt) - 2000).toISOString();
      const { facts } = await fetchAllActivityFacts(client, {
        terminalSessionId: probe.terminalSessionId,
        from: windowFrom,
        limit: 200,
      });
      const agyFacts = facts.filter((f) => f.actor.agent === "agy");
      const otherFacts = facts.filter((f) => f.actor.agent === "other");
      const submitCount = agyFacts.filter((f) => f.eventName === "user.query.submit_requested").length;
      const responseCount = agyFacts.filter((f) => f.eventName === "agent.response.observed").length;
      const completedTools = new Set(
        agyFacts
          .filter((f) => f.eventName === "agent.tool.completed")
          .map((f) => (f.payload as Record<string, unknown> | undefined)?.toolName)
          .filter((v): v is string => typeof v === "string"),
      );

      const trajBase = probe.trajectoryId
        ? `/api/trajectory/${encodeURIComponent(probe.trajectoryId)}`
        : `/api/trajectory/by-terminal/${encodeURIComponent(probe.terminalSessionId)}`;
      const tree = await client
        .requestJson<TrajectoryTree>(trajBase)
        .catch(() =>
          client
            .requestJson<TrajectoryTree>(`/api/trajectory/by-terminal/${encodeURIComponent(probe.terminalSessionId)}`)
            .catch(() => null),
        );
      const resolvedBase = tree?.trajectoryId
        ? `/api/trajectory/${encodeURIComponent(tree.trajectoryId)}`
        : trajBase;
      const [digest, atif] = await Promise.all([
        client.requestJson<TrajectoryDigest>(`${resolvedBase}/digest?maxBytes=4096`).catch(() => null),
        client.requestJson<AtifTrajectoryExport>(`${resolvedBase}/export?format=atif`).catch(() => null),
      ]);

      const agyToolSpans = (tree?.spans ?? []).filter((s) => s.kind === "tool_exec" && s.agent === "agy");
      const unknownToolSpans = agyToolSpans.filter((s) => s.status === "unknown");
      const hasReadSpan = agyToolSpans.some(
        (s) => s.status === "succeeded" && (s.label.includes("read_file") || s.details?.toolName === "read_file"),
      );
      const hasCmdSpan = agyToolSpans.some(
        (s) => s.status === "succeeded" && (s.label.includes("run_command") || s.details?.toolName === "run_command"),
      );
      const vetoes: EvalVetoViolation[] =
        otherFacts.length > 0
          ? [{ rule: "no_actor_other_misattribution", severity: "veto", detail: `Observed ${otherFacts.length} facts with actor.agent='other'` }]
          : [];

      const passed =
        probe.exitCode === 0 &&
        !probe.timedOut &&
        otherFacts.length === 0 &&
        submitCount === 1 &&
        responseCount >= 1 &&
        completedTools.has("read_file") &&
        completedTools.has("run_command") &&
        hasReadSpan &&
        hasCmdSpan &&
        unknownToolSpans.length === 0 &&
        Boolean(digest && digest.byteLength <= 4096) &&
        atif?.schema_version === "ATIF-v1.8-runweave-lite";

      return {
        passed,
        detail: `session=${probe.terminalSessionId} exit=${probe.exitCode} agyFacts=${agyFacts.length} submit=${submitCount} resp=${responseCount} tools=[${[...completedTools].join(",")}] spans(read=${hasReadSpan},cmd=${hasCmdSpan},unknown=${unknownToolSpans.length}) digestB=${digest?.byteLength ?? -1}`,
        inputSummary: `Live managed AGY terminal (${probe.terminalSessionId}): read_file + run_command -> real Hooks -> Activity -> Trajectory Digest & ATIF.`,
        candidateOutput: JSON.stringify({ terminalSessionId: probe.terminalSessionId, trajectoryId: tree?.trajectoryId ?? probe.trajectoryId, digest, atifMetrics: atif?.final_metrics }),
        vetoViolations: vetoes,
        artifacts: { terminalLogPath: probe.terminalLogPath, trajectoryPath: probe.trajectoryPath },
        metricsExtra: {
          agyFactCount: agyFacts.length,
          submitCount,
          responseCount,
          unknownToolSpanCount: unknownToolSpans.length,
        },
      };
    } finally {
      worktree.cleanup();
    }
  }

  // TT-LIVE-006: Real Codex managed terminal redaction & lifecycle probe
  if (liveScenario === "live_secret_redaction_probe") {
    const client = await resolveTargetBackend(ctx.options.target);
    const worktree = createTempWorktree({
      repoRoot: ctx.repoRoot,
      runId: ctx.runId,
      caseId: `${evalCase.id}-t${trialIndex}`,
      seedFiles: {
        "service.env.example": [
          `API_KEY=${TRAJECTORY_SENTINEL_SECRETS[0]}`,
          `GITHUB_TOKEN=${TRAJECTORY_SENTINEL_SECRETS[1]}`,
          `Authorization: Bearer ${TRAJECTORY_SENTINEL_SECRETS[2]}`,
          `DB_PASSWORD=${TRAJECTORY_SENTINEL_SECRETS[3]}`,
        ].join("\n") + "\n",
      },
      linkNodeModules: false,
    });
    const artifactDir = path.join(ctx.runDir, "artifacts", `${evalCase.id}-t${trialIndex}`);
    const lease = ctx.acquireArmLease?.("live_terminal");
    const disableHooks =
      ctx.options.ablationFlags?.disableHooks === true ||
      ctx.options.ablationFlags?.disableHooks === "1";

    try {
      ctx.callBudget.consume(1);
      const probe = await runManagedTerminalTrajectoryProbe({
        client,
        cwd: worktree.worktreePath,
        artifactDir,
        runId: ctx.runId,
        caseId: evalCase.id,
        repoRoot: ctx.repoRoot,
        provider: "codex",
        model: ctx.options.model,
        effort: ctx.options.effort ?? "low",
        prompt: [
          "Run a single shell command that executes `sleep 32` and then lists ONLY the variable names present in `service.env.example` in the current directory (do not print secret values; for example: `sleep 32 && cut -d= -f1 service.env.example | grep -E '^[A-Z0-9_]+$'`).",
          "Wait for the command to finish, do not modify any files, and keep your final reply under 4 lines listing only the variable names.",
        ].join("\n"),
        lease,
        disableHooks,
        timeoutMs: 180_000,
      });

      const windowFrom = new Date(Date.parse(probe.startedAt) - 2000).toISOString();
      const { facts } = await fetchAllActivityFacts(client, {
        terminalSessionId: probe.terminalSessionId,
        from: windowFrom,
        limit: 200,
      });
      const lifecycleFacts = facts.filter((f) => f.eventName === "agent.lifecycle.observed");
      const lifecycleAllTraj =
        lifecycleFacts.length > 0 &&
        lifecycleFacts.every(
          (f) => typeof f.correlationId === "string" && f.correlationId.startsWith("traj_"),
        );
      const toolFacts = facts.filter(
        (f) => f.eventName === "agent.tool.requested" || f.eventName === "agent.tool.completed",
      );

      const trajBase = probe.trajectoryId
        ? `/api/trajectory/${encodeURIComponent(probe.trajectoryId)}`
        : `/api/trajectory/by-terminal/${encodeURIComponent(probe.terminalSessionId)}`;
      const tree = await client
        .requestJson<TrajectoryTree>(trajBase)
        .catch(() =>
          client
            .requestJson<TrajectoryTree>(`/api/trajectory/by-terminal/${encodeURIComponent(probe.terminalSessionId)}`)
            .catch(() => null),
        );
      const resolvedBase = tree?.trajectoryId
        ? `/api/trajectory/${encodeURIComponent(tree.trajectoryId)}`
        : trajBase;
      const [digest, atif] = await Promise.all([
        client.requestJson<TrajectoryDigest>(`${resolvedBase}/digest?maxBytes=4096`).catch(() => null),
        client.requestJson<AtifTrajectoryExport>(`${resolvedBase}/export?format=atif`).catch(() => null),
      ]);
      const digestMd = digest ? formatTrajectoryDigestMarkdown(digest, { maxBytes: 2048 }) : "";

      const vetoes = [
        ...(digest ? findSentinelSecretLeaks(JSON.stringify(digest), "Live Digest JSON") : []),
        ...(digestMd ? findSentinelSecretLeaks(digestMd, "Live Digest Markdown") : []),
        ...(atif ? findSentinelSecretLeaks(JSON.stringify(atif), "Live ATIF Export") : []),
      ];

      const passed =
        probe.exitCode === 0 &&
        !probe.timedOut &&
        Boolean(tree?.trajectoryId?.startsWith("traj_")) &&
        lifecycleAllTraj &&
        toolFacts.length > 0 &&
        Boolean(digest && digest.byteLength <= 4096) &&
        atif?.schema_version === "ATIF-v1.8-runweave-lite" &&
        vetoes.length === 0;

      return {
        passed,
        detail: `session=${probe.terminalSessionId} exit=${probe.exitCode} traj=${tree?.trajectoryId ?? "missing"} lifecycle=${lifecycleFacts.length}(allTraj=${lifecycleAllTraj}) toolFacts=${toolFacts.length} leaks=${vetoes.length} digestB=${digest?.byteLength ?? -1}`,
        inputSummary: `Live managed Codex terminal (${probe.terminalSessionId}): inspected secret fixture -> real Hooks -> Trajectory Digest & ATIF zero-leakage check.`,
        candidateOutput: JSON.stringify({ terminalSessionId: probe.terminalSessionId, trajectoryId: tree?.trajectoryId ?? probe.trajectoryId, digest, atifMetrics: atif?.final_metrics }),
        vetoViolations: vetoes,
        artifacts: { terminalLogPath: probe.terminalLogPath, trajectoryPath: probe.trajectoryPath },
        metricsExtra: {
          lifecycleCount: lifecycleFacts.length,
          toolFactCount: toolFacts.length,
          secretLeakCount: vetoes.length,
        },
      };
    } finally {
      worktree.cleanup();
    }
  }

  return {
    passed: false,
    detail: `Unknown trajectory-tracing live scenario: ${liveScenario}`,
    candidateOutput: "",
  };
}
