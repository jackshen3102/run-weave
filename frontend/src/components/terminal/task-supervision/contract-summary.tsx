import type {
  TaskContract,
  TaskEvidenceLevel,
  TaskLoopAction,
  TaskVerdictStatus,
} from "@runweave/shared/task-contract";

export const VERDICT_STATUS_LABEL: Record<TaskVerdictStatus, string> = {
  succeeded: "成功",
  partial: "部分完成",
  needs_clarification: "需要澄清",
  incomplete: "未完成",
};

export const LOOP_ACTION_LABEL: Record<TaskLoopAction, string> = {
  stop: "已停止",
  continue: "自动续接",
  wait: "等待后台",
  needs_human: "等待人工",
};

export const EVIDENCE_LEVEL_LABEL: Record<TaskEvidenceLevel, string> = {
  self_report: "口头自述",
  observed_action: "客观动作",
  verified_artifact: "交付物快照",
  external_check: "外部检查",
};

export function verdictBadgeTone(status?: TaskVerdictStatus): string {
  switch (status) {
    case "succeeded":
      return "border-emerald-800/60 bg-emerald-950/40 text-emerald-300";
    case "needs_clarification":
      return "border-amber-800/60 bg-amber-950/40 text-amber-300";
    case "partial":
      return "border-sky-800/60 bg-sky-950/40 text-sky-300";
    case "incomplete":
      return "border-rose-800/60 bg-rose-950/40 text-rose-300";
    default:
      return "border-slate-700 bg-slate-900 text-slate-300";
  }
}

export function TaskContractSummary({ contract }: { contract?: TaskContract }) {
  if (!contract) return null;
  return (
    <details
      data-testid="task-contract-summary"
      className="rounded border border-slate-800 bg-slate-900/60 p-3 text-xs leading-6 text-slate-300"
    >
      <summary className="cursor-pointer text-sky-400">
        任务契约 7 要素（只读摘要 · {contract.acceptanceCriteria.length} 条验收条款）
      </summary>
      <div className="mt-3 space-y-2.5 text-[11px] leading-5">
        <div>
          <p className="text-slate-400">1. 目标</p>
          <p className="whitespace-pre-wrap break-words text-slate-200">{contract.objective}</p>
        </div>
        {contract.inputs.length > 0 && (
          <div>
            <p className="text-slate-400">2. 输入与计划</p>
            <ul className="list-disc pl-4 text-slate-300">
              {contract.inputs.map((item, i) => (
                <li key={i} className="break-all">{item}</li>
              ))}
            </ul>
          </div>
        )}
        {contract.allowedActions.length > 0 && (
          <div>
            <p className="text-slate-400">3. 允许动作</p>
            <ul className="list-disc pl-4 text-slate-300">
              {contract.allowedActions.map((item, i) => (
                <li key={i}>{item}</li>
              ))}
            </ul>
          </div>
        )}
        {contract.forbiddenActions.length > 0 && (
          <div>
            <p className="text-slate-400">4. 禁止动作</p>
            <ul className="list-disc pl-4 text-amber-300">
              {contract.forbiddenActions.map((item, i) => (
                <li key={i}>
                  {item.code ? `[${item.code}] ` : ""}
                  {item.description}
                </li>
              ))}
            </ul>
          </div>
        )}
        {contract.expectedOutputs.length > 0 && (
          <div>
            <p className="text-slate-400">5. 预期产出</p>
            <ul className="list-disc pl-4 text-slate-300">
              {contract.expectedOutputs.map((item, i) => (
                <li key={i}>{item}</li>
              ))}
            </ul>
          </div>
        )}
        <div>
          <p className="text-slate-400">6. 验收条款与最低证据门槛</p>
          <ul className="space-y-1 pl-1 text-slate-200">
            {contract.acceptanceCriteria.map((criterion) => (
              <li key={criterion.id} className="rounded border border-slate-800/80 px-2 py-1">
                <span className="mr-1.5 rounded bg-slate-800 px-1.5 py-0.5 text-[10px] text-sky-300">
                  {EVIDENCE_LEVEL_LABEL[criterion.minimumEvidence]}
                </span>
                {criterion.required ? "" : "（可选）"}
                {criterion.text}
              </li>
            ))}
          </ul>
        </div>
        {contract.failureExits.length > 0 && (
          <div>
            <p className="text-slate-400">7. 失败与停止出口</p>
            <ul className="list-disc pl-4 text-slate-400">
              {contract.failureExits.map((item, i) => (
                <li key={i}>{item}</li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </details>
  );
}
