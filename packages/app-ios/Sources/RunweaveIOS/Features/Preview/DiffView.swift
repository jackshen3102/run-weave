import RunweaveMarkdown
import SwiftUI

struct DiffLine: Identifiable, Sendable {
  let id: Int
  let kind: String
  let old: Int?
  let new: Int?
  let content: String
}

enum DiffBuilder {
  static func build(old: String, new: String) -> [DiffLine] {
    func split(_ text: String) -> [String] {
      guard !text.isEmpty else { return [] }
      return (text.hasSuffix("\n") ? String(text.dropLast()) : text).components(separatedBy: "\n")
    }
    let a = split(old)
    let b = split(new)
    var result: [DiffLine] = []
    func append(_ kind: String, _ i: Int?, _ j: Int?, _ content: String) {
      result.append(
        DiffLine(
          id: result.count, kind: kind, old: i.map { $0 + 1 }, new: j.map { $0 + 1 },
          content: content))
    }
    let changes = b.difference(from: a)
    var removed = IndexSet()
    var added = IndexSet()
    for change in changes {
      switch change {
      case .remove(let offset, _, _): removed.insert(offset)
      case .insert(let offset, _, _): added.insert(offset)
      }
    }
    var i = 0
    var j = 0
    while i < a.count || j < b.count {
      if removed.contains(i) {
        append("removed", i, nil, a[i])
        i += 1
      } else if added.contains(j) {
        append("added", nil, j, b[j])
        j += 1
      } else {
        append("equal", i, j, a[i])
        i += 1
        j += 1
      }
    }
    var collapsed: [DiffLine] = []
    var cursor = 0
    while cursor < result.count {
      if result[cursor].kind != "equal" {
        collapsed.append(result[cursor])
        cursor += 1
        continue
      }
      let start = cursor
      while cursor < result.count && result[cursor].kind == "equal" { cursor += 1 }
      if cursor - start <= 6 {
        collapsed.append(contentsOf: result[start..<cursor])
      } else {
        collapsed.append(contentsOf: result[start..<(start + 3)])
        collapsed.append(
          DiffLine(
            id: result[start + 3].id, kind: "collapsed", old: nil, new: nil,
            content: "\(cursor - start - 6) unchanged lines"))
        collapsed.append(contentsOf: result[(cursor - 3)..<cursor])
      }
    }
    return collapsed
  }
}

struct DiffView: View {
  @Environment(\.colorScheme) private var colorScheme
  let lines: [DiffLine]
  var path: String? = nil
  var oldContent: String? = nil
  var newContent: String? = nil

  private let fontSize: CGFloat = 12

  @State private var oldHighlightedLines: [AttributedString]?
  @State private var newHighlightedLines: [AttributedString]?
  @State private var highlightedKey: HighlightTaskKey?

  private struct HighlightTaskKey: Equatable {
    let path: String?
    let oldContent: String?
    let newContent: String?
    let lineCount: Int
    let colorScheme: ColorScheme
  }

  private var currentKey: HighlightTaskKey {
    HighlightTaskKey(
      path: path,
      oldContent: oldContent,
      newContent: newContent,
      lineCount: lines.count,
      colorScheme: colorScheme
    )
  }

  private var activeOldLines: [AttributedString]? {
    highlightedKey == currentKey ? oldHighlightedLines : nil
  }

  private var activeNewLines: [AttributedString]? {
    highlightedKey == currentKey ? newHighlightedLines : nil
  }

  var body: some View {
    GeometryReader { geometry in
      ScrollView([.horizontal, .vertical]) {
        LazyVStack(alignment: .leading, spacing: 0) {
          ForEach(lines) { line in
            HStack(alignment: .top, spacing: 8) {
              Text(line.old.map(String.init) ?? "")
                .foregroundColor(.secondary)
                .frame(width: 36, alignment: .trailing)
              Text(line.new.map(String.init) ?? "")
                .foregroundColor(.secondary)
                .frame(width: 36, alignment: .trailing)
              Text(line.kind == "added" ? "+" : line.kind == "removed" ? "−" : " ")
                .foregroundColor(line.kind == "collapsed" ? .secondary : .primary)
              lineText(for: line)
            }
            .font(.system(size: fontSize, design: .monospaced))
            .foregroundColor(line.kind == "collapsed" ? .secondary : .primary)
            .padding(.vertical, 2)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
              line.kind == "added"
                ? Color.green.opacity(0.15)
                : line.kind == "removed" ? Color.red.opacity(0.15) : Color.clear)
          }
        }.textSelection(.enabled).padding()
          .frame(
            minWidth: geometry.size.width, minHeight: geometry.size.height, alignment: .topLeading)
      }
    }
    .task(id: currentKey) {
      let key = currentKey
      guard key.lineCount <= CodeSyntaxHighlighter.maxDiffRenderLines,
            let path = key.path,
            let language = CodeLanguageResolver.resolve(path: path)
      else {
        oldHighlightedLines = nil
        newHighlightedLines = nil
        highlightedKey = key
        return
      }

      let oldText = key.oldContent ?? ""
      let newText = key.newContent ?? ""
      guard oldText.utf8.count <= CodeSyntaxHighlighter.maxDiffSideBytes,
            newText.utf8.count <= CodeSyntaxHighlighter.maxDiffSideBytes
      else {
        oldHighlightedLines = nil
        newHighlightedLines = nil
        highlightedKey = key
        return
      }

      let highlightedOld: [AttributedString]?
      if !oldText.isEmpty {
        highlightedOld = await CodeSyntaxHighlighter.shared.highlightLines(
          oldText,
          language: language,
          colorScheme: key.colorScheme,
          fontSize: fontSize
        )
      } else {
        highlightedOld = []
      }
      guard !Task.isCancelled else { return }

      let highlightedNew: [AttributedString]?
      if !newText.isEmpty {
        highlightedNew = await CodeSyntaxHighlighter.shared.highlightLines(
          newText,
          language: language,
          colorScheme: key.colorScheme,
          fontSize: fontSize
        )
      } else {
        highlightedNew = []
      }
      guard !Task.isCancelled else { return }

      oldHighlightedLines = highlightedOld
      newHighlightedLines = highlightedNew
      highlightedKey = key
    }
  }

  @ViewBuilder
  private func lineText(for line: DiffLine) -> some View {
    if line.kind == "collapsed" || line.content.isEmpty {
      Text(verbatim: line.content.isEmpty ? " " : line.content)
    } else if let attributed = highlightedContent(for: line) {
      Text(attributed)
    } else {
      Text(verbatim: line.content)
    }
  }

  private func highlightedContent(for line: DiffLine) -> AttributedString? {
    if line.kind == "removed" {
      return lookupLine(line.old, in: activeOldLines, expected: line.content)
    }
    if let match = lookupLine(line.new, in: activeNewLines, expected: line.content) {
      return match
    }
    return lookupLine(line.old, in: activeOldLines, expected: line.content)
  }

  private func lookupLine(
    _ oneBasedLine: Int?,
    in table: [AttributedString]?,
    expected: String
  ) -> AttributedString? {
    guard let oneBasedLine, let table else { return nil }
    let index = oneBasedLine - 1
    guard index >= 0 && index < table.count else { return nil }
    let candidate = table[index]
    guard String(candidate.characters) == expected else { return nil }
    return candidate
  }
}
