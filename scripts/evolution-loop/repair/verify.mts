import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { prepareDependencies } from "../../harness-evolution/worktree-dependencies.mts";
import { redactSensitiveText } from "../harvester/paths.mts";
import type { EvolutionIssueRecord, LivingCaseRecord } from "../types.mts";
import {
  defaultCommandRunner,
  runGit,
  type CommandRunner,
} from "./git-ops.mts";

export interface LeakFinding {
  file: string | null;
  line: number | null;
  kind: string;
  snippet: string;
}

const LEAK_RULES: ReadonlyArray<{ kind: string; pattern: RegExp }> = [
  { kind: "mac_home_path", pattern: /\/Users\/[A-Za-z0-9._-]+/ },
  { kind: "linux_home_path", pattern: /\/home\/[A-Za-z0-9._-]+/ },
  { kind: "windows_home_path", pattern: /C:[\\]Users[\\][A-Za-z0-9._-]+/i },
  { kind: "runweave_home_path", pattern: /~\/\.runweave\// },
  { kind: "github_pat_ghp", pattern: /\bghp_[A-Za-z0-9]{10,}\b/ },
  { kind: "github_oauth_gho", pattern: /\bgho_[A-Za-z0-9]{10,}\b/ },
  { kind: "secret_key_sk", pattern: /\bsk-[A-Za-z0-9_-]{12,}\b/ },
  { kind: "private_key_pem", pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  { kind: "bearer_token", pattern: /\bBearer\s+[A-Za-z0-9._~+/-]{12,}=*/i },
];

export function scanDiffForLeaks(diffText: string): LeakFinding[] {
  const findings: LeakFinding[] = [];
  let currentFile: string | null = null;
  let currentLine: number | null = null;

  for (const rawLine of diffText.split(/\r?\n/)) {
    if (rawLine.startsWith("+++ ")) {
      const target = rawLine.slice(4).trim();
      currentFile = target === "/dev/null" ? null : target.replace(/^b\//, "");
      continue;
    }
    if (rawLine.startsWith("@@ ")) {
      const match = /\+(\d+)/.exec(rawLine);
      currentLine = match ? Number(match[1]) : null;
      continue;
    }
    if (rawLine.startsWith("+") && !rawLine.startsWith("+++")) {
      const addedText = rawLine.slice(1);
      for (const rule of LEAK_RULES) {
        if (rule.pattern.test(addedText)) {
          findings.push({
            file: currentFile,
            line: currentLine,
            kind: rule.kind,
            snippet: redactSensitiveText(addedText.trim()).slice(0, 120),
          });
        }
      }
      if (currentLine !== null) currentLine += 1;
      continue;
    }
    if (!rawLine.startsWith("-") && currentLine !== null) {
      currentLine += 1;
    }
  }
  return findings;
}

export interface VerifyChecksContext {
  worktreeDir: string;
  baseCommit: string;
  changedFiles: string[];
  issue: EvolutionIssueRecord;
}

export interface VerifyChecksOutcome {
  ok: boolean;
  failedStep?: string | null;
  diagnostics?: string[];
}

export type VerifyChecksRunner = (ctx: VerifyChecksContext) => Promise<VerifyChecksOutcome>;

export interface EvalRunnerRequest {
  mode: "baseline" | "candidate" | "core_anchors";
  worktreeDir: string;
  cwd: string;
  commitSha: string;
  suite: EvolutionIssueRecord["suite"];
  caseId: string | null;
  evalHome?: string;
}

export interface EvalRunnerOutcome {
  passed: boolean;
  diagnostics?: string;
}

export type CandidateEvalRunner = (req: EvalRunnerRequest) => Promise<EvalRunnerOutcome>;

export interface VerifyCandidateOptions {
  worktreeDir: string;
  baseCommit: string;
  issue: EvolutionIssueRecord;
  livingCase?: LivingCaseRecord | null;
  repoRoot?: string;
  evalHome?: string;
  prepareDeps?: boolean;
  runChecks?: VerifyChecksRunner;
  evalRunner?: CandidateEvalRunner;
  commandRunner?: CommandRunner;
  allowBaselinePass?: boolean;
  skipEval?: boolean;
  alwaysRunDocsCheck?: boolean;
}

export interface VerifyCandidateResult {
  ok: boolean;
  failedStep: string | null;
  diagnostics: string[];
  leakedFindings: LeakFinding[];
  changedFiles: string[];
  redToGreenVerified: boolean;
  coreAnchorsPassed: boolean;
}

async function runDefaultRepoChecks(
  ctx: VerifyChecksContext,
  runner: CommandRunner,
  alwaysRunDocsCheck: boolean,
): Promise<VerifyChecksOutcome> {
  const steps: Array<{ name: string; args: string[] }> = [
    { name: "typecheck", args: ["typecheck"] },
    { name: "lint", args: ["lint"] },
    { name: "architecture:check", args: ["architecture:check"] },
    { name: "quality:no-unit-tests", args: ["quality:no-unit-tests"] },
  ];
  const touchedDocs =
    alwaysRunDocsCheck ||
    ctx.changedFiles.some((f) => f.startsWith("docs/") || f.endsWith(".md") || f.endsWith(".mdx"));
  if (touchedDocs) {
    steps.push({ name: "docs:check", args: ["docs:check"] });
  }

  const diagnostics: string[] = [];
  for (const step of steps) {
    const res = await runner("pnpm", step.args, {
      cwd: ctx.worktreeDir,
      timeoutMs: 300_000,
    });
    if (res.exitCode !== 0) {
      const detail = (res.stderr || res.stdout).trim().slice(0, 1500);
      diagnostics.push(`${step.name} failed (exit ${res.exitCode}): ${redactSensitiveText(detail)}`);
      return { ok: false, failedStep: step.name, diagnostics };
    }
    diagnostics.push(`${step.name}: ok`);
  }
  return { ok: true, failedStep: null, diagnostics };
}

async function resolveDepSourceRoot(
  worktreeDir: string,
  explicitRepoRoot: string | undefined,
  runner: CommandRunner,
): Promise<string | null> {
  if (fs.existsSync(path.join(worktreeDir, "node_modules"))) return worktreeDir;
  if (explicitRepoRoot && fs.existsSync(path.join(explicitRepoRoot, "node_modules"))) {
    return explicitRepoRoot;
  }
  const commonRes = await runGit(worktreeDir, ["rev-parse", "--git-common-dir"], runner);
  if (commonRes.exitCode === 0 && commonRes.stdout.trim()) {
    const commonDir = path.resolve(worktreeDir, commonRes.stdout.trim());
    const repoCandidate = path.basename(commonDir) === ".git" ? path.dirname(commonDir) : commonDir;
    if (fs.existsSync(path.join(repoCandidate, "node_modules"))) return repoCandidate;
  }
  return null;
}

async function runBaselineEvalInDetachedWorktree(params: {
  worktreeDir: string;
  baseCommit: string;
  repoRoot?: string;
  prepareDeps?: boolean;
  suite: EvolutionIssueRecord["suite"];
  caseId: string | null;
  evalHome?: string;
  evalRunner: CandidateEvalRunner;
  runner: CommandRunner;
}): Promise<{ ok: true; outcome: EvalRunnerOutcome } | { ok: false; error: string }> {
  const tmpParent = fs.mkdtempSync(path.join(os.tmpdir(), "rw-evolve-baseline-"));
  const baselineDir = path.join(tmpParent, "wt");
  let worktreeAdded = false;
  try {
    const addRes = await runGit(
      params.worktreeDir,
      ["worktree", "add", "--detach", baselineDir, params.baseCommit],
      params.runner,
    );
    if (addRes.exitCode !== 0) {
      return {
        ok: false,
        error: `baseline worktree checkout at ${params.baseCommit} failed: ${redactSensitiveText((addRes.stderr || addRes.stdout).trim()).slice(0, 600)}`,
      };
    }
    worktreeAdded = true;

    if (params.prepareDeps !== false) {
      const depSource = await resolveDepSourceRoot(params.worktreeDir, params.repoRoot, params.runner);
      if (depSource) {
        await prepareDependencies(depSource, baselineDir);
      }
    }

    const outcome = await params.evalRunner({
      mode: "baseline",
      worktreeDir: baselineDir,
      cwd: baselineDir,
      commitSha: params.baseCommit,
      suite: params.suite,
      caseId: params.caseId,
      evalHome: params.evalHome,
    });
    return { ok: true, outcome };
  } finally {
    if (worktreeAdded) {
      await runGit(params.worktreeDir, ["worktree", "remove", "--force", baselineDir], params.runner);
    }
    try {
      fs.rmSync(tmpParent, { recursive: true, force: true });
    } catch {
      // best-effort cleanup
    }
    if (worktreeAdded) {
      await runGit(params.worktreeDir, ["worktree", "prune"], params.runner);
    }
  }
}

async function runDefaultEvalCheck(
  req: EvalRunnerRequest,
  runner: CommandRunner,
): Promise<EvalRunnerOutcome> {
  const args = ["eval:run", "--", "--suite", req.suite, "--mode", "replay", "--json"];
  if (req.mode !== "core_anchors" && req.caseId) {
    args.push("--case", req.caseId);
  }
  const env: NodeJS.ProcessEnv = { ...process.env, PROMPTFOO_DISABLE_TELEMETRY: "1" };
  if (req.evalHome) env.RUNWEAVE_EVAL_HOME = path.resolve(req.evalHome);
  const res = await runner("pnpm", args, {
    cwd: req.cwd || req.worktreeDir,
    env,
    timeoutMs: 180_000,
  });
  return {
    passed: res.exitCode === 0,
    diagnostics: redactSensitiveText((res.stderr || res.stdout).trim()).slice(0, 800),
  };
}

export async function verifyCandidateWorktree(
  options: VerifyCandidateOptions,
): Promise<VerifyCandidateResult> {
  const runner = options.commandRunner ?? defaultCommandRunner;
  const diagnostics: string[] = [];

  const headRes = await runGit(options.worktreeDir, ["rev-parse", "HEAD"], runner);
  const headSha = headRes.exitCode === 0 ? headRes.stdout.trim() : options.baseCommit;

  const diffCommitted = await runGit(
    options.worktreeDir,
    ["diff", "--unified=0", `${options.baseCommit}..HEAD`],
    runner,
  );
  const diffWorking = await runGit(options.worktreeDir, ["diff", "--unified=0", "HEAD"], runner);
  const fullDiff = [diffCommitted.stdout, diffWorking.stdout].filter(Boolean).join("\n");

  const changedRes = await runGit(
    options.worktreeDir,
    ["diff", "--name-only", `${options.baseCommit}..HEAD`],
    runner,
  );
  const changedFiles = changedRes.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  // 1. Privacy & secret diff scanner (always runs first, zero exceptions)
  const leakedFindings = scanDiffForLeaks(fullDiff);
  if (leakedFindings.length > 0) {
    for (const finding of leakedFindings) {
      diagnostics.push(
        `leak(${finding.kind}) at ${finding.file ?? "diff"}:${finding.line ?? 0}: ${finding.snippet}`,
      );
    }
    return {
      ok: false,
      failedStep: "privacy_leak_scan",
      diagnostics,
      leakedFindings,
      changedFiles,
      redToGreenVerified: false,
      coreAnchorsPassed: false,
    };
  }

  // 2. Automated static & architecture gates
  const checksOutcome = options.runChecks
    ? await options.runChecks({
        worktreeDir: options.worktreeDir,
        baseCommit: options.baseCommit,
        changedFiles,
        issue: options.issue,
      })
    : await runDefaultRepoChecks(
        {
          worktreeDir: options.worktreeDir,
          baseCommit: options.baseCommit,
          changedFiles,
          issue: options.issue,
        },
        runner,
        Boolean(options.alwaysRunDocsCheck),
      );
  if (checksOutcome.diagnostics?.length) diagnostics.push(...checksOutcome.diagnostics);
  if (!checksOutcome.ok) {
    return {
      ok: false,
      failedStep: checksOutcome.failedStep ?? "repo_checks",
      diagnostics,
      leakedFindings: [],
      changedFiles,
      redToGreenVerified: false,
      coreAnchorsPassed: false,
    };
  }

  // 3. Target living case red -> green proof & core anchor zero-regression
  const caseId = options.livingCase?.caseId ?? options.issue.livingCaseId;
  const evalRunner: CandidateEvalRunner =
    options.evalRunner ?? ((req) => runDefaultEvalCheck(req, runner));
  let redToGreenVerified = true;
  let coreAnchorsPassed = true;

  if (!options.skipEval && (caseId || options.evalRunner)) {
    const baselineRun = await runBaselineEvalInDetachedWorktree({
      worktreeDir: options.worktreeDir,
      baseCommit: options.baseCommit,
      repoRoot: options.repoRoot,
      prepareDeps: options.prepareDeps,
      suite: options.issue.suite,
      caseId,
      evalHome: options.evalHome,
      evalRunner,
      runner,
    });
    if (!baselineRun.ok) {
      diagnostics.push(baselineRun.error);
      return {
        ok: false,
        failedStep: "living_case_baseline_checkout_failed",
        diagnostics,
        leakedFindings: [],
        changedFiles,
        redToGreenVerified: false,
        coreAnchorsPassed: false,
      };
    }
    const baseline = baselineRun.outcome;
    const candidate = await evalRunner({
      mode: "candidate",
      worktreeDir: options.worktreeDir,
      cwd: options.worktreeDir,
      commitSha: headSha,
      suite: options.issue.suite,
      caseId,
      evalHome: options.evalHome,
    });
    const baselineRedOk = !baseline.passed || Boolean(options.allowBaselinePass);
    redToGreenVerified = baselineRedOk && candidate.passed;
    if (!redToGreenVerified) {
      const failedStep = !candidate.passed
        ? "living_case_candidate_failed"
        : "living_case_baseline_not_red";
      diagnostics.push(
        `${failedStep}: baselinePassed=${baseline.passed} candidatePassed=${candidate.passed} ${candidate.diagnostics ?? baseline.diagnostics ?? ""}`.trim(),
      );
      return {
        ok: false,
        failedStep,
        diagnostics,
        leakedFindings: [],
        changedFiles,
        redToGreenVerified: false,
        coreAnchorsPassed: false,
      };
    }
    diagnostics.push(`red_to_green(${caseId ?? options.issue.fingerprint}): ok`);

    const anchors = await evalRunner({
      mode: "core_anchors",
      worktreeDir: options.worktreeDir,
      cwd: options.worktreeDir,
      commitSha: headSha,
      suite: options.issue.suite,
      caseId: null,
      evalHome: options.evalHome,
    });
    coreAnchorsPassed = anchors.passed;
    if (!coreAnchorsPassed) {
      diagnostics.push(
        `core_anchor_regression(${options.issue.suite}): ${anchors.diagnostics ?? "failed"}`,
      );
      return {
        ok: false,
        failedStep: "core_anchor_regression",
        diagnostics,
        leakedFindings: [],
        changedFiles,
        redToGreenVerified,
        coreAnchorsPassed: false,
      };
    }
    diagnostics.push(`core_anchors(${options.issue.suite}): ok`);
  }

  return {
    ok: true,
    failedStep: null,
    diagnostics,
    leakedFindings: [],
    changedFiles,
    redToGreenVerified,
    coreAnchorsPassed,
  };
}
