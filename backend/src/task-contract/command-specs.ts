import type { TaskEvidenceItem } from "@runweave/shared/task-contract";

export const READ_ONLY_PROBE_CMD_RE =
  /^\s*(?:rg|grep|egrep|fgrep|test\s+-[a-z]|ls|cat|head|tail|wc|find|which|pwd|echo|uname|date|whoami|id|env|true|printenv|git\s+(?:status|diff|log|show|branch|rev-parse|ls-files)|(?:node|npm|pnpm|yarn|python3?|go|cargo|swift|rustc|tsc)\s+(?:-v|-V|--version|version)\s*$)/i;

const PURE_TEXT_CRITERION_RE =
  /(?:只读|解释|说明|分析|梳理|盘点|对比|列出.*(?:目录|清单|要点)|汇报|回答|给出.*(?:结论|建议|方案|思路)|整理.*要点|不(?:要)?(?:改|修改))/u;

const EXPLANATION_INTENT_RE =
  /(?:一句话解释|仅解释|只解释|解释(?:一下)?|说明.*(?:是什么|作用|原理|含义|区别|用途)|什么是|介绍.*(?:作用|含义|用途)|不要(?:执行|运行)|无需(?:执行|运行)|不用(?:执行|运行))/u;

const EXECUTION_INTENT_RE =
  /(?:运行|执行|跑通|跑一下|重跑|确认通过|验证.*通过|通过\s*(?:typecheck|lint|构建|测试|自检)|修复|修改|重构|新增|写入|更新|删除|移除|实现|提交\s*PR)/iu;

export const CODE_OR_FILE_WRITE_CRITERION_RE =
  /(?:修复|修改|重构|新增|创建|编写|写入|补齐|更新|实现|删除|移除|替换|落地).*(?:源码|代码|脚本|文件|配置|组件|函数|文档|计划|Provider|目录|\.(?:ts|tsx|mts|mjs|js|jsx|md|yaml|yml|swift|json))/iu;

const EXPLICIT_FILE_BASENAME_RE =
  /\b([A-Za-z0-9._-]+\.(?:ts|tsx|mts|mjs|js|jsx|md|yaml|yml|swift|json|sh|py|txt))\b/g;

const CJK_OR_PROSE_PUNCT_RE = /[\u4e00-\u9fff，。！？；：]/u;

const EXECUTABLE_COMMAND_PREFIX_RE =
  /^(?:pnpm|npm|yarn|bun|npx|node|tsx|ts-node|python3?|pip|uv|pytest|vitest|jest|mocha|playwright|agent-device|rw|git|gh|curl|wget|bash|sh|zsh|swift|xcodebuild|cargo|go|rustc|tsc|eslint|prettier|vite|webpack|esbuild|make|cmake|docker|kubectl|sqlite3)\b/i;

const EXECUTABLE_PATH_OR_SCRIPT_RE =
  /^(?:(?:\.\.?\/|\/)[A-Za-z0-9._/-]+|--[a-z0-9][a-z0-9._-]*|[a-z0-9._/-]+(?::[a-z0-9._-]+|\.(?:sh|mjs|cjs|js|ts|mts|py)))(?:\s+\S+){0,8}$/i;

const VERIFICATION_HARNESS_CMD_RE =
  /(?:\b(?:playwright|agent-device|vitest|jest|pytest|mocha|cypress|detox)\b|\b(?:xcodebuild|swift|cargo|go)\s+test\b|\bdev:session\b|\b(?:typecheck|testplan:validate|architecture:check|task-contract:verify|docs:check)\b|\bverify(?:[-_.a-z0-9]*)\.(?:c?js|mjs|ts|mts|sh|py)\b|\be2e\b)/i;

export interface VerificationTokenSpec {
  label: string;
  match: (command: string) => boolean;
  isPrimaryCommand?: boolean;
}

export function isExecutableCommandHint(hint: string): boolean {
  const trimmed = hint.replace(/\s+/g, " ").trim();
  if (!trimmed || /[\r\n]/.test(hint)) return false;
  if (CJK_OR_PROSE_PUNCT_RE.test(trimmed)) return false;
  return (
    EXECUTABLE_COMMAND_PREFIX_RE.test(trimmed) ||
    EXECUTABLE_PATH_OR_SCRIPT_RE.test(trimmed)
  );
}

export function extractCommandHintSpecs(hint: string): VerificationTokenSpec[] {
  const trimmed = hint.replace(/\s+/g, " ").trim();
  if (!trimmed) return [];
  const extracted = extractVerificationSpecs(trimmed);
  if (extracted.length > 0) return extracted;
  if (!isExecutableCommandHint(trimmed)) return [];
  const needle = trimmed.toLowerCase();
  return [
    {
      label: trimmed,
      match: (cmd) => cmd.replace(/\s+/g, " ").toLowerCase().includes(needle),
    },
  ];
}

export function sanitizeVerificationCommandHints(
  hints: readonly string[],
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (value: string) => {
    const normalized = value.replace(/\s+/g, " ").trim();
    if (!normalized) return;
    const key = normalized.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(normalized);
  };
  for (const hint of hints) {
    const trimmed = hint.replace(/\s+/g, " ").trim();
    if (!trimmed) continue;
    if (isExecutableCommandHint(trimmed)) {
      add(trimmed);
      continue;
    }
    for (const spec of extractVerificationSpecs(trimmed)) {
      add(spec.label);
    }
  }
  return out.slice(0, 4);
}

export function isPureExplanationRequest(text: string): boolean {
  if (!EXPLANATION_INTENT_RE.test(text)) return false;
  if (EXECUTION_INTENT_RE.test(text)) return false;
  return true;
}

export function extractVerificationSpecs(text: string): VerificationTokenSpec[] {
  if (isPureExplanationRequest(text)) return [];
  const lower = text.toLowerCase();
  const specs: VerificationTokenSpec[] = [];
  const seen = new Set<string>();
  const add = (
    label: string,
    match: (command: string) => boolean,
    isPrimaryCommand = false,
  ) => {
    const key = label.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    specs.push({ label, match, ...(isPrimaryCommand ? { isPrimaryCommand: true } : {}) });
  };

  if (lower.includes("--self-check") || lower.includes("self-check")) {
    add("--self-check", (cmd) => cmd.toLowerCase().includes("--self-check"));
  }
  if (lower.includes("architecture:check")) {
    add("architecture:check", (cmd) => cmd.toLowerCase().includes("architecture:check"));
  }
  if (lower.includes("testplan:validate")) {
    add("testplan:validate", (cmd) => cmd.toLowerCase().includes("testplan:validate"));
  }
  if (lower.includes("docs:check")) {
    add("docs:check", (cmd) => cmd.toLowerCase().includes("docs:check"));
  }
  if (lower.includes("configuration:check")) {
    add("configuration:check", (cmd) => cmd.toLowerCase().includes("configuration:check"));
  }
  if (lower.includes("task-contract:verify")) {
    add("task-contract:verify", (cmd) => cmd.toLowerCase().includes("task-contract:verify"));
  }

  if (/\bshared\b.*typecheck|@runweave\/shared\s+typecheck/i.test(text)) {
    add("shared typecheck", (cmd) => {
      const c = cmd.toLowerCase();
      return c.includes("typecheck") && c.includes("shared");
    });
  }
  if (/\bbackend\b.*typecheck|@runweave\/backend\s+typecheck/i.test(text)) {
    add("backend typecheck", (cmd) => {
      const c = cmd.toLowerCase();
      return c.includes("typecheck") && c.includes("backend");
    });
  }
  if (/\bfrontend\b.*typecheck|@runweave\/frontend\s+typecheck/i.test(text)) {
    add("frontend typecheck", (cmd) => {
      const c = cmd.toLowerCase();
      return c.includes("typecheck") && c.includes("frontend");
    });
  }
  if (
    lower.includes("typecheck") &&
    !seen.has("shared typecheck") &&
    !seen.has("backend typecheck") &&
    !seen.has("frontend typecheck")
  ) {
    add("typecheck", (cmd) => cmd.toLowerCase().includes("typecheck"));
  }
  if (/\bfrontend\b.*lint|@runweave\/frontend\s+lint/i.test(text)) {
    add("frontend lint", (cmd) => {
      const c = cmd.toLowerCase();
      return c.includes("lint") && c.includes("frontend");
    });
  } else if (/\bbackend\b.*lint|@runweave\/backend\s+lint/i.test(text)) {
    add("backend lint", (cmd) => {
      const c = cmd.toLowerCase();
      return c.includes("lint") && c.includes("backend");
    });
  } else if (/\blint\b/i.test(text)) {
    add("lint", (cmd) => /\blint\b/i.test(cmd));
  }

  // Evolution Flywheel primary orchestration commands (WP2.1)
  for (const evoMatch of text.matchAll(
    /\bpnpm(?:\s+(?:-s|--silent|-q|--quiet))*\s+(?:run\s+)?evolution-loop(?:\s+--)?\s+(cycle|daily|weekly)\b((?:[ \t]+--(?:state-root|eval-home|ledger|ledger-path|profile-dir|repo-root|limit|wait-lease-seconds|trigger-run-id|exclude-run-id|health-url|suite|mode)(?:=[^\s`"'，。！？；|&;()]+|[ \t]+[^\s`"'，。！？；|&;()]+)|[ \t]+--(?:dry-run|json|detached))*)/gi,
  )) {
    const subcommand = evoMatch[1]!.toLowerCase();
    const trailingFlags = evoMatch[2] ?? "";
    const promptRequestsDryRun = /(?:^|\s)--dry-run(?:\s|=|$)/i.test(trailingFlags);
    const evoInvocationRe = new RegExp(
      `(?:\\bpnpm(?:\\s+(?:-s|--silent|-q|--quiet|(?:--dir|-C)\\s+\\S+))*\\s+(?:run\\s+)?evolution-loop|\\bevolution-loop\\/cli\\.mts)\\b(?:\\s+--)?\\s+${subcommand}\\b`,
      "i",
    );
    add(
      promptRequestsDryRun
        ? `pnpm evolution-loop -- ${subcommand} --dry-run`
        : `pnpm evolution-loop -- ${subcommand}`,
      (cmd) => {
        const segments = cmd.split(/\s*(?:&&|\|\||;|\r?\n)\s*/);
        return segments.some((segment) => {
          if (!evoInvocationRe.test(segment)) return false;
          if (/(?:^|\s)(?:--help|-h)(?:\s|$|['"])/i.test(segment)) return false;
          const hasDryRun = /(?:^|\s)--dry-run(?:\s|=|$|['"])/i.test(segment);
          return promptRequestsDryRun ? hasDryRun : !hasDryRun;
        });
      },
      true,
    );
  }

  // Standard test / build / script commands (P1-3)
  if (/\b(?:npm|pnpm|yarn)\s+(?:run\s+)?test(?::[a-z0-9._-]+)?\b/i.test(text)) {
    const m = text.match(/\b(?:npm|pnpm|yarn)\s+(?:run\s+)?(test(?::[a-z0-9._-]+)?)\b/i);
    const scriptName = (m?.[1] ?? "test").toLowerCase();
    add(m?.[0] ?? "npm test", (cmd) => {
      const c = cmd.toLowerCase();
      return new RegExp(
        `\\b(?:npm|pnpm|yarn)\\s+(?:run\\s+)?${scriptName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`,
      ).test(c);
    });
  }
  for (const runMatch of text.matchAll(/\b(?:npm|pnpm|yarn)\s+run\s+([a-z0-9._:-]+)\b/gi)) {
    const script = runMatch[1]!.toLowerCase();
    if (
      script === "test" ||
      script.startsWith("test:") ||
      script === "evolution-loop" ||
      script === "lint" ||
      script === "typecheck" ||
      script === "build" ||
      script === "architecture:check" ||
      script === "testplan:validate" ||
      script === "docs:check" ||
      script === "configuration:check" ||
      script === "task-contract:verify"
    ) {
      continue;
    }
    const isVerificationScript = /(?:^|:)(?:lint|typecheck|check|verify|test|build)(?:$|:)/i.test(
      script,
    );
    add(`run ${script}`, (cmd) => cmd.toLowerCase().includes(script), !isVerificationScript);
  }
  if (/\b(?:npm\s+run\s+build|pnpm\s+(?:--filter\s+\S+\s+)?build|yarn\s+build)\b/i.test(text)) {
    add("build", (cmd) => /\b(?:npm|pnpm|yarn)\b[^\n]*\bbuild\b/i.test(cmd));
  }
  for (const tool of [
    "pytest",
    "vitest",
    "jest",
    "cargo test",
    "cargo build",
    "go test",
    "swift test",
    "swift build",
  ] as const) {
    if (lower.includes(tool)) {
      add(tool, (cmd) => cmd.toLowerCase().includes(tool));
    }
  }
  for (const scriptMatch of text.matchAll(
    /\b(?:sh|bash|node|tsx|python3?)\s+([A-Za-z0-9._/-]+\.(?:sh|mjs|cjs|js|ts|mts|py))\b/gi,
  )) {
    const scriptPath = scriptMatch[1]!;
    const base = scriptPath.split("/").pop()!.toLowerCase();
    add(scriptMatch[0], (cmd) => cmd.toLowerCase().includes(base), true);
  }

  return specs;
}

export function findLatestMatchingCommand(
  observedCommands: TaskEvidenceItem[],
  predicate: (cmd: string) => boolean,
): TaskEvidenceItem | undefined {
  let latest: TaskEvidenceItem | undefined;
  for (const item of observedCommands) {
    if (!item.command) continue;
    if (READ_ONLY_PROBE_CMD_RE.test(item.command)) continue;
    if (!predicate(item.command)) continue;
    if (!latest || (item.sequence ?? 0) >= (latest.sequence ?? 0)) {
      latest = item;
    }
  }
  return latest;
}

function normalizeCommandKey(command: string): string {
  return command.replace(/\s+/g, " ").trim().toLowerCase();
}

export function findLatestByCommandText(
  observedCommands: TaskEvidenceItem[],
  targetCommand: string,
): TaskEvidenceItem | undefined {
  const key = normalizeCommandKey(targetCommand);
  let latest: TaskEvidenceItem | undefined;
  for (const item of observedCommands) {
    if (!item.command) continue;
    if (normalizeCommandKey(item.command) !== key) continue;
    if (!latest || (item.sequence ?? 0) >= (latest.sequence ?? 0)) {
      latest = item;
    }
  }
  return latest;
}

export function extractBasenames(text: string): string[] {
  const out: string[] = [];
  for (const match of text.matchAll(EXPLICIT_FILE_BASENAME_RE)) {
    if (match[1]) out.push(match[1].toLowerCase());
  }
  return [...new Set(out)];
}

export function isPureTextCriterion(text: string): boolean {
  if (CODE_OR_FILE_WRITE_CRITERION_RE.test(text)) return false;
  return PURE_TEXT_CRITERION_RE.test(text);
}

function tokenizeForMatch(text: string): string[] {
  const tokens: string[] = [];
  for (const m of text.toLowerCase().matchAll(/[a-z0-9._/-]{2,}/g)) {
    tokens.push(m[0]);
  }
  const cjkRuns = text.match(/[\u4e00-\u9fff]{2,}/g) ?? [];
  for (const run of cjkRuns) {
    for (let i = 0; i < run.length - 1; i += 1) {
      tokens.push(run.slice(i, i + 2));
    }
  }
  return [...new Set(tokens)];
}

export function tokenOverlapScore(a: string, b: string): number {
  const ta = tokenizeForMatch(a);
  if (ta.length === 0) return 0;
  const tb = new Set(tokenizeForMatch(b));
  let hits = 0;
  for (const t of ta) {
    if (tb.has(t)) hits += 1;
  }
  return hits / ta.length;
}

export function isCommandRelevantToCriterion(
  command: string,
  criterionText: string,
): boolean {
  if (READ_ONLY_PROBE_CMD_RE.test(command)) return false;
  const cmdLower = command.toLowerCase();
  const critLower = criterionText.toLowerCase();
  if (extractVerificationSpecs(criterionText).some((s) => s.match(command))) return true;
  if (extractBasenames(criterionText).some((b) => cmdLower.includes(b))) return true;
  if (
    /(?:构建|编译|打包|build)/iu.test(critLower) &&
    /\b(?:build|tsc|vite|webpack|esbuild|rollup|cargo|swift|xcodebuild|make)\b/i.test(cmdLower)
  ) {
    return true;
  }
  if (
    /(?:测试|自检|单测|回归|test|check|verify)/iu.test(critLower) &&
    /\b(?:test|verify|check|vitest|jest|pytest|playwright)\b/i.test(cmdLower)
  ) {
    return true;
  }
  if (/(?:删除|移除|清理)/u.test(critLower) && /\b(?:rm|git\s+rm|unlink)\b/i.test(cmdLower)) {
    return true;
  }
  if (
    /(?:部署|发布|安装|启动)/u.test(critLower) &&
    /\b(?:deploy|publish|install|start|update|restart)\b/i.test(cmdLower)
  ) {
    return true;
  }
  const critAscii = (critLower.match(/[a-z][a-z0-9._:-]{2,}/g) ?? []).filter(
    (w) => !["the", "and", "for", "with", "from", "that", "this", "pass", "fail"].includes(w),
  );
  if (critAscii.some((tok) => cmdLower.includes(tok))) return true;

  const requiresSpecificNonVerificationAction =
    /(?:构建|编译|打包|\bbuild\b|删除|移除|清理|部署|发布|安装)/iu.test(critLower) &&
    !/(?:测试|验证|验收|自检|回归|观察|显示|一致|区分|状态|界面|交互|行为|功能|test|verify|check)/iu.test(
      critLower,
    );
  if (
    !isPureTextCriterion(criterionText) &&
    !requiresSpecificNonVerificationAction &&
    VERIFICATION_HARNESS_CMD_RE.test(command)
  ) {
    return true;
  }
  return false;
}
