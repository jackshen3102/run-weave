import {
  evidenceLevelMeets,
  maxEvidenceLevel,
  type TaskContract,
  type TaskCriterionVerdict,
  type TaskCriterionVerdictState,
  type TaskEvidenceItem,
  type TaskEvidenceLevel,
  type TaskForbiddenActionCode,
} from "@runweave/shared/task-contract";
import type { SupervisionInput } from "@runweave/shared/task-supervision";
import {
  CODE_OR_FILE_WRITE_CRITERION_RE,
  extractBasenames,
  extractCommandHintSpecs,
  extractVerificationSpecs,
  findLatestByCommandText,
  findLatestMatchingCommand,
  isCommandRelevantToCriterion,
  isPureExplanationRequest,
  isPureTextCriterion,
  READ_ONLY_PROBE_CMD_RE,
  tokenOverlapScore,
} from "./command-specs";
import type { ModelVerdictAlignment } from "./schemas";

export {
  extractVerificationSpecs,
  isPureExplanationRequest,
  READ_ONLY_PROBE_CMD_RE,
} from "./command-specs";

export interface CriteriaGateParams {
  input: SupervisionInput;
  alignment: ModelVerdictAlignment;
  contract?: TaskContract;
  hasExplicitContract?: boolean;
  collectionFailed?: boolean;
  forbiddenCodes: TaskForbiddenActionCode[];
  validMsgIds: Set<string>;
  userMsgIds: Set<string>;
  assistantMsgIds: Set<string>;
  evidenceById: Map<string, TaskEvidenceItem>;
  observedEdits: TaskEvidenceItem[];
  observedCommands: TaskEvidenceItem[];
  hasBundleOrDeliverables: boolean;
  turnActionsAvailable: boolean;
  pushBlocking: (msg: string) => void;
  pushAdvisory: (msg: string) => void;
}

export interface CriteriaGateResult {
  evaluatedCriteria: TaskCriterionVerdict[];
  failedCommandGuidanceParts: string[];
  reportedOnlyGuidanceParts: string[];
}

export function evaluateCriteriaGate(params: CriteriaGateParams): CriteriaGateResult {
  const {
    input,
    alignment,
    contract,
    hasExplicitContract,
    collectionFailed,
    forbiddenCodes,
    validMsgIds,
    userMsgIds,
    assistantMsgIds,
    evidenceById,
    observedEdits,
    observedCommands,
    hasBundleOrDeliverables,
    turnActionsAvailable,
    pushBlocking,
    pushAdvisory,
  } = params;

  const deliverableById = new Map(
    (input.deliverables?.items ?? []).map((item) => [item.id, item]),
  );

  const contractCriteria = contract?.acceptanceCriteria ?? [];
  const matchedContractIndices = new Set<number>();
  const findContractMatch = (
    rowText: string,
    idx: number,
  ): TaskContract["acceptanceCriteria"][number] | undefined => {
    if (contractCriteria.length === 0) return undefined;
    let bestIdx = -1;
    let bestScore = 0;
    for (let i = 0; i < contractCriteria.length; i += 1) {
      if (matchedContractIndices.has(i)) continue;
      const score = tokenOverlapScore(contractCriteria[i]!.text, rowText);
      if (score > bestScore) {
        bestScore = score;
        bestIdx = i;
      }
    }
    if (bestIdx >= 0 && bestScore >= 0.3) {
      matchedContractIndices.add(bestIdx);
      return contractCriteria[bestIdx];
    }
    if (
      idx < contractCriteria.length &&
      !matchedContractIndices.has(idx) &&
      alignment.criteria.length === contractCriteria.length
    ) {
      matchedContractIndices.add(idx);
      return contractCriteria[idx];
    }
    return undefined;
  };

  const evaluatedCriteria: TaskCriterionVerdict[] = [];
  const failedCommandGuidanceParts: string[] = [];
  const reportedOnlyGuidanceParts: string[] = [];

  for (let idx = 0; idx < alignment.criteria.length; idx += 1) {
    const row = alignment.criteria[idx]!;
    if (row.sourceMessageIds.some((id) => !validMsgIds.has(id))) {
      throw new Error("完成条件引用了无效来源。");
    }
    if (row.state === "waived" && !row.sourceMessageIds.some((id) => userMsgIds.has(id))) {
      throw new Error("waived 条款缺少真实用户来源 ID。");
    }

    const cleanedEvidenceIds: string[] = [];
    for (const evId of row.evidenceIds) {
      const ev = evidenceById.get(evId);
      const deliv = deliverableById.get(evId);
      if (!ev && !deliv) {
        if (hasBundleOrDeliverables) {
          throw new Error(`完成条件引用了不存在的证据 ID：${evId}`);
        }
        continue;
      }
      if (deliv && deliv.availability !== "available") {
        if (row.state === "verified" || row.state === "reported_only") {
          pushAdvisory(`文档 ${deliv.reference} 状态为 ${deliv.availability}，不作为阻断证据。`);
          continue;
        }
      }
      cleanedEvidenceIds.push(evId);
    }

    const contractMatch = findContractMatch(row.text, idx);
    // P1-1: Never allow model alignment to demote a contract-required criterion to optional
    const effectiveRequired = contractMatch?.required ? true : row.required;

    let minimumEvidence: TaskEvidenceLevel = row.minimumEvidence;
    if (
      contractMatch &&
      evidenceLevelMeets(contractMatch.minimumEvidence, minimumEvidence)
    ) {
      minimumEvidence = contractMatch.minimumEvidence;
    }

    const verificationSpecs = isPureTextCriterion(row.text)
      ? []
      : extractVerificationSpecs(row.text);
    for (const hint of contractMatch?.verificationCommandHints ?? []) {
      for (const hintSpec of extractCommandHintSpecs(hint)) {
        const needle = hintSpec.label.toLowerCase();
        if (!verificationSpecs.some((s) => s.label.toLowerCase() === needle)) {
          verificationSpecs.push(hintSpec);
        }
      }
    }

    const requiresObservedFileEdit =
      turnActionsAvailable &&
      effectiveRequired &&
      row.state !== "waived" &&
      !forbiddenCodes.includes("no_file_write") &&
      !isPureTextCriterion(row.text) &&
      CODE_OR_FILE_WRITE_CRITERION_RE.test(row.text);

    if (
      turnActionsAvailable &&
      effectiveRequired &&
      row.state !== "waived" &&
      (verificationSpecs.length > 0 || requiresObservedFileEdit)
    ) {
      minimumEvidence = "observed_action";
    }

    let state: TaskCriterionVerdictState = row.state;
    let downgradedFrom: TaskCriterionVerdictState | undefined;
    let note = row.note;
    const evidenceIds = [...new Set(cleanedEvidenceIds)];

    const downgrade = (nextState: TaskCriterionVerdictState, reasonNote: string) => {
      if (state !== nextState) {
        if (!downgradedFrom && state === "verified") {
          downgradedFrom = "verified";
        }
        state = nextState;
      }
      if (!note.includes(reasonNote)) {
        note = `${note}；${reasonNote}`.slice(0, 200);
      }
    };

    // P1-2a: When runtime action collection failed or an explicit contract requires observed_action,
    // never allow verified solely on self_report while turnActionsAvailable === false!
    if (
      !turnActionsAvailable &&
      effectiveRequired &&
      state === "verified" &&
      minimumEvidence === "observed_action" &&
      (collectionFailed || contractMatch?.minimumEvidence === "observed_action")
    ) {
      downgrade("unknown", "底层客观动作采集不可用，无法核验 observed_action 条款");
      pushBlocking(
        `必需条款「${row.text}」要求 observed_action，但客观动作采集不可用或失败，不能仅凭口头汇报判为成功。`,
      );
    }

    if (turnActionsAvailable && row.state !== "waived") {
      // 1. Check explicitly cited observed_command by its LATEST execution in window
      for (const evId of [...evidenceIds]) {
        const ev = evidenceById.get(evId);
        if (ev?.kind === "observed_command" && ev.command) {
          const latest = findLatestByCommandText(observedCommands, ev.command) ?? ev;
          if (latest.exitCode !== 0) {
            if (!evidenceIds.includes(latest.id)) evidenceIds.push(latest.id);
            const excerpt = latest.failedExcerpt ? `（${latest.failedExcerpt.slice(0, 140)}）` : "";
            downgrade("failed", `绑定命令最新退出码=${latest.exitCode ?? "null"}`);
            pushBlocking(`验证命令「${latest.command}」最新执行失败（exit=${latest.exitCode ?? "null"}）${excerpt}`);
            failedCommandGuidanceParts.push(
              `修复导致「${latest.command}」失败（exit=${latest.exitCode ?? "null"}）的问题${excerpt}并重跑至退出码为 0`,
            );
          }
        }
      }

      // 2. Check bound verification command specs extracted from criterion / contract
      for (const spec of verificationSpecs) {
        const latest = findLatestMatchingCommand(observedCommands, spec.match);
        if (!latest) {
          if (state === "verified" && effectiveRequired) {
            downgrade("reported_only", `缺少客观验证命令执行：${spec.label}`);
            pushBlocking(`必需验收条款「${row.text}」缺少客观命令执行证据（未观测到 ${spec.label}）。`);
            reportedOnlyGuidanceParts.push(`运行「${spec.label}」验证命令并确保退出码为 0`);
          }
        } else {
          if (!evidenceIds.includes(latest.id)) evidenceIds.push(latest.id);
          if (latest.exitCode !== 0) {
            const excerpt = latest.failedExcerpt ? `（${latest.failedExcerpt.slice(0, 140)}）` : "";
            downgrade("failed", `验证命令 ${spec.label} 最新退出码=${latest.exitCode ?? "null"}`);
            pushBlocking(`验证命令「${latest.command}」最新执行失败（exit=${latest.exitCode ?? "null"}）${excerpt}`);
            failedCommandGuidanceParts.push(
              `修复「${latest.command}」失败（exit=${latest.exitCode ?? "null"}）${excerpt}并重跑至退出码为 0`,
            );
          }
        }
      }

      // 3. Check objective file-edit (or deletion command) evidence for code/file-edit criteria
      if (requiresObservedFileEdit && state === "verified") {
        const mentionedBasenames = extractBasenames(row.text);
        const matchingEdit =
          mentionedBasenames.length > 0
            ? observedEdits.find((e) => {
                const fp = (e.filePath ?? "").toLowerCase();
                return mentionedBasenames.some((base) => fp.endsWith(base));
              })
            : observedEdits[0];
        const isFileDeletionCriterion = /(?:删除|移除|清理|去掉)/u.test(row.text);
        const matchingDeleteCmd = isFileDeletionCriterion
          ? observedCommands.find((c) => {
              if (c.exitCode !== 0 || !c.command) return false;
              const cmdLower = c.command.toLowerCase();
              const isRm = /\b(?:rm|git\s+rm|unlink)\b/.test(cmdLower);
              if (mentionedBasenames.length > 0) {
                return isRm && mentionedBasenames.some((base) => cmdLower.includes(base));
              }
              return isRm;
            }) ??
            evidenceIds
              .map((id) => evidenceById.get(id))
              .find((ev) => ev?.kind === "observed_command" && ev.exitCode === 0)
          : undefined;
        const matchedEvidence = matchingEdit ?? matchingDeleteCmd;
        if (matchedEvidence) {
          if (!evidenceIds.includes(matchedEvidence.id)) evidenceIds.push(matchedEvidence.id);
        } else {
          downgrade("reported_only", "任务窗口内未观测到对应文件改动");
          pushBlocking(`必需验收条款「${row.text}」缺少客观文件编辑证据（editedFiles 未命中目标文件）。`);
          reportedOnlyGuidanceParts.push(`在工作区实际完成「${row.text}」对应的文件修改并验证`);
        }
      }

      // 4. General minimumEvidence strength gate (P1-2b: NEVER attach unrelated commands like node --version!)
      if (state === "verified") {
        const isEvidenceRelevant = (ev: TaskEvidenceItem | undefined): boolean => {
          if (!ev?.available) return false;
          if (ev.kind === "observed_command" && ev.command) {
            if (ev.exitCode !== 0) return false;
            if (READ_ONLY_PROBE_CMD_RE.test(ev.command)) return false;
            if (
              minimumEvidence === "observed_action" &&
              !isCommandRelevantToCriterion(ev.command, row.text)
            ) {
              return false;
            }
          }
          return true;
        };

        if (
          (minimumEvidence === "verified_artifact" || minimumEvidence === "observed_action") &&
          !evidenceIds.some((id) => {
            const ev = evidenceById.get(id);
            return isEvidenceRelevant(ev) && evidenceLevelMeets(ev!.level, minimumEvidence);
          })
        ) {
          const basenames = extractBasenames(row.text);
          const editMatch =
            basenames.length > 0
              ? observedEdits.find((e) => {
                  const fp = (e.filePath ?? "").toLowerCase();
                  return basenames.some((b) => fp.endsWith(b));
                })
              : undefined;
          if (editMatch) {
            evidenceIds.push(editMatch.id);
          } else if (minimumEvidence === "observed_action") {
            const relevantCmd = observedCommands.find(
              (c) =>
                c.exitCode === 0 &&
                c.command &&
                isCommandRelevantToCriterion(c.command, row.text),
            );
            if (relevantCmd) evidenceIds.push(relevantCmd.id);
          }
        }

        const levels: Array<TaskEvidenceLevel | undefined> = evidenceIds.map((id) => {
          const ev = evidenceById.get(id);
          return isEvidenceRelevant(ev) ? ev!.level : undefined;
        });
        if (row.sourceMessageIds.some((id) => assistantMsgIds.has(id))) {
          levels.push("self_report");
        }
        const highest = maxEvidenceLevel(levels);
        if (!evidenceLevelMeets(highest, minimumEvidence)) {
          downgrade(
            "reported_only",
            `证据强度不足（实际=${highest ?? "none"} < 要求=${minimumEvidence}）`,
          );
          pushBlocking(
            `必需条款「${row.text}」仅达 ${highest ?? "self_report"} 强度，未达到 ${minimumEvidence} 客观证据要求。`,
          );
          reportedOnlyGuidanceParts.push(`补跑客观动作与验证以满足「${row.text}」`);
        }
      }
    }

    const finalLevels: Array<TaskEvidenceLevel | undefined> = evidenceIds.map((id) => {
      const ev = evidenceById.get(id);
      if (!ev?.available) return undefined;
      if (
        ev.kind === "observed_command" &&
        ev.command &&
        READ_ONLY_PROBE_CMD_RE.test(ev.command) &&
        minimumEvidence === "observed_action"
      ) {
        return undefined;
      }
      return ev.level;
    });
    if (row.sourceMessageIds.some((id) => assistantMsgIds.has(id))) {
      finalLevels.push("self_report");
    }

    evaluatedCriteria.push({
      ...(contractMatch?.id ? { criterionId: contractMatch.id } : {}),
      text: row.text,
      required: effectiveRequired,
      minimumEvidence,
      state,
      ...(downgradedFrom ? { downgradedFrom } : {}),
      highestEvidenceLevel: maxEvidenceLevel(finalLevels),
      sourceMessageIds: row.sourceMessageIds,
      evidenceIds,
      note,
    });
  }

  // P1-1: Enforce completeness of explicit TaskContract required criteria (catch omitted required items)
  if (hasExplicitContract && contractCriteria.length > 0) {
    for (let i = 0; i < contractCriteria.length; i += 1) {
      const cc = contractCriteria[i]!;
      if (!cc.required || matchedContractIndices.has(i)) continue;
      const coveredByText = evaluatedCriteria.some(
        (ec) => tokenOverlapScore(cc.text, ec.text) >= 0.3,
      );
      if (coveredByText) continue;
      const validSources = cc.sourceMessageIds.filter((id) => validMsgIds.has(id));
      evaluatedCriteria.push({
        criterionId: cc.id,
        text: cc.text,
        required: true,
        minimumEvidence: cc.minimumEvidence,
        state: "pending",
        sourceMessageIds: validSources.length > 0 ? validSources : [input.task.id],
        evidenceIds: [],
        note: "契约必需条款在对齐输出中被遗漏，未予核验。",
      });
      pushBlocking(`契约必需条款「${cc.text}」未被核验覆盖，不得提前结束任务。`);
      reportedOnlyGuidanceParts.push(`完成并核验契约必需条款「${cc.text}」`);
    }
  }

  // Task-level bound verification command safety net (P1-3: runs even on read-only tasks, skips pure explanation!)
  if (turnActionsAvailable && input.currentReply.role !== "runtime_error") {
    const taskGoalText = `${input.goal}\n${input.task.text}`;
    const taskSpecs = isPureExplanationRequest(taskGoalText)
      ? []
      : extractVerificationSpecs(taskGoalText);
    for (const c of contractCriteria) {
      for (const hint of c.verificationCommandHints ?? []) {
        for (const hintSpec of extractCommandHintSpecs(hint)) {
          const needle = hintSpec.label.toLowerCase();
          if (!taskSpecs.some((s) => s.label.toLowerCase() === needle)) {
            taskSpecs.push(hintSpec);
          }
        }
      }
    }
    const coveredHintLabels = new Set(
      contractCriteria
        .filter((cc) =>
          evaluatedCriteria.some((ec) => ec.criterionId && ec.criterionId === cc.id),
        )
        .flatMap((cc) =>
          (cc.verificationCommandHints ?? [])
            .flatMap((hint) => extractCommandHintSpecs(hint))
            .map((s) => s.label.toLowerCase()),
        ),
    );
    const hasWaivedCriteria = evaluatedCriteria.some((c) => c.state === "waived");
    if (!hasWaivedCriteria) {
      for (const spec of taskSpecs) {
        const alreadyCovered =
          coveredHintLabels.has(spec.label.toLowerCase()) ||
          evaluatedCriteria.some((c) =>
            extractVerificationSpecs(c.text).some(
              (s) => s.label.toLowerCase() === spec.label.toLowerCase(),
            ),
          );
        const latest = findLatestMatchingCommand(observedCommands, spec.match);
        if (latest && latest.exitCode !== 0) {
          const excerpt = latest.failedExcerpt ? `（${latest.failedExcerpt.slice(0, 140)}）` : "";
          pushBlocking(`目标验证命令「${latest.command}」最新执行失败（exit=${latest.exitCode ?? "null"}）${excerpt}`);
          failedCommandGuidanceParts.push(
            `修复「${latest.command}」失败（exit=${latest.exitCode ?? "null"}）${excerpt}并重跑至退出码为 0`,
          );
          if (!alreadyCovered) {
            evaluatedCriteria.push({
              text: `验证命令 ${spec.label} 退出码为 0`,
              required: true,
              minimumEvidence: "observed_action",
              state: "failed",
              highestEvidenceLevel: "observed_action",
              sourceMessageIds: [input.task.id, input.currentReply.id],
              evidenceIds: [latest.id],
              note: `最新执行 exitCode=${latest.exitCode ?? "null"}`,
            });
          }
        } else if (!latest && !alreadyCovered) {
          const allLookDone =
            evaluatedCriteria.length > 0 &&
            evaluatedCriteria
              .filter((c) => c.required)
              .every((c) => c.state === "verified" || c.state === "waived");
          if (allLookDone) {
            pushBlocking(`目标要求的验证命令「${spec.label}」在任务窗口内未观测到执行记录。`);
            reportedOnlyGuidanceParts.push(`运行「${spec.label}」并确认退出码为 0`);
            evaluatedCriteria.push({
              text: `运行验证命令 ${spec.label} 并通过`,
              required: true,
              minimumEvidence: "observed_action",
              state: "reported_only",
              downgradedFrom: "verified",
              highestEvidenceLevel: "self_report",
              sourceMessageIds: [input.task.id, input.currentReply.id],
              evidenceIds: [],
              note: `任务窗口内未观测到 ${spec.label} 执行`,
            });
          }
        }
      }
    }
  }

  return {
    evaluatedCriteria,
    failedCommandGuidanceParts,
    reportedOnlyGuidanceParts,
  };
}
