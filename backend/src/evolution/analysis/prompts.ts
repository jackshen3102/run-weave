import type {
  ContextPackManifest,
  EvolutionAnalysisReport,
  EvolutionAnalystRole,
  EvolutionBudget,
} from "@runweave/shared/evolution";

export function buildAnalystPrompt(params: {
  role: Extract<EvolutionAnalystRole, "analyst_a" | "analyst_b">;
  manifest: ContextPackManifest;
  budget: EvolutionBudget;
}): string {
  const roleDescription =
    params.role === "analyst_a"
      ? [
          "Role: Independent Failure & Friction Attribution Analyst (analyst_a).",
          "Stance: Focus on recurring failures, rework loops, tool/environment blockers, and concrete friction root causes supported by frozen evidence; do not extrapolate beyond cited facts.",
        ]
      : [
          "Role: Independent Coverage Gap & Counterexample Auditor (analyst_b).",
          "Stance: Focus on sampling bias, unverified claims, missing coverage boundaries, and counterexamples that qualify or challenge surface patterns; treat silence as unknown, never as success.",
        ];
  return [
    `<evolution-analysis role="${params.role}" phase="independent">`,
    ...roleDescription,
    "Analyze only the frozen evidence available through runweave-evolution MCP.",
    "Call context.describe once, then call activity.summarize_facts once. The latter deterministically scans every frozen Activity fact and is the full-range coverage contract.",
    "Confirm activity.summarize_facts.coverage.fullyCovered before finalizing conclusions. If false, report the coverage gap instead of pretending the range is complete.",
    "Use activity.search_facts only with representative evidenceIds from the summary, then inspect still-available content or linked history for concrete examples. Do not page through the raw range.",
    "Do not infer missing history. Use exact Evidence IDs in every fact and claim.",
    "Keep observations separate from assessments and recommendations.",
    "The other analyst report is intentionally unavailable in this phase.",
    `runId: ${params.manifest.runId}`,
    `contextPackId: ${params.manifest.contextPackId}`,
    `evidenceCount: ${params.manifest.evidence.length}`,
    `maxToolCalls: ${params.budget.maxToolCalls}`,
    "</evolution-analysis>",
  ].join("\n");
}

export function buildCrossQuestionPrompt(params: {
  manifest: ContextPackManifest;
  reports: EvolutionAnalysisReport[];
}): string {
  const reportPayload = params.reports.map((report) => ({
    reportId: report.reportId,
    role: report.role,
    summary: report.summary,
    observedFacts: report.observedFacts,
    assessments: report.assessments,
    claims: report.claims,
  }));
  return [
    '<evolution-analysis role="cross_examiner" phase="cross_questioning">',
    "Role: Independent Adversarial Cross-Examiner.",
    "Stance: Skeptically test every claim from both analysts against frozen evidence; your job is to expose unsupported agreement, conflicting evidence, and scope boundaries rather than rubber-stamp consensus.",
    "Review both frozen first-round reports. Do not rewrite them.",
    "For each topicKey, identify support, counterexamples, scope boundaries, and missing evidence.",
    "A matching conclusion is not corroboration unless both reports cite valid frozen evidence.",
    `runId: ${params.manifest.runId}`,
    JSON.stringify(reportPayload),
    "</evolution-analysis>",
  ].join("\n");
}
