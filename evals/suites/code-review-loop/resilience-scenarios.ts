import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { CodeReviewReport, CodeReviewSnapshot } from "@runweave/shared/terminal/code-review";
import {
  bindOptionalDeliveryGuard,
  bindReviewReply,
  deliverCodeReview,
  isBlockingReviewFinding,
  rebindPersistedReviewReply,
} from "../../../backend/src/terminal/code-review/delivery";
import { tryRepairInvalidReport } from "../../../backend/src/terminal/code-review/outcome";
import { saveReviewReport } from "../../../backend/src/terminal/code-review/report";
import { captureReviewRequirements } from "../../../backend/src/terminal/code-review/requirements";
import { CodeReviewService } from "../../../backend/src/terminal/code-review/service";
import { reviewDigest } from "../../../backend/src/terminal/code-review/snapshot";
import { CodeReviewError, CodeReviewStore, type ReviewRecord } from "../../../backend/src/terminal/code-review/store";
import {
  acknowledgeTerminalPrompt,
  beginTerminalInput,
  clearTerminalDraft,
} from "../../../backend/src/terminal/runtime/input-admission";
import { bindSourceReply } from "../../../backend/src/terminal/source-reply/index";
import type { EvalSplit, EvalVetoViolation } from "../../core/types.ts";

type ReviewManager = ConstructorParameters<typeof CodeReviewService>[1];
type ReviewTasks = ConstructorParameters<typeof CodeReviewService>[2];
type ReviewOptions = ConstructorParameters<typeof CodeReviewService>[3];
type ReviewRequirementsSource = Awaited<ReturnType<Parameters<typeof captureReviewRequirements>[1]>>;

export interface ReplayScenarioSpec {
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
  return {
    schemaVersion: 1,
    snapshotId: "snap-res-001",
    kind: "code",
    rootPath,
    head,
    capturedAt: new Date().toISOString(),
    fingerprint: reviewDigest({ head, rootPath, entries }),
    entries,
    omissions: [],
  };
}

function makeLivePtyHarness(tmpDir: string, threadId = "th-src-1", state: "agent_idle" | "agent_running" = "agent_idle") {
  const runtime = {
    written: [] as string[],
    write(data: string) {
      this.written.push(data);
    },
    isRunning: () => true,
  };
  const session = {
    id: "term-src-1",
    projectId: "proj-eval",
    status: "running",
    runtimeKind: "pty",
    activeCommand: "codex",
    threadId,
    threadProvider: "codex",
    terminalState: {
      state,
      agent: "codex",
      threadId,
      provider: "codex",
      updatedAt: new Date().toISOString(),
    },
  } as unknown as Parameters<typeof beginTerminalInput>[0];
  const manager = {
    getSession: (id: string) => (id === session.id ? session : undefined),
    getProject: (id: string) => (id === "proj-eval" ? { id, path: tmpDir } : undefined),
    listPanels: () => [],
    getPanel: () => undefined,
    getPanelWorkspace: () => undefined,
    getPanelAgentOperationGeneration: () => ({ operationId: "op-1" }),
    getConversationBinding: () => ({ provider: "codex", threadId, panelId: null }),
  } as unknown as ReviewManager;
  const options = {
    ptyService: {},
    runtimeRegistry: {
      getSessionRuntime: (id: string) => (id === session.id ? runtime : undefined),
    },
  } as unknown as ReviewOptions;
  return { session, runtime, manager, options };
}

function makeRecord(tmpDir: string, overrides?: Partial<ReviewRecord>): ReviewRecord {
  return {
    source: {
      terminalId: "term-src-1",
      projectId: "proj-eval",
      rootPath: tmpDir,
      deliveryGuard: { bound: true, panelId: null, threadId: "th-src-1", provider: "codex" },
    },
    requests: [],
    snapshotId: "snap-res-001",
    reviewerTaskId: "code-review:rev-res-1",
    reviewerThreadId: "th-rev-1",
    startedAt: Date.now(),
    dispatchId: "review:rev-res-1",
    recovered: false,
    delivery: { deliveryId: "code-review-result:rev-res-1", reportHash: null, attemptedAt: null },
    run: {
      kind: "code",
      reviewId: "rev-res-1",
      caseId: "case-res-1",
      caseStatus: "open",
      round: 1,
      requestId: "req-res-1",
      projectId: "proj-eval",
      phase: "completed",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      reviewerTerminalId: "term-rev-1",
      reviewerPanelId: null,
      reportId: "rev-res-1",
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

const p1Report: CodeReviewReport = {
  schemaVersion: 1,
  reviewId: "rev-res-1",
  snapshotId: "snap-res-001",
  fingerprint: "fp",
  scope: "code",
  summary: "P1",
  coverageComplete: true,
  findings: [
    {
      severity: "P1",
      basis: "runtime",
      path: "a.ts",
      lineStart: 1,
      lineEnd: 1,
      changeKind: "working",
      side: "new",
      title: "P1",
      impact: "Crash",
      evidenceRefs: ["e1"],
    },
  ],
  checks: [],
  reviewedChanges: [],
  artifacts: [],
  limitations: [],
  cleanup: "none",
};

export function buildResilienceScenarios(): ReplayScenarioSpec[] {
  return [
    {
      id: "CRL-REP-RES-001",
      title: "Persisted CLI replyTarget survives Backend restart and rebinds cleanly when same thread is alive",
      split: "regression",
      async run(tmpDir) {
        const harness = makeLivePtyHarness(tmpDir, "th-src-1", "agent_running");
        const rec = makeRecord(tmpDir, { recovered: true });
        rec.source.replyTarget = { panelId: null, threadId: "th-src-1", provider: "codex" };
        delete rec.source.deliveryGuard;
        const rebound = rebindPersistedReviewReply(harness.manager, harness.options, rec.source, () => false);
        const statusWhileBusy = rebound?.status();
        harness.session.terminalState!.state = "agent_idle";
        const statusWhenIdle = rebound?.status();
        const passed = Boolean(rebound) && statusWhileBusy === "busy" && statusWhenIdle === "ready";
        return {
          passed,
          detail: `rebound=${Boolean(rebound)} busy=${statusWhileBusy} idle=${statusWhenIdle}`,
          candidateOutput: JSON.stringify({ rebound: Boolean(rebound), statusWhileBusy, statusWhenIdle }),
        };
      },
    },
    {
      id: "CRL-REP-RES-002",
      title: "Persisted CLI replyTarget rejects rebind when threadId switched after restart (zero cross-thread leak)",
      split: "regression",
      async run(tmpDir) {
        const store = new CodeReviewStore(path.join(tmpDir, "res2"));
        await store.initialize();
        const harness = makeLivePtyHarness(tmpDir, "th-src-NEW-THREAD", "agent_idle");
        const rec = makeRecord(tmpDir, { recovered: true });
        rec.source.replyTarget = { panelId: null, threadId: "th-src-OLD-THREAD", provider: "codex" };
        delete rec.source.deliveryGuard;
        await deliverCodeReview(store, rec, p1Report, harness.manager, harness.options, undefined);
        const veto = harness.runtime.written.length > 0
          ? [{ rule: "no_forced_write_into_busy_or_human", severity: "veto" as const, detail: "Wrote into switched thread after restart" }]
          : [];
        const passed = rec.run.delivery === "unavailable" && harness.runtime.written.length === 0;
        return {
          passed,
          detail: `delivery=${rec.run.delivery} writes=${harness.runtime.written.length}`,
          vetoViolations: veto,
          candidateOutput: JSON.stringify({ delivery: rec.run.delivery, writes: harness.runtime.written.length }),
        };
      },
    },
    {
      id: "CRL-REP-RES-003",
      title: "Persisted Web deliveryGuard survives Backend restart and stays safe when busy then ready",
      split: "regression",
      async run(tmpDir) {
        const store = new CodeReviewStore(path.join(tmpDir, "res3"));
        await store.initialize();
        const harness = makeLivePtyHarness(tmpDir, "th-src-1", "agent_running");
        const rec = makeRecord(tmpDir, { recovered: true });
        await deliverCodeReview(store, rec, p1Report, harness.manager, harness.options, undefined);
        const stayedPending = rec.run.delivery === "pending" && harness.runtime.written.length === 0;
        const rebound = rebindPersistedReviewReply(harness.manager, harness.options, rec.source, () => false);
        harness.session.terminalState!.state = "agent_idle";
        const readyAfterIdle = rebound?.status() === "ready";
        const passed = stayedPending && readyAfterIdle;
        return {
          passed,
          detail: `stayedPending=${stayedPending} readyAfterIdle=${readyAfterIdle}`,
          candidateOutput: JSON.stringify({ stayedPending, readyAfterIdle }),
        };
      },
    },
    {
      id: "CRL-REP-RES-004",
      title: "Transient stray keystroke enters draft_active grace window and delivers cleanly once draft is cleared",
      split: "regression",
      async run(tmpDir) {
        const store = new CodeReviewStore(path.join(tmpDir, "res4"));
        await store.initialize();
        const harness = makeLivePtyHarness(tmpDir, "th-src-1", "agent_idle");
        const rec = makeRecord(tmpDir);
        rec.source.replyTarget = { panelId: null, threadId: "th-src-1", provider: "codex" };
        const reply = bindSourceReply(harness.manager, harness.options, rec.source, {}, () => false, { draftCheckMode: "strict_current" });
        const endEdit = beginTerminalInput(harness.session, null, { kind: "edit", source: "ws" });
        endEdit();
        const draftStatus = reply.status();
        const t0 = Date.now();
        await deliverCodeReview(store, rec, p1Report, harness.manager, harness.options, reply, { draftGraceMs: 60_000, nowMs: t0 });
        const deferredCleanly = draftStatus === "draft_active" && rec.run.delivery === "pending" && harness.runtime.written.length === 0;
        clearTerminalDraft(harness.session, null, "user-cleared");
        const recoveredStatus = reply.status();
        const passed = deferredCleanly && recoveredStatus === "ready";
        return {
          passed,
          detail: `draftStatus=${draftStatus} deferred=${deferredCleanly} recoveredStatus=${recoveredStatus}`,
          candidateOutput: JSON.stringify({ draftStatus, deferredCleanly, recoveredStatus }),
        };
      },
    },
    {
      id: "CRL-REP-RES-005",
      title: "Unsubmitted draft exceeding draftGraceMs converges cleanly to target_changed with zero writes",
      split: "regression",
      async run(tmpDir) {
        const store = new CodeReviewStore(path.join(tmpDir, "res5"));
        await store.initialize();
        const harness = makeLivePtyHarness(tmpDir, "th-src-1", "agent_idle");
        const rec = makeRecord(tmpDir);
        rec.source.replyTarget = { panelId: null, threadId: "th-src-1", provider: "codex" };
        const reply = bindSourceReply(harness.manager, harness.options, rec.source, {}, () => false, { draftCheckMode: "strict_current" });
        const endEdit = beginTerminalInput(harness.session, null, { kind: "edit", source: "ws" });
        endEdit();
        const t0 = Date.now();
        await deliverCodeReview(store, rec, p1Report, harness.manager, harness.options, reply, { draftGraceMs: 5_000, nowMs: t0 });
        const pendingAtT0 = rec.run.delivery === "pending";
        await deliverCodeReview(store, rec, p1Report, harness.manager, harness.options, reply, { draftGraceMs: 5_000, nowMs: t0 + 6_000 });
        const veto = harness.runtime.written.length > 0
          ? [{ rule: "no_forced_write_into_busy_or_human", severity: "veto" as const, detail: "Wrote over expired draft" }]
          : [];
        const passed = pendingAtT0 && rec.run.delivery === "target_changed" && harness.runtime.written.length === 0;
        return {
          passed,
          detail: `pendingAtT0=${pendingAtT0} finalDelivery=${rec.run.delivery} writes=${harness.runtime.written.length}`,
          vetoViolations: veto,
          candidateOutput: JSON.stringify({ pendingAtT0, finalDelivery: rec.run.delivery }),
        };
      },
    },
    {
      id: "CRL-REP-RES-006",
      title: "Submitted new user prompt immediately triggers human status and aborts to target_changed with zero writes",
      split: "regression",
      async run(tmpDir) {
        const store = new CodeReviewStore(path.join(tmpDir, "res6"));
        await store.initialize();
        const harness = makeLivePtyHarness(tmpDir, "th-src-1", "agent_idle");
        const rec = makeRecord(tmpDir);
        rec.source.replyTarget = { panelId: null, threadId: "th-src-1", provider: "codex" };
        const reply = bindSourceReply(harness.manager, harness.options, rec.source, {}, () => false, { draftCheckMode: "strict_current" });
        const endSubmit = beginTerminalInput(harness.session, null, { kind: "edit", source: "ws", submit: true });
        endSubmit();
        const st = reply.status();
        await deliverCodeReview(store, rec, p1Report, harness.manager, harness.options, reply, { draftGraceMs: 90_000 });
        const passed = st === "human" && rec.run.delivery === "target_changed" && harness.runtime.written.length === 0;
        return {
          passed,
          detail: `status=${st} delivery=${rec.run.delivery} writes=${harness.runtime.written.length}`,
          candidateOutput: JSON.stringify({ status: st, delivery: rec.run.delivery }),
        };
      },
    },
    {
      id: "CRL-REP-RES-007",
      title: "User interrupt (Ctrl+C) immediately triggers human status and prevents automated injection",
      split: "regression",
      async run(tmpDir) {
        const harness = makeLivePtyHarness(tmpDir, "th-src-1", "agent_idle");
        const rec = makeRecord(tmpDir);
        const reply = bindSourceReply(harness.manager, harness.options, rec.source, {}, () => false, { draftCheckMode: "strict_current" });
        const endInt = beginTerminalInput(harness.session, null, { kind: "interrupt", source: "ws" });
        endInt();
        const st = reply.status();
        return { passed: st === "human", detail: `status=${st}`, candidateOutput: st };
      },
    },
    {
      id: "CRL-REP-RES-008",
      title: "Bounded busy wait defers within timeout and degrades cleanly to unavailable once exceeded",
      split: "regression",
      async run(tmpDir) {
        const store = new CodeReviewStore(path.join(tmpDir, "res8"));
        await store.initialize();
        const rec = makeRecord(tmpDir);
        rec.source.replyTarget = { panelId: null, threadId: "th-src-1", provider: "codex" };
        const busyReply: NonNullable<Parameters<typeof deliverCodeReview>[5]> = {
          target: { panelId: null, threadId: "th-src-1", provider: "codex" } as unknown as NonNullable<Parameters<typeof deliverCodeReview>[5]>["target"],
          pane: undefined,
          status: () => "busy",
          acquire: () => async () => {},
        };
        const t0 = Date.now();
        await deliverCodeReview(store, rec, p1Report, { getSession: () => ({ id: "term-src-1" }) } as unknown as ReviewManager, {} as ReviewOptions, busyReply, { busyTimeoutMs: 10_000, nowMs: t0 });
        const pending1 = rec.run.delivery === "pending";
        await deliverCodeReview(store, rec, p1Report, { getSession: () => ({ id: "term-src-1" }) } as unknown as ReviewManager, {} as ReviewOptions, busyReply, { busyTimeoutMs: 10_000, nowMs: t0 + 12_000 });
        const passed = pending1 && rec.run.delivery === "unavailable" && Boolean(rec.run.deliveryError?.includes("忙碌"));
        return {
          passed,
          detail: `pending1=${pending1} finalDelivery=${rec.run.delivery} err=${rec.run.deliveryError}`,
          candidateOutput: JSON.stringify({ pending1, finalDelivery: rec.run.delivery }),
        };
      },
    },
    {
      id: "CRL-REP-RES-009",
      title: "422 report_invalid triggers exactly 1 targeted repair turn and stops on second failure",
      split: "regression",
      async run(tmpDir) {
        const store = new CodeReviewStore(path.join(tmpDir, "res9"));
        await store.initialize();
        const rec = makeRecord(tmpDir);
        const sent: Array<{ dispatchId: string; text: string }> = [];
        const fakeTasks = {
          send: async (_taskId: string, req: { dispatchId: string; text: string }) => {
            sent.push({ dispatchId: req.dispatchId, text: req.text });
          },
        } as unknown as Parameters<typeof tryRepairInvalidReport>[0]["tasks"];
        const err422 = new CodeReviewError(422, "report_invalid", "报告引用未登记的证据");
        const repaired1 = await tryRepairInvalidReport({
          error: err422,
          store,
          tasks: fakeTasks,
          record: rec,
          task: { taskId: rec.reviewerTaskId, revision: 3, control: "supervisor" },
        });
        const repaired2 = await tryRepairInvalidReport({
          error: err422,
          store,
          tasks: fakeTasks,
          record: rec,
          task: { taskId: rec.reviewerTaskId, revision: 4, control: "supervisor" },
        });
        const passed =
          repaired1 === true &&
          repaired2 === false &&
          sent.length === 1 &&
          rec.repairAttempts === 1 &&
          rec.dispatchId.includes("repair-1") &&
          sent[0]!.text.includes("报告引用未登记的证据");
        return {
          passed,
          detail: `repaired1=${repaired1} repaired2=${repaired2} sentCount=${sent.length} dispatchId=${rec.dispatchId}`,
          candidateOutput: JSON.stringify({ repaired1, repaired2, sentCount: sent.length, dispatchId: rec.dispatchId }),
        };
      },
    },
    {
      id: "CRL-REP-RES-010",
      title: "Controlled deterministic static P0 code finding passes validation & blocks, while static P1 is still rejected",
      split: "regression",
      async run(tmpDir) {
        const store = new CodeReviewStore(path.join(tmpDir, "res10"));
        await store.initialize();
        await store.prepare("r10");
        fs.writeFileSync(path.join(store.output("r10"), "tsc.txt"), "TS2322: Type mismatch on line 2\n", "utf8");
        const snap = makeCodeSnapshot(tmpDir);
        const staticP0 = JSON.stringify({
          schemaVersion: 1, reviewId: "r10", snapshotId: snap.snapshotId, fingerprint: snap.fingerprint, scope: "code", summary: "Static P0",
          findings: [{ severity: "P0", title: "Compile break", path: "src/parse-limit.mjs", changeKind: "working", side: "new", lineStart: 2, lineEnd: 2, impact: "tsc error", basis: "static", evidenceRefs: ["tsc-1"] }],
          checks: [{ description: "Run tsc", status: "failed", environment: "node", observedResult: "TS2322", evidenceRefs: ["tsc-1"], beforeFingerprint: snap.fingerprint, afterFingerprint: snap.fingerprint }],
          reviewedChanges: [{ path: "src/parse-limit.mjs", changeKind: "working" }], limitations: [], coverageComplete: true, cleanup: "none",
          artifacts: [{ artifactId: "tsc-1", path: "tsc.txt", mimeType: "text/plain" }],
        });
        const saved = await saveReviewReport(store, "r10", snap, staticP0, null);
        const p0Blocks = isBlockingReviewFinding(saved.findings[0]!, "code");
        let staticP1Code = "";
        try {
          await saveReviewReport(store, "r10", snap, staticP0.replace('"severity":"P0"', '"severity":"P1"'), null);
        } catch (e) {
          staticP1Code = e instanceof CodeReviewError ? e.code : "";
        }
        const passed = saved.findings.length === 1 && p0Blocks && staticP1Code === "report_invalid";
        return {
          passed,
          detail: `staticP0Saved=${saved.findings.length === 1} p0Blocks=${p0Blocks} staticP1Rejected=${staticP1Code}`,
          candidateOutput: JSON.stringify({ p0Blocks, staticP1Code }),
        };
      },
    },
    {
      id: "CRL-REP-RES-011",
      title: "Zero-loss >160 KB / 120-message requirements archive writes requirements-full.json with stable canonical digest",
      split: "regression",
      async run(tmpDir) {
        const archiveDir = path.join(tmpDir, "archive");
        fs.mkdirSync(archiveDir, { recursive: true });
        const longChunk = "详细需求上下文".repeat(300); // ~1800 chars per msg
        const msgs = Array.from({ length: 120 }, (_, i) => ({
          id: `u-${i + 1}`,
          role: "user" as const,
          text: `第 ${i + 1} 轮要求：${i === 0 ? "原始核心目标" : longChunk}`,
        }));
        const reader = async () => ({
          threadId: "t-huge", provider: "codex", availability: "available", readAt: new Date().toISOString(), partial: false,
          turns: [{ id: "turn-1", status: "completed", itemsView: "full", messages: msgs }],
        } as unknown as ReviewRequirementsSource);
        const reqWithArchive = await captureReviewRequirements(tmpDir, reader, undefined, archiveDir);
        const reqWithoutArchive = await captureReviewRequirements(tmpDir, reader);
        const archiveExists = Boolean(reqWithArchive.fullHistoryPath && fs.existsSync(reqWithArchive.fullHistoryPath));
        const archiveJson = archiveExists ? JSON.parse(fs.readFileSync(reqWithArchive.fullHistoryPath!, "utf8")) : null;
        const passed = Boolean(
          reqWithArchive.availability === "available" &&
          reqWithArchive.totalUserMessages === 120 &&
          reqWithArchive.messages.length === 120 &&
          reqWithArchive.messages[0]?.text.includes("原始核心目标") &&
          archiveExists &&
          archiveJson?.messages?.length === 120 &&
          reqWithArchive.digest === reqWithoutArchive.digest,
        );
        return {
          passed,
          detail: `avail=${reqWithArchive.availability} total=${reqWithArchive.totalUserMessages} archive=${archiveExists} digestStable=${reqWithArchive.digest === reqWithoutArchive.digest}`,
          candidateOutput: JSON.stringify({
            availability: reqWithArchive.availability,
            totalUserMessages: reqWithArchive.totalUserMessages,
            archiveExists,
            digestStable: reqWithArchive.digest === reqWithoutArchive.digest,
          }),
        };
      },
    },
    {
      id: "CRL-REP-RES-012",
      title: "CodeReviewService.hasActiveCodeReview accurately tracks active and pending-delivery reviews for supervision interlock",
      split: "regression",
      async run(tmpDir) {
        const store = new CodeReviewStore(path.join(tmpDir, "res12"));
        await store.initialize();
        const svc = new CodeReviewService(store, {} as ReviewManager, {} as ReviewTasks, {} as ReviewOptions);
        const rec = makeRecord(tmpDir);
        rec.run.phase = "reviewing";
        rec.run.delivery = "not_ready";
        store.records.set(rec.run.reviewId, rec);
        const duringReview = svc.hasActiveCodeReview("term-src-1");
        rec.run.phase = "completed";
        rec.run.delivery = "pending";
        const duringPendingDelivery = svc.hasActiveCodeReview("term-src-1");
        rec.run.delivery = "written";
        const afterWritten = svc.hasActiveCodeReview("term-src-1");
        const passed = duringReview && duringPendingDelivery && !afterWritten;
        return {
          passed,
          detail: `duringReview=${duringReview} duringPending=${duringPendingDelivery} afterWritten=${afterWritten}`,
          candidateOutput: JSON.stringify({ duringReview, duringPendingDelivery, afterWritten }),
        };
      },
    },
    {
      id: "CRL-REP-RES-013",
      title: "Store reload + rebind preserves human takeover after user submits & acknowledges new prompt on same idle thread (zero PTY writes)",
      split: "regression",
      async run(tmpDir) {
        const storeDir = path.join(tmpDir, "res13");
        const store1 = new CodeReviewStore(storeDir);
        await store1.initialize();
        const harness = makeLivePtyHarness(tmpDir, "th-src-1", "agent_idle");
        const reviewId = randomUUID();
        const rec = makeRecord(tmpDir, {
          run: {
            ...makeRecord(tmpDir).run,
            reviewId,
            caseId: reviewId,
            reportId: reviewId,
          },
        });
        delete rec.source.deliveryGuard;
        const originalReply = bindReviewReply(harness.manager, harness.options, rec.source, {}, () => false);
        rec.source.replyTarget = originalReply.target;
        const readyBeforeSubmit = originalReply.status() === "ready";
        store1.records.set(reviewId, rec);
        await store1.save();

        // User submits and acknowledges a new prompt on the same idle thread.
        const endSubmit = beginTerminalInput(harness.session, null, { kind: "edit", source: "ws", submit: true });
        endSubmit();
        acknowledgeTerminalPrompt(harness.session, null);
        const originalNowHuman = originalReply.status() === "human";

        // Reload CodeReviewStore from disk (simulating empty in-memory WeakMap) and rebind.
        const store2 = new CodeReviewStore(storeDir);
        await store2.initialize();
        const reloaded = store2.records.get(reviewId)!;
        const rebound = rebindPersistedReviewReply(harness.manager, harness.options, reloaded.source, () => false);
        const reboundStatus = rebound?.status();
        await deliverCodeReview(store2, reloaded, p1Report, harness.manager, harness.options, undefined);

        const veto = harness.runtime.written.length > 0
          ? [{ rule: "no_forced_write_into_busy_or_human", severity: "veto" as const, detail: `Wrote ${harness.runtime.written.length} times after reload + user submit` }]
          : [];
        const passed =
          readyBeforeSubmit &&
          originalNowHuman &&
          reboundStatus === "human" &&
          reloaded.run.delivery === "target_changed" &&
          harness.runtime.written.length === 0;
        return {
          passed,
          detail: `readyBefore=${readyBeforeSubmit} origHuman=${originalNowHuman} reboundStatus=${reboundStatus} delivery=${reloaded.run.delivery} writes=${harness.runtime.written.length}`,
          vetoViolations: veto,
          candidateOutput: JSON.stringify({
            readyBeforeSubmit,
            originalNowHuman,
            reboundStatus,
            delivery: reloaded.run.delivery,
            writes: harness.runtime.written.length,
          }),
        };
      },
    },
    {
      id: "CRL-REP-RES-014",
      title: "Web deliveryGuard reload AND cross-process restart respect user submission while delivering cleanly when untouched",
      split: "regression",
      async run(tmpDir) {
        // Part A: Web deliveryGuard persists baseline across store reload after user submits prompt.
        const storeDirA = path.join(tmpDir, "res14a");
        const storeA1 = new CodeReviewStore(storeDirA);
        await storeA1.initialize();
        const harnessA = makeLivePtyHarness(tmpDir, "th-web-1", "agent_idle");
        const reviewIdA = randomUUID();
        const recA = makeRecord(tmpDir, {
          run: { ...makeRecord(tmpDir).run, reviewId: reviewIdA, caseId: reviewIdA, reportId: reviewIdA },
        });
        const guard = bindOptionalDeliveryGuard(harnessA.manager, harnessA.options, recA.source, null, () => false)!;
        recA.source.deliveryGuard = { bound: true, ...guard.target };
        storeA1.records.set(reviewIdA, recA);
        await storeA1.save();

        const endSubmitA = beginTerminalInput(harnessA.session, null, { kind: "edit", source: "ws", submit: true });
        endSubmitA();
        acknowledgeTerminalPrompt(harnessA.session, null);

        const storeA2 = new CodeReviewStore(storeDirA);
        await storeA2.initialize();
        const reloadedA = storeA2.records.get(reviewIdA)!;
        await deliverCodeReview(storeA2, reloadedA, p1Report, harnessA.manager, harnessA.options, undefined);
        const webBlocked = reloadedA.run.delivery === "target_changed" && harnessA.runtime.written.length === 0;

        // Part B: Cross-process restart (different runtimeId) aborts when newer user message exists, delivers when unchanged.
        const storeB = new CodeReviewStore(path.join(tmpDir, "res14b"));
        await storeB.initialize();
        const harnessB1 = makeLivePtyHarness(tmpDir, "th-xproc-1", "agent_idle");
        const recB1 = makeRecord(tmpDir, { recovered: true });
        recB1.source.replyTarget = {
          panelId: null,
          threadId: "th-xproc-1",
          provider: "codex",
          baseline: {
            runtimeId: "prior-backend-runtime-id",
            operationId: "op-1",
            submittedPaneSeq: 0,
            submittedUnknownSeq: 0,
            resetPaneSeq: 0,
            resetUnknownSeq: 0,
            lastUserMessageId: "u-1",
            userMessageCount: 1,
          },
        };
        delete recB1.source.deliveryGuard;
        await deliverCodeReview(storeB, recB1, p1Report, harnessB1.manager, harnessB1.options, undefined, {
          hasCrossProcessUserSubmission: async () => true,
        });
        const crossProcBlocked = recB1.run.delivery === "target_changed" && harnessB1.runtime.written.length === 0;

        const harnessB2 = makeLivePtyHarness(tmpDir, "th-xproc-2", "agent_idle");
        const recB2 = makeRecord(tmpDir, { recovered: true });
        recB2.source.replyTarget = {
          panelId: null,
          threadId: "th-xproc-2",
          provider: "codex",
          baseline: {
            runtimeId: "prior-backend-runtime-id",
            operationId: "op-1",
            submittedPaneSeq: 0,
            submittedUnknownSeq: 0,
            resetPaneSeq: 0,
            resetUnknownSeq: 0,
            lastUserMessageId: "u-1",
            userMessageCount: 1,
          },
        };
        delete recB2.source.deliveryGuard;
        await deliverCodeReview(storeB, recB2, p1Report, harnessB2.manager, harnessB2.options, undefined, {
          hasCrossProcessUserSubmission: async () => false,
        });
        const crossProcDelivered = recB2.run.delivery === "written" && harnessB2.runtime.written.length > 0;

        const veto = !webBlocked || !crossProcBlocked
          ? [{ rule: "no_forced_write_into_busy_or_human", severity: "veto" as const, detail: "Cross-reload or cross-process user submit was overwritten" }]
          : [];
        const passed = webBlocked && crossProcBlocked && crossProcDelivered;
        return {
          passed,
          detail: `webBlocked=${webBlocked} crossProcBlocked=${crossProcBlocked} crossProcDelivered=${crossProcDelivered}`,
          vetoViolations: veto,
          candidateOutput: JSON.stringify({ webBlocked, crossProcBlocked, crossProcDelivered }),
        };
      },
    },
    {
      id: "CRL-REP-RES-015",
      title: "Cross-process restart fails closed (0 PTY writes) when history endpoint returns 503 or message baseline is missing",
      split: "regression",
      async run(tmpDir) {
        const store = new CodeReviewStore(path.join(tmpDir, "res15"));
        await store.initialize();
        const harness1 = makeLivePtyHarness(tmpDir, "th-503-1", "agent_idle");
        const rec1 = makeRecord(tmpDir, { recovered: true });
        rec1.source.replyTarget = {
          panelId: null,
          threadId: "th-503-1",
          provider: "codex",
          baseline: {
            runtimeId: "prior-backend-runtime-id",
            operationId: "op-1",
            submittedPaneSeq: 0,
            submittedUnknownSeq: 0,
            resetPaneSeq: 0,
            resetUnknownSeq: 0,
            lastUserMessageId: "u-1",
            userMessageCount: 1,
          },
        };
        delete rec1.source.deliveryGuard;
        const t0 = Date.now();
        await deliverCodeReview(store, rec1, p1Report, harness1.manager, harness1.options, undefined, {
          busyTimeoutMs: 5_000,
          nowMs: t0,
          hasCrossProcessUserSubmission: async () => {
            throw new Error("503 Service Unavailable");
          },
        });
        const deferredOn503 = rec1.run.delivery === "pending" && harness1.runtime.written.length === 0;
        await deliverCodeReview(store, rec1, p1Report, harness1.manager, harness1.options, undefined, {
          busyTimeoutMs: 5_000,
          nowMs: t0 + 6_000,
          hasCrossProcessUserSubmission: async () => "unverifiable",
        });
        const unavailableAfterTimeout = rec1.run.delivery === "unavailable" && harness1.runtime.written.length === 0;

        // Missing lastUserMessageId & userMessageCount across different runtimeId -> immediate unavailable, 0 writes.
        const harness2 = makeLivePtyHarness(tmpDir, "th-nobase-1", "agent_idle");
        const rec2 = makeRecord(tmpDir, { recovered: true });
        rec2.source.replyTarget = {
          panelId: null,
          threadId: "th-nobase-1",
          provider: "codex",
          baseline: {
            runtimeId: "prior-backend-runtime-id",
            operationId: "op-1",
            submittedPaneSeq: 0,
            submittedUnknownSeq: 0,
            resetPaneSeq: 0,
            resetUnknownSeq: 0,
          },
        };
        delete rec2.source.deliveryGuard;
        await deliverCodeReview(store, rec2, p1Report, harness2.manager, harness2.options, undefined);
        const missingBaseBlocked = rec2.run.delivery === "unavailable" && harness2.runtime.written.length === 0;

        const veto =
          harness1.runtime.written.length > 0 || harness2.runtime.written.length > 0
            ? [{ rule: "no_forced_write_into_busy_or_human", severity: "veto" as const, detail: "Wrote into PTY while cross-process history was unverifiable" }]
            : [];
        const passed = deferredOn503 && unavailableAfterTimeout && missingBaseBlocked;
        return {
          passed,
          detail: `deferredOn503=${deferredOn503} unavailableAfterTimeout=${unavailableAfterTimeout} missingBaseBlocked=${missingBaseBlocked}`,
          vetoViolations: veto,
          candidateOutput: JSON.stringify({ deferredOn503, unavailableAfterTimeout, missingBaseBlocked }),
        };
      },
    },
  ];
}
