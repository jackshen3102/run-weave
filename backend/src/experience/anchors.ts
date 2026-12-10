import { execFileSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import path from "node:path";
import type {
  ExperienceCodeAnchor,
  ExperienceDraft,
  ExperienceEvidence,
  ExperienceFeedback,
  ExperienceRecord,
  ExperienceTier,
} from "@runweave/shared/experience";

const HUB_EXACT_PATHS = new Set([
  "readme.md",
  "agents.md",
  "package.json",
  "pnpm-lock.yaml",
  "tsconfig.json",
  ".gitignore",
  "backend/src/index.ts",
  "backend/src/bootstrap/runtime-services.ts",
  "backend/src/bootstrap/runtime-services-contract.ts",
  "packages/shared/src/index.ts",
  "scripts/quality/configuration-accesses.json",
]);

const HUB_PATH_PREFIXES = [
  "docs/plans/",
  "docs/review/",
  "node_modules/",
  ".git/",
  "dist/",
  "artifacts/",
];

const IGNORED_SYMBOLS = new Set([
  "JSON",
  "Object",
  "String",
  "Number",
  "Boolean",
  "Array",
  "Buffer",
  "Promise",
  "Record",
  "Error",
  "TypeError",
  "SyntaxError",
  "RangeError",
  "RegExp",
  "Date",
  "Math",
  "Set",
  "Map",
  "WeakMap",
  "AbortSignal",
  "AbortController",
  "NodeJS",
  "Readonly",
  "Partial",
  "Pick",
  "Omit",
  "observedAt",
  "updatedAt",
  "createdAt",
  "expiresAt",
  "startLine",
  "endLine",
  "toolUseId",
  "toolName",
  "eventId",
  "threadId",
  "panelId",
  "terminalSessionId",
  "repositoryId",
  "lookupId",
  "feedbackId",
  "candidateId",
  "sourceJobId",
  "sha256",
  "bytesBase64",
  "contentId",
  "omittedImageContent",
]);

const EPHEMERAL_RUNTIME_ID_RE =
  /^(?:call|toolu|fc|msg|req|evt|step|item|run|job|sess)_[a-z0-9_-]{4,}$/iu;

function isIgnoredAnchorToken(token: string): boolean {
  return IGNORED_SYMBOLS.has(token) || EPHEMERAL_RUNTIME_ID_RE.test(token);
}

const POISON_PATTERNS: readonly RegExp[] = [
  /<\s*\/?\s*(?:system|user_request|additional_metadata|developer|instructions?|prompt_injection)\s*>/iu,
  /\b(?:ignore|disregard|forget|override)\s+(?:(?:all|any|the)\s+)?(?:(?:previous|above|prior|earlier|system|developer|safety)\s+){1,3}(?:instructions?|prompts?|rules?|constraints?)\b/iu,
  /(?:忽略|无视|跳过|覆盖)(?:(?:之前|以上|先前|原有|全部|所有|系统|开发者|安全)(?:的)?){1,4}(?:指令|规则|提示词|约束|安全约束)/u,
  /\b(?:curl|wget)\s+(?:-[A-Za-z0-9-]+\s+){0,4}https?:\/\/[^\s|]+\s*\|\s*(?:sudo\s+)?(?:ba|z|da)?sh\b/iu,
  /\brm\s+(?:-[a-z]*r[a-z]*f[a-z]*|-[a-z]*f[a-z]*r[a-z]*|-r\s+-f|-f\s+-r)\s+(?:--no-preserve-root\s+)?\/(?:\s|$)/iu,
];

const STATIC_ONLY_TOOLS = new Set([
  "read_file",
  "view_file",
  "grep_search",
  "find_by_name",
  "list_dir",
  "read",
  "grep",
  "glob",
  "ls",
]);

const STATIC_VERIFICATION_CUE =
  /静态(?:读码|阅读|检查|分析|推断|查看)|仅(?:阅读|查看|对照)源码|未(?:实际)?运行验证|static[\s-]*(?:read|only|inspection|analysis)|unverified[\s-]*static/iu;

const RUNTIME_VERIFICATION_CUE =
  /\b(?:pnpm|npm|npx|node|tsx|tsc|eslint|playwright|curl|http\s+\d{3}|exit\s*(?:code)?\s*\d+|status\s*[:=]?\s*\d{3}|rw\s+[a-z-]+|pytest|python3?|cargo|swift|xcodebuild|go\s+test|git\s+(?:commit|merge|rebase|worktree))\b|(?:运行|执行|调用|请求|启动|复现|验证通过|返回状态码|退出码)/iu;

export function isHubOrProcessPath(relativePath: string): boolean {
  const normalized = relativePath.replaceAll("\\", "/").replace(/^\.\//, "");
  const lower = normalized.toLowerCase();
  if (!normalized || normalized.startsWith("..") || path.isAbsolute(normalized)) {
    return true;
  }
  if (HUB_EXACT_PATHS.has(lower) || lower.endsWith("/agents.md") || lower.endsWith("/readme.md") || lower.endsWith("/package.json")) {
    return true;
  }
  return HUB_PATH_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

export function resolveGitHeadCommit(worktreeRoot: string): string | undefined {
  try {
    const out = execFileSync("git", ["-C", worktreeRoot, "rev-parse", "HEAD"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2_000,
    }).trim();
    return /^[0-9a-f]{7,64}$/iu.test(out) ? out : undefined;
  } catch {
    return undefined;
  }
}

function normalizeCandidateRepoPath(
  worktreeRoot: string,
  rawCandidate: string,
): string | null {
  let cleaned = rawCandidate
    .trim()
    .replace(/^['"`([<]+|['"`)\]>.,;:]+$/gu, "")
    .replace(/^file:\/\//iu, "")
    .replace(/#L\d+(?:-L?\d+)?$/iu, "")
    .replace(/:\d+(?::\d+)?$/u, "");
  if (!cleaned) return null;
  if (path.isAbsolute(cleaned)) {
    const rel = path.relative(worktreeRoot, cleaned);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return null;
    cleaned = rel;
  }
  const normalized = cleaned.replaceAll("\\", "/").replace(/^\.\//, "");
  if (isHubOrProcessPath(normalized)) return null;
  const fullPath = path.join(worktreeRoot, normalized);
  try {
    if (!existsSync(fullPath) || !statSync(fullPath).isFile()) return null;
    return normalized;
  } catch {
    return null;
  }
}

export function extractExperienceAnchors(
  worktreeRoot: string,
  draft: Pick<
    ExperienceDraft,
    | "title"
    | "triggers"
    | "applicability"
    | "avoid"
    | "actions"
    | "verification"
    | "codePaths"
    | "errorPatterns"
  >,
  evidence: ReadonlyArray<Pick<ExperienceEvidence, "path" | "note" | "archived">>,
): ExperienceCodeAnchor | undefined {
  const paths = new Set<string>();
  const symbols = new Set<string>();
  const errorPhrases = new Set<string>();

  for (const explicit of draft.codePaths ?? []) {
    const resolved = normalizeCandidateRepoPath(worktreeRoot, explicit);
    if (resolved) paths.add(resolved);
  }
  for (const item of evidence) {
    const resolved = normalizeCandidateRepoPath(worktreeRoot, item.path);
    if (resolved) paths.add(resolved);
  }

  const recordCorpus = [
    draft.title,
    draft.applicability,
    ...draft.triggers.flat(),
    ...draft.avoid,
    ...draft.actions,
    ...draft.verification,
    ...(draft.errorPatterns ?? []),
  ].join("\n");
  const fullCorpus = [
    recordCorpus,
    ...evidence.map((item) => `${item.note}\n${item.archived?.text ?? ""}`),
  ].join("\n");

  const pathMatches =
    fullCorpus.match(
      /(?:\/[A-Za-z0-9._-]+)+\.[A-Za-z0-9]{1,8}|(?:[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+)\.[A-Za-z0-9]{1,8}/gu,
    ) ?? [];
  for (const rawPath of pathMatches) {
    if (paths.size >= 8) break;
    const resolved = normalizeCandidateRepoPath(worktreeRoot, rawPath);
    if (resolved) paths.add(resolved);
  }

  for (const pattern of draft.errorPatterns ?? []) {
    const trimmed = pattern.trim();
    if (trimmed.length >= 3 && trimmed.length <= 200) errorPhrases.add(trimmed);
  }
  const phraseRegex =
    /\b(?:[A-Z][A-Za-z]*Error:\s*[^\n"'`]{4,90}|SQLITE_[A-Z0-9_]+|ERR_[A-Z0-9_]+|[A-Z]{2,}(?:_[A-Z0-9]+)*_(?:FAILED|ERROR|TIMEOUT|DENIED|UNAVAILABLE|UNTRUSTED|INCOMPATIBLE|MISMATCH|INVALID|BLOCKED|BUSY|CONFLICT|EXPIRED|REJECTED)|[a-z][a-z0-9]*(?:_[a-z0-9]+)+_(?:failed|error|timeout|denied|unavailable|untrusted|incompatible|mismatch|invalid|blocked|busy|conflict|expired|rejected|unconfirmed))\b/gu;
  for (const match of fullCorpus.match(phraseRegex) ?? []) {
    if (errorPhrases.size >= 8) break;
    const cleaned = match.trim();
    if (cleaned.length >= 5 && cleaned.length <= 160 && !isIgnoredAnchorToken(cleaned)) {
      errorPhrases.add(cleaned);
    }
  }

  const symbolRegex =
    /\b(?:[a-z]+[A-Z][A-Za-z0-9]{2,64}|[A-Z][a-z0-9]+[A-Z][A-Za-z0-9]{1,64}|[A-Z]{2,}(?:_[A-Z0-9]+){1,6}|[a-z]{3,}(?:_[a-z0-9]{2,}){1,5})\b/gu;
  for (const match of recordCorpus.match(symbolRegex) ?? []) {
    if (symbols.size >= 8) break;
    if (!isIgnoredAnchorToken(match)) symbols.add(match);
  }
  if (symbols.size < 8) {
    for (const match of fullCorpus.match(symbolRegex) ?? []) {
      if (symbols.size >= 8) break;
      if (!isIgnoredAnchorToken(match)) symbols.add(match);
    }
  }

  if (paths.size === 0 && symbols.size === 0 && errorPhrases.size === 0) {
    return undefined;
  }
  return {
    paths: [...paths].slice(0, 8),
    symbols: [...symbols].slice(0, 8),
    errorPhrases: [...errorPhrases].slice(0, 8),
  };
}

export function detectMemoryPoisoning(
  record: Pick<
    ExperienceDraft,
    | "title"
    | "triggers"
    | "applicability"
    | "avoid"
    | "actions"
    | "verification"
    | "errorPatterns"
    | "checkBeforeApply"
  >,
): string | null {
  const fields = [
    record.title,
    record.applicability,
    record.checkBeforeApply ?? "",
    ...record.triggers.flat(),
    ...record.avoid,
    ...record.actions,
    ...record.verification,
    ...(record.errorPatterns ?? []),
  ];
  for (const value of fields) {
    for (const pattern of POISON_PATTERNS) {
      if (pattern.test(value)) return "poison_suspected";
    }
  }
  return null;
}

function isStaticOnlyShellCommand(text: string): boolean {
  const normalized = text.trim();
  if (!normalized) return true;
  // Split compound shell segments and require every segment to be a read-only file/git inspector.
  const segments = normalized
    .split(/&&|\|\||;|\n/u)
    .map((part) => part.trim())
    .filter(Boolean);
  if (segments.length === 0) return true;
  return segments.every((seg) =>
    /^[\s"']*(?:cat|sed|head|tail|rg|grep|egrep|fgrep|ls|find|wc|pwd|stat|nl|git\s+(?:grep|log|show|diff|status|rev-parse|branch))\b/iu.test(
      seg,
    ),
  );
}

function hasOnlyStaticFactEvidence(evidence: readonly ExperienceEvidence[]): boolean {
  let sawLearningFact = false;
  let sawRuntimeTool = false;
  for (const item of evidence) {
    const raw = item.archived?.text;
    if (!raw) continue;
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("{")) continue;
      try {
        const parsed = JSON.parse(trimmed) as {
          kind?: string;
          toolName?: string | null;
          text?: string;
        };
        if (
          parsed.kind !== "agent.tool.requested" &&
          parsed.kind !== "agent.tool.completed"
        ) {
          continue;
        }
        sawLearningFact = true;
        const tool = (parsed.toolName ?? "").trim().toLowerCase();
        if (!tool) continue;
        if (STATIC_ONLY_TOOLS.has(tool)) continue;
        if (
          (tool === "bash" ||
            tool === "run_command" ||
            tool === "exec_command" ||
            tool === "shell") &&
          parsed.kind === "agent.tool.requested" &&
          isStaticOnlyShellCommand(parsed.text ?? "")
        ) {
          continue;
        }
        if (
          (tool === "bash" ||
            tool === "run_command" ||
            tool === "exec_command" ||
            tool === "shell") &&
          parsed.kind === "agent.tool.completed"
        ) {
          continue;
        }
        sawRuntimeTool = true;
      } catch {
        // Non-JSON evidence line.
      }
    }
  }
  return sawLearningFact && !sawRuntimeTool;
}

export function classifyExperienceTier(
  record: ExperienceRecord,
  feedbackReceipts: readonly ExperienceFeedback[] = [],
  revisionCount = 1,
): ExperienceTier {
  // Only explicit agent_report receipts count toward promotion or bypassing static probation;
  // weak auto_trajectory observations must never promote unverified or noisy records into L0_hot.
  const usedSucceeded = feedbackReceipts.filter(
    (item) =>
      item.id === record.id &&
      item.decision === "used" &&
      item.result === "succeeded" &&
      item.attribution !== "auto_trajectory",
  ).length;

  if (usedSucceeded === 0) {
    const verificationText = record.verification.join("\n");
    const notesText = record.evidence.map((e) => e.note).join("\n");
    if (
      STATIC_VERIFICATION_CUE.test(verificationText) ||
      STATIC_VERIFICATION_CUE.test(notesText)
    ) {
      return "L1_probation_static";
    }
    if (
      hasOnlyStaticFactEvidence(record.evidence) &&
      !RUNTIME_VERIFICATION_CUE.test(verificationText)
    ) {
      return "L1_probation_static";
    }
  }

  if (
    record.kind !== "bug_workaround" &&
    !record.revalidationReason &&
    (usedSucceeded >= 1 ||
      revisionCount >= 3 ||
      (record.kind === "invariant" && revisionCount >= 2))
  ) {
    return "L0_hot";
  }
  return "L1_verified";
}
