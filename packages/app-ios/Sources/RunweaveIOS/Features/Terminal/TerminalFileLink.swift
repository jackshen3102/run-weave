import Foundation
import SwiftTerm

/// Single-tap routing outcome computed from a SwiftTerm terminal snapshot.
enum TerminalSingleTapAction {
  case openFile(TerminalFileTap)
  case openWrappedURL(TerminalLinkSelection.WrappedLink)
  case incompleteLink
  case passthrough
}

/// Immutable text/cell snapshot captured at the native hit; resolution never reads a later frame.
public struct TerminalFileTap: Identifiable {
  public let id = UUID()
  let row: Int
  let col: Int
  let viewportRow: Int
  let cols: Int
  let rows: Int
  let explicit: String?
  let firstRow: Int
  let cells: [Int: [(text: String, col: Int, width: Int, attribute: Attribute)]]
  let wrapped: Set<Int>
  /// Columns of blank (NUL) cells by row; `cells` renders them as spaces.
  var blanks: [Int: Set<Int>] = [:]
  var sourcePaneId: String? = nil

  func withSourcePaneId(_ paneId: String?) -> Self {
    var copy = self
    copy.sourcePaneId = paneId
    return copy
  }

  @MainActor static func capture(_ terminal: Terminal, hit: Position, filesOnly: Bool = true) -> Self? {
    let directExplicit = terminal.link(at: .buffer(hit), mode: .explicitOnly)
    // tmux 3.6a scrollback can truncate 24-bit RGB `file://` OSC 8 spans to their
    // first cell while keeping underline + foreground color on the remaining cells.
    let explicit = directExplicit ?? continuedFileLink(in: terminal, from: hit)
    if filesOnly, let explicit, TerminalFileReference.parse(explicit) == nil { return nil }
    var cells: [Int: [(String, Int, Int, Attribute)]] = [:]
    var wrapped = Set<Int>()
    var blanks: [Int: Set<Int>] = [:]
    var first = hit.row
    while first > max(0, hit.row - 31), terminal.displayLine(atBufferRow: first)?.isWrapped == true { first -= 1 }
    // Context rows above, the soft-wrap group, and hard-wrapped continuations below.
    for row in max(0, first - 12)...max(first + 36, hit.row + 12) {
      guard let line = terminal.displayLine(atBufferRow: row) else { break }
      if line.isWrapped { wrapped.insert(row) }
      var items: [(String, Int, Int, Attribute)] = []
      for col in 0..<min(terminal.cols, line.count) {
        let cell = line[col]
        guard cell.width > 0 else { continue }
        let char = cell.getCharacter()
        if char == "\0" { blanks[row, default: []].insert(col) }
        items.append((char == "\0" ? " " : String(char), col, Int(cell.width), cell.attribute))
      }
      cells[row] = items
    }
    let tap = Self(row: hit.row, col: hit.col,
      viewportRow: hit.row - terminal.displayTopVisibleRow, cols: terminal.cols, rows: terminal.rows,
      explicit: explicit, firstRow: first, cells: cells, wrapped: wrapped, blanks: blanks)
    return filesOnly && tap.reference() == nil ? nil : tap
  }

  func reference(geometry: TerminalFilePanel.Geometry? = nil) -> TerminalFileReference? {
    if let explicit { return TerminalFileReference.parse(explicit) }
    // Split panes have no reliable soft-wrap markers; extraction stays inside the pane.
    let lines = cells.reduce(into: [Int: [TerminalFileCell]]()) { result, entry in
      let blank = blanks[entry.key] ?? []
      result[entry.key] = entry.value.map {
        TerminalFileCell(text: blank.contains($0.col) ? "" : $0.text, col: $0.col, width: $0.width)
      }
    }
    let window = TerminalFileLinkWindow(
      row: row, lines: lines, wrapped: wrapped, length: cols,
      left: geometry?.paneLeft ?? 0,
      right: geometry.map { $0.paneLeft + $0.paneWidth } ?? cols,
      split: geometry != nil,
      minimumRow: geometry.map { row - viewportRow + $0.paneTop } ?? 0,
      maximumRow: geometry.map { row - viewportRow + $0.paneTop + $0.paneHeight - 1 } ?? Int.max)
    return extractTerminalFileReference(window, col: col)
  }

  /// Decoded local `file://` target when the cell carried an explicit (or tmux-truncated)
  /// local file hyperlink whose format is outside the terminal preview allowlist.
  func unsupportedFileURLTarget() -> (path: String, line: Int?, column: Int?)? {
    guard let explicit, TerminalFileReference.parse(explicit) == nil,
      let parsed = TerminalFileReference.parseLocalFileURL(explicit),
      !parsed.isDirectory else { return nil }
    return (parsed.path, parsed.line, parsed.column)
  }

  /// Route a single tap on a SwiftTerm buffer cell without UIKit/Browser coupling.
  @MainActor static func resolveSingleTap(in terminal: Terminal, hit: Position) -> TerminalSingleTapAction {
    guard let tap = capture(terminal, hit: hit, filesOnly: false) else { return .passthrough }
    if let wrapped = TerminalLinkSelection.wrappedURL(tap) {
      return .openWrappedURL(wrapped)
    }
    if tap.reference() != nil || tap.unsupportedFileURLTarget() != nil {
      return .openFile(tap)
    }
    // Never misreport a non-previewable local file:// link (e.g. a directory) as a truncated web URL.
    if let explicit = tap.explicit, explicit.lowercased().hasPrefix("file:") {
      return .passthrough
    }
    if terminal.link(at: .buffer(hit), mode: .explicitAndImplicitSoftWrapped) == nil,
      let line = terminal.displayLine(atBufferRow: hit.row), hit.col >= 0, hit.col < line.count,
      line[hit.col].attribute.style.contains(.underline) {
      return .incompleteLink
    }
    return .passthrough
  }

  /// Recover a local `file://` OSC 8 link when only the first cell of an underlined
  /// same-color run retained its hyperlink (e.g. tmux 3.6a scrollback). Strictly
  /// bounded: contiguous `.underline` + same `fg`, same pane/column, soft-wrapped rows
  /// only (never across hard newlines), single-cell truncated OSC 8 only (never bleeding
  /// from a complete multi-cell closed OSC 8), local `file://` only (never `http(s)://`).
  @MainActor private static func continuedFileLink(in terminal: Terminal, from hit: Position) -> String? {
    guard let hitLine = terminal.displayLine(atBufferRow: hit.row),
      hit.col >= 0, hit.col < min(terminal.cols, hitLine.count) else { return nil }
    // If SwiftTerm already detects a non-file URI at this cell (including soft-wrapped
    // plain-text `https://...`), never hijack it with an earlier `file://` OSC 8.
    if let detected = terminal.link(at: .buffer(hit), mode: .explicitAndImplicit) {
      let lower = detected.lowercased()
      if (lower.contains("://") || lower.hasPrefix("mailto:")) && !lower.hasPrefix("file://") {
        return nil
      }
    }
    var startCol = hit.col
    if hitLine[startCol].width == 0, startCol > 0 { startCol -= 1 }
    let hitCell = hitLine[startCol]
    guard hitCell.width > 0, hitCell.attribute.style.contains(.underline) else { return nil }
    let hitChar = hitCell.getCharacter()
    guard hitChar != "\0", !hitChar.isWhitespace else { return nil }
    let targetFg = hitCell.attribute.fg

    func isDivider(_ cell: CharData) -> Bool {
      guard !cell.attribute.style.contains(.underline) else { return false }
      let ch = cell.getCharacter()
      return ch == "│" || ch == "┃"
    }

    // Clip to the current pane or table column bounded by non-underlined vertical bars.
    let lineEnd = min(terminal.cols, hitLine.count)
    var leftBound = 0
    if startCol > 0 {
      for c in stride(from: startCol - 1, through: 0, by: -1) where isDivider(hitLine[c]) {
        leftBound = c + 1
        break
      }
    }
    var rightBound = terminal.cols
    if startCol + 1 < lineEnd {
      for c in (startCol + 1)..<lineEnd where isDivider(hitLine[c]) {
        rightBound = c
        break
      }
    }

    /// Previous non-zero-width cell within the same soft-wrapped column run.
    func previousCellPosition(before pos: Position, on line: BufferLine) -> Position? {
      if pos.col > leftBound {
        for prevCol in stride(from: pos.col - 1, through: leftBound, by: -1) where line[prevCol].width > 0 {
          return Position(col: prevCol, row: pos.row)
        }
      }
      guard line.isWrapped, pos.row > 0,
        let prevLine = terminal.displayLine(atBufferRow: pos.row - 1) else { return nil }
      let prevLimit = min(rightBound, prevLine.count)
      guard leftBound < prevLimit else { return nil }
      for prevCol in stride(from: prevLimit - 1, through: leftBound, by: -1) {
        let cell = prevLine[prevCol]
        if cell.width == 0 { continue }
        let ch = cell.getCharacter()
        if ch != "\0" { return Position(col: prevCol, row: pos.row - 1) }
      }
      return nil
    }

    /// Next non-zero-width cell within the same soft-wrapped column run.
    func nextCellPosition(after pos: Position, on line: BufferLine) -> Position? {
      let limit = min(rightBound, line.count)
      if pos.col + 1 < limit {
        for nextCol in (pos.col + 1)..<limit where line[nextCol].width > 0 {
          let ch = line[nextCol].getCharacter()
          // A trailing blank cell before a soft-wrapped wide char is padding, not whitespace.
          if ch == "\0", nextCol == limit - 1,
            let nextLine = terminal.displayLine(atBufferRow: pos.row + 1), nextLine.isWrapped,
            leftBound < nextLine.count, nextLine[leftBound].width == 2 {
            return Position(col: leftBound, row: pos.row + 1)
          }
          return Position(col: nextCol, row: pos.row)
        }
      }
      guard let nextLine = terminal.displayLine(atBufferRow: pos.row + 1), nextLine.isWrapped else { return nil }
      let nextLimit = min(rightBound, nextLine.count)
      guard leftBound < nextLimit else { return nil }
      for nextCol in leftBound..<nextLimit where nextLine[nextCol].width > 0 {
        return Position(col: nextCol, row: pos.row + 1)
      }
      return nil
    }

    /// The whitespace-delimited token around `targetPos`, spanning terminal soft wraps.
    func tokenAt(pos targetPos: Position) -> String {
      guard let startLine = terminal.displayLine(atBufferRow: targetPos.row),
        targetPos.col >= leftBound, targetPos.col < min(rightBound, startLine.count) else { return "" }
      var leftPos = targetPos
      var leftLine = startLine
      var steps = 0
      while steps < 256, let prev = previousCellPosition(before: leftPos, on: leftLine),
        let prevLine = terminal.displayLine(atBufferRow: prev.row) {
        let ch = prevLine[prev.col].getCharacter()
        if ch == "\0" || ch.isWhitespace { break }
        leftPos = prev
        leftLine = prevLine
        steps += 1
      }
      var token = ""
      var curPos: Position? = leftPos
      steps = 0
      while steps < 512, let pos = curPos, let line = terminal.displayLine(atBufferRow: pos.row) {
        let ch = line[pos.col].getCharacter()
        if ch == "\0" || ch.isWhitespace { break }
        token.append(ch)
        curPos = nextCellPosition(after: pos, on: line)
        steps += 1
      }
      return token
    }

    let tapped = tokenAt(pos: Position(col: startCol, row: hit.row))
    // Never inherit an earlier `file://` OSC 8 onto an independent web/URI token.
    if tapped.contains("://") || tapped.lowercased().hasPrefix("mailto:") { return nil }

    let minRow = max(0, hit.row - 4)
    var row = hit.row
    var col = startCol
    var crossedWhitespace = false
    while row >= minRow {
      guard let line = terminal.displayLine(atBufferRow: row) else { return nil }
      let limit = min(rightBound, line.count)
      guard leftBound < limit, col < limit else { return nil }
      for c in stride(from: col, through: leftBound, by: -1) {
        let cell = line[c]
        if cell.width == 0 { continue }
        guard cell.attribute.style.contains(.underline), cell.attribute.fg == targetFg else { return nil }
        if let link = terminal.link(at: .buffer(Position(col: c, row: row)), mode: .explicitOnly) {
          guard link.lowercased().hasPrefix("file://"),
            let parsedLink = TerminalFileReference.parseLocalFileURL(link) else { return nil }
          // A complete multi-cell OSC 8 link is already closed as rendered; only continue
          // a single-cell truncated link (where the preceding cell has a different/nil link).
          if let prev = previousCellPosition(before: Position(col: c, row: row), on: line),
            terminal.link(at: .buffer(prev), mode: .explicitOnly) == link {
            return nil
          }
          if crossedWhitespace {
            // If the OSC 8 anchor token already formed a complete file reference before the
            // space (e.g. `first.md` or `docs/README.md`, or an unsupported basename like `uv.lock`),
            // it ended at that space.
            let origin = tokenAt(pos: Position(col: c, row: row))
            if let originRec = TerminalFileReference.recoverToken(origin),
              TerminalFileReference.parse(originRec.text) != nil {
              return nil
            }
            let normalizedLinkPath = parsedLink.path.replacingOccurrences(of: "\\", with: "/")
            let linkBase = normalizedLinkPath.split(separator: "/").last.map(String.init) ?? ""
            let cleanOrigin = origin.trimmingCharacters(in: CharacterSet(charactersIn: ".,;:!?()[]{}<>\"'`，。；：！？、（）【】《》「」『』"))
              .replacingOccurrences(of: "\\", with: "/")
            if !linkBase.isEmpty && !cleanOrigin.isEmpty {
              let cleanOriginNoLine = cleanOrigin.split(separator: ":", maxSplits: 1).first.map(String.init) ?? cleanOrigin
              if cleanOriginNoLine == linkBase || cleanOriginNoLine.hasSuffix("/\(linkBase)")
                || normalizedLinkPath == cleanOriginNoLine || normalizedLinkPath.hasSuffix("/\(cleanOriginNoLine)") {
                return nil
              }
            }
            // Never steal a separate file reference (including another directory's same basename).
            if let localRec = TerminalFileReference.recoverToken(tapped),
              let local = TerminalFileReference.parse(localRec.text) {
              var localPath = local.path.replacingOccurrences(of: "\\", with: "/")
              while localPath.hasPrefix("./") { localPath = String(localPath.dropFirst(2)) }
              let samePath = normalizedLinkPath == localPath
                || normalizedLinkPath.hasSuffix("/\(localPath)")
                || normalizedLinkPath.hasSuffix(" \(localPath)")
              if !samePath { return nil }
            }
          }
          return link
        }
        let ch = cell.getCharacter()
        if ch == "\0" || ch.isWhitespace { crossedWhitespace = true }
      }
      // Cross upward only across terminal soft wraps; hard-wrapped tmux rows each carry
      // their own leading OSC 8 cell, so jumping a hard newline would steal unrelated rows.
      guard line.isWrapped, row > minRow else { return nil }
      let prevRow = row - 1
      guard let prevLine = terminal.displayLine(atBufferRow: prevRow) else { return nil }
      let prevLimit = min(rightBound, prevLine.count)
      guard leftBound < prevLimit else { return nil }
      if leftBound > 0, leftBound - 1 < prevLine.count, !isDivider(prevLine[leftBound - 1]) { return nil }
      if rightBound < terminal.cols, rightBound < prevLine.count, !isDivider(prevLine[rightBound]) { return nil }
      var prevEnd: Int? = nil
      for c in stride(from: prevLimit - 1, through: leftBound, by: -1) {
        let cell = prevLine[c]
        if cell.width == 0 { continue }
        let ch = cell.getCharacter()
        if ch != "\0" {
          prevEnd = c
          break
        }
      }
      guard let prevEnd,
        prevLine[prevEnd].attribute.style.contains(.underline),
        prevLine[prevEnd].attribute.fg == targetFg else { return nil }
      row = prevRow
      col = prevEnd
    }
    return nil
  }
}
