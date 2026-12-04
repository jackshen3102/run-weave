import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import type {
  ExperienceCodeAnchor,
  ExperienceRecord,
} from "@runweave/shared/experience";

const MAX_DIFF_BYTES = 64 * 1024;
const MAX_SUPPLEMENTAL_FILES = 6;
const MAX_ANCHOR_CONTEXT_BYTES = 16 * 1024;
const CONTEXT_RADIUS_LINES = 18;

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

async function runGitText(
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
      ? await runGitText(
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
        runGitText(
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
      const suppDiff = await runGitText(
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

/**
 * Read bounded snippets at the pinned revision around matched symbols/error phrases in
 * existing anchored files so revalidation can confirm unchanged or evolved
 * call chains instead of defaulting to `uncertain` on narrow diffs.
 */
export async function readAnchorContextSnippets(
  worktreeRoot: string,
  candidate: AnchorDriftCandidate,
  head: string,
  signal: AbortSignal,
  maxBytes = MAX_ANCHOR_CONTEXT_BYTES,
): Promise<string> {
  const needles = [
    ...new Set([
      ...candidate.matchedAnchors,
      ...candidate.anchors.errorPhrases,
      ...candidate.anchors.symbols,
    ]),
  ]
    .map((n) => n.trim().toLowerCase())
    .filter((n) => n.length >= 4)
    .slice(0, 12);
  if (needles.length === 0) return "";

  const blocks: string[] = [];
  let usedBytes = 0;
  for (const relPath of candidate.anchors.paths.slice(0, 4)) {
    if (candidate.deletedPaths.includes(relPath)) continue;
    let content: string;
    try {
      content = await runGitText(
        worktreeRoot,
        ["cat-file", "blob", `${head}:${relPath}`],
        signal,
      );
    } catch {
      signal.throwIfAborted();
      continue;
    }
    const lines = content.split(/\r?\n/u);
    const ranges: Array<[number, number]> = [];
    for (let i = 0; i < lines.length; i += 1) {
      const lower = lines[i]!.toLowerCase();
      if (needles.some((needle) => lower.includes(needle))) {
        const start = Math.max(0, i - CONTEXT_RADIUS_LINES);
        const end = Math.min(lines.length - 1, i + CONTEXT_RADIUS_LINES);
        const last = ranges.at(-1);
        if (last && start <= last[1] + 2) {
          last[1] = Math.max(last[1], end);
        } else {
          ranges.push([start, end]);
        }
        if (ranges.length >= 3) break;
      }
    }
    if (ranges.length === 0) continue;
    const excerpt = ranges
      .map(([start, end]) =>
        lines
          .slice(start, end + 1)
          .map((line, offset) => `${start + offset + 1}: ${line}`)
          .join("\n"),
      )
      .join("\n...\n");
    const block = `--- ${relPath} (current HEAD) ---\n${excerpt}`;
    const blockBytes = Buffer.byteLength(block, "utf8");
    if (usedBytes + blockBytes > maxBytes) {
      const remaining = maxBytes - usedBytes;
      if (remaining > 512) {
        blocks.push(
          `${Buffer.from(block, "utf8").subarray(0, remaining).toString("utf8")}\n...[contextTruncated]`,
        );
      }
      break;
    }
    blocks.push(block);
    usedBytes += blockBytes;
  }
  return blocks.join("\n\n");
}
