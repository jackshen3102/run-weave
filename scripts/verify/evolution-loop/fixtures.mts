import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { EvolutionLedgerStore } from "../../evolution-loop/ledger/store.mts";
import type { CommandRunner } from "../../evolution-loop/repair/git-ops.mts";
import type { GhPrCheck } from "../../evolution-loop/repair/pr-inspect.mts";
import type { EvolutionIssueRecord, EvolutionSuiteName, SignalSeverity } from "../../evolution-loop/types.mts";

export function gitSync(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_EDITOR: "true" },
  }).trim();
}

export function createIsolatedGitRepos(tmpRoot: string): {
  bareDir: string;
  repoDir: string;
  initialSha: string;
} {
  const bareDir = path.join(tmpRoot, "remote.git");
  const repoDir = path.join(tmpRoot, "repo");
  fs.mkdirSync(bareDir, { recursive: true });
  gitSync(bareDir, ["init", "--bare", "--initial-branch=main"]);
  gitSync(tmpRoot, ["clone", bareDir, repoDir]);
  gitSync(repoDir, ["config", "user.name", "Evolution Bot"]);
  gitSync(repoDir, ["config", "user.email", "bot@example.invalid"]);

  fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
  fs.mkdirSync(path.join(repoDir, "evals", "suites", "runtime-quality"), { recursive: true });
  fs.mkdirSync(path.join(repoDir, "plugins", "toolkit", "skills", "demo"), { recursive: true });
  fs.writeFileSync(path.join(repoDir, "src", "app.ts"), "export const healthy = false;\n", "utf8");
  fs.writeFileSync(
    path.join(repoDir, "evals", "suites", "runtime-quality", "case.yaml"),
    "id: LV-RQ-1\nexpect: healthy\n",
    "utf8",
  );
  fs.writeFileSync(
    path.join(repoDir, "plugins", "toolkit", "skills", "demo", "SKILL.md"),
    "# Demo Skill\n\n## Reminders\nObsolete soft reminder line.\n\n## Core\nKeep this section.\n",
    "utf8",
  );
  gitSync(repoDir, ["add", "-A"]);
  gitSync(repoDir, ["commit", "--no-verify", "-m", "chore: initial baseline"]);
  gitSync(repoDir, ["push", "-u", "origin", "main"]);
  const initialSha = gitSync(repoDir, ["rev-parse", "HEAD"]);
  return { bareDir, repoDir, initialSha };
}

export interface FakePrState {
  number: number;
  url: string;
  branchName: string;
  baseBranch: string;
  state: "OPEN" | "MERGED" | "CLOSED";
  mergeable: string;
  mergeStateStatus: string;
  reviewDecision: string | null;
  checks: GhPrCheck[];
  createdAt: string;
  mergeCommitSha: string | null;
  closed: boolean;
  isDraft: boolean;
}

export interface FakePrScenarioStep {
  mergeable?: string;
  mergeStateStatus?: string;
  reviewDecision?: string | null;
  checks?: GhPrCheck[];
  state?: "OPEN" | "MERGED" | "CLOSED";
}

export function createFakeGhServer(bareDir: string, tmpRoot: string) {
  let nextPrNumber = 100;
  const prs = new Map<number, FakePrState>();
  const scenarios = new Map<string, FakePrScenarioStep[]>();
  const calls: string[][] = [];

  function setBranchScenario(branchPrefix: string, steps: FakePrScenarioStep[]): void {
    scenarios.set(branchPrefix, [...steps]);
  }

  function resolveHeadSha(branchName: string): string {
    try {
      return gitSync(bareDir, ["rev-parse", `refs/heads/${branchName}`]);
    } catch {
      return gitSync(bareDir, ["rev-parse", "refs/heads/main"]);
    }
  }

  function performRealSquashMerge(branchName: string, prNumber: number): string {
    const mergeDir = path.join(tmpRoot, `merge-sim-${prNumber}-${Date.now()}`);
    gitSync(tmpRoot, ["clone", bareDir, mergeDir]);
    try {
      gitSync(mergeDir, ["config", "user.name", "GitHub Merge Queue"]);
      gitSync(mergeDir, ["config", "user.email", "merge@example.invalid"]);
      gitSync(mergeDir, ["checkout", "main"]);
      gitSync(mergeDir, ["merge", "--squash", `origin/${branchName}`]);
      gitSync(mergeDir, ["commit", "--no-verify", "-m", `squash merge PR #${prNumber} (${branchName})`]);
      gitSync(mergeDir, ["push", "origin", "main"]);
      return gitSync(mergeDir, ["rev-parse", "HEAD"]);
    } finally {
      fs.rmSync(mergeDir, { recursive: true, force: true });
    }
  }

  function findScenarioForBranch(branchName: string): FakePrScenarioStep[] | undefined {
    for (const [prefix, steps] of scenarios.entries()) {
      if (branchName === prefix || branchName.startsWith(prefix)) return steps;
    }
    return undefined;
  }

  const ghRunner: CommandRunner = async (_bin, args) => {
    calls.push([...args]);
    if (args[0] !== "pr") return { exitCode: 1, stdout: "", stderr: `unsupported gh command: ${args.join(" ")}` };
    const sub = args[1];

    if (sub === "list") {
      const headIdx = args.indexOf("--head");
      const head = headIdx >= 0 ? args[headIdx + 1] : "";
      const matching = [...prs.values()]
        .filter((p) => p.state === "OPEN" && (!head || p.branchName === head))
        .map((p) => ({ number: p.number, url: p.url, headRefOid: resolveHeadSha(p.branchName) }));
      return { exitCode: 0, stdout: JSON.stringify(matching), stderr: "" };
    }

    if (sub === "create") {
      const head = args[args.indexOf("--head") + 1] ?? "";
      const base = args[args.indexOf("--base") + 1] ?? "main";
      const isDraft = args.includes("--draft");
      nextPrNumber += 1;
      const url = `https://github.com/example/runweave/pull/${nextPrNumber}`;
      prs.set(nextPrNumber, {
        number: nextPrNumber,
        url,
        branchName: head,
        baseBranch: base,
        state: "OPEN",
        mergeable: "MERGEABLE",
        mergeStateStatus: "CLEAN",
        reviewDecision: null,
        checks: [{ name: "ci", state: "SUCCESS", bucket: "pass" }],
        createdAt: new Date().toISOString(),
        mergeCommitSha: null,
        closed: false,
        isDraft,
      });
      return { exitCode: 0, stdout: `${url}\n`, stderr: "" };
    }

    const prNum = Number(args[2]);
    const pr = prs.get(prNum);
    if (!pr) return { exitCode: 1, stdout: "", stderr: `PR #${prNum} not found` };

    if (sub === "view") {
      const jsonArg = args[args.indexOf("--json") + 1] ?? "";
      if (jsonArg.includes("mergeStateStatus") && pr.state === "OPEN") {
        const queue = findScenarioForBranch(pr.branchName);
        if (queue && queue.length > 0) {
          const step = queue.length > 1 ? queue.shift()! : queue[0]!;
          if (step.mergeable !== undefined) pr.mergeable = step.mergeable;
          if (step.mergeStateStatus !== undefined) pr.mergeStateStatus = step.mergeStateStatus;
          if (step.reviewDecision !== undefined) pr.reviewDecision = step.reviewDecision;
          if (step.checks !== undefined) pr.checks = step.checks;
          if (step.state !== undefined) pr.state = step.state;
        }
      }
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          number: pr.number,
          url: pr.url,
          state: pr.state,
          headRefOid: resolveHeadSha(pr.branchName),
          mergeable: pr.mergeable,
          mergeStateStatus: pr.mergeStateStatus,
          reviewDecision: pr.reviewDecision,
          statusCheckRollup: pr.checks,
          createdAt: pr.createdAt,
          mergedAt: pr.state === "MERGED" ? new Date().toISOString() : null,
          mergeCommit: pr.mergeCommitSha ? { oid: pr.mergeCommitSha } : null,
        }),
        stderr: "",
      };
    }

    if (sub === "checks") {
      if (args.includes("--json")) {
        return { exitCode: 0, stdout: JSON.stringify(pr.checks), stderr: "" };
      }
      return {
        exitCode: 0,
        stdout: pr.checks.map((c) => `${c.name}\t${c.bucket}\t${c.state}`).join("\n"),
        stderr: "",
      };
    }

    if (sub === "close") {
      pr.state = "CLOSED";
      pr.closed = true;
      return { exitCode: 0, stdout: `Closed #${prNum}`, stderr: "" };
    }

    if (sub === "merge") {
      const matchIdx = args.indexOf("--match-head-commit");
      const expectedOid = matchIdx >= 0 ? args[matchIdx + 1] : null;
      const actualOid = resolveHeadSha(pr.branchName);
      if (expectedOid && expectedOid !== actualOid) {
        return { exitCode: 1, stdout: "", stderr: `head commit mismatch: expected ${expectedOid}, actual ${actualOid}` };
      }
      pr.mergeCommitSha = performRealSquashMerge(pr.branchName, pr.number);
      pr.state = "MERGED";
      return { exitCode: 0, stdout: `Merged #${prNum} -> ${pr.mergeCommitSha}`, stderr: "" };
    }

    return { exitCode: 1, stdout: "", stderr: `unknown gh pr subcommand: ${sub}` };
  };

  return { prs, calls, setBranchScenario, ghRunner };
}

export function seedTestIssue(
  ledger: EvolutionLedgerStore,
  params: {
    fingerprint: string;
    suite?: EvolutionSuiteName;
    severity?: SignalSeverity;
    failureClass?: string;
    title?: string;
    livingCaseId?: string | null;
    nowIso?: string;
  },
): EvolutionIssueRecord {
  const nowIso = params.nowIso ?? "2026-12-10T04:00:00.000Z";
  const suite = params.suite ?? "runtime-quality";
  const signal = {
    id: `sig:${params.fingerprint}:${Date.now()}:${Math.random().toString(16).slice(2, 6)}`,
    source: "quality-workflow:evidence",
    suite,
    fingerprint: params.fingerprint,
    severity: params.severity ?? "p1",
    isHealthy: false,
    sourceRevision: null,
    occurredAt: nowIso,
    payloadRef: "evidence.sqlite#1",
    metadata: {},
  };
  ledger.upsertSignals([signal]);
  return ledger.upsertIssueFromSignal({
    signal,
    failureClass: params.failureClass ?? "runtime_fault",
    rootCauseKey: `rc:${params.fingerprint}`,
    title: params.title ?? `Test issue ${params.fingerprint}`,
    livingCaseId: params.livingCaseId ?? null,
    now: nowIso,
  });
}
