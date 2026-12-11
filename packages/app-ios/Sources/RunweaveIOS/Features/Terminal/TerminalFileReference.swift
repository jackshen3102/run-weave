import Foundation

// Pure terminal file reference extraction, without SwiftTerm/UIKit dependencies.
// Mirrors packages/shared/src/terminal/file-link.ts (parse, token recovery, TUI
// continuation prefixes and the row window). Offsets are UTF-16 code units, as in TS.
// Verified by packages/app-ios/scripts/verify-file-link-corpus.swift.

private func terminalFileRegex(_ pattern: String, _ options: NSRegularExpression.Options = []) -> NSRegularExpression {
  // Patterns are constants; a failure is a programming error caught by the verifier.
  try! NSRegularExpression(pattern: pattern, options: options)
}

extension NSRegularExpression {
  func first(_ text: String) -> NSTextCheckingResult? {
    firstMatch(in: text, range: NSRange(location: 0, length: (text as NSString).length))
  }
  func all(_ text: String) -> [NSTextCheckingResult] {
    matches(in: text, range: NSRange(location: 0, length: (text as NSString).length))
  }
  func test(_ text: String) -> Bool { first(text) != nil }
}

enum TerminalFilePattern {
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
  static let explicitRelativeStart = terminalFileRegex(#"^\.\.?[\\/]"#)
  static let asciiPathFragment = terminalFileRegex(#"^[A-Za-z0-9][A-Za-z0-9._-]*$"#)
  static let tableLowerStart = terminalFileRegex(#"^[a-z0-9._/-]"#)
  static let tableContinuationEnd = terminalFileRegex(#"[\\/._-]$"#)
  static let lineSuffixStart = terminalFileRegex(
    #"^(?::[0-9]+(?::[0-9]+|[-–][0-9]+|/[0-9]+)?|#L[0-9]+(?:C[0-9]+)?(?:-L?[0-9]+(?:C[0-9]+)?)?)(?=$|[:.!?;]|[^A-Za-z0-9/\\._-])"#)
  static let truncatedRangeTail = terminalFileRegex(#"(?::([0-9]+)[-–]([0-9]+)|#L([0-9]+)(?:C[0-9]+)?-L?([0-9]+))$"#)
  static let pureDigits = terminalFileRegex(#"^[0-9]{1,5}$"#)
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

func terminalFileUtf16Length(_ text: String) -> Int { (text as NSString).length }
func terminalFileSubstring(_ text: String, from: Int, to: Int? = nil) -> String {
  let value = text as NSString
  let end = to ?? value.length
  return value.substring(with: NSRange(location: from, length: max(0, end - from)))
}
func terminalFileRemoveFirstMatch(_ regex: NSRegularExpression, in text: String) -> String {
  guard let match = regex.first(text) else { return text }
  return terminalFileSubstring(text, from: 0, to: match.range.location) + terminalFileSubstring(text, from: NSMaxRange(match.range))
}
private func utf16Length(_ text: String) -> Int { terminalFileUtf16Length(text) }
private func substring(_ text: String, from: Int, to: Int? = nil) -> String { terminalFileSubstring(text, from: from, to: to) }
private func removeFirstMatch(_ regex: NSRegularExpression, in text: String) -> String { terminalFileRemoveFirstMatch(regex, in: text) }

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

  /// Parse a local `file://` URI into its decoded path and optional position, even when the
  /// format is outside the conservative terminal preview allowlist. Rejects non-local hosts,
  /// control characters, globs, and empty paths.
  static func parseLocalFileURL(_ value: String) -> (path: String, line: Int?, column: Int?, isDirectory: Bool)? {
    let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty,
      !trimmed.unicodeScalars.contains(where: { $0.value < 32 }),
      TerminalFilePattern.fileURI.test(trimmed),
      let url = URLComponents(string: trimmed),
      url.host == nil || url.host == "" || url.host == "localhost" else { return nil }
    let path = url.path
    guard !path.isEmpty, !path.contains("*"), !path.contains("?") else { return nil }
    let isDirectory = path.hasSuffix("/") || path.hasSuffix("\\")
    var line: Int?
    var column: Int?
    if !isDirectory, let fragment = url.fragment, let position = TerminalFilePattern.fragment.first(fragment) {
      let rowStr = substring(fragment, from: position.range(at: 1).location, to: NSMaxRange(position.range(at: 1)))
      let colStr = position.range(at: 2).location == NSNotFound
        ? "1"
        : substring(fragment, from: position.range(at: 2).location, to: NSMaxRange(position.range(at: 2)))
      if let row = Int(rowStr), row > 0, let col = Int(colStr), col > 0 {
        line = row
        column = col
      }
    }
    return (path: path, line: line, column: column, isDirectory: isDirectory)
  }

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
