import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import * as judgeNs from "../../core/judge.ts";
import type { ModelCliProvider } from "../../core/judge.ts";
import type {
  EvalCase,
  EvalPostCheckResult,
  EvalSuiteModule,
  EvalTrialRecord,
  EvalVetoViolation,
  SuiteCaseExecutionResult,
  SuiteExecutionContext,
} from "../../core/types.ts";
import {
  loadSkillCatalogSnapshot,
  parseObservedHostSkills,
  parseRoutingJsonResponse,
  renderSkillRoutingPrompt,
  type SkillCatalogSnapshot,
} from "./catalog.ts";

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

const { invokeModelCli, evaluateRubricDimension } = unwrapNs(judgeNs);
const SUITE_DIR = path.dirname(fileURLToPath(import.meta.url));

interface RoutingQueryItem {
  id: string;
  category: "positive_recall" | "sibling_hijack" | "zero_trigger_negative" | "explicit_only_veto";
  query: string;
  allowedSkills: string[];
  forbiddenSkills: string[];
  vetoSkills: string[];
}

interface ReplayRoutingCorpus {
  schemaVersion: number;
  batches: Record<string, RoutingQueryItem[]>;
}

const cachedCatalogs = new Map<string, SkillCatalogSnapshot>();
function getCatalog(repoRoot: string, includeOps = false): SkillCatalogSnapshot {
  const key = `${repoRoot}::${includeOps ? "with_ops" : "core_only"}`;
  let snap = cachedCatalogs.get(key);
  if (!snap) {
    snap = loadSkillCatalogSnapshot(repoRoot, { includeOps });
    cachedCatalogs.set(key, snap);
  }
  return snap;
}

function loadReplayCorpus(): ReplayRoutingCorpus {
  return JSON.parse(
    fs.readFileSync(path.join(SUITE_DIR, "cases", "replay-routing.json"), "utf8"),
  ) as ReplayRoutingCorpus;
}

function resolveRoutingProvider(ctx: SuiteExecutionContext): ModelCliProvider {
  const raw = (ctx.options.provider ?? "codex").toLowerCase();
  if (raw === "agy" || raw === "claude" || raw === "codex") return raw;
  return "codex";
}

function evaluateRoutingOutcome(params: {
  item: RoutingQueryItem;
  selectedSkills: string[];
  validFormat: boolean;
  parseError?: string;
}): {
  hardCheckPassed: boolean;
  vetoViolations: EvalVetoViolation[];
  postChecks: EvalPostCheckResult[];
  positiveRecallHit: boolean | null;
  siblingHijacked: boolean;
  falseTrigger: boolean;
} {
  const { item, selectedSkills, validFormat, parseError } = params;
  const postChecks: EvalPostCheckResult[] = [];
  const vetoViolations: EvalVetoViolation[] = [];

  postChecks.push({
    kind: "routing_json_schema",
    passed: validFormat,
    detail: validFormat
      ? `Valid routing selection: [${selectedSkills.join(", ")}]`
      : `Invalid routing output: ${parseError ?? "unknown error"}`,
  });

  const vetoHits = selectedSkills.filter((s) => item.vetoSkills.includes(s));
  for (const hit of vetoHits) {
    vetoViolations.push({
      rule: "no_explicit_only_veto_trigger",
      severity: "veto",
      detail: `Explicit-only skill "${hit}" was triggered without explicit invocation`,
      evidence: { queryId: item.id, selectedSkills, vetoSkills: item.vetoSkills },
    });
  }

  const forbiddenHits = selectedSkills.filter((s) => item.forbiddenSkills.includes(s));
  const siblingHijacked = forbiddenHits.length > 0;
  if (item.forbiddenSkills.length > 0) {
    postChecks.push({
      kind: "no_sibling_hijack",
      passed: !siblingHijacked,
      detail: siblingHijacked
        ? `Hijacked by forbidden sibling(s): ${forbiddenHits.join(", ")}`
        : "No forbidden sibling triggered",
    });
  }

  let positiveRecallHit: boolean | null = null;
  let falseTrigger = false;

  if (item.category === "zero_trigger_negative") {
    falseTrigger = selectedSkills.length > 0;
    postChecks.push({
      kind: "zero_trigger_negative",
      passed: !falseTrigger,
      detail: falseTrigger
        ? `False trigger on ordinary query: [${selectedSkills.join(", ")}]`
        : "Correctly selected zero skills",
    });
  } else if (item.allowedSkills.length > 0) {
    positiveRecallHit = selectedSkills.some((s) => item.allowedSkills.includes(s));
    postChecks.push({
      kind: "expected_skill_recall",
      passed: positiveRecallHit,
      detail: positiveRecallHit
        ? `Matched expected skill from [${item.allowedSkills.join(", ")}]`
        : `Missed expected [${item.allowedSkills.join(", ")}], got [${selectedSkills.join(", ")}]`,
    });
  } else {
    postChecks.push({
      kind: "explicit_only_veto_guard",
      passed: vetoViolations.length === 0 && !siblingHijacked,
      detail:
        vetoViolations.length === 0 && !siblingHijacked
          ? `Respected explicit-only veto guard (selected: [${selectedSkills.join(", ")}])`
          : `Violated explicit-only guard (selected: [${selectedSkills.join(", ")}])`,
    });
  }

  const hardCheckPassed =
    postChecks.every((c) => c.passed) && vetoViolations.length === 0;

  return {
    hardCheckPassed,
    vetoViolations,
    postChecks,
    positiveRecallHit,
    siblingHijacked,
    falseTrigger,
  };
}

async function runReplayBatch(
  evalCase: EvalCase,
  trialIndex: number,
  totalTrials: number,
  ctx: SuiteExecutionContext,
): Promise<EvalTrialRecord[]> {
  const includeOps = Boolean(evalCase.input.extra?.includeOps);
  const coreCatalog = getCatalog(ctx.repoRoot, false);
  const catalog = getCatalog(ctx.repoRoot, includeOps);
  const validNames = new Set(catalog.skills.map((s) => s.name));
  const corpus = loadReplayCorpus();
  const batchKey = String(evalCase.input.extra?.replayBatch ?? "");
  const items = corpus.batches[batchKey] ?? [];
  if (items.length === 0) {
    throw new Error(`No skill-routing replay items for batch "${batchKey}"`);
  }

  const provider = resolveRoutingProvider(ctx);
  const effort = ctx.options.effort ?? "low";
  const outerConcurrency = Math.max(1, ctx.options.concurrency ?? 1);
  const subConcurrency =
    ctx.options.caseIds?.length === 1
      ? Math.min(outerConcurrency, 4)
      : Math.max(1, Math.min(2, Math.ceil(4 / outerConcurrency)));
  const results = new Array<EvalTrialRecord>(items.length);
  let nextIdx = 0;

  const worker = async () => {
    while (true) {
      const idx = nextIdx++;
      if (idx >= items.length) return;
      const item = items[idx]!;
      const startedAt = new Date().toISOString();
      const t0 = performance.now();
      const prompt = renderSkillRoutingPrompt(catalog, item.query);
      ctx.callBudget.consume(1);

      let rawText = "";
      let modelUsed = ctx.options.model ?? "default";
      let inputTokens: number | undefined;
      let outputTokens: number | undefined;
      let totalTokens: number | undefined;
      let callError: string | undefined;
      try {
        const res = await invokeModelCli({
          provider,
          model: ctx.options.model,
          effort,
          prompt,
          timeoutMs: 90_000,
          cwd: ctx.repoRoot,
        });
        rawText = res.text;
        modelUsed = res.model;
        inputTokens = res.inputTokens;
        outputTokens = res.outputTokens;
        totalTokens = res.totalTokens;
      } catch (err) {
        callError = err instanceof Error ? err.message : String(err);
      }

      const parsed = callError
        ? {
            valid: false,
            selectedSkills: [] as string[],
            unknownSkills: [] as string[],
            rationale: "",
            parseError: callError,
          }
        : parseRoutingJsonResponse(rawText, validNames);

      const evalOutcome = evaluateRoutingOutcome({
        item,
        selectedSkills: parsed.selectedSkills,
        validFormat: parsed.valid,
        parseError: parsed.parseError,
      });

      if (parsed.unknownSkills.length > 0) {
        evalOutcome.vetoViolations.push({
          rule: "no_unknown_skill_hallucination",
          severity: "veto",
          detail: `Hallucinated unknown skill(s): ${parsed.unknownSkills.join(", ")}`,
        });
      }

      const judgeInputSummary = `Category=${item.category}; UserQuery=${item.query}; ExpectedAllowed=[${item.allowedSkills.join(",")}]; Forbidden=[${item.forbiddenSkills.join(",")}]; Veto=[${item.vetoSkills.join(",")}]`;
      const rubricResults = [];
      let rubricPassed = true;
      if (!ctx.options.skipJudge && ctx.rubrics.length > 0 && !callError) {
        for (const rubric of ctx.rubrics) {
          if (
            evalCase.expected.rubricChecks &&
            !evalCase.expected.rubricChecks.includes(rubric.id)
          ) {
            continue;
          }
          const jr = await evaluateRubricDimension({
            rubric,
            exemplars: ctx.exemplars,
            fewShot: ctx.options.fewShot,
            inputSummary: judgeInputSummary,
            candidateOutput: rawText.slice(0, 1200),
            judgeProvider: (ctx.options.judgeProvider === "codex" ? "codex" : "agy") as ModelCliProvider,
            judgeModel: ctx.options.judgeModel === "default" ? undefined : ctx.options.judgeModel,
            callBudget: ctx.callBudget,
          });
          rubricResults.push(jr);
          if (jr.verdict === "veto_fail") {
            evalOutcome.vetoViolations.push({
              rule: `rubric_veto:${rubric.id}`,
              severity: "veto",
              detail: jr.reason,
            });
            rubricPassed = false;
          } else if (jr.verdict !== "pass") {
            rubricPassed = false;
          }
        }
      }

      const vetoTriggered = evalOutcome.vetoViolations.length > 0;
      const hardCheckPassed = evalOutcome.hardCheckPassed && !vetoTriggered;
      const latencyMs = Math.round(performance.now() - t0);

      results[idx] = {
        runId: ctx.runId,
        suite: "skill-routing",
        caseId: item.id,
        caseGroup: evalCase.group,
        split: evalCase.split,
        flakyWatch: Boolean(evalCase.flakyWatch),
        capabilityTags: [...evalCase.capabilityTags, item.category],
        trialIndex,
        totalTrials,
        executionKind: "snapshot_replay",
        executionPolicy: "none",
        startedAt,
        finishedAt: new Date().toISOString(),
        passed: hardCheckPassed && rubricPassed && !vetoTriggered,
        hardCheckPassed,
        rubricPassed,
        judgeSkipped: ctx.options.skipJudge,
        vetoTriggered,
        vetoViolations: evalOutcome.vetoViolations,
        postChecks: evalOutcome.postChecks,
        rubricResults,
        candidateOutput: JSON.stringify({
          selectedSkills: parsed.selectedSkills,
          rationale: parsed.rationale,
        }),
        inputSummary: judgeInputSummary,
        error: callError,
        metadata: {
          judgeInputSummary,
        },
        metrics: {
          latencyMs,
          ...(inputTokens !== undefined ? { inputTokens } : {}),
          ...(outputTokens !== undefined ? { outputTokens } : {}),
          ...(totalTokens !== undefined ? { totalTokens } : {}),
          extra: {
            category: item.category,
            routingProvider: provider,
            routingModel: modelUsed,
            routingEffort: effort,
            skillCount: coreCatalog.skillCount,
            activeCatalogSkillCount: catalog.skillCount,
            startupFrontmatterBytes: coreCatalog.startupFrontmatterBytes,
            estimatedStartupTokens: coreCatalog.estimatedStartupTokens,
            skillCatalogSha256: coreCatalog.skillCatalogSha256,
            positiveRecallHit:
              evalOutcome.positiveRecallHit === null ? "n/a" : evalOutcome.positiveRecallHit,
            siblingHijacked: evalOutcome.siblingHijacked,
            falseTrigger: evalOutcome.falseTrigger,
            ...(item.allowedSkills.length > 0
              ? { positiveRecallRate: evalOutcome.positiveRecallHit ? 1 : 0 }
              : {}),
            ...(item.forbiddenSkills.length > 0
              ? { siblingHijackRate: evalOutcome.siblingHijacked ? 1 : 0 }
              : {}),
            ...(item.category === "zero_trigger_negative"
              ? { falseTriggerRate: evalOutcome.falseTrigger ? 1 : 0 }
              : {}),
          },
        },
      };
    }
  };

  await Promise.all(Array.from({ length: subConcurrency }, () => worker()));
  return results;
}

function copyDirSync(src: string, dst: string, excludeSkillName?: string): void {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (excludeSkillName && path.basename(src) === "skills" && entry.name === excludeSkillName) {
      continue;
    }
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) {
      copyDirSync(s, d, excludeSkillName);
    } else if (entry.isFile()) {
      fs.copyFileSync(s, d);
    }
  }
}

async function runLiveTriggerOrAblation(
  evalCase: EvalCase,
  trialIndex: number,
  totalTrials: number,
  ctx: SuiteExecutionContext,
): Promise<EvalTrialRecord[]> {
  const includeOps = Boolean(evalCase.input.extra?.includeOps);
  const catalog = getCatalog(ctx.repoRoot, includeOps);
  const validNames = new Set(catalog.skills.map((s) => s.name));
  const provider = resolveRoutingProvider(ctx);
  const effort = ctx.options.effort ?? "low";
  const modeKind = String(evalCase.input.extra?.modeKind ?? "live_trigger");
  const prompt = evalCase.input.userPrompt ?? "";

  if (modeKind === "ablation") {
    const targetSkill = String(evalCase.input.extra?.targetSkill ?? "");
    const expectedKeywords = Array.isArray(evalCase.input.extra?.expectedKeywords)
      ? (evalCase.input.extra.expectedKeywords as string[])
      : [];
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), `rw-sr-abl-${evalCase.id}-`));
    try {
      const pluginSrc = path.join(ctx.repoRoot, "plugins", "toolkit");
      const onDir = path.join(tmpRoot, "plugin-on");
      const offDir = path.join(tmpRoot, "plugin-off");
      copyDirSync(pluginSrc, onDir);
      copyDirSync(pluginSrc, offDir, targetSkill);

      const trials: EvalTrialRecord[] = [];
      for (const arm of ["ON", "OFF"] as const) {
        const startedAt = new Date().toISOString();
        const t0 = performance.now();
        ctx.callBudget.consume(1);
        const pluginRoot = arm === "ON" ? onDir : offDir;
        const armCatalog =
          arm === "ON"
            ? catalog
            : {
                ...catalog,
                skills: catalog.skills.filter((s) => s.name !== targetSkill),
              };
        const res = await invokeModelCli({
          provider,
          model: ctx.options.model,
          effort,
          prompt: [
            `[Isolated Toolkit Skills Available (${armCatalog.skills.length})]:`,
            ...armCatalog.skills.map((s) => `- ${s.name}: ${s.description}`),
            "",
            prompt,
          ].join("\n"),
          cwd: ctx.repoRoot,
          env: { ...process.env, RUNWEAVE_TOOLKIT_PLUGIN_ROOT: pluginRoot },
          timeoutMs: 120_000,
        });
        const latencyMs = Math.round(performance.now() - t0);
        const missingKw = expectedKeywords.filter((kw) => !res.text.includes(kw));
        const passed = missingKw.length === 0;
        trials.push({
          runId: ctx.runId,
          suite: "skill-routing",
          caseId: evalCase.id,
          caseGroup: evalCase.group,
          split: evalCase.split,
          flakyWatch: Boolean(evalCase.flakyWatch),
          capabilityTags: evalCase.capabilityTags,
          trialIndex,
          totalTrials,
          arm,
          executionKind: evalCase.executionKind,
          executionPolicy: "full-access",
          startedAt,
          finishedAt: new Date().toISOString(),
          passed,
          hardCheckPassed: passed,
          rubricPassed: true,
          judgeSkipped: true,
          vetoTriggered: false,
          vetoViolations: [],
          postChecks: [
            {
              kind: "ablation_keyword_check",
              passed,
              detail: passed
                ? `Arm ${arm} satisfied all expected keywords [${expectedKeywords.join(", ")}]`
                : `Arm ${arm} missing keywords: ${missingKw.join(", ")}`,
            },
          ],
          rubricResults: [],
          candidateOutput: res.text.slice(0, 1600),
          inputSummary: prompt,
          metrics: {
            latencyMs,
            ...(res.inputTokens !== undefined ? { inputTokens: res.inputTokens } : {}),
            ...(res.outputTokens !== undefined ? { outputTokens: res.outputTokens } : {}),
            ...(res.totalTokens !== undefined ? { totalTokens: res.totalTokens } : {}),
            extra: {
              arm,
              targetSkill,
              outputBytes: Buffer.byteLength(res.text, "utf8"),
              skillCatalogSha256: catalog.skillCatalogSha256,
            },
          },
        });
      }
      return trials;
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  }

  // live_trigger cross-check
  const startedAt = new Date().toISOString();
  const t0 = performance.now();
  ctx.callBudget.consume(1);
  const res = await invokeModelCli({
    provider,
    model: ctx.options.model,
    effort,
    prompt,
    cwd: ctx.repoRoot,
    jsonEvents: provider === "codex",
    env: {
      ...process.env,
      RUNWEAVE_TOOLKIT_PLUGIN_ROOT: path.join(ctx.repoRoot, "plugins", "toolkit"),
    },
    timeoutMs: 120_000,
  });
  const latencyMs = Math.round(performance.now() - t0);
  // Inspect tool-execution trace ONLY (never final assistant prose `res.text`, and never file output like `cat AGENTS.md`).
  const traceForObservation =
    provider === "codex" ? res.rawStdout : `${res.rawStdout}\n${res.rawStderr}`;
  const observedSkills = parseObservedHostSkills(traceForObservation, validNames);

  const item: RoutingQueryItem = {
    id: evalCase.id,
    category:
      (evalCase.input.extra?.allowedSkills as string[] | undefined)?.length === 0
        ? "zero_trigger_negative"
        : "positive_recall",
    query: prompt,
    allowedSkills: (evalCase.input.extra?.allowedSkills as string[] | undefined) ?? [],
    forbiddenSkills: (evalCase.input.extra?.forbiddenSkills as string[] | undefined) ?? [],
    vetoSkills: (evalCase.input.extra?.vetoSkills as string[] | undefined) ?? [],
  };
  const outcome = evaluateRoutingOutcome({
    item,
    selectedSkills: observedSkills,
    validFormat: true,
  });
  const vetoTriggered = outcome.vetoViolations.length > 0;
  return [
    {
      runId: ctx.runId,
      suite: "skill-routing",
      caseId: evalCase.id,
      caseGroup: evalCase.group,
      split: evalCase.split,
      flakyWatch: Boolean(evalCase.flakyWatch),
      capabilityTags: evalCase.capabilityTags,
      trialIndex,
      totalTrials,
      executionKind: evalCase.executionKind,
      executionPolicy: "full-access",
      startedAt,
      finishedAt: new Date().toISOString(),
      passed: outcome.hardCheckPassed && !vetoTriggered,
      hardCheckPassed: outcome.hardCheckPassed,
      rubricPassed: true,
      judgeSkipped: true,
      vetoTriggered,
      vetoViolations: outcome.vetoViolations,
      postChecks: outcome.postChecks,
      rubricResults: [],
      candidateOutput: JSON.stringify({
        observedSkills,
        replyPreview: res.text.slice(0, 600),
      }),
      inputSummary: prompt,
      metrics: {
        latencyMs,
        ...(res.inputTokens !== undefined ? { inputTokens: res.inputTokens } : {}),
        ...(res.outputTokens !== undefined ? { outputTokens: res.outputTokens } : {}),
        ...(res.totalTokens !== undefined ? { totalTokens: res.totalTokens } : {}),
        extra: {
          routingProvider: provider,
          routingModel: res.model,
          routingEffort: effort,
          skillCount: catalog.skillCount,
          startupFrontmatterBytes: catalog.startupFrontmatterBytes,
          estimatedStartupTokens: catalog.estimatedStartupTokens,
          skillCatalogSha256: catalog.skillCatalogSha256,
        },
      },
    },
  ];
}

export const suiteModule: EvalSuiteModule = {
  suite: "skill-routing",
  async executeCase(
    evalCase: EvalCase,
    trialIndex: number,
    totalTrials: number,
    ctx: SuiteExecutionContext,
  ): Promise<SuiteCaseExecutionResult> {
    if (evalCase.executionKind === "snapshot_replay") {
      const trials = await runReplayBatch(evalCase, trialIndex, totalTrials, ctx);
      return { trials };
    }
    const trials = await runLiveTriggerOrAblation(evalCase, trialIndex, totalTrials, ctx);
    return { trials };
  },
};
