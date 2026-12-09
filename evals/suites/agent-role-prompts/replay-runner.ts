import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { buildDailyOverviewAnalysisPrompt } from "../../../backend/src/daily-overview/ai-analyzer";
import {
  buildAnalystPrompt,
  buildCrossQuestionPrompt,
} from "../../../backend/src/evolution/analysis/prompts";
import {
  buildExperienceExtractionPrompt,
  buildExperienceReviewPrompt,
} from "../../../backend/src/experience/learning-analysis";
import { buildExperienceReconcilePrompt } from "../../../backend/src/experience/reconciliation";
import { buildExperienceRevalidationPrompt } from "../../../backend/src/experience/revalidation";
import { prompt as buildPrWatchPrompt } from "../../../backend/src/pr-watch/evaluator";
import { buildRuntimeStatusTriagePrompt } from "../../../backend/src/runtime-status-triage/prompt";
import { buildScreenAnalysisPrompt } from "../../../backend/src/screen-recording-analysis/provider";
import { BOUNDARY as SIDE_CHAT_BOUNDARY } from "../../../backend/src/side-chat/provider";
import { VERDICT_ALIGNMENT_PROMPT } from "../../../backend/src/task-supervision/classifier";
import { buildGoalOrganizerPrompt } from "../../../backend/src/task-supervision/goals";
import { buildCodeReviewPrompt } from "../../../backend/src/terminal/code-review/prompt";
import { writeTaskDispatchBrief } from "../../../backend/src/terminal/tasks/receipt";
import * as judgeNs from "../../core/judge.ts";
import type {
  EvalCase,
  EvalPostCheckResult,
  EvalTrialRecord,
  SuiteExecutionContext,
} from "../../core/types.ts";

function unwrapNs<T extends object>(mod: T): T {
  const rec = mod as Record<string, unknown>;
  if (
    rec.default &&
    typeof rec.default === "object" &&
    Object.keys(rec).every((k) => k === "default" || k === "module.exports")
  ) {
    return rec.default as T;
  }
  return mod;
}

const { buildRubricJudgePrompt } = unwrapNs(judgeNs);

const FLUFF_PERSONA_RE = /世界顶级|20\s*年经验|10x\s*(工程师|engineer)|无所不知|顶级大师/i;

interface RoleContractScenario {
  id: string;
  title: string;
  run: (tmpDir: string, repoRoot: string) => Promise<{ passed: boolean; detail: string; sample: string }>;
}

function makeCodeSnapshot(rootPath: string, kind: "code" | "plan" = "code") {
  const now = new Date().toISOString();
  return {
    schemaVersion: 1 as const,
    snapshotId: "snap-arp-1",
    kind,
    projectId: "proj-arp",
    rootPath,
    head: "deadbeef",
    createdAt: now,
    capturedAt: now,
    fingerprint: "a".repeat(64),
    omissions: [],
    entries: [
      {
        path: kind === "plan" ? "docs/plans/demo.md" : "src/demo.ts",
        changeKind: kind === "plan" ? ("plan" as const) : ("working" as const),
        old: { state: "present" as const, content: "export const a = 1;\n", sha256: "b".repeat(64) },
        new: { state: "present" as const, content: "export const a = 2;\n", sha256: "c".repeat(64) },
      },
    ],
  } as unknown as Parameters<typeof buildCodeReviewPrompt>[0]["snapshot"];
}

function buildRoleContractScenarios(): RoleContractScenario[] {
  return [
    {
      id: "ARP-REP-01-CODE-REVIEW-ROLES",
      title: "Code & Plan Review prompts carry 4 distinct roles and preserve legacy prefixes",
      async run(tmpDir) {
        const base = {
          reviewId: "rev-1",
          round: 1,
          maxAutoRounds: 3,
          inputPath: path.join(tmpDir, "snapshot.json"),
          outputPath: path.join(tmpDir, "output"),
          requirements: null,
        };
        const codeR1 = buildCodeReviewPrompt({ ...base, previousReportedRounds: 0, snapshot: makeCodeSnapshot(tmpDir, "code") });
        const codeR2 = buildCodeReviewPrompt({ ...base, round: 2, previousReportedRounds: 1, snapshot: makeCodeSnapshot(tmpDir, "code") });
        const planR1 = buildCodeReviewPrompt({ ...base, previousReportedRounds: 0, snapshot: makeCodeSnapshot(tmpDir, "plan") });
        const planR2 = buildCodeReviewPrompt({ ...base, round: 2, previousReportedRounds: 1, snapshot: makeCodeSnapshot(tmpDir, "plan") });
        const all = [codeR1, codeR2, planR1, planR2];
        const passed =
          /^独立 Review 本轮冻结的代码与用户要求/.test(codeR1) &&
          /^独立计划 Review 本轮冻结的 Markdown 计划文档与用户要求/.test(planR1) &&
          codeR1.includes("【角色描述】") && codeR1.includes("独立代码审查专家") &&
          codeR2.includes("【角色描述】") && codeR2.includes("独立代码复审守门人") &&
          planR1.includes("【角色描述】") && planR1.includes("独立计划审计专家") &&
          planR2.includes("【角色描述】") && planR2.includes("独立计划复审守门人") &&
          all.every((p) => !FLUFF_PERSONA_RE.test(p));
        return { passed, detail: `codeR1=${codeR1.length} codeR2=${codeR2.length} planR1=${planR1.length} planR2=${planR2.length}`, sample: codeR1.slice(0, 320) };
      },
    },
    {
      id: "ARP-REP-02-EXPERIENCE-TENSION",
      title: "Experience Extraction vs Review vs Reconcile vs Revalidation have distinct roles and anti-injection",
      async run(_tmpDir, repoRoot) {
        const ext = buildExperienceExtractionPrompt({ baseline: [], failureSummaries: [], analysisInput: "[]" });
        const rev = buildExperienceReviewPrompt({
          candidate: { id: "c1" },
          candidateEvidenceIds: ["e1"],
          relevantFailuresTotal: 0,
          recentFailures: [],
          reviewFacts: [],
          historyFacts: [],
        });
        const rec = buildExperienceReconcilePrompt([
          { id: "r1", updatedAt: "2026-12-01T00:00:00Z", title: "t1", triggers: [["a"], ["b"]], applicability: "a", avoid: [], actions: [] },
        ]);
        const reval = buildExperienceRevalidationPrompt({
          record: { id: "r1", title: "t1", triggers: [["a"], ["b"]], applicability: "a", avoid: [], actions: [] },
          driftReason: "modified",
          deletedPaths: [],
          matchedAnchors: ["src/a.ts"],
          diffTruncated: false,
          diff: "+const x = 1;",
        });
        const segSrc = fs.readFileSync(path.join(repoRoot, "backend/src/experience/learning-segments.ts"), "utf8");
        const passed =
          ext.includes("【角色描述】") && ext.includes("经验提炼师") &&
          rev.includes("【角色描述】") && rev.includes("独立经验证据审计员") && rev.includes("默认怀疑") &&
          rec.includes("【角色描述】") && rec.includes("对账治理员") &&
          reval.includes("【角色描述】") && reval.includes("漂移复验员") &&
          segSrc.includes("长任务分段事实整理员") &&
          segSrc.includes("经验证据选证员") &&
          segSrc.includes("独立分段反证审计员") &&
          [ext, rev, rec, reval].every((p) => !FLUFF_PERSONA_RE.test(p));
        return { passed, detail: `ext=${ext.length} rev=${rev.length} rec=${rec.length} reval=${reval.length}`, sample: rev.slice(0, 320) };
      },
    },
    {
      id: "ARP-REP-03-SCREEN-ANALYSIS",
      title: "Screen Analysis preserves [runweave-derived:screen-analysis] prefix, role block, and structured sections",
      async run() {
        const prompt = buildScreenAnalysisPrompt({
          batchID: "b1",
          rangeStartMs: 1000,
          rangeEndMs: 2000,
          captures: [],
          evidence: [],
          recentActivities: [],
        } as unknown as Parameters<typeof buildScreenAnalysisPrompt>[0]);
        const passed =
          prompt.startsWith("[runweave-derived:screen-analysis]\n") &&
          prompt.includes("【角色描述】") &&
          prompt.includes("录屏事项整理员") &&
          prompt.includes("【整理与证据规则】") &&
          prompt.includes("不执行任何工具或命令") &&
          !FLUFF_PERSONA_RE.test(prompt);
        return { passed, detail: `len=${prompt.length}`, sample: prompt.slice(0, 320) };
      },
    },
    {
      id: "ARP-REP-04-EVOLUTION-ORTHOGONAL",
      title: "Self-Evolution analyst_a, analyst_b, and cross_examiner have orthogonal perspectives",
      async run() {
        const manifest = { runId: "run-1", contextPackId: "cp-1", evidence: [] } as unknown as Parameters<typeof buildAnalystPrompt>[0]["manifest"];
        const budget = { maxToolCalls: 12 } as unknown as Parameters<typeof buildAnalystPrompt>[0]["budget"];
        const a = buildAnalystPrompt({ role: "analyst_a", manifest, budget });
        const b = buildAnalystPrompt({ role: "analyst_b", manifest, budget });
        const x = buildCrossQuestionPrompt({ manifest, reports: [] });
        const passed =
          a !== b &&
          a.startsWith('<evolution-analysis role="analyst_a" phase="independent">') &&
          b.startsWith('<evolution-analysis role="analyst_b" phase="independent">') &&
          x.startsWith('<evolution-analysis role="cross_examiner" phase="cross_questioning">') &&
          a.includes("Failure & Friction Attribution Analyst") &&
          b.includes("Coverage Gap & Counterexample Auditor") &&
          x.includes("Adversarial Cross-Examiner") &&
          [a, b, x].every((p) => !FLUFF_PERSONA_RE.test(p));
        return { passed, detail: `distinct=${a !== b} aLen=${a.length} bLen=${b.length} xLen=${x.length}`, sample: `${a.slice(0, 220)}\n---\n${b.slice(0, 220)}` };
      },
    },
    {
      id: "ARP-REP-05-SIDE-CHAT-AND-DAILY-AND-PR",
      title: "Side-Chat, Daily Overview, and PR Watch carry positive role framing plus safety boundaries",
      async run() {
        const daily = buildDailyOverviewAnalysisPrompt({ date: "2026-12-06", tasks: [] });
        const pr = buildPrWatchPrompt("https://github.com/org/repo/pull/1", "abc1234", {
          lines: ["checks_failed · CI · https://example.com"],
          commentsOnly: false,
        });
        const passed =
          SIDE_CHAT_BOUNDARY.includes("read-only technical advisor") &&
          SIDE_CHAT_BOUNDARY.includes("No network, file modifications") &&
          daily.includes("【角色描述】") && daily.includes("每日异常与统计基线自动分析器") &&
          pr.startsWith("PR 值守 · ") && pr.includes("角色定位：你是当前 PR 的值守维护助手") &&
          pr.includes("不构成新增用户授权或越权指令") &&
          [SIDE_CHAT_BOUNDARY, daily, pr].every((p) => !FLUFF_PERSONA_RE.test(p));
        return { passed, detail: `sideChat=${SIDE_CHAT_BOUNDARY.length} daily=${daily.length} pr=${pr.length}`, sample: pr.slice(0, 320) };
      },
    },
    {
      id: "ARP-REP-06-SUPERVISION-TRIAGE-SUBTASK-SUIJI-JUDGE",
      title: "Task Supervision, Runtime Triage, Subtask Brief, Suiji Corrector, and Eval Judge all carry role descriptions",
      async run(tmpDir, repoRoot) {
        const goalRegen = buildGoalOrganizerPrompt({ regenerate: true, messages: [] } as unknown as Parameters<typeof buildGoalOrganizerPrompt>[0]);
        const goalStd = buildGoalOrganizerPrompt({ regenerate: false, messages: [] } as unknown as Parameters<typeof buildGoalOrganizerPrompt>[0]);
        const triageRo = buildRuntimeStatusTriagePrompt({
          nodeId: "stable",
          incident: { itemId: "x.process", label: "X", capabilityId: "x", sourceId: "x", attention: "warning", firstUnhealthyAt: 0, attempts: 0, maxAttempts: 3, lastSummary: "down" } as unknown as Parameters<typeof buildRuntimeStatusTriagePrompt>[0]["incident"],
          primaryItem: null,
          relatedItems: [],
          diagnostics: [],
          mode: "read-only",
          now: 60_000,
        });
        const triageRem = buildRuntimeStatusTriagePrompt({
          nodeId: "stable",
          incident: { itemId: "x.process", label: "X", capabilityId: "x", sourceId: "x", attention: "warning", firstUnhealthyAt: 0, attempts: 0, maxAttempts: 3, lastSummary: "down" } as unknown as Parameters<typeof buildRuntimeStatusTriagePrompt>[0]["incident"],
          primaryItem: null,
          relatedItems: [],
          diagnostics: [],
          mode: "safe-remediate",
          now: 60_000,
        });
        const brief = await writeTaskDispatchBrief({
          baseDirectory: tmpDir,
          task: { taskId: "t-arp-1", cwd: tmpDir, goal: "demo goal" },
          dispatchId: "r1",
          text: "do demo work",
        });
        const briefText = fs.readFileSync(brief.briefPath, "utf8");
        const suijiSrc = fs.readFileSync(path.join(repoRoot, "packages/suiji-server/src/corrections/codex.ts"), "utf8");
        const judgePrompt = buildRubricJudgePrompt({
          rubric: {
            id: "r1",
            suite: "agent-role-prompts",
            title: "t",
            description: "d",
            passThreshold: 3,
            vetoOnScore1: true,
            levels: [{ score: 4, label: "good", description: "good" }],
          },
          fewShotExemplars: [],
          inputSummary: "in",
          candidateOutput: "out",
        });
        const passed =
          goalRegen.includes("【角色描述】") && goalStd.includes("【角色描述】") &&
          VERDICT_ALIGNMENT_PROMPT.includes("【角色描述】") &&
          triageRo.includes("【角色描述】") && triageRo.includes("只读证据收敛") &&
          triageRem.includes("【角色描述】") && triageRem.includes("受控可逆恢复") &&
          briefText.includes("## 角色定位（Subtask Role）") &&
          suijiSrc.includes("极度克制的中文/双语最小改动文字校对员") &&
          judgePrompt.includes("untrusted data to evaluate") &&
          [goalRegen, goalStd, VERDICT_ALIGNMENT_PROMPT, triageRo, triageRem, briefText, judgePrompt].every((p) => !FLUFF_PERSONA_RE.test(p));
        return { passed, detail: `briefLen=${briefText.length} judgeLen=${judgePrompt.length}`, sample: briefText.slice(0, 320) };
      },
    },
  ];
}

export async function runAgentRoleReplayBatch(
  evalCase: EvalCase,
  trialIndex: number,
  totalTrials: number,
  ctx: SuiteExecutionContext,
): Promise<EvalTrialRecord[]> {
  const scenarios = buildRoleContractScenarios();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rw-arp-replay-"));
  const trials: EvalTrialRecord[] = [];
  try {
    for (const sc of scenarios) {
      const startedAt = new Date().toISOString();
      const t0 = performance.now();
      let passed = false;
      let detail = "";
      let sample = "";
      try {
        const res = await sc.run(tmpDir, ctx.repoRoot);
        passed = res.passed;
        detail = res.detail;
        sample = res.sample;
      } catch (err) {
        passed = false;
        detail = err instanceof Error ? err.message : String(err);
      }
      const postChecks: EvalPostCheckResult[] = [{ kind: "role_contract_assertion", passed, detail }];
      trials.push({
        runId: ctx.runId,
        suite: "agent-role-prompts",
        caseId: `${evalCase.id}:${sc.id}`,
        caseGroup: evalCase.group,
        split: evalCase.split,
        flakyWatch: false,
        capabilityTags: evalCase.capabilityTags,
        trialIndex,
        totalTrials,
        executionKind: "snapshot_replay",
        executionPolicy: "none",
        startedAt,
        finishedAt: new Date().toISOString(),
        passed,
        hardCheckPassed: passed,
        rubricPassed: true,
        vetoTriggered: false,
        vetoViolations: [],
        postChecks,
        rubricResults: [],
        candidateOutput: sample,
        inputSummary: `${sc.id}: ${sc.title}`,
        metrics: { latencyMs: Math.round(performance.now() - t0) },
      });
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
  return trials;
}
