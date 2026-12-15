import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { prepareDependencies } from "../../harness-evolution/worktree-dependencies.mts";

export interface ExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  rawStderr?: string;
  timedOut?: boolean;
  signal?: NodeJS.Signals | null;
}

export interface CommandRunnerOptions {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

export type CommandRunner = (
  bin: string,
  args: string[],
  options: CommandRunnerOptions,
) => Promise<ExecResult>;

export const defaultCommandRunner: CommandRunner = (bin, args, options) =>
  new Promise((resolve) => {
    const timeoutMs = options.timeoutMs ?? 120_000;
    const child = execFile(
      bin,
      args,
      {
        cwd: options.cwd,
        encoding: "utf8",
        timeout: timeoutMs,
        maxBuffer: 32 * 1024 * 1024,
        env: {
          ...(options.env ?? process.env),
          GIT_TERMINAL_PROMPT: "0",
          GIT_EDITOR: "true",
          GH_PROMPT_DISABLED: "1",
        },
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ exitCode: 0, stdout: stdout ?? "", stderr: stderr ?? "", rawStderr: stderr ?? "", timedOut: false, signal: null });
          return;
        }
        const errObj = error as NodeJS.ErrnoException & {
          code?: number | string;
          killed?: boolean;
          signal?: NodeJS.Signals | null;
        };
        const signal = errObj.signal ?? null;
        const timedOut = Boolean(errObj.killed && signal);
        const exitCode = typeof errObj.code === "number" ? errObj.code : 1;
        const rawStderr = (stderr ?? "").trim();
        const errnoNote = typeof errObj.code === "string" && errObj.code ? `, errno=${errObj.code}` : "";
        // Never fall back to errObj.message because execFile embeds the full argv/prompt text in it.
        const safeStderr = rawStderr
          ? rawStderr.slice(-1200)
          : timedOut
            ? `command timed out after ${timeoutMs}ms (signal=${signal ?? "SIGTERM"})`
            : `command exited with code ${exitCode} (signal=${signal ?? "none"}${errnoNote})`;
        resolve({
          exitCode,
          stdout: stdout ?? "",
          stderr: safeStderr,
          rawStderr: stderr ?? "",
          timedOut,
          signal,
        });
      },
    );
    // Close piped stdin immediately so non-interactive CLIs (e.g. `codex exec`)
    // that read piped stdin until EOF do not block until timeout.
    child.stdin?.on("error", () => {});
    child.stdin?.end();
  });

export function runGit(
  cwd: string,
  args: string[],
  runner: CommandRunner = defaultCommandRunner,
  timeoutMs = 120_000,
): Promise<ExecResult> {
  return runner("git", args, { cwd, timeoutMs });
}

export function runGh(
  cwd: string,
  args: string[],
  runner: CommandRunner = defaultCommandRunner,
  timeoutMs = 120_000,
): Promise<ExecResult> {
  return runner("gh", args, { cwd, timeoutMs });
}

export function assertEvolutionBranch(branchName: string): void {
  const trimmed = branchName.trim();
  if (
    !trimmed ||
    trimmed === "main" ||
    trimmed === "master" ||
    trimmed === "HEAD" ||
    !trimmed.startsWith("evolve/") ||
    trimmed.length <= "evolve/".length ||
    /\s|\.\./.test(trimmed)
  ) {
    throw new Error(
      `Refusing non-evolution or protected branch operation: "${branchName}" (branch must start with "evolve/" and never target main/master)`,
    );
  }
}

export function sanitizeBranchToken(raw: string, maxLen = 28): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, maxLen);
  return cleaned || "item";
}

export function fingerprintSlug12(fingerprint: string): string {
  const parts = fingerprint.split(":");
  const suffix = parts.length > 1 ? parts.slice(1).join("") : "";
  const cleanSuffix = suffix.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (cleanSuffix.length >= 12) return cleanSuffix.slice(0, 12);
  return crypto.createHash("sha256").update(fingerprint).digest("hex").slice(0, 12);
}

export function buildEvolutionBranchName(suite: string, fingerprint: string): string {
  const branch = `evolve/${sanitizeBranchToken(suite, 28)}/${fingerprintSlug12(fingerprint)}`;
  assertEvolutionBranch(branch);
  return branch;
}

export async function isCommitAncestor(
  repoDir: string,
  ancestorSha: string,
  descendantRef: string,
  runner: CommandRunner = defaultCommandRunner,
): Promise<boolean> {
  if (!ancestorSha.trim() || !descendantRef.trim()) return false;
  const res = await runGit(
    repoDir,
    ["merge-base", "--is-ancestor", ancestorSha.trim(), descendantRef.trim()],
    runner,
  );
  return res.exitCode === 0;
}

export async function resolveBaseCommit(
  repoRoot: string,
  baseRef = "origin/main",
  runner: CommandRunner = defaultCommandRunner,
): Promise<string> {
  const candidates = [baseRef, "origin/main", "main", "HEAD"];
  const seen = new Set<string>();
  for (const ref of candidates) {
    if (!ref || seen.has(ref)) continue;
    seen.add(ref);
    const res = await runGit(repoRoot, ["rev-parse", "--verify", `${ref}^{commit}`], runner);
    if (res.exitCode === 0 && res.stdout.trim()) {
      return res.stdout.trim();
    }
  }
  throw new Error(`Unable to resolve base commit from ${baseRef} in ${repoRoot}`);
}

export interface CreateWorktreeOptions {
  repoRoot: string;
  worktreeDir: string;
  branchName: string;
  baseRef?: string;
  prepareDeps?: boolean;
  skipFetch?: boolean;
  runner?: CommandRunner;
}

export async function ensureWorktreeForBranch(
  options: CreateWorktreeOptions,
): Promise<{ worktreeDir: string; branchName: string; baseCommit: string }> {
  const runner = options.runner ?? defaultCommandRunner;
  assertEvolutionBranch(options.branchName);

  if (!options.skipFetch) {
    const remotes = await runGit(options.repoRoot, ["remote"], runner);
    if (remotes.exitCode === 0 && remotes.stdout.split(/\r?\n/).includes("origin")) {
      await runGit(options.repoRoot, ["fetch", "origin"], runner);
    }
  }

  const baseCommit = await resolveBaseCommit(options.repoRoot, options.baseRef ?? "origin/main", runner);
  await runGit(options.repoRoot, ["worktree", "prune"], runner);
  fs.mkdirSync(path.dirname(options.worktreeDir), { recursive: true });
  if (fs.existsSync(options.worktreeDir)) {
    await cleanupEvolutionWorktree(options.repoRoot, options.worktreeDir, runner);
  }

  const addRes = await runGit(
    options.repoRoot,
    ["worktree", "add", "-B", options.branchName, options.worktreeDir, baseCommit],
    runner,
  );
  if (addRes.exitCode !== 0) {
    throw new Error(
      `Failed to create evolution worktree at ${options.worktreeDir} on ${options.branchName}: ${addRes.stderr.trim()}`,
    );
  }

  if (options.prepareDeps !== false) {
    await prepareDependencies(options.repoRoot, options.worktreeDir);
  }

  return {
    worktreeDir: options.worktreeDir,
    branchName: options.branchName,
    baseCommit,
  };
}

export async function findWorktreeForBranch(
  repoRoot: string,
  branchName: string,
  runner: CommandRunner = defaultCommandRunner,
): Promise<string | null> {
  const res = await runGit(repoRoot, ["worktree", "list", "--porcelain"], runner);
  if (res.exitCode !== 0) return null;
  const targetRef = `refs/heads/${branchName}`;
  const resolvedRoot = path.resolve(repoRoot);
  let currentPath: string | null = null;
  for (const rawLine of res.stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      currentPath = null;
      continue;
    }
    if (line.startsWith("worktree ")) {
      currentPath = line.slice("worktree ".length).trim();
    } else if (
      line === `branch ${targetRef}` &&
      currentPath &&
      path.resolve(currentPath) !== resolvedRoot &&
      fs.existsSync(currentPath)
    ) {
      return currentPath;
    }
  }
  return null;
}

export interface AttachExistingBranchWorktreeOptions {
  repoRoot: string;
  branchName: string;
  worktreeDir: string;
  preferRemote?: boolean;
  prepareDeps?: boolean;
  skipFetch?: boolean;
  runner?: CommandRunner;
}

export async function attachWorktreeToExistingBranch(
  options: AttachExistingBranchWorktreeOptions,
): Promise<{ worktreeDir: string; branchName: string; headCommitSha: string; createdTemp: boolean }> {
  const runner = options.runner ?? defaultCommandRunner;
  assertEvolutionBranch(options.branchName);
  await runGit(options.repoRoot, ["worktree", "prune"], runner);

  const existingWt = await findWorktreeForBranch(options.repoRoot, options.branchName, runner);
  if (existingWt) {
    const headRes = await runGit(existingWt, ["rev-parse", "HEAD"], runner);
    if (headRes.exitCode === 0 && headRes.stdout.trim()) {
      return {
        worktreeDir: existingWt,
        branchName: options.branchName,
        headCommitSha: headRes.stdout.trim(),
        createdTemp: false,
      };
    }
  }

  const fetchOrigin = async () => {
    if (options.skipFetch) return;
    const remotes = await runGit(options.repoRoot, ["remote"], runner);
    if (remotes.exitCode === 0 && remotes.stdout.split(/\r?\n/).includes("origin")) {
      await runGit(options.repoRoot, ["fetch", "origin"], runner);
    }
  };

  const resolveRef = async (ref: string): Promise<string | null> => {
    const res = await runGit(options.repoRoot, ["rev-parse", "--verify", `${ref}^{commit}`], runner);
    return res.exitCode === 0 && res.stdout.trim() ? res.stdout.trim() : null;
  };

  let localSha = await resolveRef(`refs/heads/${options.branchName}`);
  let remoteSha: string | null = null;
  if (options.preferRemote || !localSha) {
    await fetchOrigin();
    remoteSha = await resolveRef(`refs/remotes/origin/${options.branchName}`);
    if (!localSha) localSha = await resolveRef(`refs/heads/${options.branchName}`);
  }

  fs.mkdirSync(path.dirname(options.worktreeDir), { recursive: true });
  if (fs.existsSync(options.worktreeDir)) {
    await cleanupEvolutionWorktree(options.repoRoot, options.worktreeDir, runner);
  }

  const useRemote = Boolean((options.preferRemote && remoteSha) || (!localSha && remoteSha));
  if (useRemote && remoteSha) {
    const addRes = await runGit(
      options.repoRoot,
      ["worktree", "add", "-B", options.branchName, options.worktreeDir, remoteSha],
      runner,
    );
    if (addRes.exitCode !== 0) {
      throw new Error(
        `Failed to attach worktree for remote branch ${options.branchName}: ${(addRes.stderr || addRes.stdout).trim()}`,
      );
    }
  } else if (localSha) {
    const addRes = await runGit(
      options.repoRoot,
      ["worktree", "add", options.worktreeDir, options.branchName],
      runner,
    );
    if (addRes.exitCode !== 0) {
      throw new Error(
        `Failed to attach worktree for local branch ${options.branchName}: ${(addRes.stderr || addRes.stdout).trim()}`,
      );
    }
  } else {
    throw new Error(`Existing evolution branch "${options.branchName}" not found locally or on origin`);
  }

  if (options.prepareDeps) {
    await prepareDependencies(options.repoRoot, options.worktreeDir);
  }

  const headRes = await runGit(options.worktreeDir, ["rev-parse", "HEAD"], runner);
  if (headRes.exitCode !== 0 || !headRes.stdout.trim()) {
    throw new Error(`Unable to determine HEAD for ${options.branchName} in ${options.worktreeDir}`);
  }
  return {
    worktreeDir: options.worktreeDir,
    branchName: options.branchName,
    headCommitSha: headRes.stdout.trim(),
    createdTemp: true,
  };
}

export async function cleanupEvolutionWorktree(
  repoRoot: string,
  worktreeDir: string,
  runner: CommandRunner = defaultCommandRunner,
): Promise<void> {
  if (!worktreeDir) return;
  await runGit(repoRoot, ["worktree", "remove", "--force", worktreeDir], runner);
  try {
    fs.rmSync(worktreeDir, { recursive: true, force: true });
  } catch {
    // best-effort cleanup
  }
  await runGit(repoRoot, ["worktree", "prune"], runner);
}
