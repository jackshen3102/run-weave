import {
  parseTerminalFileReference,
  recoverTerminalFileToken,
} from "./file-link-parse";

const OPENING_FULLWIDTH = /[（【《「『]/u;
const ASCII_PATH_FRAGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const EXTENSION_TAIL = /^([A-Za-z]{1,3})(?=$|[:#]|[^A-Za-z0-9/\\._-])/u;
const TRUNCATED_RANGE_TAIL = /(?::(\d+)[-–](\d+)|#L(\d+)(?:C\d+)?-L?(\d+))$/;

export const LINE_SUFFIX_START =
  /^(?::\d+(?::\d+|[-–]\d+|\/\d+)?|#L\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?)(?=$|[:.!?;]|[^A-Za-z0-9/\\._-])/u;
export const TABLE_CONTINUATION_END = /[\\/._-]$/;

/** Lowercase extension of a parsed path (e.g. `.ts`, `.tsx`), or empty string. */
function extensionOf(filePath: string): string {
  const base = filePath.replace(/\\/g, "/").split("/").at(-1) ?? "";
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot).toLowerCase() : "";
}

/** Whether the break between `token` and `lowerToken` looks like a broken path, not prose. */
export function isPathBreak(
  token: string,
  lowerToken: string,
  filled: boolean,
  wrappedAtEdge: boolean,
  afterFullwidth: boolean,
  inTableCell: boolean,
  cellTightFilled: boolean,
  lowerIsComplete: boolean,
): boolean {
  // A TUI only hard-wraps a path when the next fragment would overflow the row or cell;
  // short standalone items (e.g. `ls -1dFr` listing `docs/` then `README.md`) must not glue.
  if (!wrappedAtEdge) return false;
  // An explicit relative path (`./foo`, `../foo`) starts its own reference; never glue a prior word onto it.
  if (/^\.\.?[\\/]/.test(lowerToken)) return false;
  if (lowerToken.startsWith(".")) return true;
  // A name that already ends in an extension (`report.j2`, `uv.lock`) is complete, even
  // when terminal links do not preview that format; never glue the next list row to it.
  if (/\.[A-Za-z0-9]{2,10}$/.test(token.split(/[\\/]/).at(-1) ?? "")) return false;
  // A standalone `/` or `\` is a prose separator (`a.mts / b.ts`), not an absolute path prefix.
  if (token.length > 1 && /[\\/]/.test(token)) return true;
  // `AGENTS.` + `md`: only a bare extension may follow a trailing dot.
  if (token.endsWith(".")) return /^[A-Za-z0-9]{1,12}(?![A-Za-z0-9_\-/.])/.test(lowerToken);
  // `simulator-` + `lease.json`: a word broken at its hyphen or underscore.
  if (/[^-_][-_]$/.test(token)) return /^[A-Za-z0-9]/.test(lowerToken);
  // Narrow table cells can split a filename mid-word right at the cell border (`│ harvest │` + `│ er-and- │`).
  if (
    inTableCell &&
    cellTightFilled &&
    !lowerIsComplete &&
    ASCII_PATH_FRAGMENT.test(token) &&
    /^[a-z0-9._/-]/.test(lowerToken)
  )
    return true;
  // `（continuati` + `on.ts:74` or `：executio` + `n-context.ts:8-10`: an ASCII path
  // fragment opened by Chinese punctuation, broken at the full width of its row.
  // Never glue pure Chinese prose words (`。另外` + `validation.ts`, `，并把` + `store.mts`).
  if (!filled || !/^[A-Za-z0-9.]/.test(lowerToken)) return false;
  const openMatches = [...token.matchAll(new RegExp(OPENING_FULLWIDTH.source, "gu"))];
  const lastOpen = openMatches.at(-1);
  if (lastOpen?.index !== undefined) {
    return ASCII_PATH_FRAGMENT.test(token.slice(lastOpen.index + lastOpen[0].length));
  }
  return afterFullwidth && ASCII_PATH_FRAGMENT.test(token);
}

/** Match `:start-end` / `#Lstart-Lend` where `end < start`, indicating a mid-number wrap (`:443-46` + `9`). */
export function parseTruncatedRangeTail(text: string): { start: number; endText: string } | null {
  const match = TRUNCATED_RANGE_TAIL.exec(text);
  if (!match) return null;
  const startText = match[1] ?? match[3];
  const endText = match[2] ?? match[4];
  if (!startText || !endText) return null;
  const start = Number(startText);
  const end = Number(endText);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end >= start) return null;
  return { start, endText };
}

/**
 * Whether an already-complete path at the wrap edge (e.g. `DocumentView.ts` at col 45)
 * continues into a longer supported extension on the next row (e.g. `x` → `.tsx`,
 * `l` → `.html`, `on` → `.json`). Guards common English words (`on`, `i`) followed by prose.
 */
export function isExtensionContinuation(
  completeText: string,
  token: string,
  lowerToken: string,
  rest: string,
): boolean {
  const tail = EXTENSION_TAIL.exec(lowerToken)?.[1];
  if (!tail) return false;
  if (
    (tail.toLowerCase() === "on" || tail === "i" || tail === "I") &&
    /^\s+[A-Za-z]/.test(rest.slice(lowerToken.length))
  )
    return false;
  const baseExt = extensionOf(completeText);
  if (!baseExt) return false;
  const recovered = recoverTerminalFileToken(token + lowerToken);
  if (
    !recovered ||
    recovered.offset >= token.length ||
    recovered.offset + recovered.text.length <= token.length
  )
    return false;
  const parsed = parseTerminalFileReference(recovered.text);
  if (!parsed) return false;
  const nextExt = extensionOf(parsed.path);
  return nextExt.length > baseExt.length && nextExt.startsWith(baseExt);
}
