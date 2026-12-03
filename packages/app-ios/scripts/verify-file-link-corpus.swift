import Foundation

// Replays the terminal file link corpus through the real iOS extraction sources:
//
//   swiftc -O -parse-as-library \
//     packages/app-ios/Sources/RunweaveIOS/Contracts/TerminalFileLinkSupport.swift \
//     packages/app-ios/Sources/RunweaveIOS/Features/Terminal/TerminalFileReference.swift \
//     packages/app-ios/scripts/verify-file-link-corpus.swift \
//     -o /tmp/runweave-verify-file-link-swift \
//     && /tmp/runweave-verify-file-link-swift --phase all scripts/verify/terminal/fixtures/file-link-tui/corpus.json
//
// `--holdout <holdout-corpus.json>` reports Swift extraction recall on an
// independently labeled holdout set. No business code is copied here.

private struct Corpus: Decodable {
  let projectRoot: String?
  let samples: [Sample]
}

private struct Sample: Decodable {
  struct Tap: Decodable { let row: Int; let col: Int }
  struct Context: Decodable { let linePrefix: String; let precedingLines: [String] }
  struct Expect: Decodable {
    let text: String?
    let path: String?
    let line: Int?
    let column: Int?
    let context: Context?
    let noContext: Bool?
  }
  let id: String
  let phase: Int
  let category: String
  let session: String?
  let pane: String?
  let screenLines: [String]?
  let wrappedRows: [Int]?
  let cols: Int?
  let tap: Tap?
  let cwd: String?
  let cwdRel: String?
  let projectRoot: String?
  let expect: Expect?
  let labelKind: String?
  let expectedPaths: [String]?
}

/// Verifier-only display width, identical to verify-file-link-tui.mts.
private func cellWidth(_ value: UInt32) -> Int {
  switch value {
  case 0x1100...0x115F, 0xAC00...0xD7A3, 0xF900...0xFAFF, 0xFE30...0xFE4F,
    0xFF00...0xFF60, 0xFFE0...0xFFE6, 0x1F300...0x1FAFF, 0x20000...0x3FFFD:
    return 2
  case 0x2E80...0xA4CF where value != 0x303F:
    return 2
  default:
    return 1
  }
}

private func substitute(_ text: String) -> String {
  text.replacingOccurrences(of: "{{project}}", with: "/tmp/runweave-file-link-corpus/project")
    .replacingOccurrences(of: "{{home}}", with: "/tmp/runweave-file-link-corpus/home")
}

/// Rows as terminal cells; returns the window and the display column of each code point.
private func window(_ rows: [String], wrapped: [Int], cols: Int?, tapRow: Int) -> (TerminalFileLinkWindow, [[Int]]) {
  let widths = rows.map { $0.unicodeScalars.reduce(0) { $0 + cellWidth($1.value) } }
  let length = cols ?? max(1, widths.max() ?? 1)
  var lines: [Int: [TerminalFileCell]] = [:]
  var columns: [[Int]] = []
  for (y, row) in rows.enumerated() {
    var cells: [TerminalFileCell] = []
    var rowColumns: [Int] = []
    var x = 0
    for scalar in row.unicodeScalars {
      let width = cellWidth(scalar.value)
      rowColumns.append(x)
      cells.append(TerminalFileCell(text: scalar == " " ? "" : String(scalar), col: x, width: width))
      x += width
    }
    while x < length {
      cells.append(TerminalFileCell(text: "", col: x, width: 1))
      x += 1
    }
    lines[y] = cells
    columns.append(rowColumns)
  }
  return (TerminalFileLinkWindow(row: tapRow, lines: lines, wrapped: Set(wrapped), length: length,
    left: 0, right: length, split: false, minimumRow: 0, maximumRow: rows.count - 1), columns)
}

private func extract(_ sample: Sample) -> (link: TerminalFileLinkMatch?, reference: TerminalFileReference?)? {
  guard let rows = sample.screenLines?.map(substitute), let tap = sample.tap else { return nil }
  let (window, columns) = window(rows, wrapped: sample.wrappedRows ?? [], cols: sample.cols, tapRow: tap.row)
  let col = tap.row < columns.count && tap.col < columns[tap.row].count ? columns[tap.row][tap.col] : tap.col
  let hit = TerminalFileLinkPosition(x: col + 1, y: tap.row + 1)
  let link = collectTerminalFileLinks(window).first { !hit.before($0.start) && !$0.end.before(hit) }
  return (link, extractTerminalFileReference(window, col: col))
}

private func describe(_ value: Any?) -> String { value.map { "\($0)" } ?? "nil" }

@main
struct VerifyFileLinkCorpus {
  static func main() {
    var arguments = Array(CommandLine.arguments.dropFirst())
    var phase = "all"
    var holdout = false
    if let index = arguments.firstIndex(of: "--phase"), index + 1 < arguments.count {
      phase = arguments[index + 1]
      arguments.removeSubrange(index...(index + 1))
    }
    if let index = arguments.firstIndex(of: "--holdout") {
      holdout = true
      arguments.remove(at: index)
    }
    guard let file = arguments.first,
      let data = FileManager.default.contents(atPath: file),
      let corpus = try? JSONDecoder().decode(Corpus.self, from: data) else {
      FileHandle.standardError.write("usage: verify [--phase 1|2|all] [--holdout] <corpus.json>\n".data(using: .utf8)!)
      exit(2)
    }
    if holdout { exit(runHoldout(corpus)) }
    var failures: [String] = []
    var total = 0
    for sample in corpus.samples where phase == "all" || String(sample.phase) == phase {
      guard let expect = sample.expect, let result = extract(sample) else { continue }
      total += 1
      var problems: [String] = []
      let expectedText = expect.text.map(substitute)
      if expectedText == nil {
        if let link = result.link { problems.append("expected no link, got \(link.text)") }
      } else if let link = result.link {
        if link.text != expectedText { problems.append("text \(link.text) != \(describe(expectedText))") }
        if let reference = result.reference {
          if reference.path != expect.path.map(substitute) { problems.append("path \(reference.path) != \(describe(expect.path))") }
          if reference.line != expect.line { problems.append("line \(describe(reference.line)) != \(describe(expect.line))") }
          if reference.column != expect.column { problems.append("column \(describe(reference.column)) != \(describe(expect.column))") }
          if let context = expect.context {
            let expected = TerminalFileLinkContext(linePrefix: context.linePrefix, precedingLines: context.precedingLines)
            if reference.context != expected { problems.append("context \(describe(reference.context)) != \(expected)") }
          }
          if expect.noContext == true, reference.context != nil { problems.append("expected no context") }
        } else {
          problems.append("link text does not parse")
        }
      } else {
        problems.append("expected link \(describe(expectedText)), got none")
      }
      if sample.phase == 1, let rows = sample.screenLines, rows.count == 1, let tap = sample.tap {
        // Phase 1 single-row samples must also hold for the plain token scan.
        let line = substitute(rows[0])
        let offset = (String(line.unicodeScalars.prefix(tap.col)) as NSString).length
        let match = TerminalFileReference.find(in: line).first { $0.start <= offset && $0.end > offset }
        if match?.text != expectedText { problems.append("token scan \(describe(match?.text)) != \(describe(expectedText))") }
      }
      print("\(problems.isEmpty ? "✓" : "✗") [phase \(sample.phase)] \(sample.id)")
      if !problems.isEmpty { failures.append("✗ \(sample.id): " + problems.joined(separator: "; ")) }
    }
    print("\n\(total - failures.count)/\(total) samples passed (Swift, phase \(phase)).")
    if !failures.isEmpty {
      FileHandle.standardError.write((failures.joined(separator: "\n") + "\n").data(using: .utf8)!)
      exit(1)
    }
  }

  /// Direct and wrapped candidate spellings produced from an extracted reference for holdout scoring.
  private static func pathHypotheses(_ extractedPath: String, context: TerminalFileLinkContext?) -> [String] {
    var forms: [String] = [extractedPath]
    func add(_ value: String) { if !forms.contains(value) { forms.append(value) } }
    if extractedPath.contains("\\_") { add(extractedPath.replacingOccurrences(of: "\\_", with: "_")) }
    let commitRegex = try! NSRegularExpression(pattern: "^[0-9a-f]{7,40}:(?=[^:\\d])", options: [.caseInsensitive])
    let wrapCommitRegex = try! NSRegularExpression(pattern: "^[0-9a-f]{7,40}:(?=[^:])", options: [.caseInsensitive])
    let diffRegex = try! NSRegularExpression(pattern: "^[ab]/[^/]")
    let invalidDiffPrefixRegex = try! NSRegularExpression(pattern: "[|│┃<>`*?]|&&|\\|\\||://")
    let diffGitLeadRegex = try! NSRegularExpression(pattern: "(?:^|[\\s│┃▎▏▌▐>|/\\\\:*)\\]+-])diff\\s+--git\\s+")
    let diffOldNewLeadRegex = try! NSRegularExpression(pattern: "(?:^|[\\s│┃▎▏▌▐>|/\\\\:*)\\]])([+-]?)(---|\\+\\+\\+)\\s+")
    let diffPairArgsRegex = try! NSRegularExpression(pattern: "^(?:\"([^\"]+)\"|(\\S+))\\s+(?:\"([^\"]+)\"|(\\S+))$")
    let diffSecondArgsRegex = try! NSRegularExpression(pattern: "^((?:\"[^\"]+\"|\\S+))\\s+$")
    let diffRenameFromRegex = try! NSRegularExpression(pattern: "^(?:rename|copy)\\s+from\\s+(.+)$")
    let diffRenameToRegex = try! NSRegularExpression(pattern: "^(?:rename|copy)\\s+to\\s+(.+)$")
    func unquoteDiffPath(_ raw: String) -> String {
      let trimmed = raw.trimmingCharacters(in: .whitespaces)
      if trimmed.count >= 2, trimmed.hasPrefix("\""), trimmed.hasSuffix("\"") {
        return unescapeGitQuotedPath(String(trimmed.dropFirst().dropLast()))
      }
      return trimmed
    }
    func endsWithBoundary(_ s: String) -> Bool {
      guard let last = s.last else { return false }
      return last == " " || ")]},;'".contains(last)
    }
    func tailAfterLast(_ text: String, _ regex: NSRegularExpression) -> (NSTextCheckingResult, String)? {
      let ns = text as NSString
      let matches = regex.matches(in: text, range: NSRange(location: 0, length: ns.length))
      guard let last = matches.last else { return nil }
      return (last, ns.substring(from: NSMaxRange(last.range)))
    }
    func extractDiffGitArgs(_ text: String) -> String? {
      tailAfterLast(text, diffGitLeadRegex)?.1
    }
    func hasInvalidDiffRest(_ rest: String) -> Bool {
      let ns = rest as NSString
      return invalidDiffPrefixRegex.firstMatch(in: rest, range: NSRange(location: 0, length: ns.length)) != nil
    }
    let diffGutterRegex = try! NSRegularExpression(pattern: "^\\s*(?:[│┃▎▏▌▐>|/\\\\_*]\\s*)*")
    let diffMetaRegex = try! NSRegularExpression(pattern: "^(?:deleted|new|old|index|similarity|dissimilarity|rename|copy|Binary|---|\\+\\+\\+|@@)\\b")
    let diffRightBorderRegex = try! NSRegularExpression(pattern: "\\s*[│┃]\\s*$")
    func cleanDiffLine(_ s: String) -> String {
      let ns = s as NSString
      return diffRightBorderRegex.stringByReplacingMatches(in: s, range: NSRange(location: 0, length: ns.length), withTemplate: "")
        .replacingOccurrences(of: "\\s+$", with: "", options: .regularExpression)
    }
    func stripDiffGutter(_ s: String) -> String {
      let ns = s as NSString
      return diffGutterRegex.stringByReplacingMatches(in: s, range: NSRange(location: 0, length: ns.length), withTemplate: "")
    }
    let diffBareLeadRegex = try! NSRegularExpression(pattern: "(?:^|[\\s│┃▎▏▌▐>|/\\\\:*)\\]+-])diff\\s+--git$")
    let diffSplitSecondRegex = try! NSRegularExpression(pattern: "^(\\S+)\\s+(\\S+/)$")
    func parseDiffHeader(_ prefix: String, _ precedingLines: [String] = []) -> (kind: String, firstArg: String?, pathPrefix: String?)? {
      if !prefix.isEmpty {
        if let diffArgs = extractDiffGitArgs(prefix), !hasInvalidDiffRest(diffArgs) {
          if diffArgs.isEmpty { return ("diff-first", nil, nil) }
          let dNS = diffArgs as NSString
          if let m = diffSecondArgsRegex.firstMatch(in: diffArgs, range: NSRange(location: 0, length: dNS.length)) {
            return ("diff-second", dNS.substring(with: m.range(at: 1)), nil)
          }
          return endsWithBoundary(diffArgs) ? ("diff-first", nil, diffArgs) : nil
        }
        if let (m, rest) = tailAfterLast(prefix, diffOldNewLeadRegex), !hasInvalidDiffRest(rest) {
          if rest.isEmpty || endsWithBoundary(rest) {
            let marker = (prefix as NSString).substring(with: m.range(at: 2))
            return (marker == "---" ? "old" : "new", nil, rest.isEmpty ? nil : rest)
          }
        }
      }
      if !precedingLines.isEmpty {
        let prefixBody = stripDiffGutter(prefix)
        let recent = Array(precedingLines.suffix(terminalFileLinkContextLines))
        let lastClean = cleanDiffLine(recent.last!)
        let lNS = lastClean as NSString
        if prefixBody.isEmpty {
          if diffBareLeadRegex.firstMatch(in: lastClean, range: NSRange(location: 0, length: lNS.length)) != nil {
            return ("diff-first", nil, nil)
          }
          if let (m, rest) = tailAfterLast(lastClean, diffOldNewLeadRegex),
            !rest.isEmpty, !hasInvalidDiffRest(rest), !isSupportedTerminalFileLinkPath(rest) {
            let marker = lNS.substring(with: m.range(at: 2))
            return (marker == "---" ? "old" : "new", nil, rest.hasSuffix("/") ? rest : rest + " ")
          }
          if let lastDiffArgs = extractDiffGitArgs(lastClean) {
            let aNS = lastDiffArgs as NSString
            if let m = diffSplitSecondRegex.firstMatch(in: lastDiffArgs, range: NSRange(location: 0, length: aNS.length)) {
              let a1 = aNS.substring(with: m.range(at: 1)), p2 = aNS.substring(with: m.range(at: 2))
              if !hasInvalidDiffRest(a1) && !hasInvalidDiffRest(p2) { return ("diff-second", a1, p2) }
            }
          }
        }
        let sNS = prefixBody as NSString
        let firstTail = prefixBody.isEmpty ? "" : (diffSecondArgsRegex.firstMatch(in: prefixBody, range: NSRange(location: 0, length: sNS.length)).map { sNS.substring(with: $0.range(at: 1)) } ?? "")
        var walkStart = recent
        var seedTail = firstTail
        var secondPathPrefix: String? = nil
        if prefixBody.isEmpty {
          let lastBody = stripDiffGutter(lastClean), lbNS = lastBody as NSString
          if let m = diffSplitSecondRegex.firstMatch(in: lastBody, range: NSRange(location: 0, length: lbNS.length)) {
            walkStart = Array(recent.dropLast())
            seedTail = lbNS.substring(with: m.range(at: 1))
            secondPathPrefix = lbNS.substring(with: m.range(at: 2))
          }
        }
        if (prefixBody.isEmpty || !firstTail.isEmpty) && !hasInvalidDiffRest(seedTail) && !(secondPathPrefix.map(hasInvalidDiffRest) ?? false) {
          var middle: [String] = []
          for raw in walkStart.reversed() {
            let cleaned = cleanDiffLine(raw)
            if let prevArgs = extractDiffGitArgs(cleaned) {
              if !prevArgs.isEmpty && prevArgs.rangeOfCharacter(from: .whitespaces) == nil {
                let firstArg = prevArgs + middle.reversed().joined() + seedTail
                if !hasInvalidDiffRest(firstArg) { return ("diff-second", firstArg, secondPathPrefix) }
              }
              break
            }
            let clNS = cleaned as NSString
            if diffBareLeadRegex.firstMatch(in: cleaned, range: NSRange(location: 0, length: clNS.length)) != nil {
              let firstArg = middle.reversed().joined() + seedTail
              if !firstArg.isEmpty && !hasInvalidDiffRest(firstArg) { return ("diff-second", firstArg, secondPathPrefix) }
              break
            }
            let chunk = stripDiffGutter(cleaned), cNS = chunk as NSString
            if chunk.isEmpty || chunk.rangeOfCharacter(from: .whitespaces) != nil
              || diffMetaRegex.firstMatch(in: chunk, range: NSRange(location: 0, length: cNS.length)) != nil { break }
            middle.append(chunk)
          }
        }
      }
      return nil
    }
    var isDiffHeader = false
    if let context, let header = parseDiffHeader(context.linePrefix, context.precedingLines) {
      isDiffHeader = true
      let joinPrefix = header.pathPrefix != nil && !(extractedPath.hasPrefix("/") && header.pathPrefix!.hasSuffix(" "))
      let full = (joinPrefix ? header.pathPrefix! : "") + extractedPath
      if header.kind == "old" || header.kind == "new" {
        let renameRegex = header.kind == "old" ? diffRenameFromRegex : diffRenameToRegex
        for raw in context.precedingLines.suffix(terminalFileLinkContextLines).reversed() {
          let cleaned = cleanDiffLine(raw)
          if extractDiffGitArgs(cleaned) != nil { break }
          let body = stripDiffGutter(cleaned), bNS = body as NSString
          if let m = renameRegex.firstMatch(in: body, range: NSRange(location: 0, length: bNS.length)) {
            let value = unquoteDiffPath(bNS.substring(with: m.range(at: 1)))
            if !value.isEmpty { add(value) }
            break
          }
        }
      }
      var pair: (String, String)? = nil
      if header.kind == "diff-second", let firstArg = header.firstArg {
        pair = (unquoteDiffPath(firstArg), full)
      } else if header.kind != "diff-first" {
        let lines = Array(context.precedingLines.suffix(terminalFileLinkContextLines))
        for i in stride(from: lines.count - 1, through: 0, by: -1) {
          let cleaned = cleanDiffLine(lines[i])
          guard let diffArgs = extractDiffGitArgs(cleaned) else { continue }
          var joined = diffArgs
          if i + 1 < lines.count {
            for j in (i + 1)..<lines.count {
              let nextClean = cleanDiffLine(lines[j])
              if extractDiffGitArgs(nextClean) != nil { break }
              let chunk = stripDiffGutter(nextClean), cNS = chunk as NSString
              if chunk.isEmpty || diffMetaRegex.firstMatch(in: chunk, range: NSRange(location: 0, length: cNS.length)) != nil { break }
              joined += chunk
            }
          }
          let dNS = joined as NSString
          if let m = diffPairArgsRegex.firstMatch(in: joined, range: NSRange(location: 0, length: dNS.length)) {
            let left = m.range(at: 1).location != NSNotFound ? unescapeGitQuotedPath(dNS.substring(with: m.range(at: 1))) : dNS.substring(with: m.range(at: 2))
            let right = m.range(at: 3).location != NSNotFound ? unescapeGitQuotedPath(dNS.substring(with: m.range(at: 3))) : dNS.substring(with: m.range(at: 4))
            if (header.kind == "old" && left == full) || (header.kind == "new" && right == full) { pair = (left, right) }
            break
          }
          if dNS.length % 2 == 1 {
            let mid = (dNS.length - 1) / 2
            if dNS.substring(with: NSRange(location: mid, length: 1)) == " " {
              let left = unquoteDiffPath(dNS.substring(to: mid)), right = unquoteDiffPath(dNS.substring(from: mid + 1))
              if left == right && left == full { pair = (left, right) }
            }
          }
          break
        }
      }
      if let pair, pair.0 != pair.1 {
        var a = pair.0.split(separator: "/").map(String.init)
        var b = pair.1.split(separator: "/").map(String.init)
        var shared: [String] = []
        while !a.isEmpty && !b.isEmpty && a.last == b.last { shared.append(a.removeLast()); b.removeLast() }
        let common = !shared.isEmpty && (!a.isEmpty || !b.isEmpty) ? shared.reversed().joined(separator: "/") : nil
        if let common {
          if !full.hasPrefix("/") {
            let parts = full.split(separator: "/").map(String.init)
            if parts.count > 1 {
              for i in 1..<parts.count {
                let suffix = parts[i...].joined(separator: "/")
                if suffix == common { break }
                add(suffix)
              }
            }
          }
          add(common)
        }
      } else if pair == nil {
        if !full.hasPrefix("/") {
          let parts = full.split(separator: "/").map(String.init)
          if parts.count > 1 { for i in 1..<parts.count { add(parts[i...].joined(separator: "/")) } }
        }
        add(full)
      }
    }
    for value in forms {
      let ns = value as NSString
      let full = NSRange(location: 0, length: ns.length)
      if !isDiffHeader, diffRegex.firstMatch(in: value, range: full) != nil { add(ns.substring(from: 2)) }
      if let m = commitRegex.firstMatch(in: value, range: full) { add(ns.substring(from: NSMaxRange(m.range))) }
    }
    guard let context else { return forms }
    let trailingSpaceRegex = try! NSRegularExpression(
      pattern: "(?:^|[\\s（(「『])((?:~/|/)[^\\s<>\"'`]*(?: [^\\s<>\"'`]+)*(?: |(?<=[)\\]},;'])))$")
    func endsWithPrefixBoundary(_ text: String) -> Bool {
      guard let last = text.last else { return false }
      return last == " " || ")]},;'".contains(last)
    }
    func trailingSpace(_ text: String) -> String? {
      guard endsWithPrefixBoundary(text) else { return nil }
      let ns = text as NSString
      guard let m = trailingSpaceRegex.firstMatch(in: text, range: NSRange(location: 0, length: ns.length)),
        m.range(at: 1).location != NSNotFound else { return nil }
      let value = ns.substring(with: m.range(at: 1))
      return value.contains("://") ? nil : value
    }
    let anchorRegex = try! NSRegularExpression(pattern: "^(?:~[\\\\/]|[0-9a-f]{7,40}:(?=[^:\\d]))", options: [.caseInsensitive])
    let toolLeadRegex = try! NSRegularExpression(
      pattern: "^\\s*(?:●\\s+|•\\s+(?:Ran|Read|Edited|Explored|Write|Wrote|Updated|Created|Deleted|Checked|Searched)\\s+)")
    func isAnchored(_ tailPath: String, _ prefix: String) -> Bool {
      let tNS = tailPath as NSString
      if anchorRegex.firstMatch(in: tailPath, range: NSRange(location: 0, length: tNS.length)) != nil { return true }
      if parseDiffHeader(prefix, context.precedingLines) != nil { return true }
      return tailPath.hasPrefix("/") && !(prefix.last.map { ")]},;'".contains($0) } ?? false)
    }
    let relLeadRegex = try! NSRegularExpression(pattern: "^\\s*(?:[│┃▎▏▌▐>]\\s*)*(?:(?:[•●└├]|[├└]──)\\s+)?")
    let relTailRegex = try! NSRegularExpression(
      pattern: "([^<>\"`\\r\\n|│┃，。；：！？、（）【】《》「」『』:•●└├*?]+)$")
    let relDiffTailRegex = try! NSRegularExpression(pattern: "^\\s*(?:\\+\\+\\+|---)\\s+$")
    let relWordRegex = try! NSRegularExpression(pattern: "[^\\s]+")
    let relParentRegex = try! NSRegularExpression(pattern: "(?:^|[\\\\/])\\.\\.(?:[\\\\/]|$)")
    func relativeSpaces(_ text: String, _ tailPath: String) -> [String] {
      guard endsWithPrefixBoundary(text), !isAnchored(tailPath, text) else { return [] }
      let tNS = text as NSString
      if toolLeadRegex.firstMatch(in: text, range: NSRange(location: 0, length: tNS.length)) != nil { return [] }
      let stripped = relLeadRegex.stringByReplacingMatches(in: text, range: NSRange(location: 0, length: tNS.length), withTemplate: "")
      let sNS = stripped as NSString
      guard let m = relTailRegex.firstMatch(in: stripped, range: NSRange(location: 0, length: sNS.length)),
        m.range(at: 1).location != NSNotFound else { return [] }
      let tail = sNS.substring(with: m.range(at: 1))
      let tailNS = tail as NSString
      guard !tail.trimmingCharacters(in: .whitespaces).isEmpty, !tail.contains("://"),
        relDiffTailRegex.firstMatch(in: tail, range: NSRange(location: 0, length: tailNS.length)) == nil else { return [] }
      let lastWord = tail.trimmingCharacters(in: .whitespaces).split(whereSeparator: { $0.isWhitespace }).last.map(String.init) ?? ""
      if text.hasSuffix(" ") && lastWord.hasSuffix("/") { return [] }
      let starts = relWordRegex.matches(in: tail, range: NSRange(location: 0, length: tailNS.length)).map(\.range.location)
      return starts.suffix(8).compactMap { idx in
        let cand = tailNS.substring(from: idx) + tailPath
        let cNS = cand as NSString
        guard !cand.hasPrefix("/"), !cand.hasPrefix("~"),
          relParentRegex.firstMatch(in: cand, range: NSRange(location: 0, length: cNS.length)) == nil else { return nil }
        return cand
      }
    }
    if !isIgnorableTuiContinuationPrefix(context.linePrefix) {
      if isAnchored(extractedPath, context.linePrefix) { return forms }
      if let spacePath = trailingSpace(context.linePrefix) { add(spacePath + extractedPath) }
      else { for cand in relativeSpaces(context.linePrefix, extractedPath) { add(cand) } }
      return forms
    }
    let rightBarRegex = try! NSRegularExpression(pattern: "\\s*[│┃]\\s*$")
    let fragmentRegex = try! NSRegularExpression(
      pattern: "([^\\s<>\"'`()\\[\\]{},;|&$#!?，。；：！？、（）【】《》「」『』]+)\\s*$")
    let driveRegex = try! NSRegularExpression(pattern: "^/?[a-z]:[\\\\/][^:]*$", options: [.caseInsensitive])
    var joined = extractedPath
    for rawLine in context.precedingLines.suffix(terminalFileLinkContextLines).reversed() {
      let rawNS = rawLine as NSString
      let line = rightBarRegex.stringByReplacingMatches(
        in: rawLine, range: NSRange(location: 0, length: rawNS.length), withTemplate: "")
      let lineNS = line as NSString
      guard let m = fragmentRegex.firstMatch(in: line, range: NSRange(location: 0, length: lineNS.length)),
        m.range(at: 1).location != NSNotFound else { break }
      var prefix = lineNS.substring(with: m.range(at: 1))
      var starts = false
      let pNS = prefix as NSString
      let pRange = NSRange(location: 0, length: pNS.length)
      if let cm = wrapCommitRegex.firstMatch(in: prefix, range: pRange) {
        prefix = pNS.substring(from: NSMaxRange(cm.range))
        starts = true
      } else if prefix.lowercased().hasPrefix("file://") {
        guard let url = URL(string: prefix),
          (url.host ?? "").isEmpty || url.host?.lowercased() == "localhost" else { break }
        prefix = url.path
        starts = true
      }
      let pCheck = prefix as NSString
      if prefix.isEmpty || (prefix.contains(":") && driveRegex.firstMatch(
        in: prefix, range: NSRange(location: 0, length: pCheck.length)) == nil) { break }
      joined = prefix + joined
      if joined.count > 4096 { break }
      add(joined)
      let before = lineNS.substring(to: m.range.location)
      if starts || !isIgnorableTuiContinuationPrefix(before) {
        if !starts, let spacePath = trailingSpace(before) { add(spacePath + joined) }
        break
      }
    }
    return forms
  }

  /// Whether the extracted reference actually refers to one of the labeled `expectedPaths`.
  private static func extractedMatchesExpected(
    _ reference: TerminalFileReference,
    expectedPaths: [String],
    projectRoot: String?,
    cwd: String?,
    home: String
  ) -> Bool {
    guard !expectedPaths.isEmpty else { return false }
    func standardize(_ path: String) -> String {
      let expanded = path.hasPrefix("~/") ? (home as NSString).appendingPathComponent(String(path.dropFirst(2))) : path
      let normalized = expanded.replacingOccurrences(of: "\\", with: "/")
      return URL(fileURLWithPath: normalized).standardizedFileURL.resolvingSymlinksInPath().path
    }
    func resolveAbs(_ value: String, base: String?) -> String {
      let slash = value.replacingOccurrences(of: "\\", with: "/")
      if slash.hasPrefix("~/") || slash.hasPrefix("/") { return standardize(slash) }
      if let base { return standardize((base as NSString).appendingPathComponent(slash)) }
      return slash
    }
    let realRoot = projectRoot.map(standardize)
    let realCwd = cwd.map(standardize) ?? realRoot
    let rootPrefix = realRoot.map { $0.hasSuffix("/") ? $0 : "\($0)/" }
    let expectedNorms: [(abs: String, rel: String?)] = expectedPaths.map { raw in
      let abs = resolveAbs(raw, base: realRoot)
      let rel: String?
      if let rootPrefix, abs.hasPrefix(rootPrefix) {
        rel = String(abs.dropFirst(rootPrefix.count))
      } else if !raw.hasPrefix("~/") && !raw.hasPrefix("/") {
        var clean = raw.replacingOccurrences(of: "\\", with: "/")
        while clean.hasPrefix("./") { clean = String(clean.dropFirst(2)) }
        rel = clean
      } else {
        rel = nil
      }
      return (abs, rel)
    }
    var candidates = pathHypotheses(reference.path, context: reference.context)
    if let alt = reference.alternatePath, alt != reference.path {
      candidates.append(contentsOf: pathHypotheses(alt, context: reference.context))
    }
    for rawForm in candidates {
      let form = rawForm.replacingOccurrences(of: "\\", with: "/")
      if form.hasPrefix("~/") || form.hasPrefix("/") {
        let formAbs = standardize(form)
        if expectedNorms.contains(where: { $0.abs == formAbs }) { return true }
        continue
      }
      if form.hasPrefix("./") || form.hasPrefix("../") {
        let formAbs = resolveAbs(form, base: realCwd)
        if expectedNorms.contains(where: { $0.abs == formAbs }) { return true }
        continue
      }
      var clean = form
      while clean.hasPrefix("./") { clean = String(clean.dropFirst(2)) }
      if clean.isEmpty { continue }
      let cwdAbs = realCwd.map { resolveAbs(clean, base: $0) }
      let rootAbs = realRoot.map { resolveAbs(clean, base: $0) }
      if expectedNorms.contains(where: { exp in
        exp.rel == clean ||
          (exp.rel?.hasSuffix("/\(clean)") ?? false) ||
          exp.abs.hasSuffix("/\(clean)") ||
          (cwdAbs != nil && exp.abs == cwdAbs) ||
          (rootAbs != nil && exp.abs == rootAbs)
      }) {
        return true
      }
    }
    return false
  }

  /// Swift extraction recall, excluding files that no longer exist on disk.
  fileprivate static func runHoldout(_ corpus: Corpus) -> Int32 {
    var pass = 0
    var total = 0
    var sessions = Set<String>()
    var misses: [String] = []
    let home = NSHomeDirectory()
    let idPrefixRegex = try! NSRegularExpression(pattern: "^([a-zA-Z]*\\d+)-\\d+-\\d+-\\d+$")
    for sample in corpus.samples where sample.labelKind != "deleted_on_disk" {
      guard let result = extract(sample) else { continue }
      total += 1
      let idNS = sample.id as NSString
      let idKey = idPrefixRegex.firstMatch(in: sample.id, range: NSRange(location: 0, length: idNS.length))
        .map { idNS.substring(with: $0.range(at: 1)) }
      let sessionKey = [sample.session, sample.pane, idKey]
        .compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }
        .first(where: { !$0.isEmpty }) ?? "unknown"
      sessions.insert(sessionKey)
      let projectRoot = sample.projectRoot ?? corpus.projectRoot
      let cwd: String? = sample.cwd ?? projectRoot.map { root in
        guard let rel = sample.cwdRel, !rel.isEmpty else { return root }
        return (root as NSString).appendingPathComponent(rel)
      }
      let expectedList = sample.expectedPaths ?? []
      if result.link != nil, let reference = result.reference,
        (!expectedList.isEmpty
          ? extractedMatchesExpected(
              reference,
              expectedPaths: expectedList,
              projectRoot: projectRoot,
              cwd: cwd,
              home: home
            )
          : sample.labelKind == "external_bare_filename") {
        pass += 1
      } else {
        misses.append(sample.id)
      }
    }
    let recall = total == 0 ? 0 : Double(pass) / Double(total)
    let gate = recall >= 0.95 && total >= 150 && sessions.count >= 5
    print("{\"swift_extraction\": {\"pass\": \(pass), \"total\": \(total), \"recall\": \(recall), \"sessions\": \(sessions.count)}, \"gate\": \(gate)}")
    for id in misses { print("  miss \(id)") }
    return gate ? 0 : 1
  }
}
