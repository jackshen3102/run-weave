import {
  FILE_LINK_URI_PREFIX,
  TERMINAL_FILE_LINK_CONTEXT_LINES,
  TRAILING_FILE_LINK_PUNCTUATION,
  findTerminalFileReferences,
  isIgnorableTuiContinuationPrefix,
  recoverTerminalFileToken,
  type TerminalFileLinkContext,
} from "./file-link-parse";
import {
  LINE_SUFFIX_START,
  TABLE_CONTINUATION_END,
  isExtensionContinuation,
  isPathBreak,
  parseTruncatedRangeTail,
} from "./file-link-wrap";

export interface TerminalFileLinkWindowCell {
  /** Empty for a blank cell. */
  chars: string;
  /** Zero-based column. */
  x: number;
  width: number;
}

export interface TerminalFileLinkWindowLine {
  /** Cells with width > 0, left to right. */
  cells: TerminalFileLinkWindowCell[];
  /** The row continues the previous row through a terminal soft wrap. */
  isWrapped: boolean;
  /** Column count of the row. */
  length: number;
}

export interface TerminalFileLinkWindowInput {
  /** Zero-based buffer row whose links are requested. */
  row: number;
  getLine: (y: number) => TerminalFileLinkWindowLine | undefined;
  /** Source pane columns, [left, right). */
  left: number;
  right: number;
  /** tmux split: no soft-wrap joining and no padding inference. */
  split: boolean;
  /** Inclusive source pane row bounds. */
  minimumRow: number;
  maximumRow: number;
}

/** Positions follow xterm's 1-based inclusive `IBufferRange`. */
export interface TerminalFileLinkInWindow {
  text: string;
  start: { x: number; y: number };
  end: { x: number; y: number };
  context?: TerminalFileLinkContext;
  /** Unjoined upper-row path when a complete extension was extended across a hard wrap (`.ts` + `x`). */
  alternateText?: string;
}

interface WindowText {
  text: string;
  starts: Array<{ x: number; y: number }>;
  ends: Array<{ x: number; y: number }>;
}

const JOIN_TOKEN = /[^\s<>"'`()[\]{},;|│┃，。；：！？、]+$/u;
const LEADING_JOIN_TOKEN = /^[^\s<>"'`()[\]{},;|│┃，。；：！？、]+/u;
const VERTICAL_BAR = /[│┃]/u;
const CONTINUATION_PREFIX = /^\s*(?:[│┃▎▏▌▐>]\s*)*/u;
const RIGHT_BORDER = /\s*[│┃]?\s*$/u;
const MAX_SOFT_WRAP_ROWS = 32;
const MAX_HARD_WRAP_ROWS = 4;
const MAX_TABLE_HARD_WRAP_ROWS = 10;

function softWrapGroup(input: TerminalFileLinkWindowInput, row: number): [number, number] {
  if (input.split) return [row, row];
  let first = row;
  let last = row;
  // Bound work for pathological output.
  while (
    first > 0 &&
    input.getLine(first)?.isWrapped &&
    row + 1 - first < MAX_SOFT_WRAP_ROWS
  )
    first--;
  while (
    input.getLine(last + 1)?.isWrapped &&
    last - first < MAX_SOFT_WRAP_ROWS
  )
    last++;
  return [first, last];
}

function readWindowText(
  input: TerminalFileLinkWindowInput,
  first: number,
  last: number,
): WindowText {
  const result: WindowText = { text: "", starts: [], ends: [] };
  for (let y = first; y <= last; y++) {
    const line = input.getLine(y);
    if (!line) continue;
    for (const cell of line.cells) {
      if (cell.width <= 0 || cell.x < input.left || cell.x >= Math.min(line.length, input.right))
        continue;
      // A wide character that wraps early leaves a blank padding cell, not a space.
      if (
        !input.split &&
        y < last &&
        cell.x === line.length - 1 &&
        !cell.chars &&
        input.getLine(y + 1)?.cells.find((next) => next.x === 0)?.width === 2
      )
        continue;
      const chars = cell.chars || " ";
      for (let index = 0; index < chars.length; index++) {
        result.starts.push({ x: cell.x + 1, y: y + 1 });
        result.ends.push({ x: cell.x + cell.width, y: y + 1 });
      }
      result.text += chars;
    }
  }
  return result;
}

function rowText(
  input: TerminalFileLinkWindowInput,
  y: number,
  left: number,
  right: number,
): string {
  const line = input.getLine(y);
  if (!line) return "";
  let text = "";
  for (const cell of line.cells) {
    if (cell.width > 0 && cell.x >= left && cell.x < right) text += cell.chars || " ";
  }
  return text;
}

type HardWrappedLink = {
  text: string;
  start: { x: number; y: number };
  end: { x: number; y: number };
  origin?: { x: number; y: number };
  alternateText?: string;
};

/** Group character spans in `part` (`from`..`to` exclusive) into one range per display row. */
function rowSpans(
  part: WindowText,
  from: number,
  to: number,
): Array<{ start: { x: number; y: number }; end: { x: number; y: number } }> {
  const spans: Array<{ start: { x: number; y: number }; end: { x: number; y: number } }> = [];
  for (let index = from; index < to; index++) {
    const start = part.starts[index];
    const end = part.ends[index];
    if (!start || !end) continue;
    const last = spans.at(-1);
    if (last && last.end.y === start.y) last.end = end;
    else spans.push({ start, end });
  }
  return spans;
}

/**
 * Join one segment end (row end, or a table cell ending at a vertical bar) with the
 * first token of the same columns on the following rows. Table cells emit one clipped
 * range per row so a wrapped left column never swallows links in an adjacent column.
 */
function joinSegment(
  input: TerminalFileLinkWindowInput,
  upper: WindowText,
  upperRow: number,
  bodyStart: number,
  bodyLength: number,
  cell: { left: number; right: number; bar: number } | null,
): HardWrappedLink[] {
  const body = upper.text.slice(bodyStart, bodyLength).trimEnd();
  const match = JOIN_TOKEN.exec(body);
  if (!match) return [];
  const token = match[0];
  const tokenStart = bodyStart + match.index;
  if (token.includes("://")) return [];
  const tokenEnd = upper.ends[tokenStart + token.length - 1];
  if (!tokenEnd || tokenEnd.y !== upperRow + 1) return [];
  const segmentRight = cell?.right ?? Math.min(input.getLine(upperRow)?.length ?? input.right, input.right);
  const complete = recoverTerminalFileToken(token);
  const alreadyComplete = Boolean(
    complete &&
      complete.offset + complete.text.length >=
        token.replace(TRAILING_FILE_LINK_PUNCTUATION, "").length,
  );
  const completeAtEnd = Boolean(
    alreadyComplete && complete && complete.offset + complete.text.length === token.length,
  );
  const completeHasPosition = Boolean(
    complete && /[:#]/.test(complete.text.slice(complete.text.lastIndexOf("."))),
  );
  // A complete path at the wrap edge can still have its extension split (`.ts` + `x` → `.tsx`),
  // its line suffix wrapped onto the next row (`summary.mts` + `:279-308`), or its range end
  // digits broken mid-number (`living-replay.ts:443-46` + `9`).
  const canContinueExtension = Boolean(
    completeAtEnd && !completeHasPosition && tokenEnd.x >= segmentRight - 2,
  );
  const canContinueLineSuffix = Boolean(completeAtEnd && !completeHasPosition);
  const truncatedRange =
    completeAtEnd && complete && tokenEnd.x >= segmentRight - 3
      ? parseTruncatedRangeTail(complete.text)
      : null;
  if (alreadyComplete && !canContinueExtension && !canContinueLineSuffix && !truncatedRange) return [];
  const filled = tokenEnd.x >= segmentRight - 3;
  const cellTightFilled = tokenEnd.x >= segmentRight - 1;
  let prevFilled = filled;
  const afterFullwidth = /[，。；：！？、（）【】《》「」『』]$/u.test(body.slice(0, match.index));
  const columns = cell ? { ...input, left: cell.left, right: cell.right } : input;
  let joined = token;
  const pieces: WindowText[] = [];
  const pieceStarts: number[] = [];
  let nextRow = upperRow + 1;
  const maxRows = cell ? MAX_TABLE_HARD_WRAP_ROWS : MAX_HARD_WRAP_ROWS;
  let matchedExtension = false;
  for (let count = 0; count < maxRows && nextRow <= input.maximumRow; count++) {
    const [lowerFirst, lowerLast] = softWrapGroup(input, nextRow);
    if (lowerFirst !== nextRow) return [];
    // A table cell continues only where the next row draws the same column bar.
    if (cell && !VERTICAL_BAR.test(input.getLine(nextRow)?.cells.find((item) => item.x === cell.bar)?.chars ?? ""))
      return [];
    const lower = readWindowText(columns, lowerFirst, cell ? lowerFirst : lowerLast);
    const prefix = CONTINUATION_PREFIX.exec(lower.text)?.[0] ?? "";
    const rest = lower.text.slice(prefix.length);
    const lowerToken = LEADING_JOIN_TOKEN.exec(rest)?.[0];
    if (!lowerToken || ["-", "*", "•"].includes(lowerToken) || lowerToken.includes("://"))
      return [];
    // Measure the whole non-whitespace word on the lower row (TUI word-wrappers break at
    // whitespace, not at Chinese punctuation or commas inside `ts、next.ts` or `ts：说明`).
    const lowerWordLen = (/^[^\s│┃]+/u.exec(rest)?.[0].length) ?? lowerToken.length;
    const lowerStart = lower.starts[prefix.length];
    const lowerEnd = lower.ends[prefix.length + lowerWordLen - 1];
    const lowerWidth =
      lowerStart && lowerEnd
        ? lowerEnd.y > lowerStart.y
          ? segmentRight - columns.left
          : lowerEnd.x - lowerStart.x + 1
        : lowerWordLen;
    // Right-margin slack applies only inside table cells or indented TUI blocks; column-0
    // shell output (`ls -1dFr`) wraps only on actual overflow.
    const margin = cell ? 3 : prefix.length > 0 ? Math.min(6, prefix.length + 2) : 0;
    const wrappedAtEdge = tokenEnd.x + lowerWidth > segmentRight - margin;
    const lowerRecovered = !alreadyComplete ? recoverTerminalFileToken(lowerToken) : null;
    const slashLower = !alreadyComplete && joined.endsWith("/") ? lowerRecovered : null;
    if (alreadyComplete) {
      if (count > 0 || !complete) return [];
      matchedExtension = canContinueExtension && isExtensionContinuation(complete.text, token, lowerToken, rest);
      const matchedLineSuffix =
        !matchedExtension &&
        canContinueLineSuffix &&
        wrappedAtEdge &&
        LINE_SUFFIX_START.test(lowerToken);
      const matchedRangeDigits =
        !matchedExtension &&
        !matchedLineSuffix &&
        truncatedRange !== null &&
        /^\d{1,5}$/.test(lowerToken) &&
        Number(truncatedRange.endText + lowerToken) >= truncatedRange.start;
      if (!matchedExtension && !matchedLineSuffix && !matchedRangeDigits) return [];
    } else {
      // Directory listings (`ls -1dF`, `ls -F`, including dirs with spaces) at column 0 or
      // inside a uniform TUI output/quote block (`  │ `, `> `, `  `) must not steal a
      // complete file (plain or `rg -nH`) on the next row.
      const dirListingRow =
        prefix.length === 0
          ? (!prevFilled || !joined.slice(0, -1).includes("/")) && !/^[0-9a-f]{7,40}:/i.test(token)
          : !filled &&
            body.startsWith(prefix) &&
            isIgnorableTuiContinuationPrefix(prefix) &&
            !token.slice(0, -1).includes("/") &&
            /^[A-Za-z0-9._/~ -]*$/.test(body.slice(prefix.length, match.index)) &&
            ((!/[:#]/.test(lowerToken) && !rest.slice(lowerToken.length).trim()) ||
              /^.+?:\d+(?::\d+)?:(?!\d)/.test(lowerToken));
      if (slashLower && slashLower.offset === 0 && !cell && dirListingRow) return [];
      // Avoid gluing words of ordinary prose: require a path shape across the break.
      if (
        count === 0 &&
        !isPathBreak(
          token,
          lowerToken,
          filled,
          wrappedAtEdge,
          afterFullwidth,
          cell !== null,
          cellTightFilled,
          Boolean(lowerRecovered && lowerRecovered.offset === 0),
        )
      )
        return [];
    }
    pieceStarts.push(joined.length);
    pieces.push({
      text: lowerToken,
      starts: lower.starts.slice(prefix.length, prefix.length + lowerToken.length),
      ends: lower.ends.slice(prefix.length, prefix.length + lowerToken.length),
    });
    joined += lowerToken;
    const recovered = recoverTerminalFileToken(joined);
    if (
      recovered &&
      recovered.offset < token.length &&
      recovered.offset + recovered.text.length > token.length
    ) {
      const startIndex = tokenStart + recovered.offset;
      const endIndex = recovered.offset + recovered.text.length - 1;
      const start = upper.starts[startIndex];
      let end: { x: number; y: number } | undefined;
      for (let index = pieces.length - 1; index >= 0; index--) {
        const pieceStart = pieceStarts[index]!;
        if (endIndex >= pieceStart) {
          end = pieces[index]!.ends[endIndex - pieceStart];
          break;
        }
      }
      if (!start || !end) return [];
      // Whenever a hard-wrap join crosses a `/` boundary onto a standalone file (`dir/` + `file`,
      // including `rg -nH` lines, any prefix or table cell), or extends an already-complete
      // extension (`DocumentView.ts` + `x`), carry the unjoined single-line candidate so clients
      // resolve both and confirm rather than silently auto-opening the wrong file.
      const alternateText =
        (matchedExtension && complete ? complete.text : undefined) ??
        (slashLower && slashLower.offset === 0 ? slashLower.text : undefined);
      if (!cell) return [{ text: recovered.text, start, end, ...(alternateText ? { alternateText } : {}) }];
      // Inside a table cell, emit one single-row range per row so adjacent columns stay clickable.
      const segments: HardWrappedLink[] = [];
      for (const span of rowSpans(upper, startIndex, tokenStart + token.length)) {
        segments.push({
          text: recovered.text,
          start: span.start,
          end: span.end,
          origin: start,
          ...(alternateText ? { alternateText } : {}),
        });
      }
      for (let index = 0; index < pieces.length; index++) {
        const pieceStart = pieceStarts[index]!;
        if (pieceStart > endIndex) break;
        const piece = pieces[index]!;
        const limit = Math.min(piece.text.length, endIndex - pieceStart + 1);
        for (const span of rowSpans(piece, 0, limit)) {
          segments.push({
            text: recovered.text,
            start: span.start,
            end: span.end,
            origin: start,
            ...(alternateText ? { alternateText } : {}),
          });
        }
      }
      return segments;
    }
    // Continue only when the fragment fills the rest of its row or cell.
    if (rest.slice(lowerToken.length).replace(RIGHT_BORDER, "")) return [];
    const lowerTokenEnd = lower.ends[prefix.length + lowerToken.length - 1];
    const lowerCellFilled = Boolean(lowerTokenEnd && lowerTokenEnd.x >= segmentRight - 1);
    if (cell && !lowerCellFilled && !TABLE_CONTINUATION_END.test(lowerToken)) return [];
    prevFilled = Boolean(lowerTokenEnd && lowerTokenEnd.x >= segmentRight - 3);
    nextRow = (cell ? lowerFirst : lowerLast) + 1;
  }
  return [];
}

/**
 * Join paths that a TUI broke with a hard newline after the row group ending at
 * `upperRow`: at the row end, and at the end of each table cell on that row.
 */
function hardWrappedLinks(
  input: TerminalFileLinkWindowInput,
  upperRow: number,
): HardWrappedLink[] {
  if (upperRow < input.minimumRow || upperRow >= input.maximumRow) return [];
  const [upperFirst] = softWrapGroup(input, upperRow);
  const upper = readWindowText(input, upperFirst, upperRow);
  const links: HardWrappedLink[] = [];
  const prefixLength = CONTINUATION_PREFIX.exec(upper.text)?.[0].length ?? 0;
  // Vertical bars on the last row after its continuation prefix delimit table cells.
  const bars: number[] = [];
  for (let index = prefixLength; index < upper.text.length; index++) {
    if (VERTICAL_BAR.test(upper.text[index]!) && upper.starts[index]?.y === upperRow + 1) bars.push(index);
  }
  if (!bars.length) {
    links.push(...joinSegment(input, upper, upperRow, 0, upper.text.replace(RIGHT_BORDER, "").length, null));
    return links;
  }
  let left = input.left;
  let bodyStart = 0;
  for (const bar of bars) {
    const right = upper.starts[bar]!.x - 1;
    links.push(...joinSegment(input, upper, upperRow, bodyStart, bar, { left, right, bar: right }));
    left = right + 1;
    bodyStart = bar + 1;
  }
  // The last cell, when the row has no closing bar.
  if (upper.text.slice(bodyStart).trim()) {
    links.push(
      ...joinSegment(input, upper, upperRow, bodyStart, upper.text.trimEnd().length, {
        left,
        right: input.right,
        bar: left - 1,
      }),
    );
  }
  return links;
}

const QUOTED_DIFF_HEADER_PREFIX =
  /(?:^|[\s│┃▎▏▌▐>|/\\:*)\]])([+-]?)(?:---|\+\+\+|diff\s+--git(?:\s+(?:"[^"]+"|\S+))?)\s+$/u;

function linkContext(
  input: TerminalFileLinkWindowInput,
  link: { text: string; start: { x: number; y: number }; origin?: { x: number; y: number } },
): TerminalFileLinkContext | undefined {
  // Explicit OSC 8/file URLs and single/backtick-quoted paths are complete as rendered.
  // Double-quoted paths keep context only on git diff headers (e.g. core.quotePath=true).
  if (/^['`]/.test(link.text) || FILE_LINK_URI_PREFIX.test(link.text)) return undefined;
  const isDoubleQuoted = link.text.startsWith('"');
  const anchor = link.origin ?? link.start;
  const row = anchor.y - 1;
  // Walk back to the start of the soft-wrapped logical line so narrow terminals keep full prefixes.
  const first = Math.max(input.minimumRow, softWrapGroup(input, row)[0]);
  const prefixWindow = readWindowText(input, first, row);
  let cut = prefixWindow.starts.findIndex(
    (pos) => pos.y > anchor.y || (pos.y === anchor.y && pos.x >= anchor.x),
  );
  if (cut < 0) cut = prefixWindow.text.length;
  const linePrefix = prefixWindow.text.slice(0, cut).slice(-4096);
  if (isDoubleQuoted && !QUOTED_DIFF_HEADER_PREFIX.test(linePrefix)) return undefined;
  const precedingLines: string[] = [];
  let y = first - 1;
  while (y >= input.minimumRow && precedingLines.length < TERMINAL_FILE_LINK_CONTEXT_LINES) {
    const groupStart = Math.max(input.minimumRow, softWrapGroup(input, y)[0]);
    const text =
      groupStart < y
        ? readWindowText(input, groupStart, y).text
        : rowText(input, y, input.left, input.right);
    precedingLines.push(text.trimEnd().slice(-4096));
    y = groupStart - 1;
  }
  precedingLines.reverse();
  return { linePrefix, precedingLines };
}

/**
 * Links that intersect `row`: references in its soft-wrapped row group plus paths a
 * TUI split with a hard newline at the group's top or bottom edge. Clicking any half
 * of a hard-wrapped path yields the same complete token. Each link carries the
 * context the Backend needs to rebuild a path that started on earlier rows.
 */
export function collectTerminalFileLinksInWindow(
  input: TerminalFileLinkWindowInput,
): TerminalFileLinkInWindow[] {
  const [first, last] = softWrapGroup(input, input.row);
  const window = readWindowText(input, first, last);
  const target = input.row + 1;
  const covers = (link: { start: { y: number }; end: { y: number } }) =>
    link.start.y <= target && link.end.y >= target;
  const before = (a: { x: number; y: number }, b: { x: number; y: number }) =>
    a.y < b.y || (a.y === b.y && a.x < b.x);
  const overlaps = (
    a: { start: { x: number; y: number }; end: { x: number; y: number } },
    b: { start: { x: number; y: number }; end: { x: number; y: number } },
  ) => !before(a.end, b.start) && !before(b.end, a.start);
  const links: HardWrappedLink[] = [];
  const hasTableBar = VERTICAL_BAR.test(window.text);
  const minUpper = Math.max(
    input.minimumRow,
    first - (hasTableBar ? MAX_TABLE_HARD_WRAP_ROWS : MAX_HARD_WRAP_ROWS),
  );
  for (let upperRow = minUpper; upperRow <= last; upperRow++) {
    for (const join of hardWrappedLinks(input, upperRow)) {
      if (covers(join) && !links.some((link) => overlaps(link, join))) links.push(join);
    }
  }
  for (const match of findTerminalFileReferences(window.text)) {
    const start = window.starts[match.start];
    const end = window.ends[match.end - 1];
    if (!start || !end || !covers({ start, end })) continue;
    // A joined path owns the cells of its halves.
    if (links.some((link) => overlaps(link, { start, end }))) continue;
    links.push({
      text: match.text,
      start,
      end,
      ...(match.alternateText ? { alternateText: match.alternateText } : {}),
    });
  }
  return links
    .sort((a, b) => (before(a.start, b.start) ? -1 : 1))
    .map(({ text, start, end, origin, alternateText }) => {
      const context = linkContext(input, { text, start, origin });
      return {
        text,
        start,
        end,
        ...(context ? { context } : {}),
        ...(alternateText ? { alternateText } : {}),
      };
    });
}

/** The link whose range contains a zero-based cell. */
export function findTerminalFileLinkAt(
  links: TerminalFileLinkInWindow[],
  cell: { x: number; y: number },
): TerminalFileLinkInWindow | undefined {
  const x = cell.x + 1;
  const y = cell.y + 1;
  return links.find(
    ({ start, end }) =>
      (y > start.y || (y === start.y && x >= start.x)) &&
      (y < end.y || (y === end.y && x <= end.x)),
  );
}
