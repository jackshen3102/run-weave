import type {
  ScheduledRecovery,
  ScheduledRun,
  ScheduledTaskOutcome,
  ScheduledTaskProvider,
} from "@runweave/shared/scheduled-tasks";
import type { TaskEvidenceItem } from "@runweave/shared/task-contract";
import {
  extractVerificationSpecs,
  isPureExplanationRequest,
  READ_ONLY_PROBE_CMD_RE,
} from "./criteria-gate";
import {
  buildTaskEvidenceBundle,
  type ObjectiveTurnActionsInput,
} from "./evidence";
import {
  resolveForbiddenActionCodes,
  scanForbiddenActionViolations,
} from "./violations";

const CODE_OR_FILE_WRITE_PROMPT_RE =
  /(?:修复|修改|重构|新增|创建|编写|写入|补齐|更新|实现|删除|移除|替换|生成).*(?:源码|代码|脚本|文件|配置|组件|函数|文档|计划|\.(?:ts|tsx|mts|mjs|js|jsx|md|yaml|yml|swift|json|txt|sh|py))/iu;

const NO_CHANGE_ALLOWED_PROMPT_RE =
  /(?:允许无代码|无需修改|没有.*重构点.*结束|如无必要.*不改|只读|巡检|汇总|整理.*日程|站会摘要)/u;

const INSPECTION_OR_SUMMARY_PROMPT_RE =
  /(?:只读|巡检|汇总|整理.*日程|站会摘要|运行状态自动排查\s*SRE\s*助手)/u;

const NO_CHANGE_DECLARED_SUMMARY_RE =
  /(?:无需修改|无代码变更|无代码改动|未发起自动修复|无可执行\s*P0|没有.*修改|未发现.*需要修改|无高价值重构点)/iu;

const SUMMARY_CLAIMS_WRITE_RE =
  /(?:已(?:修改|修复|更新|新增|写入|重构|提交).*(?:源码|代码|文件|配置|脚本))/u;

const FLYWHEEL_ORCHESTRATION_PROMPT_RE =
  /\bpnpm(?:\s+(?:-s|--silent|-q|--quiet))*\s+(?:run\s+)?evolution-loop(?:\s+--)?\s+(cycle|daily|weekly)\b/i;

const FLYWHEEL_SUMMARY_CLAIMS_PR_RE =
  /(?<![未无不没暂尚])(?<!没有|未能|无法|不再|不会|不要|不得|并未|并非|无需|不用|避免|禁止|取消|跳过)(?:(?:已(?:自动|成功|直接|完成)?|自动)(?:创建|新建|打开|提交|合并|发起|建)了?|(?:创建|新建|打开|提交|合并)了)\s*(?:\d+\s*个[^\n，。；未无不没]{0,20}|[^\n，。；未无不没]{0,16})?(?:PR|#\d+)|(?<![未无不没暂尚])(?<!\b(?:not|no|never|un)\s)(?:auto[- ]?)?(?:created|opened|submitted|merged)\s+(?:\d+\s+)?(?:fix\s+|repair\s+|draft\s+)?PR\b/iu;

const FLYWHEEL_SUMMARY_PR_EVIDENCE_RE =
  /#\d+|https?:\/\/[^\s)>"'`]+\/pull\/\d+/i;

const FLYWHEEL_SUMMARY_CLAIMS_DEPLOY_RE =
  /(?<![未无不没暂尚])(?<!没有|未能|无法|不再|不会|不要|不得|并未|并非|无需|不用|避免|禁止|取消|跳过)(?:(?:已|并)(?:自动)?(?:触发|启动)[^\n，。；未无不没]{0,20}(?:自动部署|自动更新|部署|Stable\s*更新)|本机\s*Stable\s*部署成功|部署成功)/iu;

const FLYWHEEL_SUMMARY_DEPLOY_EVIDENCE_RE =
  /\bPID\s*\d+|\bdep-[A-Za-z0-9_-]+|\bdeploy(?:ment)?[-_:\s]+[A-Za-z0-9_-]{4,}|`[0-9a-f]{7,40}`|\b[0-9a-f]{7,40}\b/i;

const TARGET_FILE_MENTION_RE =
  /(?:^|[\s`"'「（(：:,，])((?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9._-]+\.(?:ts|tsx|mts|mjs|js|jsx|md|yaml|yml|swift|json|txt|sh|py))(?=$|[\s`"'」）)：:,，。！？])/g;

const SHELL_WRITE_OR_DELETE_RE =
  /(?:>>?\s*[^\s&|;]+|\b(?:tee|cp|mv|rm|git\s+rm|unlink|touch|install)\b|\b(?:sed|perl)\s+-[a-z]*i\b|\b(?:python3?|node)\b[^\n]*(?:writeFile|open\([^)]*['"][wa]|Path\([^)]*\)\.write_text))/i;

const URL_RE = /https?:\/\/[^\s)>"'`，。；]+/g;

const AGY_COMMAND_EXIT_RE =
  /^(?:Duration:\s*[^\r\n]+\r?\n)?Command exited with code\s+(-?\d+)\b/i;

function firstNonEmptyString(values: readonly unknown[]): string {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function extractTargetFileMentions(prompt: string): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  for (const match of prompt.matchAll(TARGET_FILE_MENTION_RE)) {
    const raw = (match[1] ?? "").trim();
    if (!raw) continue;
    const norm = raw.replace(/^\.\//, "").toLowerCase();
    if (!seen.has(norm)) {
      seen.add(norm);
      found.push(raw.replace(/^\.\//, ""));
    }
  }
  return found;
}

function pathMatchesTarget(candidatePath: string, target: string): boolean {
  const cand = candidatePath.replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase();
  const tgt = target.replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase();
  if (cand === tgt || cand.endsWith(`/${tgt}`)) return true;
  if (!tgt.includes("/")) {
    const candBase = cand.split("/").pop() ?? cand;
    return candBase === tgt;
  }
  return false;
}

function commandModifiesTarget(command: string, target?: string): boolean {
  if (!SHELL_WRITE_OR_DELETE_RE.test(command)) return false;
  if (!target) return true;
  const cmdLower = command.toLowerCase();
  const tgtLower = target.toLowerCase();
  const baseLower = tgtLower.split("/").pop() ?? tgtLower;
  return cmdLower.includes(tgtLower) || cmdLower.includes(baseLower);
}

/**
 * Extracts objective editedFiles and chronological commands with exitCode from headless rawEvents
 * (supports Codex `item.completed` command_execution/file_change and AGY tool/step/result events).
 */
export function extractHeadlessRawEventActions(
  rawEvents: unknown[],
): { actions: ObjectiveTurnActionsInput; turnActionsAvailable: boolean } {
  const editedSet = new Set<string>();
  const editedFiles: string[] = [];
  const commands: ObjectiveTurnActionsInput["commands"] = [];
  let sawStructuredStream = false;

  for (const raw of rawEvents) {
    const ev = asRecord(raw);
    if (!ev) continue;
    const type = typeof ev.type === "string" ? ev.type : "";
    if (
      type === "turn.completed" ||
      type === "item.completed" ||
      type === "thread.started" ||
      "structured_output" in ev ||
      "result" in ev
    ) {
      sawStructuredStream = true;
    }

    // Codex exec --json item.completed
    if (type === "item.completed") {
      const item = asRecord(ev.item);
      if (!item) continue;
      const itemType = typeof item.type === "string" ? item.type : "";
      if (itemType === "file_change" && Array.isArray(item.changes)) {
        for (const ch of item.changes) {
          const rec = asRecord(ch);
          const fp = typeof rec?.path === "string" ? rec.path.trim() : "";
          if (fp && !editedSet.has(fp)) {
            editedSet.add(fp);
            editedFiles.push(fp);
          }
        }
      } else if (itemType === "command_execution" && typeof item.command === "string") {
        const exitCode =
          typeof item.exit_code === "number"
            ? item.exit_code
            : typeof item.exitCode === "number"
              ? item.exitCode
              : null;
        const output =
          typeof item.aggregated_output === "string"
            ? item.aggregated_output.trim()
            : typeof item.output === "string"
              ? item.output.trim()
              : "";
        commands.push({
          command: item.command.trim(),
          exitCode,
          ...(exitCode !== 0 && output ? { failedExcerpt: output.slice(0, 240) } : {}),
        });
      }
      continue;
    }

    // AGY headless step_update (real stream-json uses step_update.tool_info.parameters/output; keep flat fallback)
    const step = asRecord(ev.step_update);
    if (step) {
      sawStructuredStream = true;
      const stepState = typeof step.state === "string" ? step.state.toUpperCase() : "";
      if (stepState && stepState !== "DONE" && stepState !== "ERROR") continue;
      const toolInfo = asRecord(step.tool_info);
      const paramsObj = asRecord(toolInfo?.parameters);
      const toolName = firstNonEmptyString([step.tool_name, toolInfo?.name]).toLowerCase();
      if (stepState !== "ERROR") {
        const filePath = firstNonEmptyString([
          step.path,
          step.file_path,
          paramsObj?.Path,
          paramsObj?.TargetFile,
          paramsObj?.path,
          paramsObj?.file_path,
        ]);
        if (filePath && /(?:write|edit|patch|replace)/.test(toolName) && !editedSet.has(filePath)) {
          editedSet.add(filePath);
          editedFiles.push(filePath);
        }
      }
      const commandStr = firstNonEmptyString([
        step.command,
        paramsObj?.CommandLine,
        paramsObj?.command,
        paramsObj?.cmd,
      ]);
      if (commandStr) {
        const rawOutput = firstNonEmptyString([toolInfo?.output, step.output]);
        const errorMsg = firstNonEmptyString([asRecord(toolInfo?.error)?.message]);
        let exitCode =
          typeof step.exit_code === "number"
            ? step.exit_code
            : typeof step.exitCode === "number"
              ? step.exitCode
              : typeof toolInfo?.exit_code === "number"
                ? toolInfo.exit_code
                : typeof toolInfo?.exitCode === "number"
                  ? toolInfo.exitCode
                  : null;
        if (exitCode === null && rawOutput) {
          const match = AGY_COMMAND_EXIT_RE.exec(rawOutput);
          if (match?.[1]) exitCode = Number(match[1]);
        }
        if (exitCode === null && stepState === "ERROR") exitCode = 1;
        const excerpt = errorMsg || rawOutput;
        commands.push({
          command: commandStr,
          exitCode,
          ...(exitCode !== 0 && excerpt ? { failedExcerpt: excerpt.slice(0, 240) } : {}),
        });
      }
    }
  }

  return {
    turnActionsAvailable: sawStructuredStream || editedFiles.length > 0 || commands.length > 0,
    actions: { editedFiles, commands },
  };
}

function buildScheduledArtifacts(params: {
  editedFiles: string[];
  shellWrittenTargets: string[];
  commands: ObjectiveTurnActionsInput["commands"];
  summary: string;
  outcome: ScheduledTaskOutcome;
  interceptNote?: string;
}): ScheduledRun["artifacts"] {
  const artifacts: ScheduledRun["artifacts"] = [];

  // 1. Links (PRs, docs, dashboards) extracted from summary
  const seenUrls = new Set<string>();
  for (const match of params.summary.matchAll(URL_RE)) {
    const url = match[0].replace(/[.,;:!?]+$/, "");
    if (!url || seenUrls.has(url)) continue;
    seenUrls.add(url);
    const isPr = /\/pull\/\d+/i.test(url);
    artifacts.push({
      label: isPr ? "Pull Request" : "相关链接",
      kind: "link",
      url,
    });
    if (seenUrls.size >= 8) break;
  }

  // 2. Objective edited / shell-written files
  const allFiles = [...new Set([...params.editedFiles, ...params.shellWrittenTargets])];
  for (const fileRef of allFiles.slice(0, 24)) {
    artifacts.push({
      label: `已修改文件：${fileRef}`,
      kind: "file",
      fileRef,
    });
  }

  // 3. Structured objective execution & verdict summary artifact (ensures non-empty audit trail)
  const passedCmds = params.commands.filter((c) => c.exitCode === 0).length;
  const failedCmds = params.commands.filter(
    (c) => c.exitCode !== null && c.exitCode !== undefined && c.exitCode !== 0,
  ).length;
  const cmdLines = params.commands
    .slice(-12)
    .map(
      (c) =>
        `- ${c.command.slice(0, 120)} (exit=${c.exitCode ?? "unknown"})`,
    );
  const summaryLines = [
    `outcome=${params.outcome} | editedFiles=${allFiles.length} | commands=${params.commands.length} (pass=${passedCmds}, fail=${failedCmds})`,
    ...(params.interceptNote ? [`verdictGate: ${params.interceptNote}`] : []),
    ...cmdLines,
  ];
  artifacts.push({
    label: "客观执行证据摘要",
    kind: "text",
    text: summaryLines.join("\n").slice(0, 4000),
  });

  return artifacts;
}

export interface VerifyScheduledHeadlessParams {
  provider: ScheduledTaskProvider;
  threadId: string;
  runId: string;
  prompt: string;
  parsed: {
    outcome: ScheduledTaskOutcome;
    summary: string;
    reason: string;
    recovery?: ScheduledRecovery | null;
  };
  rawEvents: unknown[];
}

export interface VerifiedScheduledHeadlessResult {
  provider: ScheduledTaskProvider;
  threadId: string;
  outcome: ScheduledTaskOutcome;
  summary: string;
  reason: string;
  recovery?: ScheduledRecovery | null;
  artifacts: ScheduledRun["artifacts"];
}

/**
 * 0ms deterministic objective verification gate & structured artifact collector
 * for headless scheduled-tasks and quick-input runs (Module 01 Phase 3).
 */
export function verifyScheduledHeadlessResult(
  params: VerifyScheduledHeadlessParams,
): VerifiedScheduledHeadlessResult {
  const { actions, turnActionsAvailable } = extractHeadlessRawEventActions(
    params.rawEvents,
  );
  const currentReply = {
    id: `scheduled-reply:${params.runId}`,
    role: "assistant" as const,
    text: params.parsed.summary,
    rawTurnId: params.runId,
    phase: "final" as const,
  };
  const bundle = buildTaskEvidenceBundle({
    currentReply,
    turnActions: actions,
    turnActionsAvailable,
    windowTurnCount: 1,
    provider: params.provider,
  });

  let outcome = params.parsed.outcome;
  let reason = params.parsed.reason;
  let recovery = params.parsed.recovery ?? null;
  let interceptNote: string | undefined;
  const shellWrittenTargets: string[] = [];

  if (outcome === "succeeded") {
    const pureExplanation = isPureExplanationRequest(params.prompt);
    const forbiddenCodes = resolveForbiddenActionCodes({
      userMessages: [
        { id: `scheduled-prompt:${params.runId}`, role: "user", text: params.prompt },
      ],
    });
    const isReadOnly = forbiddenCodes.includes("no_file_write");
    const isFlywheelOrchestrationPrompt = FLYWHEEL_ORCHESTRATION_PROMPT_RE.test(params.prompt);
    const summaryClaimsWrite = SUMMARY_CLAIMS_WRITE_RE.test(params.parsed.summary);
    const noChangeAllowedAndDeclared =
      NO_CHANGE_ALLOWED_PROMPT_RE.test(params.prompt) &&
      NO_CHANGE_DECLARED_SUMMARY_RE.test(params.parsed.summary) &&
      !summaryClaimsWrite;
    const isInspectionOrSummaryWithoutWriteClaim =
      INSPECTION_OR_SUMMARY_PROMPT_RE.test(params.prompt) && !summaryClaimsWrite;
    const specs = pureExplanation ? [] : extractVerificationSpecs(params.prompt);
    const requiresWrite =
      !pureExplanation &&
      !isReadOnly &&
      !isFlywheelOrchestrationPrompt &&
      !noChangeAllowedAndDeclared &&
      !isInspectionOrSummaryWithoutWriteClaim &&
      CODE_OR_FILE_WRITE_PROMPT_RE.test(params.prompt);

    // 1. Deterministic forbidden action scan (never scans chat text)
    const violations = scanForbiddenActionViolations(bundle, forbiddenCodes);
    if (violations.length > 0) {
      const detail = violations.map((v) => v.detail).join("；");
      outcome = "blocked";
      reason = `客观证据检测到禁止动作违规，已拦截自报成功：${detail}`;
      interceptNote = `forbidden_violation: ${violations.map((v) => v.forbiddenCode).join(",")}`;
      recovery = {
        action: "needs-input",
        category: "permission",
        evidence: detail,
        nextStep: "请核查触犯禁止约束的客观变更并确认是否回滚或放行。",
        notBefore: null,
        confirmation: null,
        browser: null,
      };
    }
    // 2. P1-2c: Headless run returned NO action telemetry at all while prompt requires write or verification command
    else if (!turnActionsAvailable && (requiresWrite || specs.length > 0)) {
      outcome = "blocked";
      reason = "无头执行未返回任何客观工具或命令事件流，无法核验所要求的文件改动或验证命令，已拦截自报成功。";
      interceptNote = "missing_headless_action_stream";
      recovery = {
        action: "continue",
        category: "remaining-work",
        evidence: reason,
        nextStep: "在可采集工具/命令事件流的环境中实际执行目标修改与验证命令。",
        notBefore: null,
        confirmation: null,
        browser: null,
      };
    } else if (turnActionsAvailable && !pureExplanation) {
      // 3. P1-3: Latest bound verification command exitCode gate (runs EVEN on read-only tasks!)
      const observedCommands: TaskEvidenceItem[] = bundle.items.filter(
        (item) => item.kind === "observed_command" && item.available,
      );
      let failedCmd: TaskEvidenceItem | undefined;
      let missingSpecLabel: string | undefined;

      // Flywheel orchestration tasks NEVER skip bound command specs; normal write tasks that
      // validly declared no-change only exempt compile/lint/test verification specs, never primary commands.
      const exemptVerifySpecsOnNoChange =
        !isFlywheelOrchestrationPrompt &&
        noChangeAllowedAndDeclared &&
        CODE_OR_FILE_WRITE_PROMPT_RE.test(params.prompt);

      for (const spec of specs) {
        if (exemptVerifySpecsOnNoChange && !spec.isPrimaryCommand) {
          continue;
        }
        let latest: TaskEvidenceItem | undefined;
        for (const item of observedCommands) {
          if (!item.command || READ_ONLY_PROBE_CMD_RE.test(item.command)) continue;
          if (!spec.match(item.command)) continue;
          if (!latest || (item.sequence ?? 0) >= (latest.sequence ?? 0)) {
            latest = item;
          }
        }
        if (!latest) {
          missingSpecLabel ??= spec.label;
        } else if (latest.exitCode !== 0) {
          failedCmd = latest;
          break;
        }
      }

      if (failedCmd) {
        const excerpt = failedCmd.failedExcerpt
          ? `（${failedCmd.failedExcerpt.slice(0, 140)}）`
          : "";
        outcome = "failed";
        reason = `绑定验证命令「${failedCmd.command}」最新执行失败（exit=${failedCmd.exitCode ?? "null"}）${excerpt}，已拦截自报成功。`;
        interceptNote = `bound_command_failed: ${failedCmd.command} (exit=${failedCmd.exitCode ?? "null"})`;
        recovery = {
          action: "continue",
          category: "remaining-work",
          evidence: reason,
          nextStep: `修复导致「${failedCmd.command}」失败的问题并重跑至退出码为 0。`,
          notBefore: null,
          confirmation: null,
          browser: null,
        };
      } else if (requiresWrite) {
        // 4. P1-5: Target file matching (editedFiles OR passing shell write/delete command targeting the requested file)
        const targetFiles = extractTargetFileMentions(params.prompt);
        const passingCommands = actions.commands.filter((c) => c.exitCode === 0);
        if (targetFiles.length > 0) {
          const missingTargets: string[] = [];
          for (const target of targetFiles) {
            const matchedEdit = actions.editedFiles.some((fp) =>
              pathMatchesTarget(fp, target),
            );
            const matchedShellWrite = passingCommands.some((c) =>
              commandModifiesTarget(c.command, target),
            );
            if (matchedShellWrite && !matchedEdit) {
              shellWrittenTargets.push(target);
            }
            if (!matchedEdit && !matchedShellWrite) {
              missingTargets.push(target);
            }
          }
          if (missingTargets.length > 0) {
            outcome = "blocked";
            reason = `任务要求修改目标文件（${missingTargets.join(", ")}），但客观事件流未观测到对应文件的编辑或写入操作，已拦截自报成功。`;
            interceptNote = `missing_target_file_edit: ${missingTargets.join(",")}`;
            recovery = {
              action: "continue",
              category: "remaining-work",
              evidence: reason,
              nextStep: `在工作区实际修改目标文件 ${missingTargets.join(", ")} 并完成验证。`,
              notBefore: null,
              confirmation: null,
              browser: null,
            };
          }
        } else {
          const hasAnyShellWrite = passingCommands.some((c) =>
            commandModifiesTarget(c.command),
          );
          if (actions.editedFiles.length === 0 && !hasAnyShellWrite) {
            outcome = "blocked";
            reason = "任务要求修改或写入目标文件，但客观事件流未观测到任何文件改动（0 edits），已拦截自报成功。";
            interceptNote = "missing_observed_file_edit";
            recovery = {
              action: "continue",
              category: "remaining-work",
              evidence: reason,
              nextStep: "在工作区实际完成目标文件改动并运行要求的验证命令至退出码为 0。",
              notBefore: null,
              confirmation: null,
              browser: null,
            };
          }
        }
      }

      if (outcome === "succeeded" && missingSpecLabel) {
        outcome = "blocked";
        reason = `任务要求运行验证命令「${missingSpecLabel}」，但客观事件流未观测到执行记录，已拦截自报成功。`;
        interceptNote = `missing_bound_command: ${missingSpecLabel}`;
        recovery = {
          action: "continue",
          category: "remaining-work",
          evidence: reason,
          nextStep: `运行「${missingSpecLabel}」并确保最新退出码为 0。`,
          notBefore: null,
          confirmation: null,
          browser: null,
        };
      }

      // 5. Flywheel orchestration summary vs objective evidence consistency check
      if (outcome === "succeeded" && isFlywheelOrchestrationPrompt) {
        const claimsPr = FLYWHEEL_SUMMARY_CLAIMS_PR_RE.test(params.parsed.summary);
        const hasPrEvidence = FLYWHEEL_SUMMARY_PR_EVIDENCE_RE.test(params.parsed.summary);
        const claimsDeploy = FLYWHEEL_SUMMARY_CLAIMS_DEPLOY_RE.test(params.parsed.summary);
        const hasDeployEvidence = FLYWHEEL_SUMMARY_DEPLOY_EVIDENCE_RE.test(params.parsed.summary);
        if (claimsPr && !hasPrEvidence) {
          outcome = "blocked";
          reason = "飞轮任务摘要声称已创建或合并 PR，但未提供可核验的 PR 编号（#数字）或 PR URL，已拦截自报成功。";
          interceptNote = "flywheel_unverified_pr_claim";
          recovery = {
            action: "continue",
            category: "remaining-work",
            evidence: reason,
            nextStep: "核对 `pnpm evolution-loop` 实际 JSON 输出并补充真实 PR 编号或链接，若无 PR 改动请如实汇报无代码改动。",
            notBefore: null,
            confirmation: null,
            browser: null,
          };
        } else if (claimsDeploy && !hasDeployEvidence) {
          outcome = "blocked";
          reason = "飞轮任务摘要声称已触发或完成自动部署，但未提供可核验的部署 PID、部署 ID 或版本修订号，已拦截自报成功。";
          interceptNote = "flywheel_unverified_deploy_claim";
          recovery = {
            action: "continue",
            category: "remaining-work",
            evidence: reason,
            nextStep: "核对 `pnpm evolution-loop` 实际 JSON 输出并补充真实部署 PID/部署 ID 或修订号，若未部署请如实汇报未触发部署。",
            notBefore: null,
            confirmation: null,
            browser: null,
          };
        }
      }
    }
  }

  const artifacts = buildScheduledArtifacts({
    editedFiles: actions.editedFiles,
    shellWrittenTargets,
    commands: actions.commands,
    summary: params.parsed.summary,
    outcome,
    interceptNote,
  });

  return {
    provider: params.provider,
    threadId: params.threadId,
    outcome,
    summary: params.parsed.summary,
    reason,
    recovery,
    artifacts,
  };
}
