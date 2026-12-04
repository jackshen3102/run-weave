import type {
  TaskCriterionVerdictState,
  TaskEvidenceBundle,
  TaskVerdict,
} from "@runweave/shared/task-contract";
import type { SupervisionAssessment } from "@runweave/shared/task-supervision";
import {
  EVIDENCE_LEVEL_LABEL,
  LOOP_ACTION_LABEL,
  VERDICT_STATUS_LABEL,
  verdictBadgeTone,
} from "./contract-summary";

const legacyStates = {
  reported_done: "据报告完成",
  pending: "尚未完成",
  contradicted: "存在矛盾",
  unknown: "资料不足",
  waived: "用户已取消",
};

const criterionStates: Record<TaskCriterionVerdictState, string> = {
  verified: "已验证",
  reported_only: "仅口头汇报",
  pending: "未完成",
  failed: "失败",
  unknown: "待核对",
  waived: "用户已豁免",
};

function criterionStateTone(state: TaskCriterionVerdictState): string {
  switch (state) {
    case "verified":
      return "text-emerald-300";
    case "reported_only":
      return "text-amber-300";
    case "failed":
      return "text-rose-300";
    case "waived":
      return "text-slate-400";
    default:
      return "text-sky-300";
  }
}

export function SupervisionAssessmentDetails({
  assessment,
  verdict,
  evidenceBundle,
  legacyArchive,
}: {
  assessment?: SupervisionAssessment;
  verdict?: TaskVerdict;
  evidenceBundle?: TaskEvidenceBundle;
  legacyArchive?: boolean;
}) {
  if (verdict) {
    const evidenceById = new Map(
      (evidenceBundle?.items ?? []).map((item) => [item.id, item]),
    );
    return (
      <section
        className="space-y-3"
        aria-label="四态裁决与条款核验"
        data-testid="task-verdict-details"
      >
        <div className="flex flex-wrap items-center gap-2">
          <span
            data-testid="task-verdict-status-badge"
            className={`rounded border px-2 py-0.5 text-[11px] font-medium ${verdictBadgeTone(verdict.status)}`}
          >
            {VERDICT_STATUS_LABEL[verdict.status]}
          </span>
          <span
            data-testid="task-verdict-loop-badge"
            className="rounded border border-slate-700 bg-slate-900 px-2 py-0.5 text-[11px] text-slate-300"
          >
            动作：{LOOP_ACTION_LABEL[verdict.loopAction]}
          </span>
          <span className="text-[11px] text-slate-500">
            出口：{verdict.exitReason}
          </span>
        </div>

        {verdict.violations.length > 0 && (
          <div
            data-testid="task-verdict-violations"
            className="space-y-1.5 rounded border border-rose-800/70 bg-rose-950/30 p-3 text-rose-200"
          >
            <p className="font-medium text-rose-300">
              禁止动作违规拦截（{verdict.violations.length} 项）
            </p>
            {verdict.violations.map((v, idx) => (
              <p key={idx} className="break-words text-[11px]">
                [{v.forbiddenCode}] {v.detail}
              </p>
            ))}
          </div>
        )}

        {verdict.clarificationQuestions.length > 0 && (
          <div className="space-y-1 rounded border border-amber-800/60 bg-amber-950/25 p-3 text-amber-200">
            <p className="font-medium text-amber-300">需人工澄清的问题</p>
            <ul className="list-disc space-y-1 pl-4 text-[11px]">
              {verdict.clarificationQuestions.map((q, idx) => (
                <li key={idx}>{q}</li>
              ))}
            </ul>
          </div>
        )}

        {verdict.blockingMissingEvidence.length > 0 && (
          <div className="space-y-1 rounded border border-amber-800/50 bg-amber-950/20 p-2.5 text-amber-300">
            <p className="font-medium">阻断性证据缺口</p>
            {verdict.blockingMissingEvidence.map((text, idx) => (
              <p key={idx} className="text-[11px]">· {text}</p>
            ))}
          </div>
        )}

        <div className="space-y-2">
          <h4 className="text-[11px] text-slate-400">
            验收条款核验（{verdict.criteria.length} 项）
          </h4>
          {verdict.criteria.map((row, index) => (
            <article
              key={row.criterionId ?? index}
              className="space-y-1.5 rounded border border-slate-800 bg-slate-900/40 p-3"
            >
              <div className="flex flex-wrap items-center gap-1.5">
                <span className={`font-medium ${criterionStateTone(row.state)}`}>
                  {criterionStates[row.state]}
                </span>
                {row.downgradedFrom && (
                  <span className="rounded bg-amber-950/70 px-1.5 py-0.5 text-[10px] text-amber-300">
                    已从 {criterionStates[row.downgradedFrom]} 降级
                  </span>
                )}
                <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[10px] text-slate-300">
                  要求：{EVIDENCE_LEVEL_LABEL[row.minimumEvidence]}
                </span>
                {row.highestEvidenceLevel && (
                  <span className="rounded bg-slate-800/70 px-1.5 py-0.5 text-[10px] text-sky-300">
                    实得：{EVIDENCE_LEVEL_LABEL[row.highestEvidenceLevel]}
                  </span>
                )}
              </div>
              <p className="text-slate-200">{row.text}</p>
              <p className="text-[11px] text-slate-400">{row.note}</p>
              {row.evidenceIds.length > 0 && (
                <ul className="space-y-0.5 pt-0.5 text-[11px] text-slate-400">
                  {row.evidenceIds.map((evId) => {
                    const ev = evidenceById.get(evId);
                    return (
                      <li key={evId} className="break-all">
                        · {ev ? `[${EVIDENCE_LEVEL_LABEL[ev.level]}] ${ev.summary}` : evId}
                      </li>
                    );
                  })}
                </ul>
              )}
              <p className="break-all text-[10px] text-slate-500">
                消息来源：{row.sourceMessageIds.join("、")}
              </p>
            </article>
          ))}
        </div>

        {verdict.advisoryNotes.length > 0 && (
          <details className="rounded border border-slate-800/70 p-2.5 text-[11px] text-slate-400">
            <summary className="cursor-pointer text-slate-300">
              辅助备注（{verdict.advisoryNotes.length} 条，不阻断完成判定）
            </summary>
            <ul className="mt-2 list-disc space-y-1 pl-4">
              {verdict.advisoryNotes.map((note, idx) => (
                <li key={idx}>{note}</li>
              ))}
            </ul>
          </details>
        )}

        {verdict.progress && (
          <p className="text-[11px] text-slate-400">
            续接进展：
            {verdict.progress.state === "advanced"
              ? "有新进展"
              : verdict.progress.state === "no_new_evidence"
                ? "未观察到新进展"
                : "进展资料不足"}{" "}
            · {verdict.progress.note}
          </p>
        )}
      </section>
    );
  }

  if (!assessment) {
    return (
      <p className="text-xs text-slate-400">
        {legacyArchive ? "旧版归档记录（只读），未包含四态契约裁决。" : "旧策略，未逐项核对。"}
      </p>
    );
  }

  return (
    <section className="space-y-3" aria-label="完成条件核对">
      {legacyArchive && (
        <p className="rounded border border-slate-800 bg-slate-900/70 px-2.5 py-1.5 text-[11px] text-slate-400">
          旧版三分类归档（只读，不参与新版四态重算）
        </p>
      )}
      <h3>
        完成条件核对 · {assessment.disposition === "hold" ? "暂缓采用判断" : "已采用判断"}
      </h3>
      <p>
        依据原会话报告核对，不构成独立验收。
        {assessment.coverage === "partial" ? "当前条件覆盖不完整。" : ""}
      </p>
      {assessment.missingEvidence.map((text, index) => (
        <p key={index} className="text-amber-300">
          待核对：{text}
        </p>
      ))}
      {assessment.criteria.map((row, index) => (
        <article key={index} className="space-y-1 rounded border border-slate-800 p-3">
          <p className="text-slate-200">
            {legacyStates[row.state]} · {row.text}
          </p>
          <p>{row.note}</p>
          <p className="break-all">来源：{row.sourceMessageIds.join("、")}</p>
        </article>
      ))}
      {assessment.progress && (
        <p>
          续接后报告：
          {assessment.progress.state === "advanced"
            ? "有新进展"
            : assessment.progress.state === "no_new_evidence"
              ? "未观察到新进展"
              : "进展资料不足"}{" "}
          · {assessment.progress.note}
        </p>
      )}
    </section>
  );
}
