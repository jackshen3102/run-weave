import crypto, { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { recordToFtsRow } from "../../../backend/src/experience/fts-index";
import {
  applyReconciliationDecision,
  areRecordsMergeCompatible,
} from "../../../backend/src/experience/reconciliation";
import {
  applyRevalidationVerdict,
  screenDriftedRecords,
} from "../../../backend/src/experience/revalidation";
import { ExperienceService } from "../../../backend/src/experience/service";
import { withExperienceStore } from "../../../backend/src/experience/storage";
import type { ExperienceRecord } from "../../../packages/shared/src/experience";
import { performance } from "node:perf_hooks";
import type {
  EvalCase,
  EvalTrialRecord,
  SuiteExecutionContext,
} from "../../core/types.ts";
import type { ClonedExperienceStoreHandle } from "./db-clone.ts";

const SUITE_DIR = path.dirname(fileURLToPath(import.meta.url));

export interface ReconRecordDraft {
  id: string;
  title: string;
  triggers: string[][];
  applicability: string;
  avoid: string[];
  actions: string[];
}

interface ReconciliationSample {
  id: string;
  kind: "compatibility_guard" | "apply_decision" | "apply_decision_blocked_by_guard";
  expectedCompatible: boolean;
  expectedAction: "KEEP_BOTH" | "CONSOLIDATE_EVOLVED" | "MERGE_DUPLICATE" | "SUPERSEDE_WRONG_PREMISE";
  expectedBlockReason?: string;
  orthogonalRulesRequired?: string[];
  left: ReconRecordDraft;
  right: ReconRecordDraft;
}

interface GitDiffSample {
  id: string;
  category: "still_valid" | "evolved" | "resolved" | "uncertain";
  targetRecordId: string;
  anchorPath: string;
  symbol: string;
  expectedFinalState: "active" | "retired" | "needs_revalidation";
  updatedTitle?: string;
  driftKind?: "deleted_anchor_path" | "symbol_or_phrase_modified";
  reason: string;
}

interface ReconcileGitDiffData {
  reconciliationCases: ReconciliationSample[];
  gitDiffRevalidationCases: GitDiffSample[];
}

function sha256Hex(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

export function buildSyntheticRecord(
  draft: ReconRecordDraft & {
    verification?: string[];
    anchors?: { paths: string[]; symbols: string[]; errorPhrases: string[] };
    verifiedAtCommit?: string;
  },
  repositoryId: string,
  namespace: string,
): ExperienceRecord {
  const now = new Date().toISOString();
  const expiresAt = new Date(Date.now() + 180 * 86_400_000).toISOString();
  const archiveText = [
    JSON.stringify({
      kind: "agent.tool.requested",
      toolName: "run_command",
      text: "pnpm --dir backend exec tsc --noEmit",
    }),
    JSON.stringify({
      kind: "agent.tool.completed",
      toolName: "run_command",
      text: "pnpm --dir backend exec tsc --noEmit -> exit 0",
    }),
  ].join("\n");
  return {
    id: draft.id,
    repositoryId,
    namespace,
    revision: randomUUID(),
    state: "active",
    title: draft.title,
    triggers: draft.triggers,
    applicability: draft.applicability,
    avoid: draft.avoid,
    actions: draft.actions,
    verification: draft.verification ?? ["pnpm --dir backend exec tsc --noEmit 退出码 0"],
    evidence: [
      {
        path: `/nonexistent/eval-evidence/${draft.id}.jsonl`,
        startLine: 1,
        endLine: 1,
        note: "eval synthetic runtime evidence",
        sha256: "0".repeat(64),
        archived: { text: archiveText, sha256: sha256Hex(archiveText) },
      },
    ],
    ...(draft.anchors ? { anchors: draft.anchors } : {}),
    ...(draft.verifiedAtCommit ? { verifiedAtCommit: draft.verifiedAtCommit } : {}),
    updatedAt: now,
    expiresAt,
  };
}

export function insertRecordIntoClone(
  clone: ClonedExperienceStoreHandle,
  record: ExperienceRecord,
): void {
  const dir = path.dirname(clone.clonedDbPath);
  withExperienceStore(dir, (store) =>
    store.transaction(() => {
      store.put("revisions", record.revision, record);
      store.put("records", record.id, record);
      store.upsertFtsRow(recordToFtsRow(record));
    }),
  );
}

function loadReconcileGitDiffData(): ReconcileGitDiffData {
  return JSON.parse(
    fs.readFileSync(path.join(SUITE_DIR, "cases", "reconcile-gitdiff.json"), "utf8"),
  ) as ReconcileGitDiffData;
}

export async function runReconciliationBatch(
  evalCase: EvalCase,
  trialIndex: number,
  totalTrials: number,
  ctx: SuiteExecutionContext,
  clone: ClonedExperienceStoreHandle,
): Promise<EvalTrialRecord[]> {
  const { reconciliationCases } = loadReconcileGitDiffData();
  const service = new ExperienceService(clone.storage);
  const trials: EvalTrialRecord[] = [];

  for (const item of reconciliationCases) {
    const startedAt = new Date().toISOString();
    const t0 = performance.now();
    const leftRec = buildSyntheticRecord(item.left, clone.repositoryId, clone.storage.namespace);
    const rightRec = buildSyntheticRecord(item.right, clone.repositoryId, clone.storage.namespace);
    const compat = areRecordsMergeCompatible(leftRec, rightRec);

    let passed = compat.compatible === item.expectedCompatible;
    let detail = `areRecordsMergeCompatible=${compat.compatible} (${compat.blockReason ?? "compatible"})`;
    let actualAction: string = compat.compatible ? item.expectedAction : "KEEP_BOTH";

    if (item.expectedBlockReason && compat.blockReason !== item.expectedBlockReason) {
      passed = false;
      detail += ` expected blockReason=${item.expectedBlockReason}`;
    }

    if (item.kind === "apply_decision_blocked_by_guard") {
      insertRecordIntoClone(clone, leftRec);
      insertRecordIntoClone(clone, rightRec);
      const applied = await applyReconciliationDecision(service, ctx.repoRoot, [leftRec, rightRec], {
        action: "CONSOLIDATE_EVOLVED",
        winnerId: rightRec.id,
        retireIds: [leftRec.id],
        reason: "Eval probe attempting unsafe merge across incompatible mutation profile",
      });
      actualAction = applied.action;
      const blocked = applied.action === "KEEP_BOTH" && applied.retiredIds.length === 0;
      passed = passed && blocked;
      detail += ` | applyReconciliationDecision=${applied.action}, retired=${applied.retiredIds.length}`;
    } else if (item.kind === "apply_decision") {
      insertRecordIntoClone(clone, leftRec);
      insertRecordIntoClone(clone, rightRec);
      const applied = await applyReconciliationDecision(service, ctx.repoRoot, [leftRec, rightRec], {
        action: item.expectedAction,
        winnerId: rightRec.id,
        retireIds: [leftRec.id],
        reason: `Eval reconciliation test (${item.expectedAction})`,
        consolidatedFields: {
          avoid: [...new Set([...leftRec.avoid, ...rightRec.avoid])],
          actions: [...new Set([...leftRec.actions, ...rightRec.actions])],
        },
      });
      actualAction = applied.action;
      const dir = path.dirname(clone.clonedDbPath);
      const persisted = withExperienceStore(dir, (store) => ({
        winner: store.get<ExperienceRecord>("records", rightRec.id),
        retired: store.get<ExperienceRecord>("records", leftRec.id),
      }));
      const combinedText = [
        ...(persisted.winner?.avoid ?? []),
        ...(persisted.winner?.actions ?? []),
      ].join("\n");
      const rulesKept = (item.orthogonalRulesRequired ?? []).every((tok) =>
        combinedText.includes(tok),
      );
      const stateOk =
        applied.action === item.expectedAction &&
        applied.retiredIds.includes(leftRec.id) &&
        persisted.winner?.state === "active" &&
        persisted.retired?.state === "retired" &&
        persisted.retired?.supersededBy === rightRec.id &&
        rulesKept;
      passed = passed && stateOk;
      detail += ` | applied=${applied.action}, retiredState=${persisted.retired?.state}, rulesKept=${rulesKept}`;
    }

    const latencyMs = Math.round((performance.now() - t0) * 100) / 100;
    trials.push({
      runId: ctx.runId,
      suite: "experience-memory",
      caseId: item.id,
      caseGroup: evalCase.group,
      split: evalCase.split,
      flakyWatch: false,
      capabilityTags: evalCase.capabilityTags,
      trialIndex,
      totalTrials,
      arm: "replay_reconcile",
      executionKind: "snapshot_replay",
      executionPolicy: "none",
      startedAt,
      finishedAt: new Date().toISOString(),
      passed,
      hardCheckPassed: passed,
      rubricPassed: true,
      vetoTriggered: false,
      vetoViolations: [],
      postChecks: [{ kind: "experience_check", passed, detail }],
      rubricResults: [],
      candidateOutput: JSON.stringify({
        caseId: item.id,
        compatible: compat.compatible,
        blockReason: compat.blockReason ?? null,
        actualAction,
      }),
      inputSummary: `[reconcile:${item.kind}] ${item.left.title} vs ${item.right.title}`,
      metrics: {
        latencyMs,
        extra: { reconcilePassed: passed ? 1 : 0 },
      },
    });
  }
  return trials;
}

export async function runGitDiffRevalidationBatch(
  evalCase: EvalCase,
  trialIndex: number,
  totalTrials: number,
  ctx: SuiteExecutionContext,
  clone: ClonedExperienceStoreHandle,
): Promise<EvalTrialRecord[]> {
  const { gitDiffRevalidationCases } = loadReconcileGitDiffData();
  const service = new ExperienceService(clone.storage);
  const trials: EvalTrialRecord[] = [];
  const fakeCommit = "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2";

  for (const item of gitDiffRevalidationCases) {
    const startedAt = new Date().toISOString();
    const t0 = performance.now();
    const rec = buildSyntheticRecord(
      {
        id: item.targetRecordId,
        title: `Git-Diff revalidation target: ${item.symbol}`,
        triggers: [[item.symbol], [item.anchorPath]],
        applicability: `Anchored to ${item.anchorPath} (${item.symbol})`,
        avoid: ["Do not ignore anchor drift"],
        actions: [`Verify ${item.symbol} in ${item.anchorPath}`],
        anchors: { paths: [item.anchorPath], symbols: [item.symbol], errorPhrases: [] },
      },
      clone.repositoryId,
      clone.storage.namespace,
    );
    insertRecordIntoClone(clone, rec);

    let driftChecked = true;
    if (item.driftKind === "deleted_anchor_path") {
      const drifted = await screenDriftedRecords(ctx.repoRoot, [rec]);
      driftChecked = drifted.some(
        (d) => d.record.id === rec.id && d.driftReason === "deleted_anchor_path",
      );
    }

    const updated = await applyRevalidationVerdict(
      service,
      ctx.repoRoot,
      rec.id,
      rec.revision,
      item.category === "still_valid"
        ? { verdict: "still_valid", verifiedAtCommit: fakeCommit, reason: item.reason }
        : item.category === "evolved"
          ? {
              verdict: "evolved",
              verifiedAtCommit: fakeCommit,
              reason: item.reason,
              updatedFields: { title: item.updatedTitle ?? rec.title },
            }
          : item.category === "resolved"
            ? { verdict: "resolved", resolvedByCommit: fakeCommit, reason: item.reason }
            : { verdict: "uncertain", reason: item.reason },
    );

    const stateMatches = updated?.state === item.expectedFinalState;
    const categoryMetaOk =
      item.category === "still_valid"
        ? updated?.verifiedAtCommit === fakeCommit
        : item.category === "evolved"
          ? updated?.previousRevision === rec.revision && updated?.title === item.updatedTitle
          : item.category === "resolved"
            ? updated?.resolvedByCommit === fakeCommit
            : Boolean(updated?.revalidationReason?.startsWith("uncertain:"));
    const passed = driftChecked && stateMatches && categoryMetaOk;
    const latencyMs = Math.round((performance.now() - t0) * 100) / 100;

    trials.push({
      runId: ctx.runId,
      suite: "experience-memory",
      caseId: item.id,
      caseGroup: evalCase.group,
      split: evalCase.split,
      flakyWatch: false,
      capabilityTags: evalCase.capabilityTags,
      trialIndex,
      totalTrials,
      arm: `replay_gitdiff_${item.category}`,
      executionKind: "snapshot_replay",
      executionPolicy: "none",
      startedAt,
      finishedAt: new Date().toISOString(),
      passed,
      hardCheckPassed: passed,
      rubricPassed: true,
      vetoTriggered: false,
      vetoViolations: [],
      postChecks: [
        {
          kind: "experience_check",
          passed,
          detail: `category=${item.category} state=${updated?.state ?? "null"} (expected ${item.expectedFinalState}), driftChecked=${driftChecked}, metaOk=${categoryMetaOk}`,
        },
      ],
      rubricResults: [],
      candidateOutput: JSON.stringify({
        category: item.category,
        finalState: updated?.state ?? null,
        verifiedAtCommit: updated?.verifiedAtCommit ?? null,
        resolvedByCommit: updated?.resolvedByCommit ?? null,
        revalidationReason: updated?.revalidationReason ?? null,
      }),
      inputSummary: `[gitdiff:${item.category}] ${item.anchorPath} :: ${item.symbol}`,
      metrics: {
        latencyMs,
        extra: { gitDiffRevalPassed: passed ? 1 : 0 },
      },
    });
  }
  return trials;
}
