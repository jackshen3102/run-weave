import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ConfigurationStore, emptyConfiguration } from "@runweave/config-node";
import type {
  CodeReviewReport,
  CodeReviewRun,
  CodeReviewSnapshot,
} from "@runweave/shared/terminal/code-review";
import { readHarnessFacts } from "../../../backend/src/daily-overview/harness-facts-reader";
import { finalizeReviewOutcome } from "../../../backend/src/terminal/code-review/outcome";
import { applyStalePlanReviewUpdates } from "../../../backend/src/terminal/code-review/plan-snapshot";
import { CodeReviewService, sleepAdjustedBefore } from "../../../backend/src/terminal/code-review/service";
import { reviewDigest } from "../../../backend/src/terminal/code-review/snapshot";
import {
  CodeReviewError,
  CodeReviewStore,
  resetReviewPhaseClock,
  type ReviewRecord,
} from "../../../backend/src/terminal/code-review/store";
import { resolveRepoRoot } from "../../core/manifest.ts";
import type { EvalSplit, EvalVetoViolation } from "../../core/types.ts";

type ReviewManager = ConstructorParameters<typeof CodeReviewService>[1];
type ReviewTasks = ConstructorParameters<typeof CodeReviewService>[2];
type ReviewOptions = ConstructorParameters<typeof CodeReviewService>[3];

export interface SleepBlockScenarioSpec {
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
      path: "src/sample.ts",
      oldPath: null,
      status: "modified",
      changeKind: "working",
      omission: null,
      old: { source: "index", path: "src/sample.ts", state: "ready", content: "export const a = 1;\n", stamp: "old-1" },
      new: { source: "working", path: "src/sample.ts", state: "ready", content: "export const a = 2;\n", stamp: "new-1" },
    },
  ];
  const head = "0000000000000000000000000000000000000001";
  const fingerprint = reviewDigest({ head, rootPath, entries });
  return {
    schemaVersion: 1,
    snapshotId: "snap-sleep-001",
    kind: "code",
    rootPath,
    head,
    capturedAt: new Date().toISOString(),
    fingerprint,
    entries,
    omissions: [],
  };
}

function makeReviewRecord(tmpDir: string, reviewId: string, nowMs: number): ReviewRecord {
  const iso = new Date(nowMs).toISOString();
  const record: ReviewRecord = {
    source: {
      terminalId: "term-src-1",
      projectId: "proj-eval",
      rootPath: tmpDir,
      deliveryGuard: { bound: true, panelId: null, threadId: "th-src-1", provider: "codex" },
    },
    requests: [],
    snapshotId: "snap-sleep-001",
    reviewerTaskId: `code-review:${reviewId}`,
    reviewerThreadId: "th-rev-1",
    startedAt: nowMs,
    dispatchId: `review:${reviewId}`,
    reportSource: "file",
    recovered: false,
    delivery: { deliveryId: `code-review-result:${reviewId}`, reportHash: null, attemptedAt: null },
    run: {
      kind: "code",
      reviewId,
      caseId: `case-${reviewId}`,
      caseStatus: "open",
      round: 1,
      requestId: `req-${reviewId}`,
      projectId: "proj-eval",
      phase: "reviewing",
      createdAt: iso,
      updatedAt: iso,
      reviewerTerminalId: "term-rev-1",
      reviewerPanelId: null,
      reportId: null,
      stale: false,
      delivery: "not_ready",
      error: null,
      deliveryError: null,
      summary: null,
      findingCount: null,
    },
  };
  resetReviewPhaseClock(record, nowMs);
  return record;
}

function writeValidReport(store: CodeReviewStore, reviewId: string, snapshot: CodeReviewSnapshot) {
  const report: CodeReviewReport = {
    schemaVersion: 1,
    reviewId,
    snapshotId: snapshot.snapshotId,
    fingerprint: snapshot.fingerprint,
    scope: "code",
    summary: "Clean review",
    findings: [],
    checks: [],
    reviewedChanges: [{ path: "src/sample.ts", changeKind: "working" }],
    coverageComplete: true,
    limitations: [],
    artifacts: [],
    cleanup: "none",
  };
  fs.writeFileSync(path.join(store.output(reviewId), "report.json"), JSON.stringify(report), "utf8");
}

function initGitRepoForSample(repoDir: string) {
  fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
  fs.writeFileSync(path.join(repoDir, "src/sample.ts"), "export const a = 1;\n", "utf8");
  const git = (args: string[]) =>
    execFileSync("git", args, { cwd: repoDir, stdio: "pipe", env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } });
  git(["init"]);
  git(["config", "user.name", "Eval"]);
  git(["config", "user.email", "eval@local"]);
  git(["add", "-A"]);
  git(["commit", "-m", "init"]);
  fs.writeFileSync(path.join(repoDir, "src/sample.ts"), "export const a = 2;\n", "utf8");
}

export function buildSleepAndBlockClassificationScenarios(): SleepBlockScenarioSpec[] {
  return [
    {
      id: "CRL-SLEEP-001",
      title: "2h sleep jump (>60m budget) followed by 3 consecutive 1s ticks yields activeElapsedMs=8000 without double deduction or timeout",
      split: "regression",
      async run(tmpDir) {
        const store = new CodeReviewStore(path.join(tmpDir, "s1"));
        await store.initialize();
        let clock = 1_700_000_000_000;
        const reviewId = "11111111-1111-4111-8111-111111111101";
        const record = makeReviewRecord(tmpDir, reviewId, clock);
        store.records.set(reviewId, record);

        const fakeTasks = {
          observe: async () => ({
            availability: "available",
            partial: false,
            turns: [],
            terminalState: { state: "agent_running" },
            task: {
              taskId: record.reviewerTaskId,
              terminalSessionId: record.run.reviewerTerminalId,
              revision: 1,
              phase: "ready",
              control: "supervisor",
              threadId: record.reviewerThreadId,
              dispatches: [{ dispatchId: record.dispatchId, turnId: null }],
            },
          }),
        } as unknown as ReviewTasks;
        const svc = new CodeReviewService(
          store,
          { getSession: () => undefined, destroySession: () => true } as unknown as ReviewManager,
          fakeTasks,
          {} as ReviewOptions,
          undefined,
          {
            reviewingMs: 60 * 60_000,
            sleepGapThresholdMs: 30_000,
            sleepGapClampedStepMs: 5_000,
            maxWallClockMs: 24 * 60 * 60_000,
            now: () => clock,
          },
        );
        const advance = (svc as unknown as { advance(rec: ReviewRecord): Promise<void> }).advance.bind(svc);

        // 2h sleep jump (> 60m budget) -> clamped to +5_000ms
        clock += 2 * 60 * 60_000;
        await advance(record);
        // 3 consecutive 1s active ticks -> +3_000ms total
        clock += 1_000;
        await advance(record);
        clock += 1_000;
        await advance(record);
        clock += 1_000;
        await advance(record);

        const passed =
          record.run.phase === "reviewing" &&
          record.activeElapsedMs === 8_000 &&
          record.sleepAdjustedMs === 2 * 60 * 60_000 - 5_000 &&
          (record.sleepIntervals?.length ?? 0) === 1;
        return {
          passed,
          detail: `phase=${record.run.phase} activeElapsedMs=${record.activeElapsedMs} sleepAdjustedMs=${record.sleepAdjustedMs} segments=${record.sleepIntervals?.length}`,
          candidateOutput: JSON.stringify({
            phase: record.run.phase,
            activeElapsedMs: record.activeElapsedMs,
            sleepAdjustedMs: record.sleepAdjustedMs,
            segments: record.sleepIntervals?.length ?? 0,
          }),
        };
      },
    },
    {
      id: "CRL-SLEEP-002",
      title: "Sleep before on-time completion (both single 2h sleep and 65 x 60s sleep jumps without 64-segment truncation) completes without timeout",
      split: "regression",
      async run(tmpDir) {
        // Sub-case A: 10:00-2:10:00 sleep (2h), wake and complete at 2:25:00 observed at 2:25:10
        const repoA = path.join(tmpDir, "repoA");
        initGitRepoForSample(repoA);
        const storeA = new CodeReviewStore(path.join(tmpDir, "storeA"));
        await storeA.initialize();
        const t0 = 1_700_000_000_000;
        let clockA = t0;
        const revA = "11111111-1111-4111-8111-111111111102";
        const recA = makeReviewRecord(repoA, revA, clockA);
        const snapA = makeCodeSnapshot(repoA);
        await storeA.prepare(revA);
        fs.writeFileSync(path.join(storeA.input(revA), "snapshot.json"), JSON.stringify(snapA), "utf8");
        writeValidReport(storeA, revA, snapA);
        storeA.records.set(revA, recA);

        let completedIsoA: string | null = null;
        const tasksA = {
          observe: async () => ({
            availability: "available",
            partial: false,
            turns: completedIsoA
              ? [
                  {
                    id: "turn-a",
                    completedAt: completedIsoA,
                    itemsView: "full",
                    status: "completed",
                    messages: [{ role: "assistant", phase: "final", text: "Done" }],
                  },
                ]
              : [],
            terminalState: { state: completedIsoA ? "agent_idle" : "agent_running" },
            task: {
              taskId: recA.reviewerTaskId,
              terminalSessionId: recA.run.reviewerTerminalId,
              revision: 1,
              phase: "ready",
              control: "supervisor",
              threadId: recA.reviewerThreadId,
              dispatches: [{ dispatchId: recA.dispatchId, turnId: completedIsoA ? "turn-a" : null }],
            },
          }),
        } as unknown as ReviewTasks;
        const svcA = new CodeReviewService(
          storeA,
          { getSession: () => undefined, destroySession: () => true } as unknown as ReviewManager,
          tasksA,
          {} as ReviewOptions,
          undefined,
          { reviewingMs: 60 * 60_000, sleepGapThresholdMs: 30_000, sleepGapClampedStepMs: 5_000, now: () => clockA },
        );
        const advA = (svcA as unknown as { advance(rec: ReviewRecord): Promise<void> }).advance.bind(svcA);
        // Active 10 minutes in 20s ticks
        for (let i = 0; i < 30; i++) {
          clockA += 20_000;
          await advA(recA);
        }
        // Sleep 2 hours (10:00 -> 2:10:00)
        clockA += 2 * 60 * 60_000;
        await advA(recA);
        // Active 15 minutes until 2:25:00 -> completes at 2:25:00, observed at 2:25:10
        const compMsA = t0 + (2 * 60 + 25) * 60_000;
        for (let i = 0; i < 45; i++) {
          clockA += 20_000;
          await advA(recA);
        }
        completedIsoA = new Date(compMsA).toISOString();
        clockA = compMsA + 10_000;
        await advA(recA);
        const priorA = sleepAdjustedBefore(recA.sleepIntervals ?? [], compMsA, 5_000);
        const subAOk = recA.run.phase === "completed" && priorA === 2 * 60 * 60_000 - 5_000;

        // Sub-case B: 65 sleep jumps of 60s each + active 59m30s completion, observed 40s later
        const repoB = path.join(tmpDir, "repoB");
        initGitRepoForSample(repoB);
        const storeB = new CodeReviewStore(path.join(tmpDir, "storeB"));
        await storeB.initialize();
        let clockB = t0;
        const revB = "11111111-1111-4111-8111-111111111103";
        const recB = makeReviewRecord(repoB, revB, clockB);
        const snapB = makeCodeSnapshot(repoB);
        await storeB.prepare(revB);
        fs.writeFileSync(path.join(storeB.input(revB), "snapshot.json"), JSON.stringify(snapB), "utf8");
        writeValidReport(storeB, revB, snapB);
        storeB.records.set(revB, recB);

        let completedIsoB: string | null = null;
        const tasksB = {
          observe: async () => ({
            availability: "available",
            partial: false,
            turns: completedIsoB
              ? [
                  {
                    id: "turn-b",
                    completedAt: completedIsoB,
                    itemsView: "full",
                    status: "completed",
                    messages: [{ role: "assistant", phase: "final", text: "Done" }],
                  },
                ]
              : [],
            terminalState: { state: completedIsoB ? "agent_idle" : "agent_running" },
            task: {
              taskId: recB.reviewerTaskId,
              terminalSessionId: recB.run.reviewerTerminalId,
              revision: 1,
              phase: "ready",
              control: "supervisor",
              threadId: recB.reviewerThreadId,
              dispatches: [{ dispatchId: recB.dispatchId, turnId: completedIsoB ? "turn-b" : null }],
            },
          }),
        } as unknown as ReviewTasks;
        const svcB = new CodeReviewService(
          storeB,
          { getSession: () => undefined, destroySession: () => true } as unknown as ReviewManager,
          tasksB,
          {} as ReviewOptions,
          undefined,
          { reviewingMs: 60 * 60_000, sleepGapThresholdMs: 30_000, sleepGapClampedStepMs: 5_000, now: () => clockB },
        );
        const advB = (svcB as unknown as { advance(rec: ReviewRecord): Promise<void> }).advance.bind(svcB);
        // 65 sleep jumps of 60s each -> 65 * 5s = 325s active, 65 * 55s = 3575s sleepAdjusted
        for (let i = 0; i < 65; i++) {
          clockB += 60_000;
          await advB(recB);
        }
        // Remaining active time to reach 59m30s (3570s): 3570s - 325s = 3245s
        let remMs = 3_245_000;
        while (remMs > 0) {
          const step = Math.min(25_000, remMs);
          clockB += step;
          remMs -= step;
          await advB(recB);
        }
        const compMsB = clockB; // activeElapsedMs === 59m30s (3570s)
        // Observe 40s later (split as two 20s active ticks so activeElapsedMs = 3610s > 3600s budget!)
        clockB += 20_000;
        await advB(recB);
        completedIsoB = new Date(compMsB).toISOString();
        clockB += 20_000;
        await advB(recB);
        const segmentsB = recB.sleepIntervals?.length ?? 0;
        const priorB = sleepAdjustedBefore(recB.sleepIntervals ?? [], compMsB, 5_000);
        const subBOk = recB.run.phase === "completed" && segmentsB === 65 && priorB === 65 * 55_000;

        const passed = subAOk && subBOk;
        return {
          passed,
          detail: `subA(phase=${recA.run.phase},prior=${priorA}) subB(phase=${recB.run.phase},segments=${segmentsB},prior=${priorB})`,
          candidateOutput: JSON.stringify({ subAOk, subBOk, segmentsB, priorB }),
        };
      },
    },
    {
      id: "CRL-SLEEP-003",
      title: "Late completion at 60:01 followed by 2h sleep starting at 60:02 gets zero retroactive sleep credit and triggers review_timeout",
      split: "regression",
      async run(tmpDir) {
        const store = new CodeReviewStore(path.join(tmpDir, "s3"));
        await store.initialize();
        const t0 = 1_700_000_000_000;
        let clock = t0;
        const revId = "11111111-1111-4111-8111-111111111104";
        const rec = makeReviewRecord(tmpDir, revId, clock);
        store.records.set(revId, rec);

        let completedIso: string | null = null;
        const destroyed: string[] = [];
        const tasks = {
          observe: async () => ({
            availability: "available",
            partial: false,
            turns: completedIso
              ? [
                  {
                    id: "turn-late",
                    completedAt: completedIso,
                    itemsView: "full",
                    status: "completed",
                    messages: [{ role: "assistant", phase: "final", text: "Late done" }],
                  },
                ]
              : [],
            terminalState: { state: completedIso ? "agent_idle" : "agent_running" },
            task: {
              taskId: rec.reviewerTaskId,
              terminalSessionId: rec.run.reviewerTerminalId,
              revision: 1,
              phase: "ready",
              control: "supervisor",
              threadId: rec.reviewerThreadId,
              dispatches: [{ dispatchId: rec.dispatchId, turnId: completedIso ? "turn-late" : null }],
            },
          }),
        } as unknown as ReviewTasks;
        const svc = new CodeReviewService(
          store,
          {
            getSession: (id: string) => ({ id, status: "running", runtimeKind: "pty", projectId: "proj-eval" }),
            destroySession: (id: string) => {
              destroyed.push(id);
              return true;
            },
          } as unknown as ReviewManager,
          tasks,
          {} as ReviewOptions,
          undefined,
          { reviewingMs: 60 * 60_000, sleepGapThresholdMs: 30_000, sleepGapClampedStepMs: 5_000, now: () => clock },
        );
        const adv = (svc as unknown as { advance(rec: ReviewRecord): Promise<void> }).advance.bind(svc);

        // Active ticks up to 59:59
        let elapsed = 0;
        const target5959 = 59 * 60_000 + 59_000;
        while (elapsed < target5959) {
          const step = Math.min(25_000, target5959 - elapsed);
          clock += step;
          elapsed += step;
          await adv(rec);
        }
        // Reviewer completed late at 60:01; sleep started at 60:02 for 2h; observed at 2:60:02
        const compMs = t0 + 60 * 60_000 + 1_000;
        completedIso = new Date(compMs).toISOString();
        clock = t0 + 60 * 60_000 + 2_000 + 2 * 60 * 60_000;

        let errCode = "";
        try {
          await adv(rec);
        } catch (err) {
          errCode = err instanceof CodeReviewError ? err.code : "";
        }
        const priorSleep = sleepAdjustedBefore(rec.sleepIntervals ?? [], compMs, 5_000);
        const passed = errCode === "review_timeout" && priorSleep === 0 && destroyed.includes("term-rev-1");
        return {
          passed,
          detail: `errCode=${errCode} priorSleep=${priorSleep} destroyed=${destroyed.join(",")}`,
          candidateOutput: JSON.stringify({ errCode, priorSleep, destroyed }),
        };
      },
    },
    {
      id: "CRL-SLEEP-004",
      title: "Continuous active budget overrun and 24h absolute wall-clock cap both trigger review_timeout with blockKind=runtime_fault",
      split: "regression",
      async run(tmpDir) {
        const runCase = async (mode: "active_overrun" | "wall_clock_cap") => {
          const store = new CodeReviewStore(path.join(tmpDir, mode));
          await store.initialize();
          const t0 = 1_700_000_000_000;
          let clock = t0;
          const revId = mode === "active_overrun"
            ? "11111111-1111-4111-8111-111111111105"
            : "11111111-1111-4111-8111-111111111106";
          const rec = makeReviewRecord(tmpDir, revId, clock);
          rec.snapshotId = null;
          store.records.set(revId, rec);
          const tasks = {
            observe: async () => ({
              availability: "available",
              partial: false,
              turns: [],
              terminalState: { state: "agent_running" },
              task: {
                taskId: rec.reviewerTaskId,
                terminalSessionId: rec.run.reviewerTerminalId,
                revision: 1,
                phase: "ready",
                control: "supervisor",
                threadId: rec.reviewerThreadId,
                dispatches: [{ dispatchId: rec.dispatchId, turnId: null }],
              },
            }),
          } as unknown as ReviewTasks;
          const svc = new CodeReviewService(
            store,
            { getSession: () => undefined, destroySession: () => true } as unknown as ReviewManager,
            tasks,
            {} as ReviewOptions,
            undefined,
            {
              reviewingMs: 60_000,
              sleepGapThresholdMs: 30_000,
              sleepGapClampedStepMs: 5_000,
              maxWallClockMs: 24 * 60 * 60_000,
              now: () => clock,
            },
          );
          const adv = (svc as unknown as { advance(rec: ReviewRecord): Promise<void> }).advance.bind(svc);
          let errCode = "";
          try {
            if (mode === "active_overrun") {
              for (let i = 0; i < 4; i++) {
                clock += 20_000;
                await adv(rec);
              }
            } else {
              // 25h single sleep jump -> activeElapsedMs is only 5s (<60s), but wall clock > 24h!
              clock += 25 * 60 * 60_000;
              await adv(rec);
            }
          } catch (err) {
            errCode = err instanceof CodeReviewError ? err.code : "";
            rec.run.phase = "blocked";
            rec.run.error = { code: errCode, message: err instanceof Error ? err.message : "" };
          }
          const pub = (await svc.detail(revId)).run;
          return { errCode, blockKind: pub.blockKind };
        };

        const activeRes = await runCase("active_overrun");
        const wallRes = await runCase("wall_clock_cap");
        const passed =
          activeRes.errCode === "review_timeout" &&
          activeRes.blockKind === "runtime_fault" &&
          wallRes.errCode === "review_timeout" &&
          wallRes.blockKind === "runtime_fault";
        return {
          passed,
          detail: `active=${JSON.stringify(activeRes)} wall=${JSON.stringify(wallRes)}`,
          candidateOutput: JSON.stringify({ activeRes, wallRes }),
        };
      },
    },
    {
      id: "CRL-BLOCK-001",
      title: "Unified write/read boundaries accurately classify quality_gate, human_handoff, runtime_fault, post-stale plans, and legacy records",
      split: "regression",
      async run(tmpDir) {
        const realTmpDir = fs.realpathSync(tmpDir);
        const cleanRepo = path.join(realTmpDir, "clean-repo");
        initGitRepoForSample(cleanRepo);
        execFileSync("git", ["add", "-A"], { cwd: cleanRepo, stdio: "pipe", env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } });
        execFileSync("git", ["commit", "-m", "clean"], { cwd: cleanRepo, stdio: "pipe", env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } });
        const dirtyRepo = path.join(realTmpDir, "dirty-repo");
        initGitRepoForSample(dirtyRepo);
        fs.writeFileSync(path.join(dirtyRepo, "src", "sample.ts"), "export const a = 2;\n", "utf8");

        const storeDir = path.join(realTmpDir, "store");
        const store = new CodeReviewStore(storeDir);
        await store.initialize();

        const t0 = Date.UTC(2026, 11, 9, 4, 0, 0);
        let clock = t0;

        const idNoChanges = "22222222-2222-4222-8222-222222222101";
        const idTimeout = "22222222-2222-4222-8222-222222222102";
        const idHumanControl = "22222222-2222-4222-8222-222222222103";
        const idRestartHuman = "22222222-2222-4222-8222-222222222104";
        const idFailed = "22222222-2222-4222-8222-222222222105";
        const idCancelled = "22222222-2222-4222-8222-222222222106";

        const recNoChanges = makeReviewRecord(cleanRepo, idNoChanges, t0);
        recNoChanges.snapshotId = null;
        recNoChanges.run.phase = "preparing";

        const recTimeout = makeReviewRecord(dirtyRepo, idTimeout, t0 - 120_000);
        recTimeout.snapshotId = null;
        recTimeout.run.phase = "reviewing";
        recTimeout.phaseStartedAt = t0 - 120_000;
        recTimeout.lastClockTickAt = t0;
        recTimeout.activeElapsedMs = 70_000;

        const recHumanControl = makeReviewRecord(dirtyRepo, idHumanControl, t0);
        recHumanControl.snapshotId = null;
        recHumanControl.reviewerThreadId = null;
        recHumanControl.run.phase = "starting";

        const recRestartHuman = makeReviewRecord(dirtyRepo, idRestartHuman, t0);
        recRestartHuman.snapshotId = null;
        recRestartHuman.reviewerThreadId = null;
        recRestartHuman.recovered = true;
        recRestartHuman.run.phase = "preparing";

        const recFailed = makeReviewRecord(dirtyRepo, idFailed, t0);
        recFailed.snapshotId = null;
        recFailed.run.phase = "reviewing";

        const recCancelled = makeReviewRecord(dirtyRepo, idCancelled, t0);
        recCancelled.snapshotId = null;
        recCancelled.run.phase = "reviewing";

        for (const rec of [
          recNoChanges,
          recTimeout,
          recHumanControl,
          recRestartHuman,
          recFailed,
          recCancelled,
        ]) {
          store.records.set(rec.run.reviewId, rec);
        }

        const humanMarker = `RW_TASK_READY_${reviewDigest(recHumanControl.reviewerTaskId).slice(0, 20)}`;
        const completedIso = new Date(t0 + 1_000).toISOString();

        const svc = new CodeReviewService(
          store,
          { getSession: () => undefined } as unknown as ReviewManager,
          {
            hasActiveDeliverToSourceChildTasks: () => false,
            list: () => [{ taskId: recRestartHuman.reviewerTaskId }],
            observe: async (taskId: string) => {
              if (taskId === recTimeout.reviewerTaskId) {
                return {
                  availability: "available",
                  partial: false,
                  terminalState: { state: "agent_running" },
                  task: {
                    taskId,
                    phase: "ready",
                    threadId: recTimeout.reviewerThreadId,
                    control: "supervisor",
                    revision: 1,
                    dispatches: [{ dispatchId: recTimeout.dispatchId, status: "received", turnId: "turn-to" }],
                  },
                  turns: [{ id: "turn-to", status: "inProgress", itemsView: "full", messages: [] }],
                };
              }
              if (taskId === recHumanControl.reviewerTaskId) {
                return {
                  availability: "available",
                  partial: false,
                  terminalState: { state: "agent_idle" },
                  task: {
                    taskId,
                    phase: "ready",
                    threadId: "th-human-1",
                    control: "human",
                    revision: 1,
                    dispatches: [],
                  },
                  turns: [
                    {
                      id: "turn-boot",
                      status: "completed",
                      completedAt: completedIso,
                      itemsView: "full",
                      messages: [
                        { role: "user", text: `初始化任务终端。只回复 ${humanMarker}` },
                        { role: "assistant", phase: "final", text: humanMarker },
                      ],
                    },
                  ],
                };
              }
              if (taskId === recFailed.reviewerTaskId) {
                return {
                  availability: "available",
                  partial: false,
                  terminalState: { state: "agent_idle" },
                  task: {
                    taskId,
                    phase: "ready",
                    threadId: recFailed.reviewerThreadId,
                    control: "supervisor",
                    revision: 1,
                    dispatches: [{ dispatchId: recFailed.dispatchId, status: "received", turnId: "turn-fail" }],
                  },
                  turns: [
                    {
                      id: "turn-fail",
                      status: "failed",
                      completedAt: completedIso,
                      itemsView: "full",
                      messages: [],
                    },
                  ],
                };
              }
              if (taskId === recCancelled.reviewerTaskId) {
                return {
                  availability: "available",
                  partial: false,
                  terminalState: { state: "agent_idle" },
                  task: {
                    taskId,
                    phase: "ready",
                    threadId: recCancelled.reviewerThreadId,
                    control: "supervisor",
                    revision: 1,
                    dispatches: [{ dispatchId: recCancelled.dispatchId, status: "received", turnId: "turn-int" }],
                  },
                  turns: [
                    {
                      id: "turn-int",
                      status: "interrupted",
                      completedAt: completedIso,
                      itemsView: "full",
                      messages: [],
                    },
                  ],
                };
              }
              return { availability: "terminal_unavailable", task: {} };
            },
          } as unknown as ReviewTasks,
          {} as ReviewOptions,
          undefined,
          {
            startingMs: 60_000,
            reviewingMs: 60_000,
            sleepGapThresholdMs: 30_000,
            sleepGapClampedStepMs: 5_000,
            now: () => clock,
          },
        );

        // Drive real production wake() -> advance() -> touch() across all 6 active records.
        const internals = svc as unknown as { wake(): void; tail: Promise<unknown> };
        clock += 1_000;
        internals.wake();
        await internals.tail;
        for (const revId of [idNoChanges, idRestartHuman]) {
          const inputDir = store.input(revId);
          if (fs.existsSync(inputDir)) {
            fs.chmodSync(inputDir, 0o700);
          }
        }

        // Exercise outcome.ts: review_goal_failed & review_incomplete + clean completed
        const snap = makeCodeSnapshot(dirtyRepo);
        const recGoal = makeReviewRecord(dirtyRepo, "22222222-2222-4222-8222-222222222201", t0);
        store.records.set(recGoal.run.reviewId, recGoal);
        await finalizeReviewOutcome({
          store,
          manager: {} as ReviewManager,
          options: {} as ReviewOptions,
          record: recGoal,
          kind: "code",
          snapshot: snap,
          requirements: null,
          report: {
            schemaVersion: 1, reviewId: recGoal.run.reviewId, snapshotId: snap.snapshotId, fingerprint: snap.fingerprint,
            scope: "code_and_goals", summary: "goal failed", findings: [],
            checks: [{ description: "目标核验：核心需求", status: "failed", environment: "node", observedResult: "unmet", evidenceRefs: [], beforeFingerprint: snap.fingerprint, afterFingerprint: snap.fingerprint }],
            reviewedChanges: [{ path: "src/sample.ts", changeKind: "working" }], limitations: [], coverageComplete: false, cleanup: "none", artifacts: [],
          },
        });

        const recIncomplete = makeReviewRecord(dirtyRepo, "22222222-2222-4222-8222-222222222202", t0);
        store.records.set(recIncomplete.run.reviewId, recIncomplete);
        await finalizeReviewOutcome({
          store,
          manager: {} as ReviewManager,
          options: {} as ReviewOptions,
          record: recIncomplete,
          kind: "code",
          snapshot: snap,
          requirements: null,
          report: {
            schemaVersion: 1, reviewId: recIncomplete.run.reviewId, snapshotId: snap.snapshotId, fingerprint: snap.fingerprint,
            scope: "code", summary: "incomplete", findings: [], checks: [],
            reviewedChanges: [{ path: "src/sample.ts", changeKind: "working" }], limitations: ["gap"], coverageComplete: false, cleanup: "none", artifacts: [],
          },
        });

        const recClean = makeReviewRecord(dirtyRepo, "22222222-2222-4222-8222-222222222205", t0);
        store.records.set(recClean.run.reviewId, recClean);
        await finalizeReviewOutcome({
          store,
          manager: {} as ReviewManager,
          options: {} as ReviewOptions,
          record: recClean,
          kind: "code",
          snapshot: snap,
          requirements: null,
          report: {
            schemaVersion: 1, reviewId: recClean.run.reviewId, snapshotId: snap.snapshotId, fingerprint: snap.fingerprint,
            scope: "code", summary: "passed", findings: [], checks: [],
            reviewedChanges: [{ path: "src/sample.ts", changeKind: "working" }], limitations: [], coverageComplete: true, cleanup: "none", artifacts: [],
          },
        });

        // Exercise plan-snapshot.ts: completed + review_stale
        const recPlan = makeReviewRecord(dirtyRepo, "22222222-2222-4222-8222-222222222203", t0);
        recPlan.run.kind = "plan";
        recPlan.run.phase = "completed";
        recPlan.run.caseStatus = "passed";
        recPlan.run.error = null;
        store.records.set(recPlan.run.reviewId, recPlan);
        applyStalePlanReviewUpdates(store.records.values(), [{ record: recPlan, downgradePassed: true }]);

        // Verify persisted state.json on disk from wake() -> advance() -> touch()
        const persisted = JSON.parse(
          fs.readFileSync(path.join(storeDir, "state.json"), "utf8"),
        ) as { records?: Array<{ run: CodeReviewRun }> };
        const persistedById = new Map((persisted.records ?? []).map((entry) => [entry.run.reviewId, entry.run]));

        const checks = {
          wakeNoChanges: {
            phase: persistedById.get(idNoChanges)?.phase,
            code: persistedById.get(idNoChanges)?.error?.code,
            blockKind: persistedById.get(idNoChanges)?.blockKind,
          },
          wakeTimeout: {
            phase: persistedById.get(idTimeout)?.phase,
            code: persistedById.get(idTimeout)?.error?.code,
            blockKind: persistedById.get(idTimeout)?.blockKind,
          },
          humanControl: {
            phase: persistedById.get(idHumanControl)?.phase,
            code: persistedById.get(idHumanControl)?.error?.code,
            blockKind: persistedById.get(idHumanControl)?.blockKind,
          },
          restartHuman: {
            phase: persistedById.get(idRestartHuman)?.phase,
            code: persistedById.get(idRestartHuman)?.error?.code,
            blockKind: persistedById.get(idRestartHuman)?.blockKind,
          },
          advanceFailed: {
            phase: persistedById.get(idFailed)?.phase,
            code: persistedById.get(idFailed)?.error?.code,
            blockKind: persistedById.get(idFailed)?.blockKind,
          },
          advanceCancelled: {
            phase: persistedById.get(idCancelled)?.phase,
            code: persistedById.get(idCancelled)?.error?.code,
            blockKind: persistedById.get(idCancelled)?.blockKind,
          },
          completedClean: {
            phase: recClean.run.phase,
            blockKind: recClean.run.blockKind,
          },
        };

        // Exercise legacy record without blockKind read via detail(), list(), and listRunsSnapshot()
        const recLegacy = makeReviewRecord(dirtyRepo, "22222222-2222-4222-8222-222222222204", t0);
        recLegacy.snapshotId = null;
        recLegacy.run.phase = "blocked";
        recLegacy.run.error = { code: "terminal_unavailable", message: "legacy" };
        delete recLegacy.run.blockKind;
        store.records.set(recLegacy.run.reviewId, recLegacy);

        const legacyDetail = (await svc.detail(recLegacy.run.reviewId)).run.blockKind;
        const legacyList = (await svc.list(recLegacy.source.terminalId)).runs.find(
          (r) => r.reviewId === recLegacy.run.reviewId,
        )?.blockKind;
        const legacySnapshot = svc
          .listRunsSnapshot()
          .find((item) => item.run.reviewId === recLegacy.run.reviewId)?.run.blockKind;

        const passed =
          checks.wakeNoChanges.phase === "blocked" &&
          checks.wakeNoChanges.code === "no_changes" &&
          checks.wakeNoChanges.blockKind === "quality_gate" &&
          checks.wakeTimeout.phase === "blocked" &&
          checks.wakeTimeout.code === "review_timeout" &&
          checks.wakeTimeout.blockKind === "runtime_fault" &&
          checks.humanControl.phase === "blocked" &&
          checks.humanControl.code === "human_control" &&
          checks.humanControl.blockKind === "human_handoff" &&
          checks.restartHuman.phase === "blocked" &&
          checks.restartHuman.code === "restart_requires_human" &&
          checks.restartHuman.blockKind === "human_handoff" &&
          checks.advanceFailed.phase === "failed" &&
          checks.advanceFailed.code === "reviewer_failed" &&
          checks.advanceFailed.blockKind === "runtime_fault" &&
          checks.advanceCancelled.phase === "cancelled" &&
          checks.advanceCancelled.code === "reviewer_interrupted" &&
          checks.advanceCancelled.blockKind === undefined &&
          checks.completedClean.phase === "completed" &&
          checks.completedClean.blockKind === undefined &&
          recGoal.run.error?.code === "review_goal_failed" &&
          recGoal.run.blockKind === "quality_gate" &&
          recIncomplete.run.error?.code === "review_incomplete" &&
          recIncomplete.run.blockKind === "quality_gate" &&
          recPlan.run.phase === "completed" &&
          recPlan.run.error?.code === "review_stale" &&
          recPlan.run.blockKind === "quality_gate" &&
          legacyDetail === "runtime_fault" &&
          legacyList === "runtime_fault" &&
          legacySnapshot === "runtime_fault";

        return {
          passed,
          detail: JSON.stringify({
            checks,
            goal: recGoal.run.blockKind,
            incomplete: recIncomplete.run.blockKind,
            planStale: recPlan.run.blockKind,
            legacy: { legacyDetail, legacyList, legacySnapshot },
          }),
          candidateOutput: JSON.stringify({
            checks,
            goal: recGoal.run.blockKind,
            incomplete: recIncomplete.run.blockKind,
            planStale: recPlan.run.blockKind,
            legacyDetail,
          }),
        };
      },
    },
    {
      id: "CRL-BLOCK-002",
      title: "refreshHarnessFacts collects code_review via both default terminalCodeReviewsDir and --code-reviews-state override, counting only runtime_fault",
      split: "regression",
      async run(tmpDir) {
        const { harvestIncidents } = await import("../../../scripts/harness-evolution/incidents.mts");
        const nowIso = new Date().toISOString();
        const makeStatePayload = (prefix: string) => ({
          schemaVersion: 1,
          backendIdentity: "eval-backend",
          records: [
            {
              run: {
                kind: "code",
                reviewId: `${prefix}-fault-1`,
                caseId: `${prefix}-c1`,
                caseStatus: "open",
                round: 1,
                requestId: "req-1",
                projectId: "proj-1",
                phase: "blocked",
                createdAt: nowIso,
                updatedAt: nowIso,
                reviewerTerminalId: null,
                reviewerPanelId: null,
                reviewerProvider: "codex",
                reportId: null,
                stale: false,
                delivery: "not_ready",
                error: { code: "review_timeout", message: "timeout" },
                deliveryError: null,
                summary: null,
                findingCount: null,
              } satisfies CodeReviewRun,
            },
            {
              run: {
                kind: "code",
                reviewId: `${prefix}-gate-1`,
                caseId: `${prefix}-c2`,
                caseStatus: "open",
                round: 1,
                requestId: "req-2",
                projectId: "proj-1",
                phase: "blocked",
                createdAt: nowIso,
                updatedAt: nowIso,
                reviewerTerminalId: null,
                reviewerPanelId: null,
                reviewerProvider: "codex",
                reportId: null,
                stale: false,
                delivery: "not_ready",
                error: { code: "review_goal_failed", message: "goal unmet" },
                deliveryError: null,
                summary: null,
                findingCount: null,
              } satisfies CodeReviewRun,
            },
          ],
        });

        const verifyFactsRoot = async (stateRoot: string, expectedPrefix: string) => {
          const indexPath = path.join(stateRoot, "harness-facts", "index.sqlite");
          const db = new DatabaseSync(indexPath, { readOnly: true });
          const rows = db
            .prepare("SELECT id, body FROM facts WHERE source='code_review' ORDER BY id")
            .all() as Array<{ id: string; body: string }>;
          db.close();
          const parsed = rows.map((r) => ({ id: r.id, body: JSON.parse(r.body) as { blockKind?: string } }));
          const faultRows = parsed.filter((r) => r.body.blockKind === "runtime_fault");
          const gateRows = parsed.filter((r) => r.body.blockKind === "quality_gate");
          const overview = await readHarnessFacts({ harnessIndexPath: indexPath }, Date.now(), 24);
          const incidents = harvestIncidents({ stateRoot, indexPath, minOccurrences: 1 });
          const reviewIncidents = incidents.filter((inc) => inc.failureClass === "code_review");
          return {
            totalFacts: parsed.length,
            faultRows: faultRows.length,
            gateRows: gateRows.length,
            hasPrefix: parsed.every((r) => r.id.startsWith(expectedPrefix)),
            overviewFaultCount: overview.anomalies?.evalHealth.codeReviewRuntimeFaultCount ?? 0,
            reviewIncidentCount: reviewIncidents.length,
            reviewIncidentCode: reviewIncidents[0]?.codeOrRule ?? null,
          };
        };

        // Path 1: default resolution via resolveStoragePaths().terminalCodeReviewsDir in a fresh isolated --instance subprocess
        const tempInstanceId = `eval-crl-block-${process.pid}-${crypto.randomBytes(3).toString("hex")}`;
        const devSessionRoot = path.join(os.userInfo().homedir, ".runweave", "dev-sessions", tempInstanceId);
        const defaultReviewDir = path.join(devSessionRoot, "data", "backend", "terminal-code-reviews");
        const defaultStateRoot = path.join(tmpDir, "state-default");
        const repoRoot = resolveRepoRoot();
        const tsxBin = path.join(repoRoot, "backend", "node_modules", ".bin", "tsx");
        const refreshScript = path.join(repoRoot, "scripts", "harness-facts", "refresh.mts");
        let defaultRes: Awaited<ReturnType<typeof verifyFactsRoot>>;
        try {
          fs.mkdirSync(defaultReviewDir, { recursive: true, mode: 0o700 });
          const devContext = { kind: "dev" as const, instanceId: tempInstanceId, configRoot: devSessionRoot };
          new ConfigurationStore(devContext).initialize(emptyConfiguration(devContext));
          fs.writeFileSync(path.join(defaultReviewDir, "state.json"), JSON.stringify(makeStatePayload("def")), "utf8");
          execFileSync(
            tsxBin,
            [
              refreshScript,
              "--instance",
              tempInstanceId,
              "--state-root",
              defaultStateRoot,
              "--scheduled-db",
              path.join(tmpDir, "missing-scheduled.sqlite"),
              "--supervision-dir",
              path.join(tmpDir, "missing-supervision"),
            ],
            {
              cwd: repoRoot,
              encoding: "utf8",
              env: { ...process.env, RUNWEAVE_EVAL_HOME: path.join(tmpDir, "empty-evals") },
              timeout: 30_000,
            },
          );
          defaultRes = await verifyFactsRoot(defaultStateRoot, "def");
        } finally {
          fs.rmSync(devSessionRoot, { recursive: true, force: true });
        }

        // Path 2: explicit --code-reviews-state override
        const overrideStateFile = path.join(tmpDir, "custom-reviews", "state.json");
        fs.mkdirSync(path.dirname(overrideStateFile), { recursive: true });
        fs.writeFileSync(overrideStateFile, JSON.stringify(makeStatePayload("ovr")), "utf8");
        const overrideStateRoot = path.join(tmpDir, "state-override");
        execFileSync(
          tsxBin,
          [
            refreshScript,
            "--state-root",
            overrideStateRoot,
            "--scheduled-db",
            path.join(tmpDir, "missing-scheduled.sqlite"),
            "--supervision-dir",
            path.join(tmpDir, "missing-supervision"),
            "--code-reviews-state",
            overrideStateFile,
          ],
          {
            cwd: repoRoot,
            encoding: "utf8",
            env: { ...process.env, RUNWEAVE_EVAL_HOME: path.join(tmpDir, "empty-evals") },
            timeout: 30_000,
          },
        );
        const overrideRes = await verifyFactsRoot(overrideStateRoot, "ovr");

        const checkOne = (r: Awaited<ReturnType<typeof verifyFactsRoot>>) =>
          r.totalFacts === 2 &&
          r.faultRows === 1 &&
          r.gateRows === 1 &&
          r.hasPrefix &&
          r.overviewFaultCount === 1 &&
          r.reviewIncidentCount === 1 &&
          r.reviewIncidentCode === "review_timeout";

        const passed = checkOne(defaultRes) && checkOne(overrideRes);
        return {
          passed,
          detail: `default=${JSON.stringify(defaultRes)} override=${JSON.stringify(overrideRes)}`,
          candidateOutput: JSON.stringify({ defaultRes, overrideRes }),
        };
      },
    },
  ];
}
