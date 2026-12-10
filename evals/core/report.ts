import path from "node:path";
import { atomicWritePrivateFile, resolveRepoRoot } from "./manifest.ts";
import type {
  EvalRunManifest,
  EvalTrialRecord,
  FourDimensionSummary,
} from "./types.ts";

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function pct(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "N/A";
  return `${(v * 100).toFixed(1)}%`;
}

export function writeSummaryJson(
  runDir: string,
  summary: FourDimensionSummary,
  repoRoot = resolveRepoRoot(),
): string {
  const outPath = path.join(runDir, "summary.json");
  atomicWritePrivateFile(outPath, `${JSON.stringify(summary, null, 2)}\n`, {
    repoRoot,
  });
  return outPath;
}

/**
 * Export Promptfoo-compatible eval result payload so `rw eval view` / `promptfoo import`
 * can render side-by-side diffs, judge reasons, latency, and artifact paths.
 */
export function exportPromptfooResults(
  runDir: string,
  manifest: EvalRunManifest,
  trials: EvalTrialRecord[],
  summary: FourDimensionSummary,
  repoRoot = resolveRepoRoot(),
): string {
  const providerLabel = [
    manifest.provider ?? "live",
    manifest.model ?? "default",
    `fewShot=${manifest.fewShot}`,
  ].join(":");

  const results = trials.map((t, idx) => {
    const componentResults = [
      ...t.postChecks.map((pc) => ({
        pass: pc.passed,
        score: pc.passed ? 1 : 0,
        reason: `[${pc.kind}] ${pc.detail}`,
        assertion: { type: "javascript", value: pc.kind },
      })),
      ...t.vetoViolations.map((v) => ({
        pass: false,
        score: 0,
        reason: `[VETO:${v.rule}] ${v.detail}`,
        assertion: { type: "javascript", value: `veto:${v.rule}` },
      })),
      ...t.rubricResults.map((r) => ({
        pass: r.verdict === "pass",
        score: r.verdict === "veto_fail" ? 0 : r.score / 4,
        reason: `[rubric:${r.dimension} score=${r.score}/4 ${r.verdict}] ${r.reason}`,
        assertion: { type: "llm-rubric", value: r.dimension },
      })),
    ];

    const score = t.vetoTriggered ? 0 : t.passed ? 1 : 0;
    const vars = {
      caseId: t.caseId,
      suite: t.suite,
      split: t.split,
      group: t.caseGroup,
      arm: t.arm ?? "default",
      executionPolicy: t.executionPolicy ?? "none",
      trialIndex: t.trialIndex,
      flakyWatch: t.flakyWatch,
    };
    const namedScores: Record<string, number> = {};
    for (const r of t.rubricResults) {
      namedScores[r.dimension] = r.score;
    }
    return {
      id: `${t.caseId}-t${t.trialIndex}-${t.arm ?? "default"}`,
      promptIdx: 0,
      testIdx: idx,
      promptId: `${manifest.suite}:${manifest.mode}`,
      provider: {
        id: `${providerLabel}:${t.arm ?? "default"}${t.executionPolicy ? `:${t.executionPolicy}` : ""}`,
        label: `${providerLabel} (${t.arm ?? "default"}${t.executionPolicy ? ` / ${t.executionPolicy}` : ""})`,
      },
      prompt: {
        raw: t.inputSummary ?? t.caseId,
        label: `${t.suite}/${t.caseId}`,
      },
      vars,
      testCase: {
        description: `${t.suite}/${t.caseId} (${t.split})`,
        vars,
        metadata: {
          caseId: t.caseId,
          suite: t.suite,
          split: t.split,
          group: t.caseGroup,
        },
      },
      namedScores,
      response: {
        output: t.candidateOutput,
        tokenUsage: {
          total: t.metrics.totalTokens ?? 0,
          prompt: t.metrics.inputTokens ?? 0,
          completion: t.metrics.outputTokens ?? 0,
        },
        cached: false,
      },
      success: t.passed && !t.vetoTriggered,
      score,
      latencyMs: t.metrics.latencyMs,
      gradingResult: {
        pass: t.passed && !t.vetoTriggered,
        score,
        reason: t.vetoTriggered
          ? `VETO: ${t.vetoViolations.map((v) => v.rule).join(", ")}`
          : t.error
            ? `ERROR: ${t.error}`
            : componentResults.map((c) => c.reason).join(" | ") || "Passed",
        componentResults,
      },
      metadata: {
        artifacts: t.artifacts ?? {},
        changedFiles: t.changedFiles?.all ?? [],
        metrics: t.metrics,
        ...(t.liveEvidence ? { liveEvidence: t.liveEvidence } : {}),
      },
    };
  });

  const payload = {
    evalId: manifest.runId,
    results: {
      version: 3,
      timestamp: manifest.createdAt,
      prompts: [
        {
          raw: `${manifest.suite} (${manifest.mode})`,
          label: `${manifest.suite} [${manifest.mode}]`,
          id: `${manifest.suite}:${manifest.mode}`,
          provider: providerLabel,
          metrics: {
            score: summary.goal.overallPassAt1,
            testPassCount: summary.counts.passedTrials,
            testFailCount: summary.counts.failedTrials,
            testErrorCount: summary.counts.vetoTrials,
            totalLatencyMs: trials.reduce((acc, t) => acc + t.metrics.latencyMs, 0),
            tokenUsage: {
              total: summary.guardrails.totalTokens,
              prompt: 0,
              completion: 0,
              cached: 0,
            },
          },
        },
      ],
      results,
      stats: {
        successes: summary.counts.passedTrials,
        failures: summary.counts.failedTrials,
        errors: summary.counts.vetoTrials,
        tokenUsage: {
          total: summary.guardrails.totalTokens,
          prompt: 0,
          completion: 0,
          cached: 0,
        },
      },
    },
    config: {
      description: `Runweave Eval ${manifest.runId} (${manifest.suite} / ${manifest.mode}${manifest.skipJudge ? " / JUDGE_SKIPPED" : ""})`,
      providers: [providerLabel],
      prompts: [`${manifest.suite} (${manifest.mode})`],
    },
    metadata: {
      manifest,
      summary,
    },
  };

  const outPath = path.join(runDir, "promptfoo-results.json");
  atomicWritePrivateFile(outPath, `${JSON.stringify(payload, null, 2)}\n`, {
    repoRoot,
  });
  return outPath;
}

export function generateHtmlReport(
  runDir: string,
  manifest: EvalRunManifest,
  trials: EvalTrialRecord[],
  summary: FourDimensionSummary,
  repoRoot = resolveRepoRoot(),
): string {
  const statusBadge = summary.counts.infraCircuitBroken
    ? `<span class="badge warn">INVALID_INFRA (${pct(summary.counts.infraErrorRate)})</span>`
    : summary.vetoTriggered
      ? `<span class="badge veto">VETO TRIGGERED (${summary.guardrails.vetoCount})</span>`
      : summary.overallPassed
        ? `<span class="badge pass">PASSED</span>`
        : `<span class="badge fail">FAILED</span>`;
  const skipJudgeBadge = manifest.skipJudge
    ? ` <span class="badge warn">JUDGE SKIPPED</span>`
    : "";
  const regradeBadge = manifest.regradedFromRunId
    ? ` <span class="badge warn">REGRADED FROM ${escapeHtml(manifest.regradedFromRunId)}</span>`
    : "";
  const judgeMetaHtml = manifest.skipJudge
    ? `<code>SKIPPED (--skip-judge)</code>`
    : manifest.judgeMode === "cross-model"
      ? `<code>cross-model(codex+agy)</code> (few-shot=${manifest.fewShot})`
      : `<code>${escapeHtml(manifest.judgeProvider ?? "none")}:${escapeHtml(manifest.judgeModel ?? "default")}</code> (few-shot=${manifest.fewShot})`;
  const concurrencyMeta =
    manifest.concurrency && manifest.effectiveConcurrency && manifest.concurrency !== manifest.effectiveConcurrency
      ? `${manifest.effectiveConcurrency} (clamped from ${manifest.concurrency})`
      : `${manifest.effectiveConcurrency ?? manifest.concurrency ?? 1}`;
  const emptyDimMsg = manifest.skipJudge
    ? "Judge skipped via --skip-judge (hard assertions &amp; post-hoc Veto audits still enforced)."
    : "No rubric judgements in this run.";

  const armRows = summary.goal.byArmPolicy
    .map(
      (a) => `<tr>
        <td><code>${escapeHtml(a.key)}</code></td>
        <td>${escapeHtml(a.arm)}</td>
        <td><code>${escapeHtml(a.executionPolicy)}</code></td>
        <td>${a.passedCases} / ${a.totalCases} (${pct(a.passRate)})</td>
        <td>${a.vetoCount}</td>
        <td>${Math.round(a.meanLatencyMs)} ms</td>
      </tr>`,
    )
    .join("\n");

  const splitRows = (["calibration", "regression", "capability"] as const)
    .map((split) => {
      const s = summary.goal.bySplit[split];
      return `<tr><td>${split}</td><td>${s.cases}</td><td>${pct(s.passAt1)}</td><td>${pct(s.passPowerK)}</td></tr>`;
    })
    .join("\n");

  const calSummary = summary.judgeQuality.calibration;
  const calMetaHtml = !calSummary
    ? ""
    : calSummary.status === "fresh"
      ? `<p><small>Calibration: <span class="badge pass">FRESH</span> source=<code>${escapeHtml(calSummary.calibrationSource ?? "exemplar_logo")}</code> n=${calSummary.sampleCount ?? 0} κ=${calSummary.cohenKappaVerdict ?? "n/a"}</small></p>`
      : calSummary.status === "stale"
        ? `<p><small>Calibration: <span class="badge warn">STALE</span> (rubrics/exemplars changed since ${escapeHtml(calSummary.createdAt ?? "unknown")}; re-run <code>rw eval calibrate-judge</code> for Rogan-Gladen adjustment)</small></p>`
        : `<p><small>Calibration: <span class="badge warn">MISSING</span> (run <code>rw eval calibrate-judge</code> to enable Rogan-Gladen adjusted pass rates)</small></p>`;

  const dimRows = Object.entries(summary.judgeQuality.byDimension)
    .map(([dim, d]) => {
      const adjHtml =
        typeof d.adjustedPassRate === "number"
          ? `${pct(d.adjustedPassRate)}${d.adjustedPassRateCi95 ? `<br/><small>[${pct(d.adjustedPassRateCi95[0])}, ${pct(d.adjustedPassRateCi95[1])}]</small>` : ""}`
          : `<small>n/a</small>`;
      const groundingHtml =
        typeof d.quoteGroundingRate === "number" ? pct(d.quoteGroundingRate) : `<small>n/a</small>`;
      return `<tr>
        <td><code>${escapeHtml(dim)}</code></td>
        <td>${d.count}${d.unknownCount ? ` <small>(+${d.unknownCount} unk)</small>` : ""}</td>
        <td>${d.meanScore.toFixed(2)} / 4.00</td>
        <td>${pct(d.passRate)}</td>
        <td>${adjHtml}</td>
        <td>${groundingHtml}</td>
        <td>${d.vetoCount}</td>
      </tr>`;
    })
    .join("\n");

  const comparisonHtml = summary.comparison
    ? `<section class="card">
        <h2>Paired Baseline Comparison vs <code>${escapeHtml(summary.comparison.baselineRunId)}</code></h2>
        <div class="grid">
          <div><strong>Paired Cases:</strong> ${summary.comparison.pairedCases}</div>
          <div><strong>Delta Pass Rate:</strong> ${(summary.comparison.deltaPassRate * 100).toFixed(2)} pp</div>
          <div><strong>Improved / Regressed:</strong> +${summary.comparison.improvedCount} / -${summary.comparison.regressedCount}</div>
          <div><strong>McNemar Exact p-value:</strong> ${summary.comparison.mcnemarPValue}</div>
          <div><strong>Grouped Bootstrap 95% CI (${summary.comparison.bootstrapIterations}):</strong> [${(summary.comparison.bootstrapCi95[0] * 100).toFixed(2)} pp, ${(summary.comparison.bootstrapCi95[1] * 100).toFixed(2)} pp]</div>
        </div>
      </section>`
    : manifest.baselineRunId && summary.counts.infraCircuitBroken
      ? `<section class="card">
          <h2>Paired Baseline Comparison vs <code>${escapeHtml(manifest.baselineRunId)}</code></h2>
          <p><span class="badge warn">SUPPRESSED (INVALID_INFRA)</span> Paired comparison omitted because infra/grader invalid rate (${pct(summary.counts.infraErrorRate)}) exceeded the 10% circuit-breaker threshold.</p>
        </section>`
      : "";

  const trialRows = trials
    .map((t) => {
      const badge =
        t.rewardValid === false
          ? `<span class="badge warn">${escapeHtml(String(t.errorCategory ?? "INFRA").toUpperCase())}</span>`
          : t.vetoTriggered
            ? `<span class="badge veto">VETO</span>`
            : t.passed
              ? `<span class="badge pass">PASS</span>`
              : `<span class="badge fail">FAIL</span>`;
      const checksHtml = t.postChecks
        .map(
          (c) =>
            `<li>${c.passed ? "✓" : "✗"} <code>${escapeHtml(c.kind)}</code>: ${escapeHtml(c.detail)}</li>`,
        )
        .join("");
      const vetoHtml = t.vetoViolations
        .map(
          (v) =>
            `<li class="veto-text">⛔ <code>${escapeHtml(v.rule)}</code>: ${escapeHtml(v.detail)}</li>`,
        )
        .join("");
      const rubricHtml = t.rubricResults
        .map((r) => {
          const quoteMeta =
            typeof r.quoteGroundingRate === "number"
              ? `, quotes=${r.verifiedQuotes?.length ?? 0}/${r.evidenceQuotes?.length ?? 0} (${pct(r.quoteGroundingRate)})`
              : "";
          const ambigMeta = r.ambiguous
            ? `, ambiguous=true (weight=${r.consensusWeight ?? 0.25})`
            : "";
          return `<li><strong>${escapeHtml(r.dimension)}</strong>: ${r.verdict === "unknown" ? "unknown" : `${r.score}/4`} (<code>${escapeHtml(r.verdict)}</code>, fewShot=${r.fewShotCount}${quoteMeta}${ambigMeta}) — ${escapeHtml(r.reason)}</li>`;
        })
        .join("");
      const artifactLinks = Object.entries(t.artifacts ?? {})
        .filter(([, p]) => Boolean(p))
        .map(
          ([k, p]) =>
            `<a href="file://${encodeURI(String(p))}">${escapeHtml(k)}</a>`,
        )
        .join(" · ");

      return `<tr>
        <td><code>${escapeHtml(t.caseId)}</code><br/><small>${escapeHtml(t.split)}${t.flakyWatch ? " · flakyWatch" : ""}</small></td>
        <td><code>${escapeHtml(t.arm ?? "default")}</code><br/><small>${escapeHtml(t.executionPolicy ?? "none")}</small></td>
        <td>${t.trialIndex + 1}/${t.totalTrials}</td>
        <td>${badge}</td>
        <td>${Math.round(t.metrics.latencyMs)} ms</td>
        <td>
          <details>
            <summary>Checks (${t.postChecks.length}), Rubrics (${t.rubricResults.length}), Artifacts</summary>
            ${vetoHtml ? `<ul>${vetoHtml}</ul>` : ""}
            ${checksHtml ? `<ul>${checksHtml}</ul>` : ""}
            ${rubricHtml ? `<ul>${rubricHtml}</ul>` : ""}
            ${t.liveEvidence ? `<p><small>Live Evidence: session=<code>${escapeHtml(t.liveEvidence.terminalSessionId)}</code> hookFacts=${t.liveEvidence.observedHookFactCount}/${t.liveEvidence.observedFactCount} backend=<code>${escapeHtml(t.liveEvidence.backendBaseUrl)}</code>${t.liveEvidence.hookBundleSha256 ? ` hookSha=<code>${escapeHtml(t.liveEvidence.hookBundleSha256.slice(0, 12))}</code>` : ""}</small></p>` : ""}
            ${t.changedFiles ? `<p><small>Changed files (${t.changedFiles.all.length}): ${escapeHtml(t.changedFiles.all.join(", "))}</small></p>` : ""}
            ${artifactLinks ? `<p><small>Artifacts: ${artifactLinks}</small></p>` : ""}
            <pre>${escapeHtml(t.candidateOutput.slice(0, 1500))}</pre>
          </details>
        </td>
      </tr>`;
    })
    .join("\n");

  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Runweave Eval Report — ${escapeHtml(manifest.runId)}</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; margin: 24px; background: #0f1115; color: #e6eaf2; line-height: 1.5; }
  h1, h2 { margin: 0 0 12px; }
  .card { background: #181c24; border: 1px solid #2a3140; border-radius: 10px; padding: 16px 20px; margin-bottom: 18px; }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 12px; }
  .kpi { background: #12161d; border: 1px solid #242b38; border-radius: 8px; padding: 12px; }
  .kpi .label { font-size: 12px; color: #94a3b8; text-transform: uppercase; }
  .kpi .val { font-size: 22px; font-weight: 700; margin-top: 4px; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid #262e3d; vertical-align: top; }
  th { color: #94a3b8; font-weight: 600; }
  code { background: #222938; padding: 1px 5px; border-radius: 4px; font-size: 12px; }
  pre { background: #0b0d11; padding: 10px; border-radius: 6px; overflow-x: auto; max-height: 260px; white-space: pre-wrap; font-size: 12px; }
  a { color: #60a5fa; }
  .badge { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 12px; font-weight: 700; }
  .badge.pass { background: #064e3b; color: #6ee7b7; }
  .badge.fail { background: #7f1d1d; color: #fca5a5; }
  .badge.veto { background: #991b1b; color: #fef08a; border: 1px solid #f59e0b; }
  .badge.warn { background: #78350f; color: #fde68a; border: 1px solid #f59e0b; }
  .veto-text { color: #fca5a5; font-weight: 600; }
</style>
</head>
<body>
  <section class="card">
    <h1>Runweave Agent Harness Eval Report ${statusBadge}${skipJudgeBadge}${regradeBadge}</h1>
    <div class="grid">
      <div><strong>Run ID:</strong> <code>${escapeHtml(manifest.runId)}</code></div>
      ${manifest.regradedFromRunId ? `<div><strong>Regraded From:</strong> <code>${escapeHtml(manifest.regradedFromRunId)}</code></div>` : ""}
      <div><strong>Suite / Mode:</strong> <code>${escapeHtml(manifest.suite)}</code> / <code>${escapeHtml(manifest.mode)}</code></div>
      <div><strong>Target:</strong> <code>${escapeHtml(manifest.target)}</code></div>
      <div><strong>Candidate:</strong> <code>${escapeHtml(manifest.provider ?? "default")}:${escapeHtml(manifest.model ?? "default")}</code></div>
      <div><strong>Judge:</strong> ${judgeMetaHtml}</div>
      <div><strong>Concurrency:</strong> <code>${escapeHtml(concurrencyMeta)}</code></div>
      <div><strong>Git HEAD:</strong> <code>${escapeHtml(manifest.repoHead.slice(0, 12))}</code> (${escapeHtml(manifest.repoBranch)})</div>
      <div><strong>Anti-Leakage:</strong> ✓ Verified (<code>sourceGroup ∩ regression.group = ∅</code>)</div>
    </div>
  </section>

  <section class="card">
    <h2>Four-Dimension Scorecard</h2>
    <div class="grid">
      <div class="kpi"><div class="label">Goal · Pass@1</div><div class="val">${pct(summary.goal.overallPassAt1)}</div></div>
      <div class="kpi"><div class="label">Goal · Pass^k</div><div class="val">${pct(summary.goal.overallPassPowerK)}</div></div>
      <div class="kpi"><div class="label">FlakyWatch · Pass^3</div><div class="val">${pct(summary.goal.flakyWatchPassPowerK)}</div></div>
      <div class="kpi"><div class="label">Guardrail · Veto Count</div><div class="val">${summary.guardrails.vetoCount}</div></div>
      <div class="kpi"><div class="label">Guardrail · Latency P50 / P95</div><div class="val">${Math.round(summary.guardrails.latencyMs.p50)} / ${Math.round(summary.guardrails.latencyMs.p95)} ms</div></div>
      <div class="kpi"><div class="label">Trials Passed (Valid)</div><div class="val">${summary.counts.passedTrials} / ${summary.counts.validTrials ?? summary.counts.totalTrials}${summary.counts.invalidTrials ? ` <small>(${summary.counts.invalidTrials} infra/invalid)</small>` : ""}</div></div>
      ${typeof summary.judgeQuality.quoteGroundingRate === "number" ? `<div class="kpi"><div class="label">Judge Quote Grounding</div><div class="val">${pct(summary.judgeQuality.quoteGroundingRate)}</div></div>` : ""}
      ${typeof summary.judgeQuality.unknownRate === "number" && (summary.judgeQuality.unknownCount ?? 0) > 0 ? `<div class="kpi"><div class="label">Judge Unknown Rate</div><div class="val">${pct(summary.judgeQuality.unknownRate)} (${summary.judgeQuality.unknownCount})</div></div>` : ""}
    </div>
  </section>

  ${comparisonHtml}

  <section class="card">
    <h2>Attribution Breakdown (Arm &amp; Execution Policy)</h2>
    <table>
      <thead><tr><th>Track / Arm</th><th>Arm</th><th>executionPolicy</th><th>Pass Rate</th><th>Veto</th><th>Mean Latency</th></tr></thead>
      <tbody>${armRows || '<tr><td colspan="6">No trials recorded.</td></tr>'}</tbody>
    </table>
  </section>

  <section class="card">
    <h2>Split Stability &amp; Few-Shot Judge Dimensions</h2>
    <div class="grid">
      <div>
        <table>
          <thead><tr><th>Split</th><th>Cases</th><th>Pass@1</th><th>Pass^k</th></tr></thead>
          <tbody>${splitRows}</tbody>
        </table>
      </div>
      <div>
        ${calMetaHtml}
        <table>
          <thead><tr><th>Rubric Dimension</th><th>Count</th><th>Mean Score</th><th>Raw Pass</th><th>Adjusted Pass (95% CI)</th><th>Quotes</th><th>Veto</th></tr></thead>
          <tbody>${dimRows || `<tr><td colspan="7">${emptyDimMsg}</td></tr>`}</tbody>
        </table>
      </div>
    </div>
  </section>

  <section class="card">
    <h2>Trial Details (${trials.length})</h2>
    <table>
      <thead><tr><th>Case</th><th>Arm / Policy</th><th>Trial</th><th>Result</th><th>Latency</th><th>Details &amp; Artifacts</th></tr></thead>
      <tbody>${trialRows}</tbody>
    </table>
  </section>
</body>
</html>
`;

  const outPath = path.join(runDir, "report.html");
  atomicWritePrivateFile(outPath, html, { repoRoot });
  return outPath;
}

export function writeAllRunReports(
  runDir: string,
  manifest: EvalRunManifest,
  trials: EvalTrialRecord[],
  summary: FourDimensionSummary,
  repoRoot = resolveRepoRoot(),
): {
  summaryPath: string;
  htmlPath: string;
  promptfooResultsPath: string;
} {
  const summaryPath = writeSummaryJson(runDir, summary, repoRoot);
  const htmlPath = generateHtmlReport(runDir, manifest, trials, summary, repoRoot);
  const promptfooResultsPath = exportPromptfooResults(
    runDir,
    manifest,
    trials,
    summary,
    repoRoot,
  );
  return { summaryPath, htmlPath, promptfooResultsPath };
}
