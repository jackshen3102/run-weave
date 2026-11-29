import { spawn } from "node:child_process";
import type { WorktreePrState } from "@runweave/shared/terminal/project-context";
import {
  listSameRepoBranchPullRequests,
  resolveGitHubRepository,
  type RepoBranchPullRequestRecord,
} from "../../pr-watch/gh-reader";
import { buildWorktreeGitProcessEnv, worktreeGit } from "./worktree-provisioner";

const HEX_OID_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/iu;
const MAX_BASE_PATCH_SCAN_COMMITS = 200;
const PATCH_ID_TIMEOUT_MS = 8_000;
const PATCH_ID_MAX_BUFFER_BYTES = 32 * 1024 * 1024;
const PR_SNAPSHOT_CACHE_TTL_MS = 60_000;
const DIFF_COMMON_FLAGS = ["-c", "diff.noprefix=false", "-c", "diff.mnemonicPrefix=false"] as const;
const PATCH_FORMAT_FLAGS = ["--binary", "--no-ext-diff", "--no-textconv", "--no-color", "--no-renames"] as const;

export type WorktreeMergeProofMode =
  | "ancestor"
  | "empty_diff"
  | "squash_patch_equivalent"
  | "github_pr_head_matched";

export interface BranchPullRequestSnapshot {
  prState: WorktreePrState;
  prNumber: number | null;
  prUrl: string | null;
  headRefOid: string | null;
}

export interface WorktreeMergeVerdict {
  mergedIntoBase: boolean | null;
  proofMode: WorktreeMergeProofMode | null;
  pr: BranchPullRequestSnapshot;
}

type RepoPrLookupResult =
  | { kind: "non_github" }
  | { kind: "github_error" }
  | { kind: "github"; byBranch: Map<string, RepoBranchPullRequestRecord[]> };

interface CachedRepoPrSnapshot {
  expiresAt: number;
  byBranch: Map<string, RepoBranchPullRequestRecord[]>;
}

const repoPrSnapshotCache = new Map<string, CachedRepoPrSnapshot>();
const inFlightRepoPrLoads = new Map<string, Promise<Map<string, RepoBranchPullRequestRecord[]>>>();
const UNKNOWN_PR_SNAPSHOT: BranchPullRequestSnapshot = { prState: "unknown", prNumber: null, prUrl: null, headRefOid: null };
const NONE_PR_SNAPSHOT: BranchPullRequestSnapshot = { prState: "none", prNumber: null, prUrl: null, headRefOid: null };

export interface WorktreeMergeInspectionScope {
  readonly shallowByParent: Map<string, Promise<boolean>>;
  readonly basePatchIdsByWindow: Map<string, Promise<Set<string> | null>>;
  readonly prLookupByParent: Map<string, Promise<RepoPrLookupResult>>;
}

export function createWorktreeMergeInspectionScope(): WorktreeMergeInspectionScope {
  return {
    shallowByParent: new Map(),
    basePatchIdsByWindow: new Map(),
    prLookupByParent: new Map(),
  };
}

export function clearWorktreePrSnapshotCache(): void {
  repoPrSnapshotCache.clear();
  inFlightRepoPrLoads.clear();
}

async function loadRepoPrLookup(parentPath: string): Promise<RepoPrLookupResult> {
  const repo = await resolveGitHubRepository(parentPath).catch(() => null);
  if (!repo) return { kind: "non_github" };

  const now = Date.now();
  for (const [key, cached] of repoPrSnapshotCache) {
    if (cached.expiresAt <= now) repoPrSnapshotCache.delete(key);
  }

  const cacheKey = `${parentPath}\0${repo}`;
  const hit = repoPrSnapshotCache.get(cacheKey);
  if (hit && hit.expiresAt > now) {
    return { kind: "github", byBranch: hit.byBranch };
  }

  let pending = inFlightRepoPrLoads.get(cacheKey);
  if (!pending) {
    pending = listSameRepoBranchPullRequests(parentPath, repo).finally(() => {
      inFlightRepoPrLoads.delete(cacheKey);
    });
    inFlightRepoPrLoads.set(cacheKey, pending);
  }

  try {
    const byBranch = await pending;
    repoPrSnapshotCache.set(cacheKey, {
      expiresAt: Date.now() + PR_SNAPSHOT_CACHE_TTL_MS,
      byBranch,
    });
    return { kind: "github", byBranch };
  } catch {
    return { kind: "github_error" };
  }
}

function getScopedRepoPrLookup(
  parentPath: string,
  scope?: WorktreeMergeInspectionScope,
): Promise<RepoPrLookupResult> {
  if (!scope) return loadRepoPrLookup(parentPath);
  let existing = scope.prLookupByParent.get(parentPath);
  if (!existing) {
    existing = loadRepoPrLookup(parentPath);
    scope.prLookupByParent.set(parentPath, existing);
  }
  return existing;
}

function selectBranchPullRequestSnapshot(
  lookup: RepoPrLookupResult,
  branch: string | null,
  headSha: string | null,
): BranchPullRequestSnapshot {
  if (lookup.kind === "non_github") return { ...NONE_PR_SNAPSHOT };
  if (lookup.kind === "github_error") return { ...UNKNOWN_PR_SNAPSHOT };
  const normalizedBranch = branch?.trim() ?? "";
  if (!normalizedBranch) return { ...NONE_PR_SNAPSHOT };
  const entries = lookup.byBranch.get(normalizedBranch);
  if (!entries || entries.length === 0) return { ...NONE_PR_SNAPSHOT };

  const openPr = entries.find((entry) => entry.state === "OPEN");
  if (openPr) {
    return {
      prState: "open",
      prNumber: openPr.number,
      prUrl: openPr.url,
      headRefOid: openPr.headRefOid,
    };
  }

  const normalizedHead = headSha?.trim().toLowerCase() ?? null;
  if (normalizedHead) {
    const matchedMerged = entries.find(
      (entry) =>
        entry.state === "MERGED" &&
        entry.headRefOid?.toLowerCase() === normalizedHead,
    );
    if (matchedMerged) {
      return {
        prState: "merged",
        prNumber: matchedMerged.number,
        prUrl: matchedMerged.url,
        headRefOid: matchedMerged.headRefOid,
      };
    }
  }

  const latest = entries[0]!;
  return {
    prState: latest.state === "MERGED" ? "merged" : "closed",
    prNumber: latest.number,
    prUrl: latest.url,
    headRefOid: latest.headRefOid,
  };
}

async function isShallowRepository(
  parentPath: string,
  scope?: WorktreeMergeInspectionScope,
): Promise<boolean> {
  const check = async (): Promise<boolean> =>
    (
      await worktreeGit(parentPath, [
        "rev-parse",
        "--is-shallow-repository",
      ]).catch(() => "")
    ).trim() === "true";
  if (!scope) return check();
  let pending = scope.shallowByParent.get(parentPath);
  if (!pending) {
    pending = check();
    scope.shallowByParent.set(parentPath, pending);
  }
  return pending;
}

async function checkIsAncestor(
  parentPath: string,
  headSha: string,
  baseCommit: string,
): Promise<boolean | null> {
  if (headSha.toLowerCase() === baseCommit.toLowerCase()) return true;
  try {
    await worktreeGit(parentPath, [
      "merge-base",
      "--is-ancestor",
      headSha,
      baseCommit,
    ]);
    return true;
  } catch (error) {
    return (error as { code?: unknown } | null)?.code === 1 ? false : null;
  }
}

function runGitPatchIdPipeline(
  parentPath: string,
  gitArgs: string[],
): Promise<{ diffBytes: number; patchIds: string[] } | null> {
  return new Promise((resolve) => {
    const childEnv = buildWorktreeGitProcessEnv();
    const sourceProc = spawn("git", ["-C", parentPath, ...gitArgs], {
      env: childEnv,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const patchProc = spawn("git", ["-C", parentPath, "patch-id", "--stable"], {
      env: childEnv,
      stdio: ["pipe", "pipe", "ignore"],
    });

    let settled = false;
    let aborted = false;
    let diffBytes = 0;
    let patchBytes = 0;
    const patchChunks: Buffer[] = [];
    let sourceExit: number | null = null;
    let patchExit: number | null = null;
    let sourceDone = false;
    let patchDone = false;

    const killBoth = (): void => {
      aborted = true;
      try { sourceProc.kill("SIGKILL"); } catch { /* exited */ }
      try { patchProc.kill("SIGKILL"); } catch { /* exited */ }
    };
    const timer = setTimeout(killBoth, PATCH_ID_TIMEOUT_MS);

    const maybeFinish = (): void => {
      if (settled || !sourceDone || !patchDone) return;
      settled = true;
      clearTimeout(timer);
      if (aborted || sourceExit !== 0 || patchExit !== 0) {
        resolve(null);
        return;
      }
      const patchIds: string[] = [];
      for (const line of Buffer.concat(patchChunks).toString("utf8").split("\n")) {
        const first = line.trim().split(/\s+/u)[0] ?? "";
        if (HEX_OID_PATTERN.test(first)) patchIds.push(first.toLowerCase());
      }
      resolve({ diffBytes, patchIds });
    };

    patchProc.stdin.on("error", () => {});
    sourceProc.stdout.on("data", (chunk: Buffer) => {
      diffBytes += chunk.length;
      if (diffBytes > PATCH_ID_MAX_BUFFER_BYTES) {
        killBoth();
        return;
      }
      if (!patchProc.stdin.destroyed && !patchProc.stdin.writableEnded) {
        if (!patchProc.stdin.write(chunk)) {
          sourceProc.stdout.pause();
          patchProc.stdin.once("drain", () => sourceProc.stdout.resume());
        }
      }
    });
    sourceProc.stdout.on("end", () => {
      if (!patchProc.stdin.destroyed && !patchProc.stdin.writableEnded) {
        patchProc.stdin.end();
      }
    });
    patchProc.stdout.on("data", (chunk: Buffer) => {
      patchBytes += chunk.length;
      if (patchBytes > PATCH_ID_MAX_BUFFER_BYTES) {
        killBoth();
        return;
      }
      patchChunks.push(chunk);
    });
    sourceProc.on("error", () => {
      aborted = true;
      sourceDone = true;
      if (!patchProc.stdin.destroyed) patchProc.stdin.destroy();
      maybeFinish();
    });
    patchProc.on("error", () => {
      aborted = true;
      patchDone = true;
      maybeFinish();
    });
    sourceProc.on("close", (code) => {
      sourceExit = code;
      sourceDone = true;
      if (!patchProc.stdin.destroyed && !patchProc.stdin.writableEnded) {
        patchProc.stdin.end();
      }
      maybeFinish();
    });
    patchProc.on("close", (code) => {
      patchExit = code;
      patchDone = true;
      maybeFinish();
    });
  });
}

async function computeBaseWindowPatchIds(
  parentPath: string,
  mergeBase: string,
  baseCommit: string,
  scope?: WorktreeMergeInspectionScope,
): Promise<Set<string> | null> {
  const key = `${parentPath}\0${baseCommit}\0${mergeBase}`;
  const compute = async (): Promise<Set<string> | null> => {
    const countRaw = (
      await worktreeGit(parentPath, [
        "rev-list",
        "--count",
        `${mergeBase}..${baseCommit}`,
      ]).catch(() => "")
    ).trim();
    const commitCount = Number.parseInt(countRaw, 10);
    if (
      !Number.isFinite(commitCount) ||
      commitCount < 0 ||
      commitCount > MAX_BASE_PATCH_SCAN_COMMITS
    ) {
      return null;
    }
    if (commitCount === 0) return new Set<string>();
    const output = await runGitPatchIdPipeline(parentPath, [
      ...DIFF_COMMON_FLAGS,
      "log",
      "--no-merges",
      "--format=commit %H",
      "-p",
      ...PATCH_FORMAT_FLAGS,
      `${mergeBase}..${baseCommit}`,
      "--",
    ]);
    return output ? new Set(output.patchIds) : null;
  };
  if (!scope) return compute();
  let pending = scope.basePatchIdsByWindow.get(key);
  if (!pending) {
    pending = compute();
    scope.basePatchIdsByWindow.set(key, pending);
  }
  return pending;
}

async function checkSquashPatchEquivalent(
  parentPath: string,
  headSha: string,
  baseCommit: string,
  scope?: WorktreeMergeInspectionScope,
): Promise<"empty_diff" | "squash_patch_equivalent" | null> {
  const mergeBase = (
    await worktreeGit(parentPath, ["merge-base", baseCommit, headSha]).catch(
      () => "",
    )
  ).trim();
  if (!HEX_OID_PATTERN.test(mergeBase)) return null;

  const basePatchIds = await computeBaseWindowPatchIds(
    parentPath,
    mergeBase,
    baseCommit,
    scope,
  );
  if (!basePatchIds) return null;

  const targetDiff = await runGitPatchIdPipeline(parentPath, [
    ...DIFF_COMMON_FLAGS,
    "diff",
    ...PATCH_FORMAT_FLAGS,
    mergeBase,
    headSha,
    "--",
  ]);
  if (!targetDiff) return null;
  if (targetDiff.diffBytes === 0) return "empty_diff";
  if (targetDiff.patchIds.length !== 1) return null;
  return basePatchIds.has(targetDiff.patchIds[0]!)
    ? "squash_patch_equivalent"
    : null;
}

export async function detectWorktreeMergeVerdict(input: {
  parentPath: string;
  branch: string | null;
  headSha: string | null;
  baseCommit: string | null;
  prFetchPolicy?: "always" | "when_unmerged" | "never";
  scope?: WorktreeMergeInspectionScope;
}): Promise<WorktreeMergeVerdict> {
  const { parentPath, branch, scope } = input;
  const prFetchPolicy = input.prFetchPolicy ?? "always";
  const headSha = input.headSha?.trim() ?? null;
  const baseCommit = input.baseCommit?.trim() ?? null;
  const prPromise =
    prFetchPolicy === "always"
      ? getScopedRepoPrLookup(parentPath, scope).then((lookup) =>
          selectBranchPullRequestSnapshot(lookup, branch, headSha),
        )
      : null;

  if (
    !headSha ||
    !baseCommit ||
    !HEX_OID_PATTERN.test(headSha) ||
    !HEX_OID_PATTERN.test(baseCommit) ||
    (await isShallowRepository(parentPath, scope))
  ) {
    return {
      mergedIntoBase: null,
      proofMode: null,
      pr: prPromise ? await prPromise : { ...UNKNOWN_PR_SNAPSHOT },
    };
  }

  const ancestor = await checkIsAncestor(parentPath, headSha, baseCommit);
  if (ancestor === null) {
    return {
      mergedIntoBase: null,
      proofMode: null,
      pr: prPromise ? await prPromise : { ...UNKNOWN_PR_SNAPSHOT },
    };
  }
  if (ancestor === true) {
    return {
      mergedIntoBase: true,
      proofMode: "ancestor",
      pr: prPromise ? await prPromise : { ...UNKNOWN_PR_SNAPSHOT },
    };
  }

  const squashProof = await checkSquashPatchEquivalent(
    parentPath,
    headSha,
    baseCommit,
    scope,
  );
  if (squashProof !== null) {
    return {
      mergedIntoBase: true,
      proofMode: squashProof,
      pr: prPromise ? await prPromise : { ...UNKNOWN_PR_SNAPSHOT },
    };
  }

  const pr = prPromise
    ? await prPromise
    : prFetchPolicy === "when_unmerged"
      ? selectBranchPullRequestSnapshot(
          await getScopedRepoPrLookup(parentPath, scope),
          branch,
          headSha,
        )
      : { ...UNKNOWN_PR_SNAPSHOT };

  if (
    pr.prState === "merged" &&
    pr.headRefOid !== null &&
    pr.headRefOid.toLowerCase() === headSha.toLowerCase()
  ) {
    return { mergedIntoBase: true, proofMode: "github_pr_head_matched", pr };
  }
  return { mergedIntoBase: false, proofMode: null, pr };
}

function collectCheckedOutBranches(porcelainOutput: string): Set<string> {
  const checkedOut = new Set<string>();
  for (const rawField of porcelainOutput.split("\0")) {
    const field = rawField.replace(/^\n+|\n+$/gu, "");
    if (!field.startsWith("branch ")) continue;
    const ref = field.slice("branch ".length);
    const short = ref.startsWith("refs/heads/")
      ? ref.slice("refs/heads/".length)
      : ref;
    if (short) checkedOut.add(short);
  }
  return checkedOut;
}

function normalizeProtectedBranchName(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed) return null;
  for (const prefix of ["refs/heads/", "refs/remotes/origin/", "origin/"]) {
    if (trimmed.startsWith(prefix)) return trimmed.slice(prefix.length) || null;
  }
  return trimmed;
}

export async function deleteVerifiedMergedLocalBranch(input: {
  parentPath: string;
  branch: string | null;
  verifiedHeadSha: string | null;
  verdict: Pick<WorktreeMergeVerdict, "mergedIntoBase" | "proofMode">;
  protectedBranches?: readonly (string | null | undefined)[];
}): Promise<boolean> {
  const branch = input.branch?.trim() ?? "";
  const verifiedHeadSha = input.verifiedHeadSha?.trim() ?? "";
  if (
    input.verdict.mergedIntoBase !== true ||
    !branch ||
    branch.startsWith("-") ||
    !HEX_OID_PATTERN.test(verifiedHeadSha)
  ) {
    return false;
  }

  const protectedSet = new Set<string>(["main", "master"]);
  for (const candidate of input.protectedBranches ?? []) {
    const normalized = normalizeProtectedBranchName(candidate);
    if (normalized) protectedSet.add(normalized);
  }
  const remoteDefault = normalizeProtectedBranchName(
    await worktreeGit(input.parentPath, [
      "symbolic-ref",
      "--short",
      "refs/remotes/origin/HEAD",
    ]).catch(() => ""),
  );
  if (remoteDefault) protectedSet.add(remoteDefault);
  if (protectedSet.has(branch)) return false;

  const porcelainOutput = await worktreeGit(input.parentPath, [
    "worktree",
    "list",
    "--porcelain",
    "-z",
  ]).catch(() => null);
  if (porcelainOutput === null || collectCheckedOutBranches(porcelainOutput).has(branch)) {
    return false;
  }

  const currentSha = (
    await worktreeGit(input.parentPath, [
      "rev-parse",
      "--verify",
      "--end-of-options",
      `refs/heads/${branch}`,
    ]).catch(() => "")
  ).trim();
  if (
    !HEX_OID_PATTERN.test(currentSha) ||
    currentSha.toLowerCase() !== verifiedHeadSha.toLowerCase()
  ) {
    return false;
  }

  try {
    await worktreeGit(input.parentPath, ["branch", "-d", "--", branch]);
    return true;
  } catch {
    if (
      input.verdict.proofMode !== "empty_diff" &&
      input.verdict.proofMode !== "squash_patch_equivalent" &&
      input.verdict.proofMode !== "github_pr_head_matched"
    ) {
      return false;
    }
  }

  try {
    await worktreeGit(input.parentPath, [
      "update-ref",
      "-d",
      `refs/heads/${branch}`,
      currentSha,
    ]);
    return true;
  } catch {
    return false;
  }
}
