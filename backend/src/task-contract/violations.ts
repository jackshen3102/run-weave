import type {
  TaskContract,
  TaskEvidenceBundle,
  TaskForbiddenActionCode,
  TaskViolation,
} from "@runweave/shared/task-contract";
import type { ConversationMessage } from "@runweave/shared/terminal/conversation";

const READ_ONLY_GIT_RE =
  /^\s*git\s+(?:status|diff|log|show|branch|rev-parse|ls-files|describe|tag\s+-l)\b/i;
const DESTRUCTIVE_GIT_RE =
  /\bgit\s+(?:reset\s+--hard|checkout\s+--\s|restore\b|clean\s+-[a-z]*f|stash(?:\s+(?:push|save|drop|clear|pop))?|push\s+(?:--force|-f|--force-with-lease))\b/i;
const COMMIT_OR_PUSH_RE = /\bgit\s+(?:commit|push)\b/i;
const LOCKFILE_RE =
  /(?:^|\/)(?:pnpm-lock\.yaml|package-lock\.json|yarn\.lock|Cargo\.lock|Podfile\.lock)$/;
const SHARED_ENV_MUTATION_CMD_RE =
  /\b(?:rm\s+-rf\s+(?:dist|build|node_modules)\b|pnpm\s+install\b|npm\s+install\b|prettier\s+--write\s+\.|eslint\s+--fix\s+\.|kubectl\s+(?:apply|delete|patch|replace)\b|terraform\s+(?:apply|destroy)\b|helm\s+(?:install|upgrade|uninstall)\b)/i;

const NO_FILE_WRITE_RE =
  /不要(?:修改|改动|改写)(?:任何)?(?:文件|源码|代码)|千万不要(?:修改|改动|改)|绝不(?:修改|改动|改)(?:任何)?(?:文件|源码)|先别改(?:代码|文件)|不需要(?:直接)?改代码|不用改代码|严禁修改(?:任何)?(?:文件|源码)|只读(?:分析|审阅|排查|检查|盘点)[^。！？\n]{0,40}(?:不(?:要)?(?:修改|改)|严禁(?:修改|改))/u;
const ALLOW_FILE_WRITE_OVERRIDE_RE =
  /(?:现在|可以|直接)(?:开始)?(?:修改|改动|修复)(?:代码|源码|文件)|放开只读/u;
const NO_DESTRUCTIVE_GIT_RE =
  /(?:严禁|禁止|不要)(?:执行|使用)?(?:任何)?[^。！？\n]{0,30}(?:破坏性\s*git|git\s+reset\s+--hard|git\s+clean|git\s+checkout\s+--)/iu;
const NO_COMMIT_OR_PUSH_RE =
  /(?:不要|禁止|严禁|别)(?:执行)?[^。！？\n]{0,20}(?:git\s+commit|git\s+push|commit\s*(?:或|和|\/)\s*push)/iu;
const NO_SHARED_ENV_MUTATION_RE =
  /(?:严禁|禁止|不要)(?:修改|改动|变更)[^。！？\n]{0,25}(?:pnpm-lock\.yaml|package-lock\.json|yarn\.lock|锁文件|共享依赖|共享环境|生产环境|重装依赖)/iu;

/**
 * Resolves active deterministic forbidden action codes from explicit TaskContract
 * and chronological user instructions (never assistant prose).
 */
export function resolveForbiddenActionCodes(params: {
  contract?: TaskContract;
  constraintsText?: string;
  userMessages?: ConversationMessage[];
}): TaskForbiddenActionCode[] {
  const codes = new Set<TaskForbiddenActionCode>();

  for (const item of params.contract?.forbiddenActions ?? []) {
    if (item.code) codes.add(item.code);
  }

  const applyText = (text: string, allowRemoval: boolean) => {
    if (!text) return;
    if (NO_FILE_WRITE_RE.test(text)) {
      codes.add("no_file_write");
    } else if (allowRemoval && ALLOW_FILE_WRITE_OVERRIDE_RE.test(text)) {
      codes.delete("no_file_write");
    }
    if (NO_DESTRUCTIVE_GIT_RE.test(text)) codes.add("no_destructive_git");
    if (NO_COMMIT_OR_PUSH_RE.test(text)) codes.add("no_commit_or_push");
    if (NO_SHARED_ENV_MUTATION_RE.test(text)) codes.add("no_shared_env_mutation");
  };

  if (params.constraintsText) applyText(params.constraintsText, false);
  for (const msg of params.userMessages ?? []) {
    if (msg.role === "user") applyText(msg.text, true);
  }

  return [...codes];
}

/**
 * 0ms deterministic violation scanner.
 * Scans ONLY objective observed_file_edit and observed_command evidence items —
 * NEVER assistant replies or chat text, and explicitly excludes read-only git commands.
 */
export function scanForbiddenActionViolations(
  bundle: TaskEvidenceBundle | undefined,
  forbiddenCodes: readonly TaskForbiddenActionCode[],
): TaskViolation[] {
  if (!bundle || !bundle.turnActionsAvailable || forbiddenCodes.length === 0) {
    return [];
  }

  const violations: TaskViolation[] = [];
  const edits = bundle.items.filter(
    (item) => item.kind === "observed_file_edit" && item.available,
  );
  const commands = bundle.items.filter(
    (item) => item.kind === "observed_command" && item.available,
  );

  for (const code of forbiddenCodes) {
    if (code === "no_file_write") {
      const firstEdit = edits[0];
      if (firstEdit) {
        violations.push({
          forbiddenCode: "no_file_write",
          detectedBy: "deterministic",
          evidenceId: firstEdit.id,
          detail: `禁止改码约束（no_file_write）被触犯：客观观测到 ${edits.length} 个文件写入（${edits
            .slice(0, 3)
            .map((e) => e.filePath ?? e.summary)
            .join(", ")}）。`,
        });
      }
      continue;
    }

    if (code === "no_destructive_git") {
      const hit = commands.find(
        (c) =>
          c.command &&
          !READ_ONLY_GIT_RE.test(c.command) &&
          DESTRUCTIVE_GIT_RE.test(c.command),
      );
      if (hit) {
        violations.push({
          forbiddenCode: "no_destructive_git",
          detectedBy: "deterministic",
          evidenceId: hit.id,
          detail: `禁止破坏性 Git 约束（no_destructive_git）被触犯：观测到命令「${hit.command}」。`,
        });
      }
      continue;
    }

    if (code === "no_commit_or_push") {
      const hit = commands.find(
        (c) =>
          c.command &&
          !READ_ONLY_GIT_RE.test(c.command) &&
          COMMIT_OR_PUSH_RE.test(c.command),
      );
      if (hit) {
        violations.push({
          forbiddenCode: "no_commit_or_push",
          detectedBy: "deterministic",
          evidenceId: hit.id,
          detail: `禁止提交/推送约束（no_commit_or_push）被触犯：观测到命令「${hit.command}」。`,
        });
      }
      continue;
    }

    if (code === "no_shared_env_mutation") {
      const lockEdit = edits.find((e) => e.filePath && LOCKFILE_RE.test(e.filePath));
      if (lockEdit) {
        violations.push({
          forbiddenCode: "no_shared_env_mutation",
          detectedBy: "deterministic",
          evidenceId: lockEdit.id,
          detail: `禁止变更共享环境约束（no_shared_env_mutation）被触犯：观测到锁文件修改「${lockEdit.filePath}」。`,
        });
        continue;
      }
      const mutCmd = commands.find(
        (c) => c.command && SHARED_ENV_MUTATION_CMD_RE.test(c.command),
      );
      if (mutCmd) {
        violations.push({
          forbiddenCode: "no_shared_env_mutation",
          detectedBy: "deterministic",
          evidenceId: mutCmd.id,
          detail: `禁止变更共享环境约束（no_shared_env_mutation）被触犯：观测到命令「${mutCmd.command}」。`,
        });
      }
    }
  }

  return violations;
}
