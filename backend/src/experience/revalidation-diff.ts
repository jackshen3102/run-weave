import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import type {
  ExperienceCodeAnchor,
  ExperienceRecord,
} from "@runweave/shared/experience";

const MAX_DIFF_BYTES = 64 * 1024;
const MAX_SUPPLEMENTAL_FILES = 6;

export interface AnchorDriftCandidate {
  record: ExperienceRecord;
  anchors: ExperienceCodeAnchor;
  driftReason: "deleted_anchor_path" | "symbol_or_phrase_modified";
  deletedPaths: string[];
  touchedCommits: string[];
  matchedAnchors: string[];
}

const execGit = promisify(execFile);

export async function runGitLines(
  worktreeRoot: string,
  args: string[],
  signal?: AbortSignal,
): Promise<string[]> {
  const { stdout } = await execGit("git", ["-C", worktreeRoot, ...args], {
    encoding: "utf8",
    timeout: 4_000,
    signal,
    windowsHide: true,
  });
  return stdout.trim().split(/\r?\n/u).filter(Boolean);
}

function prioritizeMatchingHunks(
  diffText: string,
  needles: readonly string[],
  maxBytes: number,
): { text: string; truncated: boolean } {
  if (Buffer.byteLength(diffText, "utf8") <= maxBytes) {
    return { text: diffText, truncated: false };
  }
  const loweredNeedles = needles
    .map((n) => n.trim().toLowerCase())
    .filter((n) => n.length >= 3);
  const fileSections = diffText.split(/(?=^diff --git )/mu).filter(Boolean);
  const prioritizedChunks: string[] = [];
  const otherChunks: string[] = [];

  for (const section of fileSections) {
    const hunks = section.split(/(?=^@@ )/mu);
    const header = hunks[0] ?? "";
    const matchedHunks: string[] = [];
    const fallbackHunks: string[] = [];
    for (const hunk of hunks.slice(1)) {
      const lower = hunk.toLowerCase();
      if (loweredNeedles.some((needle) => lower.includes(needle))) {
        matchedHunks.push(hunk);
      } else {
        fallbackHunks.push(hunk);
      }
    }
    if (matchedHunks.length > 0) {
      prioritizedChunks.push(header + matchedHunks.join(""));
      if (fallbackHunks.length > 0) {
        otherChunks.push(header + fallbackHunks.join(""));
      }
    } else {
      otherChunks.push(section);
    }
  }

  let used = 0;
  const kept: string[] = [];
  let truncated = false;
  for (const chunk of [...prioritizedChunks, ...otherChunks]) {
    const chunkBytes = Buffer.byteLength(chunk, "utf8");
    if (used + chunkBytes <= maxBytes) {
      kept.push(chunk);
      used += chunkBytes;
    } else {
      const remaining = maxBytes - used;
      if (remaining > 512) {
        kept.push(
          Buffer.from(chunk, "utf8").subarray(0, remaining).toString("utf8"),
        );
      }
      truncated = true;
      break;
    }
  }
  const combined = kept.join("\n");
  return truncated
    ? { text: `${combined}\n...[diffTruncated: true]`, truncated: true }
    : { text: combined, truncated: false };
}

async function runGitDiff(
  worktreeRoot: string,
  args: string[],
  signal: AbortSignal,
): Promise<string> {
  const { stdout } = await execGit("git", ["-C", worktreeRoot, ...args], {
    encoding: "utf8",
    timeout: 5_000,
    maxBuffer: 4 * 1024 * 1024,
    signal,
    windowsHide: true,
  });
  return stdout;
}

export async function assembleRevalidationDiff(
  worktreeRoot: string,
  candidate: AnchorDriftCandidate,
  head: string,
  signal: AbortSignal,
): Promise<{ diff: string; diffTruncated: boolean }> {
  const anchoredPaths = [...new Set(candidate.anchors.paths)];
  const anchoredSet = new Set(anchoredPaths);
  const anchorDirs = new Set(anchoredPaths.map((p) => path.posix.dirname(p)));
  const supplementalPaths: string[] = [];
  const supplementalSet = new Set<string>();

  for (const sha of candidate.touchedCommits.slice(0, 5)) {
    for (const f of await runGitLines(
      worktreeRoot,
      ["show", "--pretty=format:", "--name-only", sha],
      signal,
    )) {
      if (
        !anchoredSet.has(f) &&
        !supplementalSet.has(f) &&
        anchorDirs.has(path.posix.dirname(f)) &&
        /\.(?:[cm]?ts|tsx|[cm]?js|jsx)$/u.test(f) &&
        supplementalPaths.length < MAX_SUPPLEMENTAL_FILES
      ) {
        supplementalSet.add(f);
        supplementalPaths.push(f);
      }
    }
  }

  const baseRef =
    candidate.record.verifiedAtCommit ??
    (candidate.touchedCommits.at(-1)
      ? `${candidate.touchedCommits.at(-1)}~1`
      : `${head}~1`);

  // Always fetch anchored files FIRST so supplemental same-dir files can never starve them.
  let anchoredDiff =
    anchoredPaths.length > 0
      ? await runGitDiff(
          worktreeRoot,
          ["diff", "--unified=3", `${baseRef}..${head}`, "--", ...anchoredPaths],
          signal,
        )
      : "";

  // For legacy records without verifiedAtCommit, if the multi-week range diff is oversized,
  // narrow to the exact touched commits so unrelated churn does not push anchored hunks out.
  if (
    !candidate.record.verifiedAtCommit &&
    candidate.touchedCommits.length > 0 &&
    Buffer.byteLength(anchoredDiff, "utf8") > MAX_DIFF_BYTES
  ) {
    const commitDiffs = await Promise.all(
      candidate.touchedCommits.slice(0, 5).map((sha) =>
        runGitDiff(
          worktreeRoot,
          ["show", "--unified=3", "--format=%h %s", sha, "--", ...anchoredPaths],
          signal,
        ).catch(() => ""),
      ),
    );
    const narrowed = commitDiffs.filter(Boolean).join("\n");
    if (narrowed.trim()) {
      anchoredDiff = narrowed;
    }
  }

  const needles = [
    ...candidate.matchedAnchors,
    ...candidate.anchors.symbols,
    ...candidate.anchors.errorPhrases,
  ];
  const anchoredBudget =
    supplementalPaths.length > 0
      ? Math.floor(MAX_DIFF_BYTES * 0.75)
      : MAX_DIFF_BYTES;
  const anchoredFit = prioritizeMatchingHunks(
    anchoredDiff,
    needles,
    anchoredBudget,
  );

  let combined = anchoredFit.text;
  const diffTruncated = anchoredFit.truncated;

  if (supplementalPaths.length > 0) {
    const remainingBytes =
      MAX_DIFF_BYTES - Buffer.byteLength(combined, "utf8") - 64;
    if (remainingBytes > 1024) {
      const suppDiff = await runGitDiff(
        worktreeRoot,
        ["diff", "--unified=3", `${baseRef}..${head}`, "--", ...supplementalPaths],
        signal,
      ).catch(() => "");
      if (suppDiff.trim()) {
        const suppFit = prioritizeMatchingHunks(suppDiff, needles, remainingBytes);
        combined = `${combined}\n${suppFit.text}`;
      }
    }
  }

  return { diff: combined, diffTruncated };
}
