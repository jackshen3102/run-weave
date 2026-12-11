import Foundation

// Pure terminal file link row-window extraction, without SwiftTerm/UIKit dependencies.
// Mirrors packages/shared/src/terminal/file-link-window.ts and file-link-wrap.ts.
// Offsets are UTF-16 code units, as in TS.

/// One terminal cell with width > 0. `text` is empty for a blank cell.
struct TerminalFileCell { let text: String; let col: Int; let width: Int }

/// Rows around a hit, clipped to the source pane. Mirrors `TerminalFileLinkWindowInput`.
struct TerminalFileLinkWindow {
  let row: Int; let lines: [Int: [TerminalFileCell]]; let wrapped: Set<Int>
  let length: Int; let left: Int; let right: Int; let split: Bool
  let minimumRow: Int; let maximumRow: Int
}

/// Positions follow xterm's 1-based inclusive buffer range, as in TS.
struct TerminalFileLinkPosition: Equatable {
  let x: Int; let y: Int
  func before(_ other: Self) -> Bool { y < other.y || (y == other.y && x < other.x) }
}

struct TerminalFileLinkMatch {
  let text: String; let start: TerminalFileLinkPosition; let end: TerminalFileLinkPosition
  var origin: TerminalFileLinkPosition? = nil; var context: TerminalFileLinkContext? = nil; var alternateText: String? = nil
}

private struct TerminalFileWindowText {
  var text = ""; var starts: [TerminalFileLinkPosition] = []; var ends: [TerminalFileLinkPosition] = []
}

private let maxSoftWrapRows = 32, maxHardWrapRows = 4, maxTableHardWrapRows = 10

private func softWrapGroup(_ window: TerminalFileLinkWindow, _ row: Int) -> (Int, Int) {
  if window.split { return (row, row) }
  func isWrapped(_ y: Int) -> Bool { window.lines[y] != nil && window.wrapped.contains(y) }
  var first = row
  var last = row
  // Bound work for pathological output.
  while first > 0, isWrapped(first), row + 1 - first < maxSoftWrapRows { first -= 1 }
  while isWrapped(last + 1), last - first < maxSoftWrapRows { last += 1 }
  return (first, last)
}

private func readWindowText(_ window: TerminalFileLinkWindow, _ first: Int, _ last: Int) -> TerminalFileWindowText {
  var result = TerminalFileWindowText()
  guard first <= last else { return result }
  for y in first...last {
    guard let cells = window.lines[y] else { continue }
    for cell in cells where cell.width > 0 && cell.col >= window.left && cell.col < min(window.length, window.right) {
      // A wide character that wraps early leaves a blank padding cell, not a space.
      if !window.split, y < last, cell.col == window.length - 1, cell.text.isEmpty,
        window.lines[y + 1]?.first(where: { $0.col == 0 })?.width == 2 { continue }
      let chars = cell.text.isEmpty ? " " : cell.text
      for _ in 0..<terminalFileUtf16Length(chars) {
        result.starts.append(TerminalFileLinkPosition(x: cell.col + 1, y: y + 1))
        result.ends.append(TerminalFileLinkPosition(x: cell.col + cell.width, y: y + 1))
      }
      result.text += chars
    }
  }
  return result
}

private func rowText(_ window: TerminalFileLinkWindow, _ y: Int, _ left: Int, _ right: Int) -> String {
  (window.lines[y] ?? []).filter { $0.width > 0 && $0.col >= left && $0.col < right }
    .map { $0.text.isEmpty ? " " : $0.text }.joined()
}

/// Whether the break between `token` and `lowerToken` looks like a broken path, not prose.
private func isPathBreak(
  _ token: String,
  _ lowerToken: String,
  filled: Bool,
  wrappedAtEdge: Bool,
  afterFullwidth: Bool,
  inTableCell: Bool,
  cellTightFilled: Bool,
  lowerIsComplete: Bool
) -> Bool {
  // A TUI only hard-wraps a path when the next fragment would overflow the row or cell;
  // short standalone items (e.g. `ls -1dFr` listing `docs/` then `README.md`) must not glue.
  if !wrappedAtEdge { return false }
  // An explicit relative path (`./foo`, `../foo`) starts its own reference; never glue a prior word onto it.
  if TerminalFilePattern.explicitRelativeStart.test(lowerToken) { return false }
  if lowerToken.hasPrefix(".") { return true }
  // A name that already ends in an extension (`report.j2`, `uv.lock`) is complete, even
  // when terminal links do not preview that format; never glue the next list row to it.
  let basename = token.replacingOccurrences(of: "\\", with: "/").components(separatedBy: "/").last ?? ""
  if TerminalFilePattern.completeExtension.test(basename) { return false }
  // A standalone `/` or `\` is a prose separator (`a.mts / b.ts`), not an absolute path prefix.
  if terminalFileUtf16Length(token) > 1, TerminalFilePattern.slash.test(token) { return true }
  // `AGENTS.` + `md`: only a bare extension may follow a trailing dot.
  if token.hasSuffix(".") { return TerminalFilePattern.bareExtension.test(lowerToken) }
  // `simulator-` + `lease.json`: a word broken at its hyphen or underscore.
  if TerminalFilePattern.brokenWord.test(token) { return TerminalFilePattern.alnumStart.test(lowerToken) }
  // Narrow table cells can split a filename mid-word right at the cell border (`│ harvest │` + `│ er-and- │`).
  if inTableCell, cellTightFilled, !lowerIsComplete,
    TerminalFilePattern.asciiPathFragment.test(token),
    TerminalFilePattern.tableLowerStart.test(lowerToken) {
    return true
  }
  // `（continuati` + `on.ts:74` or `：executio` + `n-context.ts:8-10`: an ASCII path
  // fragment opened by Chinese punctuation, broken at the full width of its row.
  // Never glue pure Chinese prose words (`。另外` + `validation.ts`, `，并把` + `store.mts`).
  guard filled, TerminalFilePattern.alnumDotStart.test(lowerToken) else { return false }
  if let lastOpen = TerminalFilePattern.openingFullwidth.all(token).last {
    let tail = terminalFileSubstring(token, from: NSMaxRange(lastOpen.range))
    return TerminalFilePattern.asciiPathFragment.test(tail)
  }
  return afterFullwidth && TerminalFilePattern.asciiPathFragment.test(token)
}

/// Match `:start-end` / `#Lstart-Lend` where `end < start`, indicating a mid-number wrap (`:443-46` + `9`).
private func parseTruncatedRangeTail(_ text: String) -> (start: Int, endText: String)? {
  guard let match = TerminalFilePattern.truncatedRangeTail.first(text) else { return nil }
  let startRange = match.range(at: 1).location != NSNotFound ? match.range(at: 1) : match.range(at: 3)
  let endRange = match.range(at: 2).location != NSNotFound ? match.range(at: 2) : match.range(at: 4)
  guard startRange.location != NSNotFound, endRange.location != NSNotFound else { return nil }
  let startText = terminalFileSubstring(text, from: startRange.location, to: NSMaxRange(startRange))
  let endText = terminalFileSubstring(text, from: endRange.location, to: NSMaxRange(endRange))
  guard let start = Int(startText), let end = Int(endText), end < start else { return nil }
  return (start, endText)
}

private struct TerminalFileCellRange {
  let left: Int
  let right: Int
  /// Column of the bar the next row must also draw.
  let bar: Int
}

private func rowSpans(_ part: TerminalFileWindowText, from: Int, to: Int) -> [(start: TerminalFileLinkPosition, end: TerminalFileLinkPosition)] {
  var spans: [(start: TerminalFileLinkPosition, end: TerminalFileLinkPosition)] = []
  guard from < to else { return spans }
  for index in from..<min(to, min(part.starts.count, part.ends.count)) {
    let (start, end) = (part.starts[index], part.ends[index])
    if let last = spans.indices.last, spans[last].end.y == start.y { spans[last].end = end }
    else { spans.append((start, end)) }
  }
  return spans
}

private func extensionOf(_ filePath: String) -> String {
  let base = filePath.replacingOccurrences(of: "\\", with: "/").components(separatedBy: "/").last ?? ""
  guard let dot = base.lastIndex(of: "."), dot > base.startIndex else { return "" }
  return String(base[dot...]).lowercased()
}

private func isExtensionContinuation(_ completeText: String, _ token: String, _ lowerToken: String, _ rest: String) -> Bool {
  guard let match = TerminalFilePattern.extensionTail.first(lowerToken),
    match.range(at: 1).location != NSNotFound else { return false }
  let tail = terminalFileSubstring(lowerToken, from: match.range(at: 1).location, to: NSMaxRange(match.range(at: 1)))
  if (tail.lowercased() == "on" || tail == "i" || tail == "I"),
    TerminalFilePattern.asciiProseFollow.test(terminalFileSubstring(rest, from: terminalFileUtf16Length(lowerToken))) { return false }
  let baseExt = extensionOf(completeText)
  let tokenLength = terminalFileUtf16Length(token)
  guard !baseExt.isEmpty, let recovered = TerminalFileReference.recoverToken(token + lowerToken),
    recovered.offset < tokenLength, recovered.offset + terminalFileUtf16Length(recovered.text) > tokenLength,
    let parsed = TerminalFileReference.parse(recovered.text) else { return false }
  let nextExt = extensionOf(parsed.path)
  return nextExt.count > baseExt.count && nextExt.hasPrefix(baseExt)
}

/// Join one segment end (row end, or table cell ending at a bar) with following rows.
private func joinSegment(_ window: TerminalFileLinkWindow, _ upper: TerminalFileWindowText, _ upperRow: Int,
  _ bodyStart: Int, _ bodyLength: Int, _ cell: TerminalFileCellRange?) -> [TerminalFileLinkMatch] {
  let body = terminalFileRemoveFirstMatch(TerminalFilePattern.trailingWhitespace, in: terminalFileSubstring(upper.text, from: bodyStart, to: bodyLength))
  guard let match = TerminalFilePattern.joinToken.first(body) else { return [] }
  let token = terminalFileSubstring(body, from: match.range.location, to: NSMaxRange(match.range))
  let tokenStart = bodyStart + match.range.location
  let tokenLength = terminalFileUtf16Length(token)
  guard !token.contains("://"), tokenStart + tokenLength - 1 < upper.ends.count else { return [] }
  let tokenEnd = upper.ends[tokenStart + tokenLength - 1]
  guard tokenEnd.y == upperRow + 1 else { return [] }
  let segmentRight = cell?.right ?? min(window.lines[upperRow] != nil ? window.length : window.right, window.right)
  let complete = TerminalFileReference.recoverToken(token)
  let alreadyComplete = complete.map {
    $0.offset + terminalFileUtf16Length($0.text) >= terminalFileUtf16Length(terminalFileRemoveFirstMatch(TerminalFilePattern.trailingPunctuation, in: token))
  } ?? false
  let completeAtEnd = alreadyComplete && (complete.map { $0.offset + terminalFileUtf16Length($0.text) == tokenLength } ?? false)
  let completeHasPosition = complete.flatMap { c -> Bool? in
    guard let dot = c.text.lastIndex(of: ".") else { return false }
    return c.text[dot...].contains(":") || c.text[dot...].contains("#")
  } ?? false
  let canContinueExtension = completeAtEnd && !completeHasPosition && tokenEnd.x >= segmentRight - 2
  let canContinueLineSuffix = completeAtEnd && !completeHasPosition
  let truncatedRange: (start: Int, endText: String)? = (completeAtEnd && tokenEnd.x >= segmentRight - 3)
    ? complete.flatMap { parseTruncatedRangeTail($0.text) }
    : nil
  if alreadyComplete && !canContinueExtension && !canContinueLineSuffix && truncatedRange == nil { return [] }
  let filled = tokenEnd.x >= segmentRight - 3
  let cellTightFilled = tokenEnd.x >= segmentRight - 1
  var prevFilled = filled
  let afterFullwidth = TerminalFilePattern.fullwidthEnd.test(terminalFileSubstring(body, from: 0, to: match.range.location))
  let columns = cell.map { TerminalFileLinkWindow(row: window.row, lines: window.lines, wrapped: window.wrapped,
    length: window.length, left: $0.left, right: $0.right, split: window.split,
    minimumRow: window.minimumRow, maximumRow: window.maximumRow) } ?? window
  var joined = token
  var pieces: [TerminalFileWindowText] = []
  var pieceStarts: [Int] = []
  var nextRow = upperRow + 1
  let maxRows = cell != nil ? maxTableHardWrapRows : maxHardWrapRows
  var matchedExtension = false
  var count = 0
  while count < maxRows, nextRow <= window.maximumRow {
    let (lowerFirst, lowerLast) = softWrapGroup(window, nextRow)
    guard lowerFirst == nextRow else { return [] }
    // A table cell continues only where the next row draws the same column bar.
    if let cell, !TerminalFilePattern.verticalBar.test(window.lines[nextRow]?.first(where: { $0.col == cell.bar })?.text ?? "") {
      return []
    }
    let lower = readWindowText(columns, lowerFirst, cell == nil ? lowerLast : lowerFirst)
    let prefixLength = TerminalFilePattern.continuationPrefix.first(lower.text)?.range.length ?? 0
    let rest = terminalFileSubstring(lower.text, from: prefixLength)
    guard let lowerMatch = TerminalFilePattern.leadingJoinToken.first(rest) else { return [] }
    let lowerToken = terminalFileSubstring(rest, from: 0, to: lowerMatch.range.length)
    guard !["-", "*", "•"].contains(lowerToken), !lowerToken.contains("://") else { return [] }
    let lowerLength = terminalFileUtf16Length(lowerToken)
    let lowerPrefix = terminalFileSubstring(lower.text, from: 0, to: prefixLength)
    // Measure the whole non-whitespace word on the lower row (TUI word-wrappers break at
    // whitespace, not at Chinese punctuation or commas inside `ts、next.ts` or `ts：说明`).
    let lowerWordLength = TerminalFilePattern.leadingWord.first(rest)?.range.length ?? lowerLength
    let lowerWidth: Int = {
      guard prefixLength < lower.starts.count, prefixLength + lowerWordLength - 1 < lower.ends.count else {
        return lowerWordLength
      }
      let s = lower.starts[prefixLength]
      let e = lower.ends[prefixLength + lowerWordLength - 1]
      return e.y > s.y ? (segmentRight - columns.left) : (e.x - s.x + 1)
    }()
    // Right-margin slack applies only inside table cells or indented TUI blocks; column-0
    // shell output (`ls -1dFr`) wraps only on actual overflow.
    let margin = cell != nil ? 3 : (prefixLength > 0 ? min(6, prefixLength + 2) : 0)
    let wrappedAtEdge = tokenEnd.x + lowerWidth > segmentRight - margin
    let lowerRecovered = !alreadyComplete ? TerminalFileReference.recoverToken(lowerToken) : nil
    let slashLower = !alreadyComplete && joined.hasSuffix("/") ? lowerRecovered : nil
    if alreadyComplete {
      guard count == 0, let complete else { return [] }
      matchedExtension = canContinueExtension && isExtensionContinuation(complete.text, token, lowerToken, rest)
      let matchedLineSuffix = !matchedExtension && canContinueLineSuffix && wrappedAtEdge
        && TerminalFilePattern.lineSuffixStart.test(lowerToken)
      let matchedRangeDigits: Bool = {
        guard !matchedExtension, !matchedLineSuffix, let tr = truncatedRange,
          TerminalFilePattern.pureDigits.test(lowerToken),
          let nextEnd = Int(tr.endText + lowerToken) else { return false }
        return nextEnd >= tr.start
      }()
      guard matchedExtension || matchedLineSuffix || matchedRangeDigits else { return [] }
    } else {
      // Directory listings (`ls -1dF`, `ls -F`, incl. dirs with spaces) at col 0 or uniform TUI/quote block.
      let dirListingRow = prefixLength == 0
        ? (!prevFilled || !joined.dropLast().contains("/")) && !TerminalFilePattern.commitPrefix.test(token)
        : !filled && body.hasPrefix(lowerPrefix) && isIgnorableTuiContinuationPrefix(lowerPrefix) &&
          !token.dropLast().contains("/") &&
          TerminalFilePattern.dirLead.test(terminalFileSubstring(body, from: prefixLength, to: match.range.location)) &&
          ((!lowerToken.contains(":") && !lowerToken.contains("#") &&
            terminalFileSubstring(rest, from: lowerLength).trimmingCharacters(in: .whitespaces).isEmpty) ||
            TerminalFilePattern.grep.test(lowerToken))
      if let sl = slashLower, sl.offset == 0, cell == nil, dirListingRow { return [] }
      // Avoid gluing words of ordinary prose: require a path shape across the break.
      if count == 0, !isPathBreak(
        token, lowerToken, filled: filled, wrappedAtEdge: wrappedAtEdge,
        afterFullwidth: afterFullwidth, inTableCell: cell != nil,
        cellTightFilled: cellTightFilled,
        lowerIsComplete: lowerRecovered.map { $0.offset == 0 } ?? false
      ) { return [] }
    }
    pieceStarts.append(terminalFileUtf16Length(joined))
    pieces.append(TerminalFileWindowText(text: lowerToken,
      starts: Array(lower.starts[prefixLength..<(prefixLength + lowerLength)]),
      ends: Array(lower.ends[prefixLength..<(prefixLength + lowerLength)])))
    joined += lowerToken
    if let recovered = TerminalFileReference.recoverToken(joined),
      recovered.offset < tokenLength, recovered.offset + terminalFileUtf16Length(recovered.text) > tokenLength {
      let startIndex = tokenStart + recovered.offset
      let endIndex = recovered.offset + terminalFileUtf16Length(recovered.text) - 1
      var end: TerminalFileLinkPosition?
      for index in pieces.indices.reversed() where endIndex >= pieceStarts[index] {
        end = pieces[index].ends[endIndex - pieceStarts[index]]
        break
      }
      guard startIndex < upper.starts.count, let end else { return [] }
      let start = upper.starts[startIndex]
      let alt = (matchedExtension ? complete?.text : nil) ?? (slashLower?.offset == 0 ? slashLower?.text : nil)
      guard cell != nil else { return [TerminalFileLinkMatch(text: recovered.text, start: start, end: end, alternateText: alt)] }
      var segments: [TerminalFileLinkMatch] = []
      for span in rowSpans(upper, from: startIndex, to: tokenStart + tokenLength) {
        segments.append(TerminalFileLinkMatch(text: recovered.text, start: span.start, end: span.end, origin: start, alternateText: alt))
      }
      for index in pieces.indices {
        let pieceStart = pieceStarts[index]
        if pieceStart > endIndex { break }
        let piece = pieces[index]
        let limit = min(terminalFileUtf16Length(piece.text), endIndex - pieceStart + 1)
        for span in rowSpans(piece, from: 0, to: limit) {
          segments.append(TerminalFileLinkMatch(text: recovered.text, start: span.start, end: span.end, origin: start, alternateText: alt))
        }
      }
      return segments
    }
    // Continue only when the fragment fills the rest of its row or cell.
    guard terminalFileRemoveFirstMatch(TerminalFilePattern.rightBorder, in: terminalFileSubstring(rest, from: lowerLength)).isEmpty else { return [] }
    let endIdx = prefixLength + lowerLength - 1
    let lowerCellFilled = endIdx < lower.ends.count && lower.ends[endIdx].x >= segmentRight - 1
    if cell != nil, !lowerCellFilled, !TerminalFilePattern.tableContinuationEnd.test(lowerToken) { return [] }
    prevFilled = endIdx < lower.ends.count && lower.ends[endIdx].x >= segmentRight - 3
    nextRow = (cell == nil ? lowerLast : lowerFirst) + 1
    count += 1
  }
  return []
}

/// Join paths that a TUI broke with a hard newline after the row group ending at
/// `upperRow`: at the row end, and at the end of each table cell on that row.
private func hardWrappedLinks(_ window: TerminalFileLinkWindow, _ upperRow: Int) -> [TerminalFileLinkMatch] {
  guard upperRow >= window.minimumRow, upperRow < window.maximumRow else { return [] }
  let (upperFirst, _) = softWrapGroup(window, upperRow)
  let upper = readWindowText(window, upperFirst, upperRow)
  let text = upper.text as NSString
  let prefixLength = TerminalFilePattern.continuationPrefix.first(upper.text)?.range.length ?? 0
  // Vertical bars on the last row after its continuation prefix delimit table cells.
  var bars: [Int] = []
  var index = prefixLength
  while index < text.length {
    let unit = text.substring(with: NSRange(location: index, length: 1))
    if TerminalFilePattern.verticalBar.test(unit), upper.starts[index].y == upperRow + 1 { bars.append(index) }
    index += 1
  }
  var links: [TerminalFileLinkMatch] = []
  guard !bars.isEmpty else {
    let body = terminalFileRemoveFirstMatch(TerminalFilePattern.rightBorder, in: upper.text)
    links.append(contentsOf: joinSegment(window, upper, upperRow, 0, terminalFileUtf16Length(body), nil))
    return links
  }
  var left = window.left
  var bodyStart = 0
  for bar in bars {
    let right = upper.starts[bar].x - 1
    links.append(contentsOf: joinSegment(window, upper, upperRow, bodyStart, bar,
      TerminalFileCellRange(left: left, right: right, bar: right)))
    left = right + 1
    bodyStart = bar + 1
  }
  // The last cell, when the row has no closing bar.
  let tail = terminalFileSubstring(upper.text, from: bodyStart)
  if !tail.trimmingCharacters(in: .whitespaces).isEmpty {
    let trimmed = terminalFileRemoveFirstMatch(TerminalFilePattern.trailingWhitespace, in: upper.text)
    links.append(contentsOf: joinSegment(window, upper, upperRow, bodyStart, terminalFileUtf16Length(trimmed),
      TerminalFileCellRange(left: left, right: window.right, bar: left - 1)))
  }
  return links
}

private func linkContext(_ window: TerminalFileLinkWindow, _ link: TerminalFileLinkMatch) -> TerminalFileLinkContext? {
  // Explicit OSC 8/file URLs and single/backtick-quoted paths are complete; double-quoted keep git diff headers.
  guard !(link.text.first.map { "'`".contains($0) } ?? false), !TerminalFilePattern.fileURI.test(link.text) else { return nil }
  let anchor = link.origin ?? link.start, row = anchor.y - 1
  func tail(_ text: String) -> String { let n = terminalFileUtf16Length(text); return n > 4096 ? terminalFileSubstring(text, from: n - 4096) : text }
  let first = max(window.minimumRow, softWrapGroup(window, row).0)
  let pw = readWindowText(window, first, row)
  let cut = pw.starts.firstIndex { $0.y > anchor.y || ($0.y == anchor.y && $0.x >= anchor.x) } ?? terminalFileUtf16Length(pw.text)
  let linePrefix = tail(terminalFileSubstring(pw.text, from: 0, to: cut))
  if link.text.hasPrefix("\""), !isQuotedGitDiffHeaderPrefix(linePrefix) { return nil }
  var precedingLines: [String] = [], y = first - 1
  while y >= window.minimumRow && precedingLines.count < terminalFileLinkContextLines {
    let groupStart = max(window.minimumRow, softWrapGroup(window, y).0)
    let raw = groupStart < y ? readWindowText(window, groupStart, y).text : rowText(window, y, window.left, window.right)
    precedingLines.append(tail(terminalFileRemoveFirstMatch(TerminalFilePattern.trailingWhitespace, in: raw)))
    y = groupStart - 1
  }
  return TerminalFileLinkContext(linePrefix: linePrefix, precedingLines: precedingLines.reversed())
}

/// Links that intersect `window.row`: references in its soft-wrapped row group plus
/// paths a TUI split with a hard newline at the group's top or bottom edge.
func collectTerminalFileLinks(_ window: TerminalFileLinkWindow) -> [TerminalFileLinkMatch] {
  let (first, last) = softWrapGroup(window, window.row)
  let text = readWindowText(window, first, last)
  let target = window.row + 1
  func covers(_ s: TerminalFileLinkPosition, _ e: TerminalFileLinkPosition) -> Bool { s.y <= target && e.y >= target }
  func overlaps(_ aS: TerminalFileLinkPosition, _ aE: TerminalFileLinkPosition, _ bS: TerminalFileLinkPosition, _ bE: TerminalFileLinkPosition) -> Bool {
    !aE.before(bS) && !bE.before(aS)
  }
  var links: [TerminalFileLinkMatch] = []
  let hasTableBar = TerminalFilePattern.verticalBar.test(text.text)
  let minUpper = max(window.minimumRow, first - (hasTableBar ? maxTableHardWrapRows : maxHardWrapRows))
  if minUpper <= last {
    for upperRow in minUpper...last {
      for join in hardWrappedLinks(window, upperRow) where covers(join.start, join.end)
        && !links.contains(where: { overlaps($0.start, $0.end, join.start, join.end) }) { links.append(join) }
    }
  }
  for match in TerminalFileReference.find(in: text.text) {
    guard match.start < text.starts.count, match.end - 1 < text.ends.count else { continue }
    let start = text.starts[match.start], end = text.ends[match.end - 1]
    guard covers(start, end), !links.contains(where: { overlaps($0.start, $0.end, start, end) }) else { continue }
    links.append(TerminalFileLinkMatch(text: match.text, start: start, end: end, alternateText: match.alternateText))
  }
  return links.sorted { $0.start.before($1.start) }.map { link in
    var copy = link; copy.context = linkContext(window, link); return copy
  }
}

/// The parsed reference whose link contains the zero-based cell (`col`, `window.row`).
func extractTerminalFileReference(_ window: TerminalFileLinkWindow, col: Int) -> TerminalFileReference? {
  let hit = TerminalFileLinkPosition(x: col + 1, y: window.row + 1)
  guard let link = collectTerminalFileLinks(window).first(where: { !hit.before($0.start) && !$0.end.before(hit) }),
    var reference = TerminalFileReference.parse(link.text) else { return nil }
  reference.context = link.context
  if let alt = link.alternateText { reference.alternatePath = TerminalFileReference.parse(alt)?.path }
  return reference
}
