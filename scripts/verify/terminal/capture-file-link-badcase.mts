/**
 * Capture real TUI screens for terminal file link analysis.
 *
 *   tsx capture-file-link-badcase.mts --audit-live [--socket <tmux.sock>]
 *     Replays every pane through the shared extractor and Backend resolver and
 *     prints resolved/failed counts (problem discovery, not acceptance).
 *
 *   tsx capture-file-link-badcase.mts --export-holdout <dir> [--socket <sock>] [--panes %1,%2]
 *     Freezes pane screens (with scrollback) to <dir>/snapshots/<pane>.json and a
 *     numbered <pane>.txt for an independent annotator.
 *
 *   tsx capture-file-link-badcase.mts --build-holdout <dir>
 *     Merges <dir>/annotations.json into <dir>/holdout-corpus.json, using the same
 *     schema as fixtures/file-link-tui/corpus.json.
 *
 * annotations.json: [{ "pane": "%3", "row": 12, "col": 8, "text": "...",
 *   "labelKind": "exact"|"ambiguous_in_project"|"external_bare_filename"|"deleted_on_disk",
 *   "expectedPaths": ["relative/to/project", "~/x", "/abs"] }]
 */
import { execFile } from "node:child_process";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import {
  collectTerminalFileLinksInWindow,
  parseTerminalFileReference,
  type TerminalFileLinkWindowLine,
} from "../../../packages/shared/src/terminal/file-link";
import { resolveTerminalFileLink } from "../../../backend/src/terminal/preview/file-link";
import { TerminalPreviewError } from "../../../backend/src/terminal/preview/paths";

const execFileAsync = promisify(execFile);
const CONTEXT_ABOVE = 7;
const CONTEXT_BELOW = 5;

interface Snapshot {
  pane: string;
  session: string;
  agent: string;
  cols: number;
  cwd: string;
  projectRoot: string;
  capturedAt: string;
  rows: string[];
  wrappedRows: number[];
}

function argument(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

async function tmux(socket: string | undefined, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("tmux", [...(socket ? ["-S", socket] : []), ...args], {
    maxBuffer: 64 * 1024 * 1024,
  });
  return stdout;
}

async function gitRoot(cwd: string): Promise<string> {
  try {
    const { stdout } = await execFileAsync("git", ["-C", cwd, "rev-parse", "--show-toplevel"]);
    return stdout.trim() || cwd;
  } catch {
    return cwd;
  }
}

/** Mark rows that tmux joined with -J (soft wraps). */
function softWrappedRows(plain: string[], joined: string[]): number[] {
  const wrapped: number[] = [];
  let index = 0;
  for (const line of joined) {
    if (index >= plain.length) break;
    let accumulated = plain[index]!;
    index++;
    while (
      index < plain.length &&
      accumulated.trimEnd() !== line.trimEnd() &&
      line.startsWith(accumulated.trimEnd()) &&
      accumulated.trimEnd().length < line.trimEnd().length
    ) {
      wrapped.push(index);
      accumulated += plain[index]!;
      index++;
    }
  }
  return wrapped;
}

async function listPanes(socket: string | undefined, filter?: string[]) {
  const output = await tmux(socket, [
    "list-panes", "-a", "-F",
    "#{pane_id}\t#{session_name}\t#{pane_width}\t#{pane_current_command}\t#{pane_current_path}",
  ]);
  return output.trim().split("\n").filter(Boolean).map((line) => {
    const [pane, session, width, command, cwd] = line.split("\t");
    return { pane: pane!, session: session!, cols: Number(width), command: command!, cwd: cwd! };
  }).filter((pane) => !filter || filter.includes(pane.pane));
}

async function capture(socket: string | undefined, pane: string): Promise<{ rows: string[]; wrappedRows: number[] }> {
  const plain = (await tmux(socket, ["capture-pane", "-p", "-N", "-S", "-", "-t", pane])).replace(/\n$/, "").split("\n");
  const joined = (await tmux(socket, ["capture-pane", "-p", "-J", "-S", "-", "-t", pane])).replace(/\n$/, "").split("\n");
  return { rows: plain.map((row) => row.replace(/\s+$/, "")), wrappedRows: softWrappedRows(plain, joined) };
}

function cellWidth(codePoint: number): number {
  return (codePoint >= 0x1100 && codePoint <= 0x115f) ||
    (codePoint >= 0x2e80 && codePoint <= 0xa4cf && codePoint !== 0x303f) ||
    (codePoint >= 0xac00 && codePoint <= 0xd7a3) ||
    (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
    (codePoint >= 0xfe30 && codePoint <= 0xfe4f) ||
    (codePoint >= 0xff00 && codePoint <= 0xff60) ||
    (codePoint >= 0xffe0 && codePoint <= 0xffe6) ||
    (codePoint >= 0x1f300 && codePoint <= 0x1faff) ||
    (codePoint >= 0x20000 && codePoint <= 0x3fffd)
    ? 2
    : 1;
}

function toLines(rows: string[], wrappedRows: number[], cols: number): TerminalFileLinkWindowLine[] {
  return rows.map((row, y) => {
    const cells: TerminalFileLinkWindowLine["cells"] = [];
    let x = 0;
    for (const char of Array.from(row)) {
      const width = cellWidth(char.codePointAt(0)!);
      cells.push({ chars: char === " " ? "" : char, x, width });
      x += width;
    }
    return { cells, isWrapped: wrappedRows.includes(y), length: Math.max(cols, x) };
  });
}

async function auditLive(socket: string | undefined): Promise<void> {
  let resolved = 0;
  let failed = 0;
  for (const pane of await listPanes(socket)) {
    const { rows, wrappedRows } = await capture(socket, pane.pane);
    const lines = toLines(rows, wrappedRows, pane.cols);
    const root = await gitRoot(pane.cwd);
    const seen = new Set<string>();
    for (let row = 0; row < lines.length; row++) {
      for (const link of collectTerminalFileLinksInWindow({
        row, getLine: (y) => lines[y], left: 0, right: Math.max(pane.cols, ...lines.map((l) => l.length)),
        split: false, minimumRow: 0, maximumRow: lines.length - 1,
      })) {
        const key = `${link.start.y}:${link.start.x}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const parsed = parseTerminalFileReference(link.text);
        if (!parsed) continue;
        try {
          await resolveTerminalFileLink({ projectId: `audit-${root}`, projectPath: root, cwd: pane.cwd, requestedPath: parsed.path, context: link.context });
          resolved++;
        } catch (error) {
          if (!(error instanceof TerminalPreviewError)) throw error;
          failed++;
          console.log(`  ${pane.session} ${pane.pane} ✗ ${link.text} → ${error.code}`);
        }
      }
    }
  }
  console.log(`resolved=${resolved} failed=${failed}`);
}

async function exportHoldout(dir: string, socket: string | undefined, panes?: string[]): Promise<void> {
  await mkdir(path.join(dir, "snapshots"), { recursive: true });
  for (const pane of await listPanes(socket, panes)) {
    const { rows, wrappedRows } = await capture(socket, pane.pane);
    const snapshot: Snapshot = {
      pane: pane.pane,
      session: pane.session,
      agent: pane.command,
      cols: pane.cols,
      cwd: pane.cwd,
      projectRoot: await gitRoot(pane.cwd),
      capturedAt: new Date().toISOString(),
      rows,
      wrappedRows,
    };
    const name = pane.pane.replace(/[^\w-]/g, "");
    await writeFile(path.join(dir, "snapshots", `${name}.json`), JSON.stringify(snapshot, null, 2));
    // Numbered view for the annotator: "row|text"; columns are code-point indexes.
    await writeFile(
      path.join(dir, "snapshots", `${name}.txt`),
      `# pane ${pane.pane} session ${pane.session} cols ${pane.cols} cwd ${pane.cwd}\n` +
        rows.map((row, index) => `${String(index).padStart(5)}${wrappedRows.includes(index) ? "~" : "|"}${row}`).join("\n") + "\n",
    );
    console.log(`captured ${pane.pane} (${pane.session}, ${pane.cols} cols, ${rows.length} rows)`);
  }
}

async function buildHoldout(dir: string): Promise<void> {
  const annotations = JSON.parse(await readFile(path.join(dir, "annotations.json"), "utf8")) as Array<{
    pane: string; row: number; col: number; text?: string; labelKind: string; expectedPaths: string[];
  }>;
  const snapshots = new Map<string, Snapshot>();
  for (const file of await readdir(path.join(dir, "snapshots"))) {
    if (!file.endsWith(".json")) continue;
    const snapshot = JSON.parse(await readFile(path.join(dir, "snapshots", file), "utf8")) as Snapshot;
    snapshots.set(snapshot.pane, snapshot);
  }
  const samples = annotations.flatMap((annotation, index) => {
    const snapshot = snapshots.get(annotation.pane);
    if (!snapshot) return [];
    const first = Math.max(0, annotation.row - CONTEXT_ABOVE);
    const last = Math.min(snapshot.rows.length - 1, annotation.row + CONTEXT_BELOW);
    return [{
      id: `${snapshot.pane.replace("%", "p")}-${annotation.row}-${annotation.col}-${index}`,
      phase: 2,
      category: "holdout",
      source: snapshot.agent,
      session: snapshot.session,
      pane: snapshot.pane,
      screenLines: snapshot.rows.slice(first, last + 1),
      wrappedRows: snapshot.wrappedRows.filter((row) => row > first && row <= last).map((row) => row - first),
      cols: snapshot.cols,
      tap: { row: annotation.row - first, col: annotation.col },
      projectRoot: snapshot.projectRoot,
      cwd: snapshot.cwd,
      note: annotation.text,
      labelKind: annotation.labelKind,
      expectedPaths: annotation.expectedPaths,
    }];
  });
  await writeFile(path.join(dir, "holdout-corpus.json"), JSON.stringify({ version: 1, samples }, null, 2));
  console.log(`holdout-corpus.json: ${samples.length} samples from ${snapshots.size} panes`);
}

const socket = argument("--socket");
if (process.argv.includes("--audit-live")) await auditLive(socket);
else if (argument("--export-holdout")) await exportHoldout(path.resolve(process.env.INIT_CWD ?? process.cwd(), argument("--export-holdout")!), socket, argument("--panes")?.split(","));
else if (argument("--build-holdout")) await buildHoldout(path.resolve(process.env.INIT_CWD ?? process.cwd(), argument("--build-holdout")!));
else {
  console.error("usage: --audit-live | --export-holdout <dir> | --build-holdout <dir> [--socket <sock>] [--panes %1,%2]");
  process.exit(2);
}
