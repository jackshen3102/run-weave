import RunweaveMarkdown
import SwiftUI

struct DiffLine: Identifiable, Sendable {
  let id: Int
  let kind: String
  let old: Int?
  let new: Int?
  let content: String
  let hiddenLines: [DiffLine]

  init(id: Int, kind: String, old: Int?, new: Int?, content: String, hiddenLines: [DiffLine] = []) {
    self.id = id
    self.kind = kind
    self.old = old
    self.new = new
    self.content = content
    self.hiddenLines = hiddenLines
  }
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
        let hidden = Array(result[(start + 3)..<(cursor - 3)])
        collapsed.append(contentsOf: result[start..<(start + 3)])
        collapsed.append(
          DiffLine(
            id: result[start + 3].id, kind: "collapsed", old: nil, new: nil,
            content: "展开 \(hidden.count) 行未变更内容", hiddenLines: hidden))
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
  @State private var expandedCollapsedIDs = Set<Int>()

  private enum DiffChunk: Identifiable {
    case hunk(id: Int, lines: [DiffLine])
    case collapsed(DiffLine)

    var id: String {
      switch self {
      case .hunk(let id, _): return "h-\(id)"
      case .collapsed(let line): return "c-\(line.id)"
      }
    }
  }

  private var visibleLines: [DiffLine] {
    var result: [DiffLine] = []
    result.reserveCapacity(lines.count)
    for line in lines {
      if line.kind == "collapsed", expandedCollapsedIDs.contains(line.id), !line.hiddenLines.isEmpty {
        result.append(contentsOf: line.hiddenLines)
      } else {
        result.append(line)
      }
    }
    return result
  }

  private var chunks: [DiffChunk] {
    var output: [DiffChunk] = []
    var buffer: [DiffLine] = []
    for line in visibleLines {
      if line.kind == "collapsed" {
        if !buffer.isEmpty {
          output.append(.hunk(id: buffer[0].id, lines: buffer))
          buffer.removeAll(keepingCapacity: true)
        }
        output.append(.collapsed(line))
      } else {
        buffer.append(line)
      }
    }
    if !buffer.isEmpty {
      output.append(.hunk(id: buffer[0].id, lines: buffer))
    }
    return output
  }

  private var lineNumberWidth: CGFloat {
    let maxNum = lines.reduce(0) { current, line in
      max(current, line.old ?? 0, line.new ?? 0, line.hiddenLines.last?.new ?? 0, line.hiddenLines.last?.old ?? 0)
    }
    let digits = max(3, String(maxNum).count)
    return CGFloat(digits) * 7.5 + 6
  }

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
    let numWidth = lineNumberWidth
    ScrollView(.vertical) {
      LazyVStack(alignment: .leading, spacing: 0) {
        ForEach(chunks) { chunk in
          switch chunk {
          case .collapsed(let line):
            Button {
              expandedCollapsedIDs.insert(line.id)
            } label: {
              HStack(spacing: 6) {
                Image(systemName: "arrow.up.and.down.text.horizontal")
                  .font(.caption2)
                Text(line.content)
                  .font(.caption.weight(.medium))
              }
              .foregroundColor(.secondary)
              .frame(maxWidth: .infinity, minHeight: 32)
              .background(Color.secondary.opacity(0.1))
            }
            .buttonStyle(.plain)
            .disabled(line.hiddenLines.isEmpty)
          case .hunk(_, let hunkLines):
            HStack(alignment: .top, spacing: 0) {
              VStack(alignment: .leading, spacing: 0) {
                ForEach(hunkLines) { line in
                  HStack(spacing: 4) {
                    Text(line.old.map(String.init) ?? "")
                      .foregroundColor(.secondary)
                      .frame(width: numWidth, alignment: .trailing)
                    Text(line.new.map(String.init) ?? "")
                      .foregroundColor(.secondary)
                      .frame(width: numWidth, alignment: .trailing)
                    Text(line.kind == "added" ? "+" : line.kind == "removed" ? "−" : " ")
                      .foregroundColor(line.kind == "added" ? .green : line.kind == "removed" ? .red : .secondary)
                      .frame(width: 12, alignment: .center)
                  }
                  .font(.system(size: fontSize, design: .monospaced))
                  .lineLimit(1)
                  .padding(.horizontal, 6)
                  .padding(.vertical, 2)
                  .background(rowBackground(for: line))
                }
              }
              .overlay(alignment: .trailing) {
                Rectangle().fill(Color.secondary.opacity(0.2)).frame(width: 0.5)
              }
              ScrollView(.horizontal, showsIndicators: true) {
                VStack(alignment: .leading, spacing: 0) {
                  ForEach(hunkLines) { line in
                    lineText(for: line)
                      .font(.system(size: fontSize, design: .monospaced))
                      .lineLimit(1)
                      .fixedSize(horizontal: true, vertical: false)
                      .padding(.horizontal, 8)
                      .padding(.vertical, 2)
                      .frame(maxWidth: .infinity, alignment: .leading)
                      .background(rowBackground(for: line))
                  }
                }
                .textSelection(.enabled)
              }
            }
          }
        }
      }
      .padding(.vertical, 8)
    }
    .onChange(of: currentKey) { _ in expandedCollapsedIDs.removeAll() }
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

  private func rowBackground(for line: DiffLine) -> Color {
    line.kind == "added"
      ? Color.green.opacity(0.15)
      : line.kind == "removed" ? Color.red.opacity(0.15) : Color.clear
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
