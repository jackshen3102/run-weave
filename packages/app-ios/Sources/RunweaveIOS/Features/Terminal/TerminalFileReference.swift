import Foundation

// Pure terminal file reference extraction, without SwiftTerm/UIKit dependencies.
// Mirrors packages/shared/src/terminal/file-link.ts (parse, token recovery, TUI
// continuation prefixes and the row window). Offsets are UTF-16 code units, as in TS.
// Verified by packages/app-ios/scripts/verify-file-link-corpus.swift.

private func terminalFileRegex(_ pattern: String, _ options: NSRegularExpression.Options = []) -> NSRegularExpression {
  // Patterns are constants; a failure is a programming error caught by the verifier.
  try! NSRegularExpression(pattern: pattern, options: options)
}

private extension NSRegularExpression {
  func first(_ text: String) -> NSTextCheckingResult? {
    firstMatch(in: text, range: NSRange(location: 0, length: (text as NSString).length))
  }
  func all(_ text: String) -> [NSTextCheckingResult] {
    matches(in: text, range: NSRange(location: 0, length: (text as NSString).length))
  }
  func test(_ text: String) -> Bool { first(text) != nil }
}

private enum TerminalFilePattern {
  static let lineSuffix = #"(?::[0-9]+(?::[0-9]+|[-–][0-9]+|/[0-9]+)?|#L[0-9]+(?:C[0-9]+)?(?:-L?[0-9]+(?:C[0-9]+)?)?)"#
  static let token = terminalFileRegex(
    #""[^"\r\n]+""# + lineSuffix + #"?|'[^'\r\n]+'"# + lineSuffix + #"?|`[^`\r\n]+`"# + lineSuffix
      + #"?|[^\s<>"'`()\[\]{},;|，。；：！？、]+"#)
  static let fullwidth = terminalFileRegex(#"[，。；：！？、（）【】《》「」『』]"#)
  /// Sentence punctuation, or the dash of a line range broken before its end (`:401-`).
  static let trailingPunctuation = terminalFileRegex(#"(?:[.!?:]+|(?<=[0-9])[-–])$"#)
  static let grep = terminalFileRegex(#"^(.+?:[0-9]+(?::[0-9]+(?=:))?):"#)
  static let verticalBar = terminalFileRegex(#"[│┃]"#)
  static let openingFullwidth = terminalFileRegex(#"[（【《「『]"#)
  static let fullwidthEnd = terminalFileRegex(#"[，。；：！？、（）【】《》「」『』]$"#)
  static let bareExtension = terminalFileRegex(#"^[A-Za-z0-9]{1,12}(?![A-Za-z0-9_\-/.])"#)
  static let completeExtension = terminalFileRegex(#"\.[A-Za-z0-9]{2,10}$"#)
  static let brokenWord = terminalFileRegex(#"[^-_][-_]$"#)
  static let alnumStart = terminalFileRegex(#"^[A-Za-z0-9]"#)
  static let alnumDotStart = terminalFileRegex(#"^[A-Za-z0-9.]"#)
  static let otherURI = terminalFileRegex(#"^[a-z][a-z0-9+.-]*://"#, .caseInsensitive)
  static let fileURI = terminalFileRegex(#"^file://"#, .caseInsensitive)
  static let scheme = terminalFileRegex(#"^[a-z][a-z0-9+.-]*:"#, .caseInsensitive)
  static let windowsDrive = terminalFileRegex(#"^[A-Za-z]:[\\/]"#)
  static let lineTail = terminalFileRegex(#":[0-9]+(?::[0-9]+|[-–][0-9]+|/[0-9]+)?$"#)
  static let fragment = terminalFileRegex(#"^L([0-9]+)(?:C([0-9]+))?(?:-L?[0-9]+(?:C[0-9]+)?)?$"#)
  static let hashPosition = terminalFileRegex(#"#L([0-9]+)(?:C([0-9]+))?(?:-L?[0-9]+(?:C[0-9]+)?)?$"#)
  static let colonPosition = terminalFileRegex(#":([0-9]+)(?::([0-9]+)|[-–][0-9]+|/[0-9]+)?$"#)
  static let anchor = terminalFileRegex(#"#[^#\\/\s]+$"#)
  static let markdown = terminalFileRegex(#"\.mdx?$"#, .caseInsensitive)
  static let slash = terminalFileRegex(#"[\\/]"#)
  static let continuationPrefix = terminalFileRegex(#"^\s*(?:[│┃▎▏▌▐>]\s*)*"#)
  static let ignorablePrefix = terminalFileRegex(#"^\s*(?:[│┃▎▏▌▐>]\s*)*$"#)
  static let joinToken = terminalFileRegex(#"[^\s<>"'`()\[\]{},;|│┃，。；：！？、]+$"#)
  static let leadingJoinToken = terminalFileRegex(#"^[^\s<>"'`()\[\]{},;|│┃，。；：！？、]+"#)
  static let leadingWord = terminalFileRegex(#"^[^\s│┃]+"#)
  static let extensionTail = terminalFileRegex(#"^([A-Za-z]{1,3})(?=$|[:#]|[^A-Za-z0-9/\\._-])"#)
  static let asciiProseFollow = terminalFileRegex(#"^\s+[A-Za-z]"#)
  static let rightBorder = terminalFileRegex(#"\s*[│┃]?\s*$"#)
  static let trailingWhitespace = terminalFileRegex(#"\s+$"#)
  static let commitPrefix = terminalFileRegex(#"^[0-9a-f]{7,40}:"#, .caseInsensitive)
  static let dirLead = terminalFileRegex(#"^[A-Za-z0-9._/~ -]*$"#)
  static let grepSpecialPath = terminalFileRegex(
    #"^(\s*(?:[│┃▎▏▌▐>]\s*)*(?:[-*•●└├]\s+)?)([^\s<>"'`|│┃，。；：！？、（）【】《》「」『』:•●└├*?-][^<>"`\r\n|│┃，。；：！？、（）【】《》「」『』:•●└├*?]*:[0-9]+(?::[0-9]+(?=:))?):"#)
  static let tokenSplitChar = terminalFileRegex(#"[\s()\[\]{},;']"#)
  static let cliFlag = terminalFileRegex(#"^-[A-Za-z-]"#)
}

private func utf16Length(_ text: String) -> Int { (text as NSString).length }
private func substring(_ text: String, from: Int, to: Int? = nil) -> String {
  let value = text as NSString
  let end = to ?? value.length
  return value.substring(with: NSRange(location: from, length: max(0, end - from)))
}
private func removeFirstMatch(_ regex: NSRegularExpression, in text: String) -> String {
  guard let match = regex.first(text) else { return text }
  return substring(text, from: 0, to: match.range.location) + substring(text, from: NSMaxRange(match.range))
}

/// A row prefix that only renders TUI continuation (indentation, vertical box or
/// quote bars). List bullets (`-`, `*`, `•`) are content and never ignorable.
func isIgnorableTuiContinuationPrefix(_ prefix: String) -> Bool {
  TerminalFilePattern.ignorablePrefix.test(prefix)
}

struct TerminalFileReference: Equatable {
  let path: String
  var line: Int?
  var column: Int?
  var context: TerminalFileLinkContext?
  /// Unjoined upper-row path when a complete extension was extended across a hard wrap (`.ts` + `x`).
  var alternatePath: String? = nil

  /// Parse a reference to a common previewable format, including explicit file:// links.
  static func parse(_ value: String) -> Self? {
    var path = value.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !path.isEmpty, !path.unicodeScalars.contains(where: { $0.value < 32 }) else { return nil }
    if TerminalFilePattern.fileURI.test(path) {
      // Resolve only on the connected backend; never follow a different file host.
      guard let url = URLComponents(string: path),
        url.host == nil || url.host == "" || url.host == "localhost" else { return nil }
      path = url.path
      // Keep the start of a #Lstart-Lend range.
      if let fragment = url.fragment, let position = TerminalFilePattern.fragment.first(fragment) {
        let column = position.range(at: 2).location == NSNotFound ? "1" : substring(fragment, from: position.range(at: 2).location, to: NSMaxRange(position.range(at: 2)))
        path += ":" + substring(fragment, from: position.range(at: 1).location, to: NSMaxRange(position.range(at: 1))) + ":" + column
      }
    } else if TerminalFilePattern.scheme.test(path), !TerminalFilePattern.windowsDrive.test(path) {
      // A trailing line number/range is not a URI scheme (e.g. Home.swift:130/157).
      guard TerminalFilePattern.lineTail.test(path) else { return nil }
    }
    path = unwrapTerminalFileOuterQuotes(path)
    var line: Int?
    var column: Int?
    if let position = TerminalFilePattern.hashPosition.first(path) ?? TerminalFilePattern.colonPosition.first(path) {
      let rowRange = position.range(at: 1)
      let columnRange = position.range(at: 2)
      guard let row = Int(substring(path, from: rowRange.location, to: NSMaxRange(rowRange))), row > 0,
        let col = columnRange.location == NSNotFound ? 1 : Int(substring(path, from: columnRange.location, to: NSMaxRange(columnRange))),
        col > 0 else { return nil }
      line = row
      column = col
      path = substring(path, from: 0, to: position.range.location)
    } else if let anchor = TerminalFilePattern.anchor.first(path),
      TerminalFilePattern.markdown.test(substring(path, from: 0, to: anchor.range.location)) {
      // A Markdown heading anchor opens the document without a line.
      path = substring(path, from: 0, to: anchor.range.location)
    }
    path = stripTerminalFileEdgeQuotes(path)
    guard !path.isEmpty, !path.contains("*"), !path.contains("?"),
      !path.hasPrefix("~") || path.hasPrefix("~/"),
      isSupportedTerminalFileLinkPath(path) else { return nil }
    return Self(path: path, line: line, column: column)
  }

  private static func stripEmphasis(_ text: String) -> (offset: Int, text: String)? {
    var offset = 0, value = text, open = "", close = ""
    if value.hasPrefix("**") || value.hasPrefix("__") {
      open = String(value.prefix(2)); value = String(value.dropFirst(2)); offset = 2
    }
    value = removeFirstMatch(TerminalFilePattern.trailingPunctuation, in: value)
    if value.hasSuffix("**") || value.hasSuffix("__") {
      close = String(value.suffix(2)); value = String(value.dropLast(2))
    }
    value = removeFirstMatch(TerminalFilePattern.trailingPunctuation, in: value)
    // Unpaired `**/AGENTS.md` is a glob; paired `**/abs/path.md**` is an emphasized path.
    guard value != text, !value.isEmpty, !value.hasPrefix("/") || (!open.isEmpty && open == close) else { return nil }
    return (offset, value)
  }

  /// Drop prose glued before the path start, never Chinese inside path segments.
  private static func stripLeadingProse(_ token: (offset: Int, text: String)) -> (offset: Int, text: String) {
    guard let cut = leadingCut(token.text), parse(cut.text) != nil else { return token }
    return (token.offset + cut.offset, cut.text)
  }

  /// Text after the last Chinese punctuation before the first path separator.
  private static func leadingCut(_ text: String) -> (offset: Int, text: String)? {
    let slash = TerminalFilePattern.slash.first(text)?.range.location
    let lead = slash.map { substring(text, from: 0, to: $0) } ?? text
    guard let boundary = TerminalFilePattern.fullwidth.all(lead).last else { return nil }
    let cut = NSMaxRange(boundary.range)
    return cut < utf16Length(text) ? (cut, substring(text, from: cut)) : nil
  }

  /// Recover the previewable part of one raw token: trailing sentence punctuation,
  /// Chinese prose before or after the path, and Markdown emphasis. Quoted paths and
  /// URIs are kept literal. The offset is in UTF-16 code units.
  static func recoverToken(_ token: String) -> (offset: Int, text: String)? {
    let raw = removeFirstMatch(TerminalFilePattern.trailingPunctuation, in: token)
    if TerminalFilePattern.otherURI.test(raw), !TerminalFilePattern.fileURI.test(raw) { return nil }
    let literal = (raw.first.map { "\"'`".contains($0) } ?? false) || TerminalFilePattern.otherURI.test(raw)
    var attempts = [raw]
    // grep/rg output: `path:12:content` or `path:12:5:content`.
    if !literal, let grep = TerminalFilePattern.grep.first(raw) {
      attempts.append(substring(raw, from: 0, to: NSMaxRange(grep.range(at: 1))))
    }
    if !literal {
      // Try the longest prefix first so punctuation within a filename is preserved.
      for boundary in TerminalFilePattern.fullwidth.all(raw).reversed() {
        attempts.append(removeFirstMatch(TerminalFilePattern.trailingPunctuation,
          in: substring(raw, from: 0, to: boundary.range.location)))
      }
    }
    for attempt in attempts {
      if literal {
        if parse(attempt) != nil { return (0, attempt) }
        continue
      }
      for case let base? in [(offset: 0, text: attempt), leadingCut(attempt)] {
        let emphasis = stripEmphasis(base.text).map { (offset: base.offset + $0.offset, text: $0.text) }
        for case let variant? in [base, emphasis] where !variant.text.isEmpty && parse(variant.text) != nil {
          return stripLeadingProse(variant)
        }
      }
    }
    return nil
  }

  /// Match the Web fallback: keep valid filenames, quoted paths and URIs intact.
  static func previewableToken(_ value: String) -> String? { recoverToken(value)?.text }

  private static func hasBalancedBrackets(_ text: String) -> Bool {
    var stack: [Character] = []
    for ch in text {
      if ch == "(" { stack.append(")") } else if ch == "[" { stack.append("]") } else if ch == "{" { stack.append("}") }
      else if ch == ")" || ch == "]" || ch == "}" { if stack.popLast() != ch { return false } }
    }
    return stack.isEmpty
  }

  /// Quotes preserve spaces; unquoted paths end at whitespace or common log delimiters.
  static func find(in text: String) -> [(start: Int, end: Int, text: String, alternateText: String?)] {
    var results: [(start: Int, end: Int, text: String, alternateText: String?)] = []
    var scanOffset = 0
    if let gm = TerminalFilePattern.grepSpecialPath.first(text), gm.range(at: 2).location != NSNotFound {
      let cand = substring(text, from: gm.range(at: 2).location, to: NSMaxRange(gm.range(at: 2)))
      let words = cand.split(whereSeparator: { $0.isWhitespace }).map(String.init)
      let chunks = cand.split(whereSeparator: { $0.isWhitespace || "()[]{},;'".contains($0) }).map(String.init)
      if TerminalFilePattern.tokenSplitChar.test(cand), hasBalancedBrackets(cand),
        !words.dropLast().contains(where: { TerminalFilePattern.cliFlag.test($0) || $0.hasPrefix("'") || $0.contains("://") }),
        !chunks.dropLast().contains(where: { recoverToken($0) != nil }), parse(cand) != nil {
        let s = gm.range(at: 2).location, e = NSMaxRange(gm.range(at: 2))
        let tail = chunks.last
        results.append((s, e, cand, tail.flatMap { $0 != cand && parse($0) != nil ? $0 : nil }))
        scanOffset = e + 1
      }
    }
    let rest = scanOffset > 0 ? substring(text, from: scanOffset) : text
    for match in TerminalFilePattern.token.all(rest) {
      let token = substring(rest, from: match.range.location, to: NSMaxRange(match.range))
      let base = scanOffset + match.range.location
      let found = recoverTokens(token)
      if found.isEmpty, let quote = token.first, "\"'`".contains(quote) {
        let close = (token as NSString).range(of: String(quote), options: .backwards).location
        let inner = close != NSNotFound && close > 0 ? substring(token, from: 1, to: close) : substring(token, from: 1)
        for item in find(in: inner) { results.append((base + 1 + item.start, base + 1 + item.end, item.text, item.alternateText)) }
        continue
      }
      for recovered in found {
        let start = base + recovered.offset
        results.append((start, start + utf16Length(recovered.text), recovered.text, nil))
      }
    }
    return results
  }

  /// Every reference in one token, e.g. both files of `a.ts:1-2（b.ts）`.
  private static func recoverTokens(_ token: String) -> [(offset: Int, text: String)] {
    guard let recovered = recoverToken(token) else { return [] }
    return recovered.offset > 0
      ? recoverTokens(substring(token, from: 0, to: recovered.offset)) + [recovered]
      : [recovered]
  }
}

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

private let maxSoftWrapRows = 32, maxHardWrapRows = 4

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
      for _ in 0..<utf16Length(chars) {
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
private func isPathBreak(_ token: String, _ lowerToken: String, filled: Bool, wrappedAtEdge: Bool, afterFullwidth: Bool) -> Bool {
  // A TUI only hard-wraps a path when the next fragment would overflow the row or cell;
  // short standalone items (e.g. `ls -1dFr` listing `docs/` then `README.md`) must not glue.
  if !wrappedAtEdge { return false }
  if lowerToken.hasPrefix(".") { return true }
  // A name that already ends in an extension (`report.j2`, `uv.lock`) is complete, even
  // when terminal links do not preview that format; never glue the next list row to it.
  let basename = token.replacingOccurrences(of: "\\", with: "/").components(separatedBy: "/").last ?? ""
  if TerminalFilePattern.completeExtension.test(basename) { return false }
  if TerminalFilePattern.slash.test(token) { return true }
  // `AGENTS.` + `md`: only a bare extension may follow a trailing dot.
  if token.hasSuffix(".") { return TerminalFilePattern.bareExtension.test(lowerToken) }
  // `simulator-` + `lease.json`: a word broken at its hyphen or underscore.
  if TerminalFilePattern.brokenWord.test(token) { return TerminalFilePattern.alnumStart.test(lowerToken) }
  // `（continuati` + `on.ts:74`: a reference opened by Chinese punctuation, broken at
  // the full width of its row.
  return filled && (afterFullwidth || TerminalFilePattern.openingFullwidth.test(token))
    && TerminalFilePattern.alnumDotStart.test(lowerToken)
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
  let tail = substring(lowerToken, from: match.range(at: 1).location, to: NSMaxRange(match.range(at: 1)))
  if (tail.lowercased() == "on" || tail == "i" || tail == "I"),
    TerminalFilePattern.asciiProseFollow.test(substring(rest, from: utf16Length(lowerToken))) { return false }
  let baseExt = extensionOf(completeText)
  let tokenLength = utf16Length(token)
  guard !baseExt.isEmpty, let recovered = TerminalFileReference.recoverToken(token + lowerToken),
    recovered.offset < tokenLength, recovered.offset + utf16Length(recovered.text) > tokenLength,
    let parsed = TerminalFileReference.parse(recovered.text) else { return false }
  let nextExt = extensionOf(parsed.path)
  return nextExt.count > baseExt.count && nextExt.hasPrefix(baseExt)
}

/// Join one segment end (row end, or table cell ending at a bar) with following rows.
private func joinSegment(_ window: TerminalFileLinkWindow, _ upper: TerminalFileWindowText, _ upperRow: Int,
  _ bodyStart: Int, _ bodyLength: Int, _ cell: TerminalFileCellRange?) -> [TerminalFileLinkMatch] {
  let body = removeFirstMatch(TerminalFilePattern.trailingWhitespace, in: substring(upper.text, from: bodyStart, to: bodyLength))
  guard let match = TerminalFilePattern.joinToken.first(body) else { return [] }
  let token = substring(body, from: match.range.location, to: NSMaxRange(match.range))
  let tokenStart = bodyStart + match.range.location
  let tokenLength = utf16Length(token)
  guard !token.contains("://"), tokenStart + tokenLength - 1 < upper.ends.count else { return [] }
  let tokenEnd = upper.ends[tokenStart + tokenLength - 1]
  guard tokenEnd.y == upperRow + 1 else { return [] }
  let segmentRight = cell?.right ?? min(window.lines[upperRow] != nil ? window.length : window.right, window.right)
  let complete = TerminalFileReference.recoverToken(token)
  let alreadyComplete = complete.map {
    $0.offset + utf16Length($0.text) >= utf16Length(removeFirstMatch(TerminalFilePattern.trailingPunctuation, in: token))
  } ?? false
  let canContinueExtension = alreadyComplete && (complete.flatMap { c -> Bool? in
    guard c.offset + utf16Length(c.text) == tokenLength, tokenEnd.x >= segmentRight - 2,
      let dot = c.text.lastIndex(of: ".") else { return false }
    return !c.text[dot...].contains(":") && !c.text[dot...].contains("#")
  } ?? false)
  if alreadyComplete && !canContinueExtension { return [] }
  let filled = tokenEnd.x >= segmentRight - 3
  var prevFilled = filled
  let afterFullwidth = TerminalFilePattern.fullwidthEnd.test(substring(body, from: 0, to: match.range.location))
  let columns = cell.map { TerminalFileLinkWindow(row: window.row, lines: window.lines, wrapped: window.wrapped,
    length: window.length, left: $0.left, right: $0.right, split: window.split,
    minimumRow: window.minimumRow, maximumRow: window.maximumRow) } ?? window
  var joined = token
  var pieces: [TerminalFileWindowText] = []
  var pieceStarts: [Int] = []
  var nextRow = upperRow + 1
  var count = 0
  while count < maxHardWrapRows, nextRow <= window.maximumRow {
    let (lowerFirst, lowerLast) = softWrapGroup(window, nextRow)
    guard lowerFirst == nextRow else { return [] }
    // A table cell continues only where the next row draws the same column bar.
    if let cell, !TerminalFilePattern.verticalBar.test(window.lines[nextRow]?.first(where: { $0.col == cell.bar })?.text ?? "") {
      return []
    }
    let lower = readWindowText(columns, lowerFirst, cell == nil ? lowerLast : lowerFirst)
    let prefixLength = TerminalFilePattern.continuationPrefix.first(lower.text)?.range.length ?? 0
    let rest = substring(lower.text, from: prefixLength)
    guard let lowerMatch = TerminalFilePattern.leadingJoinToken.first(rest) else { return [] }
    let lowerToken = substring(rest, from: 0, to: lowerMatch.range.length)
    guard !["-", "*", "•"].contains(lowerToken), !lowerToken.contains("://") else { return [] }
    let lowerLength = utf16Length(lowerToken)
    let lowerPrefix = substring(lower.text, from: 0, to: prefixLength)
    let slashLower = !canContinueExtension && joined.hasSuffix("/") ? TerminalFileReference.recoverToken(lowerToken) : nil
    if canContinueExtension {
      guard count == 0, let complete, isExtensionContinuation(complete.text, token, lowerToken, rest) else { return [] }
    } else {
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
      // Directory listings (`ls -1dF`, `ls -F`, incl. dirs with spaces) at col 0 or uniform TUI/quote block.
      let dirListingRow = prefixLength == 0
        ? (!prevFilled || !joined.dropLast().contains("/")) && !TerminalFilePattern.commitPrefix.test(token)
        : !filled && body.hasPrefix(lowerPrefix) && isIgnorableTuiContinuationPrefix(lowerPrefix) &&
          !token.dropLast().contains("/") &&
          TerminalFilePattern.dirLead.test(substring(body, from: prefixLength, to: match.range.location)) &&
          ((!lowerToken.contains(":") && !lowerToken.contains("#") &&
            substring(rest, from: lowerLength).trimmingCharacters(in: .whitespaces).isEmpty) ||
            TerminalFilePattern.grep.test(lowerToken))
      if let sl = slashLower, sl.offset == 0, cell == nil, dirListingRow { return [] }
      // Avoid gluing words of ordinary prose: require a path shape across the break.
      if count == 0, !isPathBreak(token, lowerToken, filled: filled, wrappedAtEdge: wrappedAtEdge, afterFullwidth: afterFullwidth) { return [] }
    }
    pieceStarts.append(utf16Length(joined))
    pieces.append(TerminalFileWindowText(text: lowerToken,
      starts: Array(lower.starts[prefixLength..<(prefixLength + lowerLength)]),
      ends: Array(lower.ends[prefixLength..<(prefixLength + lowerLength)])))
    joined += lowerToken
    if let recovered = TerminalFileReference.recoverToken(joined),
      recovered.offset < tokenLength, recovered.offset + utf16Length(recovered.text) > tokenLength {
      let startIndex = tokenStart + recovered.offset
      let endIndex = recovered.offset + utf16Length(recovered.text) - 1
      var end: TerminalFileLinkPosition?
      for index in pieces.indices.reversed() where endIndex >= pieceStarts[index] {
        end = pieces[index].ends[endIndex - pieceStarts[index]]
        break
      }
      guard startIndex < upper.starts.count, let end else { return [] }
      let start = upper.starts[startIndex]
      let alt = (canContinueExtension ? complete?.text : nil) ?? (slashLower?.offset == 0 ? slashLower?.text : nil)
      guard cell != nil else { return [TerminalFileLinkMatch(text: recovered.text, start: start, end: end, alternateText: alt)] }
      var segments: [TerminalFileLinkMatch] = []
      for span in rowSpans(upper, from: startIndex, to: tokenStart + tokenLength) {
        segments.append(TerminalFileLinkMatch(text: recovered.text, start: span.start, end: span.end, origin: start, alternateText: alt))
      }
      for index in pieces.indices {
        let pieceStart = pieceStarts[index]
        if pieceStart > endIndex { break }
        let piece = pieces[index]
        let limit = min(utf16Length(piece.text), endIndex - pieceStart + 1)
        for span in rowSpans(piece, from: 0, to: limit) {
          segments.append(TerminalFileLinkMatch(text: recovered.text, start: span.start, end: span.end, origin: start, alternateText: alt))
        }
      }
      return segments
    }
    // Continue only when the fragment fills the rest of its row or cell.
    guard removeFirstMatch(TerminalFilePattern.rightBorder, in: substring(rest, from: lowerLength)).isEmpty else { return [] }
    let endIdx = prefixLength + lowerLength - 1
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
    let body = removeFirstMatch(TerminalFilePattern.rightBorder, in: upper.text)
    links.append(contentsOf: joinSegment(window, upper, upperRow, 0, utf16Length(body), nil))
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
  let tail = substring(upper.text, from: bodyStart)
  if !tail.trimmingCharacters(in: .whitespaces).isEmpty {
    let trimmed = removeFirstMatch(TerminalFilePattern.trailingWhitespace, in: upper.text)
    links.append(contentsOf: joinSegment(window, upper, upperRow, bodyStart, utf16Length(trimmed),
      TerminalFileCellRange(left: left, right: window.right, bar: left - 1)))
  }
  return links
}

private func linkContext(_ window: TerminalFileLinkWindow, _ link: TerminalFileLinkMatch) -> TerminalFileLinkContext? {
  // Explicit OSC 8/file URLs and single/backtick-quoted paths are complete; double-quoted keep git diff headers.
  guard !(link.text.first.map { "'`".contains($0) } ?? false), !TerminalFilePattern.fileURI.test(link.text) else { return nil }
  let anchor = link.origin ?? link.start, row = anchor.y - 1
  func tail(_ text: String) -> String { let n = utf16Length(text); return n > 4096 ? substring(text, from: n - 4096) : text }
  let first = max(window.minimumRow, softWrapGroup(window, row).0)
  let pw = readWindowText(window, first, row)
  let cut = pw.starts.firstIndex { $0.y > anchor.y || ($0.y == anchor.y && $0.x >= anchor.x) } ?? utf16Length(pw.text)
  let linePrefix = tail(substring(pw.text, from: 0, to: cut))
  if link.text.hasPrefix("\""), !isQuotedGitDiffHeaderPrefix(linePrefix) { return nil }
  var precedingLines: [String] = [], y = first - 1
  while y >= window.minimumRow && precedingLines.count < terminalFileLinkContextLines {
    let groupStart = max(window.minimumRow, softWrapGroup(window, y).0)
    let raw = groupStart < y ? readWindowText(window, groupStart, y).text : rowText(window, y, window.left, window.right)
    precedingLines.append(tail(removeFirstMatch(TerminalFilePattern.trailingWhitespace, in: raw)))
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
  let minUpper = max(window.minimumRow, first - maxHardWrapRows)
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
