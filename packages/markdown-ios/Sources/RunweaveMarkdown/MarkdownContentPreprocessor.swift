import Foundation

enum MarkdownContentPreprocessor {
  static func prepare(_ content: String, preserveYAMLFrontMatter: Bool) -> String {
    var result = content
    if preserveYAMLFrontMatter {
      result = keepYAMLFrontMatterAsCode(result)
    }
    return isolateBareURLsAdjacentToCJKPunctuation(result)
  }

  /// Keep YAML front matter visible as indented source rather than interpreting it as headings.
  static func keepYAMLFrontMatterAsCode(_ content: String) -> String {
    let lines = content.components(separatedBy: "\n")
    guard lines.first?.trimmingCharacters(in: .whitespaces) == "---",
          let end = lines.indices.dropFirst().first(where: {
            lines[$0].trimmingCharacters(in: .whitespaces) == "---"
          }) else {
      return content
    }
    let frontmatter = lines[...end].map { "    " + $0 }.joined(separator: "\n")
    return frontmatter + "\n\n" + lines.dropFirst(end + 1).joined(separator: "\n")
  }

  /// cmark-gfm's autolink only stops at ASCII whitespace and `<`, so a bare URL immediately
  /// followed by CJK/fullwidth punctuation (e.g. `https://example.com/a，请看` or
  /// `https://example.com/wiki/上海市。`) gets polluted with the trailing punctuation.
  /// Wrapping those bare URLs in `<...>` outside fenced/indented code blocks, inline code spans,
  /// HTML tags, and explicit Markdown links preserves valid non-ASCII URL paths (IRIs) and
  /// clean URLs without altering rendered text or code blocks.
  static func isolateBareURLsAdjacentToCJKPunctuation(_ text: String) -> String {
    guard containsHTTPPrefixCaseInsensitive(text) else { return text }

    let lines = text.split(separator: "\n", omittingEmptySubsequences: false)
    var output: [String] = []
    output.reserveCapacity(lines.count)
    var activeFenceChar: Character?
    var activeFenceLength = 0
    var inParagraph = false
    var inIndentedCodeBlock = false
    var listContentIndent = 0
    var previousBlockquoteDepth = 0

    for rawLine in lines {
      let line = String(rawLine)
      if let fence = parseFencePrefix(line) {
        if let current = activeFenceChar {
          if fence.char == current && fence.length >= activeFenceLength && fence.trailingIsEmpty {
            activeFenceChar = nil
            activeFenceLength = 0
          }
        } else {
          activeFenceChar = fence.char
          activeFenceLength = fence.length
        }
        inParagraph = false
        inIndentedCodeBlock = false
        output.append(line)
        continue
      }
      if activeFenceChar != nil {
        output.append(line)
        continue
      }

      let (blockquoteDepth, effectiveLine) = stripBlockquotePrefixes(line)
      if blockquoteDepth != previousBlockquoteDepth {
        inParagraph = false
        inIndentedCodeBlock = false
        listContentIndent = 0
        previousBlockquoteDepth = blockquoteDepth
      }

      if effectiveLine.trimmingCharacters(in: .whitespaces).isEmpty {
        inParagraph = false
        output.append(line)
        continue
      }

      let indent = leadingColumnCount(effectiveLine)
      if inIndentedCodeBlock {
        if indent >= listContentIndent + 4 {
          output.append(line)
          continue
        }
        inIndentedCodeBlock = false
      }

      if !inParagraph && indent >= listContentIndent + 4 {
        inIndentedCodeBlock = true
        output.append(line)
        continue
      }

      if let markerContentIndent = parseListMarkerContentIndent(effectiveLine, leadingColumns: indent) {
        listContentIndent = markerContentIndent
        inParagraph = true
      } else {
        if indent < listContentIndent {
          listContentIndent = 0
        }
        if isThematicBreakOrLinkRefDef(effectiveLine, leadingColumns: indent) {
          inParagraph = false
          output.append(line)
          continue
        }
        if isATXHeading(effectiveLine, leadingColumns: indent) {
          inParagraph = false
          output.append(processLine(line))
          continue
        }
        inParagraph = true
      }

      output.append(processLine(line))
    }

    return output.joined(separator: "\n")
  }

  private struct FencePrefix {
    let char: Character
    let length: Int
    let trailingIsEmpty: Bool
  }

  private static func parseFencePrefix(_ line: String) -> FencePrefix? {
    let (_, effective) = stripBlockquotePrefixes(line)
    var index = effective.startIndex
    var leadingSpaces = 0
    while index < effective.endIndex && effective[index] == " " && leadingSpaces < 3 {
      leadingSpaces += 1
      index = effective.index(after: index)
    }
    guard index < effective.endIndex else { return nil }
    let first = effective[index]
    guard first == "`" || first == "~" else { return nil }
    var count = 0
    while index < effective.endIndex && effective[index] == first {
      count += 1
      index = effective.index(after: index)
    }
    guard count >= 3 else { return nil }
    let rest = effective[index...].trimmingCharacters(in: .whitespaces)
    if first == "`" && rest.contains("`") {
      return nil
    }
    return FencePrefix(char: first, length: count, trailingIsEmpty: rest.isEmpty)
  }

  private static func stripBlockquotePrefixes(_ line: String) -> (Int, String) {
    var index = line.startIndex
    var depth = 0
    while index < line.endIndex {
      var cursor = index
      var spaces = 0
      while cursor < line.endIndex && line[cursor] == " " && spaces < 3 {
        spaces += 1
        cursor = line.index(after: cursor)
      }
      guard cursor < line.endIndex && line[cursor] == ">" else { break }
      depth += 1
      cursor = line.index(after: cursor)
      if cursor < line.endIndex && line[cursor] == " " {
        cursor = line.index(after: cursor)
      }
      index = cursor
    }
    return (depth, String(line[index...]))
  }

  private static func leadingColumnCount(_ line: String) -> Int {
    var cols = 0
    for ch in line {
      if ch == " " {
        cols += 1
      } else if ch == "\t" {
        cols = ((cols / 4) + 1) * 4
      } else {
        break
      }
    }
    return cols
  }

  private static func parseListMarkerContentIndent(_ line: String, leadingColumns: Int) -> Int? {
    var index = line.startIndex
    while index < line.endIndex && (line[index] == " " || line[index] == "\t") {
      index = line.index(after: index)
    }
    guard index < line.endIndex else { return nil }
    let ch = line[index]
    if ch == "-" || ch == "*" || ch == "+" {
      let afterMarker = line.index(after: index)
      if afterMarker == line.endIndex {
        return leadingColumns + 2
      }
      if line[afterMarker] == " " || line[afterMarker] == "\t" {
        var wsCols = 0
        var cursor = afterMarker
        while cursor < line.endIndex && (line[cursor] == " " || line[cursor] == "\t") {
          wsCols += line[cursor] == "\t" ? 4 : 1
          cursor = line.index(after: cursor)
        }
        return leadingColumns + 1 + max(1, min(wsCols, 4))
      }
      return nil
    }
    if ch.isASCII && ch.isNumber {
      var cursor = index
      var digits = 0
      while cursor < line.endIndex && line[cursor].isASCII && line[cursor].isNumber && digits < 9 {
        digits += 1
        cursor = line.index(after: cursor)
      }
      guard digits > 0 && cursor < line.endIndex && (line[cursor] == "." || line[cursor] == ")") else {
        return nil
      }
      let afterPunct = line.index(after: cursor)
      if afterPunct == line.endIndex || line[afterPunct] == " " || line[afterPunct] == "\t" {
        return leadingColumns + digits + 2
      }
    }
    return nil
  }

  private static func isATXHeading(_ line: String, leadingColumns: Int) -> Bool {
    guard leadingColumns < 4 else { return false }
    let trimmed = line.trimmingCharacters(in: .whitespaces)
    guard trimmed.hasPrefix("#") else { return false }
    let hashes = trimmed.prefix(while: { $0 == "#" })
    guard hashes.count <= 6 else { return false }
    let rest = trimmed.dropFirst(hashes.count)
    return rest.isEmpty || rest.first == " " || rest.first == "\t"
  }

  private static func isThematicBreakOrLinkRefDef(_ line: String, leadingColumns: Int) -> Bool {
    guard leadingColumns < 4 else { return false }
    let trimmed = line.trimmingCharacters(in: .whitespaces)
    if trimmed.isEmpty { return true }
    let nonSpace = trimmed.filter { $0 != " " && $0 != "\t" }
    if nonSpace.count >= 3, let first = nonSpace.first,
       (first == "-" || first == "*" || first == "_"),
       nonSpace.allSatisfy({ $0 == first }) {
      return true
    }
    if trimmed.hasPrefix("["), let colon = trimmed.range(of: "]:") {
      let label = trimmed[trimmed.index(after: trimmed.startIndex)..<colon.lowerBound]
      if !label.isEmpty && !label.contains("[") && !label.contains("]") {
        return true
      }
    }
    return false
  }

  private static func containsHTTPPrefixCaseInsensitive(_ text: String) -> Bool {
    text.range(of: "http://", options: .caseInsensitive) != nil
      || text.range(of: "https://", options: .caseInsensitive) != nil
  }

  private static func processLine(_ line: String) -> String {
    guard containsHTTPPrefixCaseInsensitive(line) else { return line }
    let chars = Array(line)
    let count = chars.count
    var out = ""
    out.reserveCapacity(line.count + 8)
    var i = 0

    while i < count {
      let ch = chars[i]

      // Skip inline code spans (`...`).
      if ch == "`" {
        var ticks = 0
        let start = i
        while i < count && chars[i] == "`" {
          ticks += 1
          i += 1
        }
        var foundClose = false
        var scan = i
        while scan < count {
          if chars[scan] == "`" {
            var closeTicks = 0
            let closeStart = scan
            while scan < count && chars[scan] == "`" {
              closeTicks += 1
              scan += 1
            }
            if closeTicks == ticks {
              out.append(contentsOf: chars[start..<scan])
              i = scan
              foundClose = true
              break
            }
            if closeStart == scan { scan += 1 }
          } else {
            scan += 1
          }
        }
        if !foundClose {
          out.append(contentsOf: chars[start..<i])
        }
        continue
      }

      // Skip explicit Markdown links/images (`[label](dest)`, `![alt](dest)`, `[label][ref]`).
      if ch == "[" || (ch == "!" && i + 1 < count && chars[i + 1] == "[") {
        let bracketStart = ch == "!" ? i + 1 : i
        if let linkEnd = matchMarkdownLinkOrImage(chars, bracketStart: bracketStart) {
          out.append(contentsOf: chars[i..<linkEnd])
          i = linkEnd
          continue
        }
      }

      // Skip explicit Markdown link/image destination `](...)` for multi-line labels.
      if ch == "]" && i + 1 < count && chars[i + 1] == "(" {
        out.append("](")
        i += 2
        var depth = 1
        while i < count && depth > 0 {
          let c = chars[i]
          out.append(c)
          if c == "\\" && i + 1 < count {
            i += 1
            out.append(chars[i])
          } else if c == "(" {
            depth += 1
          } else if c == ")" {
            depth -= 1
          }
          i += 1
        }
        continue
      }

      // Skip explicit angle-bracket autolinks `<...>` and raw HTML tags `<tag ...>`.
      if ch == "<" {
        if let close = chars[(i + 1)...].firstIndex(of: ">") {
          let slice = chars[i...close]
          let isAutolink = !slice.contains(where: { $0.isWhitespace })
          let isHTMLTag = (i + 1 < close) && isHTMLTagStart(chars[i + 1])
          if isAutolink || isHTMLTag {
            out.append(contentsOf: slice)
            i = close + 1
            continue
          }
        }
      }

      if let schemeLength = httpPrefixLength(chars, at: i) {
        let prevIsASCIIAlpha = i > 0 && isASCIIAlnum(chars[i - 1])
        if !prevIsASCIIAlpha {
          var end = i
          var stoppedAtCJKPunctuation = false
          while end < count {
            let c = chars[end]
            if isASCIIWhitespaceOrControl(c) || c == "<" || c == ">" {
              break
            }
            if isCJKOrFullwidthPunctuationBoundary(c) {
              stoppedAtCJKPunctuation = true
              break
            }
            end += 1
          }

          if stoppedAtCJKPunctuation {
            let trimmedEnd = trimTrailingURLPunctuation(chars, start: i, end: end)
            if trimmedEnd > i + schemeLength {
              out.append("<")
              out.append(contentsOf: chars[i..<trimmedEnd])
              out.append(">")
              out.append(contentsOf: chars[trimmedEnd..<end])
              i = end
              continue
            }
          }
        }
      }

      out.append(ch)
      i += 1
    }

    return out
  }

  private static func matchMarkdownLinkOrImage(_ chars: [Character], bracketStart: Int) -> Int? {
    let count = chars.count
    var cursor = bracketStart + 1
    var depth = 1
    while cursor < count && depth > 0 {
      let c = chars[cursor]
      if c == "\\" && cursor + 1 < count {
        cursor += 2
        continue
      }
      if c == "`" {
        var ticks = 0
        while cursor < count && chars[cursor] == "`" {
          ticks += 1
          cursor += 1
        }
        var scan = cursor
        var closed = false
        while scan < count {
          if chars[scan] == "`" {
            var closeTicks = 0
            while scan < count && chars[scan] == "`" {
              closeTicks += 1
              scan += 1
            }
            if closeTicks == ticks {
              cursor = scan
              closed = true
              break
            }
          } else {
            scan += 1
          }
        }
        if !closed { continue }
        continue
      }
      if c == "[" {
        depth += 1
      } else if c == "]" {
        depth -= 1
        if depth == 0 { break }
      }
      cursor += 1
    }
    guard depth == 0, cursor < count else { return nil }
    let next = cursor + 1
    guard next < count else { return nil }

    if chars[next] == "(" {
      var p = next + 1
      var parenDepth = 1
      while p < count && parenDepth > 0 {
        let c = chars[p]
        if c == "\\" && p + 1 < count {
          p += 2
          continue
        }
        if c == "(" { parenDepth += 1 }
        else if c == ")" { parenDepth -= 1 }
        p += 1
      }
      return parenDepth == 0 ? p : nil
    }

    if chars[next] == "[" {
      var r = next + 1
      while r < count {
        let c = chars[r]
        if c == "\\" && r + 1 < count {
          r += 2
          continue
        }
        if c == "]" { return r + 1 }
        if c == "[" { return nil }
        r += 1
      }
    }

    return nil
  }

  private static func isHTMLTagStart(_ c: Character) -> Bool {
    guard let ascii = c.asciiValue else { return false }
    return (ascii >= 65 && ascii <= 90)
      || (ascii >= 97 && ascii <= 122)
      || c == "/" || c == "!" || c == "?"
  }

  private static func httpPrefixLength(_ chars: [Character], at index: Int) -> Int? {
    let remaining = chars.count - index
    if remaining >= 8,
       chars[index] == "h" || chars[index] == "H",
       chars[index + 1] == "t" || chars[index + 1] == "T",
       chars[index + 2] == "t" || chars[index + 2] == "T",
       chars[index + 3] == "p" || chars[index + 3] == "P",
       chars[index + 4] == "s" || chars[index + 4] == "S",
       chars[index + 5] == ":",
       chars[index + 6] == "/",
       chars[index + 7] == "/" {
      return 8
    }
    if remaining >= 7,
       chars[index] == "h" || chars[index] == "H",
       chars[index + 1] == "t" || chars[index + 1] == "T",
       chars[index + 2] == "t" || chars[index + 2] == "T",
       chars[index + 3] == "p" || chars[index + 3] == "P",
       chars[index + 4] == ":",
       chars[index + 5] == "/",
       chars[index + 6] == "/" {
      return 7
    }
    return nil
  }

  private static func isASCIIAlnum(_ c: Character) -> Bool {
    guard let ascii = c.asciiValue else { return false }
    return (ascii >= 48 && ascii <= 57) || (ascii >= 65 && ascii <= 90) || (ascii >= 97 && ascii <= 122)
  }

  private static func isASCIIWhitespaceOrControl(_ c: Character) -> Bool {
    guard let scalar = c.unicodeScalars.first, c.unicodeScalars.count == 1 else { return false }
    return scalar.value <= 0x20 || scalar.value == 0x7F
  }

  private static func isCJKOrFullwidthPunctuationBoundary(_ c: Character) -> Bool {
    for scalar in c.unicodeScalars {
      let v = scalar.value
      // CJK/fullwidth/typographic punctuation and ideographic space ONLY — never CJK ideographs
      // or letters/digits, so IRI paths such as `/wiki/上海市` and `/files/使用说明.pdf` stay intact.
      if (0x3000...0x3002).contains(v)
        || (0x3008...0x3011).contains(v)
        || (0x3014...0x301F).contains(v)
        || v == 0x3030
        || (0x2013...0x2027).contains(v)
        || (0xFE10...0xFE1F).contains(v)
        || (0xFE30...0xFE6B).contains(v)
        || (0xFF01...0xFF0F).contains(v)
        || (0xFF1A...0xFF20).contains(v)
        || (0xFF3B...0xFF40).contains(v)
        || (0xFF5B...0xFF65).contains(v)
      {
        return true
      }
    }
    return false
  }

  private static func trimTrailingURLPunctuation(_ chars: [Character], start: Int, end: Int) -> Int {
    var cursor = end
    var openParens = 0
    var closeParens = 0
    for idx in start..<end {
      if chars[idx] == "(" { openParens += 1 }
      else if chars[idx] == ")" { closeParens += 1 }
    }
    while cursor > start {
      let last = chars[cursor - 1]
      if last == ")" {
        if closeParens > openParens {
          closeParens -= 1
          cursor -= 1
          continue
        }
        break
      }
      if ".,!?;:'\"*_~".contains(last) {
        cursor -= 1
        continue
      }
      break
    }
    return cursor
  }
}
