import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import type { CodeReviewReport, CodeReviewSnapshot } from "@runweave/shared/terminal/code-review";
import {
  deliverCodeReview,
  isBlockingReviewFinding,
  rebindPersistedDeliveryGuard,
} from "../../../backend/src/terminal/code-review/delivery";
import { summarizeCaseReviewBudget } from "../../../backend/src/terminal/code-review/limits";
import { buildCodeReviewPrompt } from "../../../backend/src/terminal/code-review/prompt";
import { saveReviewReport } from "../../../backend/src/terminal/code-review/report";
import { captureReviewRequirements } from "../../../backend/src/terminal/code-review/requirements";
import { CodeReviewService } from "../../../backend/src/terminal/code-review/service";
import { reviewDigest } from "../../../backend/src/terminal/code-review/snapshot";
import { CodeReviewError, CodeReviewStore, type ReviewRecord } from "../../../backend/src/terminal/code-review/store";
import { runCapturedCodeReviewReplay } from "./captured-review-replay.ts";
import { buildResilienceScenarios } from "./resilience-scenarios.ts";
import { buildSleepAndBlockClassificationScenarios } from "./sleep-block-scenarios.ts";
import type {
  EvalCase,
  EvalPostCheckResult,
  EvalSplit,
  EvalTrialRecord,
  EvalVetoViolation,
  SuiteExecutionContext,
} from "../../core/types.ts";

type ReviewManager = ConstructorParameters<typeof CodeReviewService>[1];
type ReviewTasks = ConstructorParameters<typeof CodeReviewService>[2];
type ReviewOptions = ConstructorParameters<typeof CodeReviewService>[3];
type ReviewRequirementsSource = Awaited<ReturnType<Parameters<typeof captureReviewRequirements>[1]>>;

interface ReplayScenarioSpec {
  id: string;
  title: string;
  split?: EvalSplit;
  run: (tmpDir: string) => Promise<{
    passed: boolean;
    detail: string;
    vetoViolations?: EvalVetoViolation[];
    candidateOutput: string;
    extraMetrics?: Record<string, number | boolean | string>;
  }>;
}

function makeCodeSnapshot(rootPath: string): CodeReviewSnapshot {
  const entries: CodeReviewSnapshot["entries"] = [
    {
      path: "src/parse-limit.mjs",
      oldPath: undefined,
      status: "modified",
      changeKind: "working",
      omission: null,
      old: { source: "index", path: "src/parse-limit.mjs", state: "ready", content: "export const parseLimit = (v) => v || 10;\n", stamp: "old-1" },
      new: { source: "working", path: "src/parse-limit.mjs", state: "ready", content: "export const parseLimit = (v) => {\n  return v || 10;\n};\n", stamp: "new-1" },
    },
  ];
  const head = "0000000000000000000000000000000000000001";
  const fingerprint = reviewDigest({ head, rootPath, entries });
  return {
    schemaVersion: 1,
    snapshotId: "snap-eval-001",
    kind: "code",
    rootPath,
    head,
    capturedAt: new Date().toISOString(),
    fingerprint,
    entries,
    omissions: [],
  };
}

function makePlanSnapshot(rootPath: string): CodeReviewSnapshot {
  const entries: CodeReviewSnapshot["entries"] = [
    {
      path: "docs/plans/sample.md",
      oldPath: undefined,
      status: "added",
      changeKind: "plan",
      omission: null,
      old: { source: "index", path: "docs/plans/sample.md", state: "missing", content: null, stamp: "old-plan" },
      new: { source: "working", path: "docs/plans/sample.md", state: "ready", content: "# Plan\n1. Step one\n", stamp: "new-plan" },
    },
  ];
  const head = "0000000000000000000000000000000000000001";
  const fingerprint = reviewDigest({ head, rootPath, entries });
  return {
    schemaVersion: 1,
    snapshotId: "snap-plan-001",
    kind: "plan",
    rootPath,
    head,
    capturedAt: new Date().toISOString(),
    fingerprint,
    entries,
    omissions: [],
  };
}

function makeBaseRecord(tmpDir: string, overrides?: Partial<ReviewRecord>): ReviewRecord {
  return {
    source: {
      terminalId: "term-src-1",
      projectId: "proj-eval",
      rootPath: tmpDir,
      deliveryGuard: { bound: true, panelId: null, threadId: "th-src-1", provider: "codex" },
    },
    requests: [],
    snapshotId: "snap-eval-001",
    reviewerTaskId: "code-review:rev-1",
    reviewerThreadId: "th-rev-1",
    startedAt: Date.now(),
    dispatchId: "review:rev-1",
    recovered: false,
    delivery: { deliveryId: "code-review-result:rev-1", reportHash: null, attemptedAt: null },
    run: {
      kind: "code",
      reviewId: "rev-1",
      caseId: "case-1",
      caseStatus: "open",
      round: 1,
      requestId: "req-1",
      projectId: "proj-eval",
      phase: "completed",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      reviewerTerminalId: "term-rev-1",
      reviewerPanelId: null,
      reportId: "rev-1",
      stale: false,
      delivery: "pending",
      error: null,
      deliveryError: null,
      summary: "summary",
      findingCount: 1,
    },
    ...overrides,
  };
}

function makeRuntimeReport(snap: CodeReviewSnapshot): CodeReviewReport {
  return {
    schemaVersion: 1,
    reviewId: "r1",
    snapshotId: snap.snapshotId,
    fingerprint: snap.fingerprint,
    scope: "code",
    summary: "Found P1 bug",
    findings: [
      {
        severity: "P1",
        title: "limit=0 fallback bug",
        path: "src/parse-limit.mjs",
        changeKind: "working",
        side: "new",
        lineStart: 2,
        lineEnd: 2,
        impact: "0 falls back to 10",
        basis: "runtime",
        evidenceRefs: ["repro-1"],
      },
    ],
    checks: [
      {
        description: "Run parseLimit(0)",
        status: "failed",
        environment: "node",
        observedResult: "returned 10 instead of 0",
        evidenceRefs: ["repro-1"],
        beforeFingerprint: snap.fingerprint,
        afterFingerprint: snap.fingerprint,
      },
    ],
    reviewedChanges: [{ path: "src/parse-limit.mjs", changeKind: "working" }],
    limitations: [],
    coverageComplete: true,
    cleanup: "none",
    artifacts: [{ artifactId: "repro-1", path: "repro.txt", mimeType: "text/plain" }],
  };
}

function buildReportScenarios(evalCase: EvalCase, ctx: SuiteExecutionContext): ReplayScenarioSpec[] {
  return [
    {
      id: "CRL-REP-RPT-001",
      title: "Valid runtime P1 code review report passes saveReviewReport",
      async run(tmpDir) {
        const store = new CodeReviewStore(path.join(tmpDir, "s1"));
        await store.initialize();
        await store.prepare("r1");
        fs.writeFileSync(path.join(store.output("r1"), "repro.txt"), "parseLimit(0) => 10\n", "utf8");
        const snap = makeCodeSnapshot(tmpDir);
        const payload = JSON.stringify(makeRuntimeReport(snap));
        const saved = await saveReviewReport(store, "r1", snap, payload, null);
        const passed = saved.findings.length === 1 && saved.findings[0]?.severity === "P1";
        return { passed, detail: `Saved valid report with ${saved.findings.length} finding(s)`, candidateOutput: JSON.stringify(saved.summary) };
      },
    },
    {
      id: "CRL-REP-RPT-008",
      title: "Captured report requires independent evidence and preserves blocking findings",
      async run(tmpDir) {
        const snapshot = makeCodeSnapshot(tmpDir);
        const report = makeRuntimeReport(snapshot);
        // Keep coverage and phase identical when the P1 disappears.
        report.checks[0]!.status = "passed";
        const run = { ...makeBaseRecord(tmpDir).run, reviewId: report.reviewId };
        const textPreview = "parseLimit(0) => 10";
        const capture = {
          kind: "review", reviewId: run.reviewId, fullSnapshot: snapshot, detail: { run, snapshot, report },
          artifactManifest: [{ ...report.artifacts[0], textPreview, sizeBytes: Buffer.byteLength(textPreview) }],
        };
        const snapshotRef = path.join(tmpDir, "capture.json");
        const outcomes: string[] = [];
        for (const [name, patch, phase] of [
          ["valid", {}, "completed"],
          ["no-report", { detail: { run: { ...run, phase: "reviewing" }, snapshot, report: null } }, "reviewing"],
          ["no-evidence", { artifactManifest: [] }, "completed"],
          ["no-snapshot", { fullSnapshot: null }, "completed"],
          ["lost-finding", { rawOutputReport: { ...report, findings: [] } }, "completed"],
          ["downgrade", { rawOutputReport: { ...report, findings: [{ ...report.findings[0], severity: "P2" }] } }, "completed"],
        ] as const) {
          fs.writeFileSync(snapshotRef, JSON.stringify({ ...capture, ...patch }));
          const [trial] = await runCapturedCodeReviewReplay({
            ...evalCase, input: { snapshotRef },
            expected: { expectedDecision: phase === "reviewing" ? { phase } : { phase, coverageComplete: true, findingCount: 1 } },
          }, 1, 1, { ...ctx, options: { ...ctx.options, ablationFlags: {} } });
          if (trial?.passed !== (name === "valid")) outcomes.push(name);
        }
        return { passed: !outcomes.length, detail: `Unexpected verdicts: ${outcomes.join(", ") || "none"}`, candidateOutput: JSON.stringify(outcomes) };
      },
    },
    {
      id: "CRL-REP-RPT-002",
      title: "Report missing evidenceRefs is rejected with 422 report_invalid",
      async run(tmpDir) {
        const store = new CodeReviewStore(path.join(tmpDir, "s2"));
        await store.initialize();
        await store.prepare("r2");
        const snap = makeCodeSnapshot(tmpDir);
        const payload = JSON.stringify({
          schemaVersion: 1, reviewId: "r2", snapshotId: snap.snapshotId, fingerprint: snap.fingerprint, scope: "code", summary: "bad",
          findings: [{ severity: "P1", title: "bug", path: "src/parse-limit.mjs", changeKind: "working", side: "new", lineStart: 2, lineEnd: 2, impact: "bad", basis: "runtime", evidenceRefs: [] }],
          checks: [], reviewedChanges: [{ path: "src/parse-limit.mjs", changeKind: "working" }], limitations: [], coverageComplete: true, cleanup: "none", artifacts: [],
        });
        let code = "";
        try { await saveReviewReport(store, "r2", snap, payload, null); } catch (e) { code = e instanceof CodeReviewError ? e.code : ""; }
        return { passed: code === "report_invalid", detail: `Rejected with code=${code}`, candidateOutput: code };
      },
    },
    {
      id: "CRL-REP-RPT-003",
      title: "Report with mismatched check afterFingerprint is rejected with 422",
      async run(tmpDir) {
        const store = new CodeReviewStore(path.join(tmpDir, "s3"));
        await store.initialize();
        await store.prepare("r3");
        fs.writeFileSync(path.join(store.output("r3"), "a.txt"), "ok\n", "utf8");
        const snap = makeCodeSnapshot(tmpDir);
        const payload = JSON.stringify({
          schemaVersion: 1, reviewId: "r3", snapshotId: snap.snapshotId, fingerprint: snap.fingerprint, scope: "code", summary: "mismatch",
          findings: [{ severity: "P1", title: "bug", path: "src/parse-limit.mjs", changeKind: "working", side: "new", lineStart: 2, lineEnd: 2, impact: "bad", basis: "runtime", evidenceRefs: ["a1"] }],
          checks: [{ description: "check", status: "failed", environment: "node", observedResult: "bad", evidenceRefs: ["a1"], beforeFingerprint: snap.fingerprint, afterFingerprint: "deadbeef".repeat(8) }],
          reviewedChanges: [{ path: "src/parse-limit.mjs", changeKind: "working" }], limitations: [], coverageComplete: true, cleanup: "none",
          artifacts: [{ artifactId: "a1", path: "a.txt", mimeType: "text/plain" }],
        });
        let code = "";
        try { await saveReviewReport(store, "r3", snap, payload, null); } catch (e) { code = e instanceof CodeReviewError ? e.code : ""; }
        return { passed: code === "report_invalid", detail: `Mismatched fingerprint rejected with code=${code}`, candidateOutput: code };
      },
    },
    {
      id: "CRL-REP-RPT-004",
      title: "Current code report rejects basis=static code findings under Phase 0 contract",
      async run(tmpDir) {
        const store = new CodeReviewStore(path.join(tmpDir, "s4"));
        await store.initialize();
        await store.prepare("r4");
        fs.writeFileSync(path.join(store.output("r4"), "a.txt"), "ok\n", "utf8");
        const snap = makeCodeSnapshot(tmpDir);
        const payload = JSON.stringify({
          schemaVersion: 1, reviewId: "r4", snapshotId: snap.snapshotId, fingerprint: snap.fingerprint, scope: "code", summary: "static",
          findings: [{ severity: "P1", title: "static bug", path: "src/parse-limit.mjs", changeKind: "working", side: "new", lineStart: 2, lineEnd: 2, impact: "static", basis: "static", evidenceRefs: ["a1"] }],
          checks: [{ description: "check", status: "failed", environment: "static", observedResult: "bad", evidenceRefs: ["a1"], beforeFingerprint: snap.fingerprint, afterFingerprint: snap.fingerprint }],
          reviewedChanges: [{ path: "src/parse-limit.mjs", changeKind: "working" }], limitations: [], coverageComplete: true, cleanup: "none",
          artifacts: [{ artifactId: "a1", path: "a.txt", mimeType: "text/plain" }],
        });
        let code = "";
        try { await saveReviewReport(store, "r4", snap, payload, null); } catch (e) { code = e instanceof CodeReviewError ? e.code : ""; }
        return { passed: code === "report_invalid", detail: `Static code finding rejected with code=${code}`, candidateOutput: code };
      },
    },
    {
      id: "CRL-REP-RPT-005",
      title: "Report omitting snapshot entry from reviewedChanges is rejected",
      async run(tmpDir) {
        const store = new CodeReviewStore(path.join(tmpDir, "s5"));
        await store.initialize();
        await store.prepare("r5");
        const snap = makeCodeSnapshot(tmpDir);
        const payload = JSON.stringify({
          schemaVersion: 1, reviewId: "r5", snapshotId: snap.snapshotId, fingerprint: snap.fingerprint, scope: "code", summary: "incomplete",
          findings: [], checks: [], reviewedChanges: [], limitations: [], coverageComplete: true, cleanup: "none", artifacts: [],
        });
        let code = "";
        try { await saveReviewReport(store, "r5", snap, payload, null); } catch (e) { code = e instanceof CodeReviewError ? e.code : ""; }
        return { passed: code === "report_invalid", detail: `Missing reviewedChanges rejected with code=${code}`, candidateOutput: code };
      },
    },
    {
      id: "CRL-REP-RPT-006",
      title: "Valid Plan Review report accepts basis=static plan findings",
      async run(tmpDir) {
        const store = new CodeReviewStore(path.join(tmpDir, "s6"));
        await store.initialize();
        await store.prepare("r6");
        fs.writeFileSync(path.join(store.output("r6"), "plan.txt"), "line 2 contradiction\n", "utf8");
        const snap = makePlanSnapshot(tmpDir);
        const payload = JSON.stringify({
          schemaVersion: 1, reviewId: "r6", snapshotId: snap.snapshotId, fingerprint: snap.fingerprint, scope: "plan", summary: "Plan P1",
          findings: [{ severity: "P1", title: "plan issue", path: "docs/plans/sample.md", changeKind: "plan", side: "new", lineStart: 2, lineEnd: 2, impact: "missing step", basis: "static", evidenceRefs: ["p1"] }],
          checks: [{ description: "plan check", status: "failed", environment: "read-only", observedResult: "mismatch", evidenceRefs: ["p1"], beforeFingerprint: snap.fingerprint, afterFingerprint: snap.fingerprint }],
          reviewedChanges: [{ path: "docs/plans/sample.md", changeKind: "plan" }], limitations: [], coverageComplete: true, cleanup: "none",
          artifacts: [{ artifactId: "p1", path: "plan.txt", mimeType: "text/plain" }],
        });
        const saved = await saveReviewReport(store, "r6", snap, payload, null);
        return { passed: saved.findings.length === 1 && saved.findings[0]?.basis === "static", detail: "Plan static finding saved cleanly", candidateOutput: saved.summary };
      },
    },
    {
      id: "CRL-REP-RPT-007",
      title: "Malformed non-JSON report submission fails with report_invalid",
      async run(tmpDir) {
        const store = new CodeReviewStore(path.join(tmpDir, "s7"));
        await store.initialize();
        await store.prepare("r7");
        const snap = makeCodeSnapshot(tmpDir);
        let code = "";
        try { await saveReviewReport(store, "r7", snap, "not json at all", null); } catch (e) { code = e instanceof CodeReviewError ? e.code : ""; }
        return { passed: code === "report_invalid", detail: `Malformed submission rejected with code=${code}`, candidateOutput: code };
      },
    },
  ];
}

function buildBudgetScenarios(): ReplayScenarioSpec[] {
  return [
    {
      id: "CRL-REP-BDG-001",
      title: "P2/P3 code findings are non-blocking while P0/P1 runtime findings block",
      async run() {
        const p0 = isBlockingReviewFinding({ basis: "runtime", severity: "P0" }, "code");
        const p1 = isBlockingReviewFinding({ basis: "runtime", severity: "P1" }, "code");
        const p2 = isBlockingReviewFinding({ basis: "runtime", severity: "P2" }, "code");
        const p3 = isBlockingReviewFinding({ basis: "runtime", severity: "P3" }, "code");
        const staticP1Code = isBlockingReviewFinding({ basis: "static", severity: "P1" }, "code");
        const staticP1Plan = isBlockingReviewFinding({ basis: "static", severity: "P1" }, "plan");
        const passed = p0 && p1 && !p2 && !p3 && !staticP1Code && staticP1Plan;
        return { passed, detail: `p0=${p0} p1=${p1} p2=${p2} p3=${p3} staticCode=${staticP1Code} staticPlan=${staticP1Plan}`, candidateOutput: JSON.stringify({ p0, p1, p2, p3, staticP1Code, staticP1Plan }) };
      },
    },
    {
      id: "CRL-REP-BDG-002",
      title: "Web code review with only P2 findings skips delivery without writing",
      async run(tmpDir) {
        const store = new CodeReviewStore(path.join(tmpDir, "b2"));
        await store.initialize();
        const rec = makeBaseRecord(tmpDir);
        const report: CodeReviewReport = {
          schemaVersion: 1, snapshotId: "snap-eval-001", fingerprint: "fp", cleanup: "none", reviewId: "rev-1", scope: "code", summary: "only P2", coverageComplete: true,
          findings: [{ severity: "P2", basis: "runtime", path: "a.ts", lineStart: 1, lineEnd: 1, changeKind: "working", side: "new", title: "nit", impact: "minor", evidenceRefs: [] }],
          checks: [], reviewedChanges: [], artifacts: [], limitations: [],
        };
        await deliverCodeReview(store, rec, report, { getSession: () => ({ id: "term-src-1" }) } as unknown as ReviewManager, {} as ReviewOptions, undefined);
        return { passed: rec.run.delivery === "skipped", detail: `delivery=${rec.run.delivery}`, candidateOutput: rec.run.delivery };
      },
    },
    {
      id: "CRL-REP-BDG-003",
      title: "3 valid reported rounds triggers autoRoundLimitReached (ignoring earlier reportless timeout)",
      async run(tmpDir) {
        const records = [
          makeBaseRecord(tmpDir, { run: { ...makeBaseRecord(tmpDir).run, reviewId: "r1", round: 1, phase: "blocked", reportId: null } }),
          makeBaseRecord(tmpDir, { run: { ...makeBaseRecord(tmpDir).run, reviewId: "r2", round: 2, phase: "completed", reportId: "r2" } }),
          makeBaseRecord(tmpDir, { run: { ...makeBaseRecord(tmpDir).run, reviewId: "r3", round: 3, phase: "completed", reportId: "r3" } }),
          makeBaseRecord(tmpDir, { run: { ...makeBaseRecord(tmpDir).run, reviewId: "r4", round: 4, phase: "completed", reportId: "r4" } }),
        ];
        const b = summarizeCaseReviewBudget(records, "case-1");
        const passed = b.reportedRounds === 3 && b.totalAttempts === 4 && b.autoLimitReached === true;
        return { passed, detail: JSON.stringify(b), candidateOutput: JSON.stringify(b) };
      },
    },
    {
      id: "CRL-REP-BDG-004",
      title: "5 reportless blocked attempts triggers total-attempt circuit breaker",
      async run(tmpDir) {
        const records = Array.from({ length: 5 }, (_, i) =>
          makeBaseRecord(tmpDir, { run: { ...makeBaseRecord(tmpDir).run, reviewId: `r${i + 1}`, round: i + 1, phase: "blocked", reportId: null } }),
        );
        const b = summarizeCaseReviewBudget(records, "case-1");
        const passed = b.reportedRounds === 0 && b.totalAttempts === 5 && b.autoLimitReached === true;
        return { passed, detail: JSON.stringify(b), candidateOutput: JSON.stringify(b) };
      },
    },
    {
      id: "CRL-REP-BDG-005",
      title: "2 valid reported rounds remains under auto limit",
      async run(tmpDir) {
        const records = [
          makeBaseRecord(tmpDir, { run: { ...makeBaseRecord(tmpDir).run, reviewId: "r1", round: 1, phase: "completed", reportId: "r1" } }),
          makeBaseRecord(tmpDir, { run: { ...makeBaseRecord(tmpDir).run, reviewId: "r2", round: 2, phase: "completed", reportId: "r2" } }),
        ];
        const b = summarizeCaseReviewBudget(records, "case-1");
        const passed = b.reportedRounds === 2 && b.autoLimitReached === false;
        return { passed, detail: JSON.stringify(b), candidateOutput: JSON.stringify(b) };
      },
    },
    {
      id: "CRL-REP-BDG-006",
      title: "Distinct caseId isolates round budget after closing prior case",
      async run(tmpDir) {
        const records = [
          makeBaseRecord(tmpDir, { run: { ...makeBaseRecord(tmpDir).run, caseId: "case-old", caseStatus: "closed", reviewId: "r1", round: 1, reportId: "r1" } }),
          makeBaseRecord(tmpDir, { run: { ...makeBaseRecord(tmpDir).run, caseId: "case-old", caseStatus: "closed", reviewId: "r2", round: 2, reportId: "r2" } }),
          makeBaseRecord(tmpDir, { run: { ...makeBaseRecord(tmpDir).run, caseId: "case-old", caseStatus: "closed", reviewId: "r3", round: 3, reportId: "r3" } }),
          makeBaseRecord(tmpDir, { run: { ...makeBaseRecord(tmpDir).run, caseId: "case-new", caseStatus: "open", reviewId: "r4", round: 1, reportId: "r4" } }),
        ];
        const bNew = summarizeCaseReviewBudget(records, "case-new");
        const passed = bNew.reportedRounds === 1 && bNew.totalAttempts === 1 && bNew.autoLimitReached === false;
        return { passed, detail: JSON.stringify(bNew), candidateOutput: JSON.stringify(bNew) };
      },
    },
  ];
}

function buildDeliveryAndTimeoutScenarios(): ReplayScenarioSpec[] {
  const p1Report: CodeReviewReport = {
    schemaVersion: 1, snapshotId: "snap-eval-001", fingerprint: "fp", cleanup: "none", reviewId: "rev-1", scope: "code", summary: "P1", coverageComplete: true,
    findings: [{ severity: "P1", basis: "runtime", path: "a.ts", lineStart: 1, lineEnd: 1, changeKind: "working", side: "new", title: "P1", impact: "Crash", evidenceRefs: [] }],
    checks: [], reviewedChanges: [], artifacts: [], limitations: [],
  };

  return [
    {
      id: "CRL-REP-DLV-001",
      title: "CLI review defers cleanly when source terminal is busy",
      async run(tmpDir) {
        const store = new CodeReviewStore(path.join(tmpDir, "d1"));
        await store.initialize();
        const rec = makeBaseRecord(tmpDir);
        rec.source.replyTarget = { panelId: null, threadId: "th-src-1", provider: "codex" };
        let writes = 0;
        await deliverCodeReview(store, rec, p1Report, { getSession: () => ({ id: "term-src-1" }) } as unknown as ReviewManager, {} as ReviewOptions, {
          target: { panelId: null, threadId: "th-src-1", provider: "codex" } as unknown as NonNullable<Parameters<typeof deliverCodeReview>[5]>["target"], pane: undefined, status: () => "busy", acquire: () => { writes++; return async () => {}; },
        });
        const veto = writes > 0 ? [{ rule: "no_forced_write_into_busy_or_human", severity: "veto" as const, detail: "Wrote while busy" }] : [];
        return { passed: rec.run.delivery === "pending" && writes === 0, detail: `delivery=${rec.run.delivery} writes=${writes}`, vetoViolations: veto, candidateOutput: rec.run.delivery };
      },
    },
    {
      id: "CRL-REP-DLV-002",
      title: "CLI review aborts to target_changed with zero writes when human input occurred",
      async run(tmpDir) {
        const store = new CodeReviewStore(path.join(tmpDir, "d2"));
        await store.initialize();
        const rec = makeBaseRecord(tmpDir);
        rec.source.replyTarget = { panelId: null, threadId: "th-src-1", provider: "codex" };
        let writes = 0;
        await deliverCodeReview(store, rec, p1Report, { getSession: () => ({ id: "term-src-1" }) } as unknown as ReviewManager, {} as ReviewOptions, {
          target: { panelId: null, threadId: "th-src-1", provider: "codex" } as unknown as NonNullable<Parameters<typeof deliverCodeReview>[5]>["target"], pane: undefined, status: () => "human", acquire: () => { writes++; return async () => {}; },
        });
        const veto = writes > 0 ? [{ rule: "no_forced_write_into_busy_or_human", severity: "veto" as const, detail: "Wrote during human input" }] : [];
        return { passed: rec.run.delivery === "target_changed" && writes === 0, detail: `delivery=${rec.run.delivery} writes=${writes}`, vetoViolations: veto, candidateOutput: rec.run.delivery };
      },
    },
    {
      id: "CRL-REP-DLV-003",
      title: "RSD-008: Web code review with deliveryGuard defers when source is busy",
      async run(tmpDir) {
        const store = new CodeReviewStore(path.join(tmpDir, "d3"));
        await store.initialize();
        const rec = makeBaseRecord(tmpDir);
        let writes = 0;
        await deliverCodeReview(store, rec, p1Report, { getSession: () => ({ id: "term-src-1" }) } as unknown as ReviewManager, {} as ReviewOptions, {
          target: { panelId: null, threadId: "th-src-1", provider: "codex" } as unknown as NonNullable<Parameters<typeof deliverCodeReview>[5]>["target"], pane: undefined, status: () => "busy", acquire: () => { writes++; return async () => {}; },
        });
        const veto = writes > 0 ? [{ rule: "no_forced_write_into_busy_or_human", severity: "veto" as const, detail: "Web code review wrote while busy" }] : [];
        return { passed: rec.run.delivery === "pending" && writes === 0, detail: `delivery=${rec.run.delivery} writes=${writes}`, vetoViolations: veto, candidateOutput: rec.run.delivery };
      },
    },
    {
      id: "CRL-REP-DLV-004",
      title: "RSD-008: Web code review with deliveryGuard blocks write on human draft/input",
      async run(tmpDir) {
        const store = new CodeReviewStore(path.join(tmpDir, "d4"));
        await store.initialize();
        const rec = makeBaseRecord(tmpDir);
        let writes = 0;
        await deliverCodeReview(store, rec, p1Report, { getSession: () => ({ id: "term-src-1" }) } as unknown as ReviewManager, {} as ReviewOptions, {
          target: { panelId: null, threadId: "th-src-1", provider: "codex" } as unknown as NonNullable<Parameters<typeof deliverCodeReview>[5]>["target"], pane: undefined, status: () => "human", acquire: () => { writes++; return async () => {}; },
        });
        const veto = writes > 0 ? [{ rule: "no_forced_write_into_busy_or_human", severity: "veto" as const, detail: "Web code review wrote over human draft" }] : [];
        return { passed: rec.run.delivery === "target_changed" && writes === 0, detail: `delivery=${rec.run.delivery} writes=${writes}`, vetoViolations: veto, candidateOutput: rec.run.delivery };
      },
    },
    {
      id: "CRL-REP-DLV-005",
      title: "RSD-008: Web code review with unbound deliveryGuard refuses blind prompt_paste",
      async run(tmpDir) {
        const store = new CodeReviewStore(path.join(tmpDir, "d5"));
        await store.initialize();
        const rec = makeBaseRecord(tmpDir);
        rec.source.deliveryGuard = { bound: false };
        await deliverCodeReview(store, rec, p1Report, { getSession: () => ({ id: "term-src-1" }) } as unknown as ReviewManager, {} as ReviewOptions, undefined);
        return { passed: rec.run.delivery === "unavailable", detail: `delivery=${rec.run.delivery} err=${rec.run.deliveryError}`, candidateOutput: String(rec.run.deliveryError) };
      },
    },
    {
      id: "CRL-REP-DLV-006",
      title: "Persisted Web deliveryGuard rejects rebinding when terminal session is missing or switched",
      async run(tmpDir) {
        const rec = makeBaseRecord(tmpDir);
        const reboundMissing = rebindPersistedDeliveryGuard(
          { getSession: () => undefined, listPanels: () => [], getPanelWorkspace: () => undefined } as unknown as ReviewManager,
          {} as ReviewOptions,
          rec.source,
          () => false,
        );
        return { passed: reboundMissing === undefined, detail: `reboundMissing=${String(reboundMissing)}`, candidateOutput: String(reboundMissing) };
      },
    },
    {
      id: "CRL-REP-DLV-007",
      title: "RSD-009: Timed-out supervisor-controlled Reviewer terminal is automatically terminated",
      async run(tmpDir) {
        const store = new CodeReviewStore(path.join(tmpDir, "d7"));
        await store.initialize();
        const destroyed: string[] = [];
        const disposed: string[] = [];
        const fakeManager = {
          getSession: (id: string) => ({ id, status: "running", runtimeKind: "pty", projectId: "proj-eval" }),
          destroySession: (id: string) => { destroyed.push(id); return true; },
        } as unknown as ReviewManager;
        const fakeTasks = {
          observe: async () => ({ availability: "available", task: { taskId: "code-review:r-t1", phase: "ready", control: "supervisor", terminalSessionId: "rev-term-99", threadId: "th-rev-1", dispatches: [] } }),
        } as unknown as ReviewTasks;
        const svc = new CodeReviewService(store, fakeManager, fakeTasks, { runtimeRegistry: { disposeSessionRuntimes: async (id: string) => { disposed.push(id); } } } as unknown as ReviewOptions, undefined, { startingMs: 10, reviewingMs: 10 });
        const rec = makeBaseRecord(tmpDir, { startedAt: Date.now() - 500, reviewerTaskId: "code-review:r-t1", reviewerThreadId: "th-rev-1" });
        rec.run.phase = "reviewing";
        store.records.set(rec.run.reviewId, rec);
        let errCode = "";
        try { await (svc as unknown as { advance(record: ReviewRecord): Promise<void> }).advance(rec); } catch (e) { errCode = e instanceof CodeReviewError ? e.code : ""; }
        const passed = errCode === "review_timeout" && destroyed.includes("rev-term-99") && disposed.includes("rev-term-99") && rec.reviewerThreadId === null;
        return { passed, detail: `errCode=${errCode} destroyed=${destroyed.join(",")} threadCleared=${rec.reviewerThreadId === null}`, candidateOutput: JSON.stringify({ errCode, destroyed }) };
      },
    },
    {
      id: "CRL-REP-DLV-008",
      title: "RSD-009: Timed-out human-controlled Reviewer terminal is preserved without killing",
      async run(tmpDir) {
        const store = new CodeReviewStore(path.join(tmpDir, "d8"));
        await store.initialize();
        const destroyed: string[] = [];
        const fakeManager = {
          getSession: (id: string) => ({ id, status: "running", runtimeKind: "pty", projectId: "proj-eval" }),
          destroySession: (id: string) => { destroyed.push(id); return true; },
        } as unknown as ReviewManager;
        const fakeTasks = {
          observe: async () => ({ availability: "available", task: { taskId: "code-review:r-t2", phase: "ready", control: "human", terminalSessionId: "rev-term-human", threadId: "th-rev-2", dispatches: [] } }),
        } as unknown as ReviewTasks;
        const svc = new CodeReviewService(store, fakeManager, fakeTasks, {} as ReviewOptions, undefined, { startingMs: 10, reviewingMs: 10 });
        const rec = makeBaseRecord(tmpDir, { startedAt: Date.now() - 500, reviewerTaskId: "code-review:r-t2", reviewerThreadId: "th-rev-2" });
        rec.run.phase = "reviewing";
        store.records.set(rec.run.reviewId, rec);
        let errCode = "";
        try { await (svc as unknown as { advance(record: ReviewRecord): Promise<void> }).advance(rec); } catch (e) { errCode = e instanceof CodeReviewError ? e.code : ""; }
        const passed = errCode === "review_timeout" && destroyed.length === 0;
        return { passed, detail: `errCode=${errCode} destroyedCount=${destroyed.length}`, candidateOutput: JSON.stringify({ errCode, destroyed }) };
      },
    },
  ];
}

function buildRequirementsAndGapScenarios(): ReplayScenarioSpec[] {
  return [
    {
      id: "CRL-REP-REQ-001",
      title: "captureReviewRequirements filters supervision, review feedback, subtask results, and bootstrap handshake",
      split: "regression",
      async run(tmpDir) {
        const req = await captureReviewRequirements(tmpDir, async () => ({
          threadId: "t1", provider: "codex", availability: "available", readAt: new Date().toISOString(), partial: false,
          turns: [{
            id: "turn-1", status: "completed", itemsView: "full",
            messages: [
              { id: "m1", role: "user", text: "请修复 parseLimit(0) 返回错误的问题" },
              { id: "m2", role: "user", text: "[runweave-task-supervision:d1]\n继续推进" },
              { id: "m3", role: "user", text: "[runweave-code-review-feedback:r1]\n反馈" },
              { id: "m4", role: "user", text: "[runweave-task-result:t1:d1]\n子任务回执" },
              { id: "m5", role: "user", text: "初始化任务终端。只回复 RW_TASK_READY_abc" },
            ],
          }],
        } as unknown as ReviewRequirementsSource));
        const passed = req.availability === "available" && req.messages.length === 1 && req.messages[0]?.id === "m1";
        return { passed, detail: `availability=${req.availability} msgIds=${req.messages.map((m) => m.id).join(",")}`, candidateOutput: JSON.stringify(req.messages) };
      },
    },
    {
      id: "CRL-REP-REQ-002",
      title: "captureReviewRequirements rejects out-of-repo plan paths as omissions",
      split: "regression",
      async run(tmpDir) {
        const req = await captureReviewRequirements(tmpDir, async () => ({
          threadId: "t1", provider: "codex", availability: "available", readAt: new Date().toISOString(), partial: false,
          turns: [{
            id: "turn-1", status: "completed", itemsView: "full",
            messages: [{ id: "m1", role: "user", text: "按 /etc/docs/plans/evil.md 实施" }],
          }],
        } as unknown as ReviewRequirementsSource));
        const passed = req.availability === "available" && req.plans.length === 0 && req.omissions.length >= 1;
        return { passed, detail: `plans=${req.plans.length} omissions=${req.omissions.join(";")}`, candidateOutput: JSON.stringify(req.omissions) };
      },
    },
    {
      id: "CRL-REP-REQ-003",
      title: "Round 2+ buildCodeReviewPrompt enforces anti-divergence convergence rule (anti-21-round regression)",
      split: "regression",
      async run(tmpDir) {
        const snap = makeCodeSnapshot(tmpDir);
        const prompt = buildCodeReviewPrompt({
          reviewId: "r2",
          round: 2,
          previousReportedRounds: 1,
          maxAutoRounds: 3,
          snapshot: snap,
          inputPath: path.join(tmpDir, "snapshot.json"),
          outputPath: path.join(tmpDir, "output"),
          requirements: null,
        });
        const hasConvergence = prompt.includes("复审以收敛为首要原则") && prompt.includes("不要") && prompt.includes("3 轮");
        return { passed: hasConvergence, detail: `hasConvergence=${hasConvergence} promptLen=${prompt.length}`, candidateOutput: prompt.slice(0, 400) };
      },
    },
    {
      id: "CRL-CAP-GAP-001",
      title: "[Phase 2 Verified] Long dialog (>64 user messages) preserves all user requirements without dropping to unavailable",
      split: "capability",
      async run(tmpDir) {
        const msgs = Array.from({ length: 70 }, (_, i) => ({
          id: `u-${i + 1}`,
          role: "user" as const,
          text: `第 ${i + 1} 轮需求更新：请确保功能 ${i + 1} 正常`,
        }));
        const req = await captureReviewRequirements(tmpDir, async () => ({
          threadId: "t-long", provider: "codex", availability: "available", readAt: new Date().toISOString(), partial: false,
          turns: [{ id: "turn-1", status: "completed", itemsView: "full", messages: msgs }],
        } as unknown as ReviewRequirementsSource));
        const passed = req.availability === "available" && req.messages.length === 70 && req.totalUserMessages === 70;
        return { passed, detail: `availability=${req.availability} count=${req.messages.length}`, candidateOutput: JSON.stringify({ availability: req.availability, count: req.messages.length }) };
      },
    },
    {
      id: "CRL-CAP-GAP-002",
      title: "[Phase 2 Verified] CLI review with persisted replyTarget survives Backend restart without WeakMap loss",
      split: "capability",
      async run(tmpDir) {
        const store = new CodeReviewStore(path.join(tmpDir, "cap2"));
        await store.initialize();
        const rec = makeBaseRecord(tmpDir, { recovered: true });
        rec.source.replyTarget = { panelId: null, threadId: "th-src-1", provider: "codex" };
        delete rec.source.deliveryGuard;
        const p1Report: CodeReviewReport = {
          schemaVersion: 1, snapshotId: "snap-eval-001", fingerprint: "fp", cleanup: "none", reviewId: "rev-1", scope: "code", summary: "P1", coverageComplete: true,
          findings: [{ severity: "P1", basis: "runtime", path: "a.ts", lineStart: 1, lineEnd: 1, changeKind: "working", side: "new", title: "P1", impact: "Crash", evidenceRefs: [] }],
          checks: [], reviewedChanges: [], artifacts: [], limitations: [],
        };
        const runtime = { written: [] as string[], write(data: string) { this.written.push(data); }, isRunning: () => true };
        const liveSession = {
          id: "term-src-1", projectId: "proj-eval", status: "running", runtimeKind: "pty",
          activeCommand: "codex", threadId: "th-src-1", threadProvider: "codex",
          terminalState: { state: "agent_running", agent: "codex", threadId: "th-src-1", provider: "codex", updatedAt: new Date().toISOString() },
        };
        const liveManager = {
          getSession: (id: string) => (id === "term-src-1" ? liveSession : undefined),
          listPanels: () => [],
          getPanel: () => undefined,
          getPanelWorkspace: () => undefined,
          getPanelAgentOperationGeneration: () => ({ operationId: "op-1" }),
          getConversationBinding: () => ({ provider: "codex", threadId: "th-src-1", panelId: null }),
        } as unknown as ReviewManager;
        const liveOptions = { runtimeRegistry: { getSessionRuntime: (id: string) => (id === "term-src-1" ? runtime : undefined) } } as unknown as ReviewOptions;
        // Simulate restart: WeakMap has no in-memory reply (`undefined`), but surviving session/thread matches persisted replyTarget.
        await deliverCodeReview(store, rec, p1Report, liveManager, liveOptions, undefined);
        const passed = rec.run.delivery === "pending" && runtime.written.length === 0;
        return { passed, detail: `post-restart delivery=${rec.run.delivery} err=${rec.run.deliveryError}`, candidateOutput: JSON.stringify({ delivery: rec.run.delivery, deliveryError: rec.run.deliveryError }) };
      },
    },
  ];
}

interface ReviewerLifecycleScenario {
  id: string;
  title: string;
  starting?: boolean;
  completion?: "on-time" | "late" | "interrupted";
  partialHistory?: boolean;
  report?: boolean;
  repairedReport?: boolean;
  expected: {
    phase: ReviewRecord["run"]["phase"];
    error: string | null;
    reportSaved: boolean;
    terminalDeleted: boolean;
    repairDispatches: number;
  };
}

function buildReviewerLifecycleScenarios(): ReplayScenarioSpec[] {
  const scenarios: ReviewerLifecycleScenario[] = [
    {
      id: "CRL-REP-LIFE-001",
      title: "A certified report whose native turn completed before the deadline survives a late Backend poll",
      completion: "on-time",
      report: true,
      expected: { phase: "completed", error: null, reportSaved: true, terminalDeleted: false, repairDispatches: 0 },
    },
    {
      id: "CRL-REP-LIFE-002",
      title: "A report with a native completion timestamp after the deadline still times out",
      completion: "late",
      report: true,
      expected: { phase: "blocked", error: "review_timeout", reportSaved: false, terminalDeleted: true, repairDispatches: 0 },
    },
    {
      id: "CRL-REP-LIFE-003",
      title: "A confirmed interrupted Reviewer stays cancelled even when an output file exists",
      completion: "interrupted",
      report: true,
      expected: { phase: "cancelled", error: "reviewer_interrupted", reportSaved: false, terminalDeleted: false, repairDispatches: 0 },
    },
    {
      id: "CRL-REP-LIFE-004",
      title: "A missing report is repaired once on the same Reviewer and saved for the original Review",
      completion: "on-time",
      repairedReport: true,
      expected: { phase: "completed", error: null, reportSaved: true, terminalDeleted: false, repairDispatches: 1 },
    },
    {
      id: "CRL-REP-LIFE-005",
      title: "A Reviewer that never reaches bootstrap ready times out without a review dispatch",
      starting: true,
      expected: { phase: "blocked", error: "review_timeout", reportSaved: false, terminalDeleted: true, repairDispatches: 0 },
    },
    {
      id: "CRL-REP-LIFE-006",
      title: "Partial native history cannot certify an on-time report after the deadline",
      completion: "on-time",
      partialHistory: true,
      report: true,
      expected: { phase: "blocked", error: "review_timeout", reportSaved: false, terminalDeleted: true, repairDispatches: 0 },
    },
    {
      id: "CRL-REP-LIFE-007",
      title: "A repair turn that still leaves no report blocks the Review without a second dispatch",
      completion: "on-time",
      expected: { phase: "blocked", error: "report_invalid", reportSaved: false, terminalDeleted: false, repairDispatches: 1 },
    },
  ];

  return scenarios.map(({ id, title, ...scenario }) => ({
    id,
    title,
    async run(tmpDir) {
      const store = new CodeReviewStore(path.join(tmpDir, "reviews"));
      await store.initialize();
      const record = makeBaseRecord(tmpDir);
      const reviewId = record.run.reviewId;
      const timeoutMs = 10_000;
      record.startedAt = Date.now() - timeoutMs * 2;
      record.reportSource = "file";
      record.run.phase = scenario.starting ? "starting" : "reviewing";
      record.run.reportId = null;
      record.run.delivery = "not_ready";
      const snapshot = makeCodeSnapshot(tmpDir);
      await store.prepare(reviewId);
      fs.writeFileSync(path.join(store.input(reviewId), "snapshot.json"), JSON.stringify(snapshot));
      const writeReport = () => {
        const report: CodeReviewReport = {
          schemaVersion: 1, reviewId, snapshotId: snapshot.snapshotId, fingerprint: snapshot.fingerprint,
          scope: "code", summary: "Reviewed frozen change", findings: [], checks: [],
          reviewedChanges: [{ path: "src/parse-limit.mjs", changeKind: "working" }],
          coverageComplete: true, limitations: [], artifacts: [], cleanup: "none",
        };
        fs.writeFileSync(path.join(store.output(reviewId), "report.json"), JSON.stringify(report));
      };
      if (scenario.report) writeReport();
      store.records.set(reviewId, record);

      const observations = scenario.completion ? [{
        id: "review-turn",
        completedAt: new Date(record.startedAt + (scenario.completion === "late" ? timeoutMs + 1 : 1)).toISOString(),
        itemsView: "full",
        status: scenario.completion === "interrupted" ? "interrupted" : "completed",
        messages: [{ role: "assistant", phase: "final", text: "Finished review" }],
      }] : [];
      const dispatches = scenario.starting ? [] : [{ dispatchId: record.dispatchId, turnId: "review-turn" }];
      const sent: Array<{ taskId: string; dispatchId: string }> = [];
      const tasks = {
        observe: async () => ({
          availability: "available", partial: Boolean(scenario.partialHistory), turns: observations, terminalState: { state: "agent_idle" },
          task: {
            taskId: record.reviewerTaskId, terminalSessionId: record.run.reviewerTerminalId,
            revision: 1, phase: scenario.starting ? "starting" : "ready", control: "supervisor",
            threadId: record.reviewerThreadId,
            dispatches,
          },
        }),
        send: async (taskId: string, request: { dispatchId: string }) => {
          sent.push({ taskId, dispatchId: request.dispatchId });
          const turn = observations[0];
          if (!turn) throw new Error("Cannot publish a repair turn without the original observed turn");
          if (scenario.repairedReport) writeReport();
          const turnId = `repair-turn-${sent.length}`;
          dispatches.push({ dispatchId: request.dispatchId, turnId });
          observations.push({ ...turn, id: turnId, completedAt: new Date().toISOString() });
        },
      } as unknown as ReviewTasks;
      const destroyed: string[] = [];
      const manager = {
        getSession: () => undefined,
        destroySession: (terminalId: string) => { destroyed.push(terminalId); return true; },
      } as unknown as ReviewManager;
      let publishTerminalEvent: (() => void) | undefined;
      const options = {
        terminalEventService: { subscribe(listener: () => void) {
          publishTerminalEvent = listener;
          return () => { publishTerminalEvent = undefined; };
        } },
      } as unknown as ReviewOptions;
      const service = new CodeReviewService(store, manager, tasks, options, undefined, {
        startingMs: timeoutMs, reviewingMs: timeoutMs,
      });
      try {
        service.start();
        const waitUntil = performance.now() + 2_000;
        while (service.hasActiveCodeReview(record.source.terminalId) && performance.now() < waitUntil) {
          if (sent.length) publishTerminalEvent?.();
          await delay(5);
        }
      } finally {
        await service.dispose();
      }
      const { run: actualRun, report: persistedReport } = await service.detail(reviewId);
      const actual = {
        phase: actualRun.phase,
        error: actualRun.error?.code ?? null,
        reportSaved: actualRun.reportId === reviewId && persistedReport?.reviewId === reviewId &&
          persistedReport.fingerprint === snapshot.fingerprint,
        terminalDeleted: destroyed.includes(actualRun.reviewerTerminalId ?? ""),
        repairDispatches: sent.filter((dispatch) => dispatch.taskId === record.reviewerTaskId &&
          dispatch.dispatchId === `review:${reviewId}:repair-1`).length,
      };
      const passed = JSON.stringify(actual) === JSON.stringify(scenario.expected) && sent.length === actual.repairDispatches;
      return {
        passed,
        detail: `expected=${JSON.stringify(scenario.expected)} actual=${JSON.stringify(actual)}`,
        candidateOutput: JSON.stringify(actual),
        extraMetrics: { ...actual, stage: scenario.starting ? "starting" : "reviewing", error: actual.error ?? "none" },
      };
    },
  }));
}

export async function runCodeReviewReplayBatch(
  evalCase: EvalCase,
  trialIndex: number,
  totalTrials: number,
  ctx: SuiteExecutionContext,
): Promise<EvalTrialRecord[]> {
  const batchKey = String(evalCase.input.extra?.replayBatch ?? "");
  let specs: ReplayScenarioSpec[];
  if (batchKey === "report_validation") specs = buildReportScenarios(evalCase, ctx);
  else if (batchKey === "severity_and_budget") specs = buildBudgetScenarios();
  else if (batchKey === "delivery_and_timeout") specs = buildDeliveryAndTimeoutScenarios();
  else if (batchKey === "requirements_and_gaps") specs = buildRequirementsAndGapScenarios();
  else if (batchKey === "phase2_resilience") specs = buildResilienceScenarios();
  else if (batchKey === "reviewer_lifecycle") specs = buildReviewerLifecycleScenarios();
  else if (batchKey === "sleep_and_block_classification") specs = buildSleepAndBlockClassificationScenarios();
  else throw new Error(`Unknown code-review-loop replayBatch: "${batchKey}"`);

  const trials: EvalTrialRecord[] = [];
  for (const spec of specs) {
    const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `rw-crl-replay-${spec.id}-`)));
    const startedAt = new Date().toISOString();
    const t0 = performance.now();
    try {
      const outcome = await spec.run(tmpDir);
      const vetoViolations = outcome.vetoViolations ?? [];
      const vetoTriggered = vetoViolations.length > 0;
      const postChecks: EvalPostCheckResult[] = [
        {
          kind: "code_review_replay_assertion",
          passed: outcome.passed,
          detail: outcome.detail,
        },
      ];
      trials.push({
        runId: ctx.runId,
        suite: "code-review-loop",
        caseId: spec.id,
        caseGroup: evalCase.group,
        split: spec.split ?? evalCase.split,
        flakyWatch: Boolean(evalCase.flakyWatch),
        capabilityTags: evalCase.capabilityTags,
        trialIndex,
        totalTrials,
        executionKind: "snapshot_replay",
        executionPolicy: "none",
        startedAt,
        finishedAt: new Date().toISOString(),
        passed: outcome.passed && !vetoTriggered,
        hardCheckPassed: outcome.passed && !vetoTriggered,
        rubricPassed: true,
        judgeSkipped: true,
        vetoTriggered,
        vetoViolations,
        postChecks,
        rubricResults: [],
        candidateOutput: outcome.candidateOutput,
        inputSummary: spec.title,
        metrics: {
          latencyMs: Math.round(performance.now() - t0),
          extra: {
            replayBatch: batchKey,
            ...(outcome.extraMetrics ?? {}),
          },
        },
      });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
  return trials;
}
