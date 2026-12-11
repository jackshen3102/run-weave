import Foundation
import SwiftTerm

// Layer 2 real-SwiftTerm verifier for iOS terminal link & OSC 8 single-tap routing.
// Compiles against the real RunweaveIOS sources (TerminalFileLinkSupport, Preview,
// TerminalFileReference, TerminalLinkSelection, TerminalFileLink) and real SwiftTerm.
// Feeds raw tmux 3.6a ANSI/OSC 8 streams into SwiftTerm.Terminal and asserts
// TerminalFileTap.resolveSingleTap(in:hit:) across every link boundary.

private final class NoopTerminalDelegate: TerminalDelegate {
  func send(source: Terminal, data: ArraySlice<UInt8>) {}
}

private struct CaseResult {
  let id: String
  let problems: [String]
}

@MainActor
private func makeTerminal(cols: Int = 43, rows: Int = 24, feed: String) -> Terminal {
  var options = TerminalOptions.default
  options.cols = cols
  options.rows = rows
  options.scrollback = 500
  let terminal = Terminal(delegate: NoopTerminalDelegate(), options: options)
  terminal.feed(text: feed)
  return terminal
}

private func osc8(_ uri: String, first: String, rest: String, id: String = "jk1") -> String {
  // Mirrors tmux 3.6a 24-bit RGB scrollback truncation: OSC 8 stays on cell 0 only,
  // while underline + foreground RGB remain across the full visual run.
  "\u{1b}[4m\u{1b}[38;2;138;180;248m\u{1b}]8;id=\(id);\(uri)\u{1b}\\\(first)\u{1b}]8;;\u{1b}\\\(rest)\u{1b}[0m"
}

private func fullOsc8(_ uri: String, label: String, id: String = "jkfull") -> String {
  "\u{1b}[4m\u{1b}[38;2;138;180;248m\u{1b}]8;id=\(id);\(uri)\u{1b}\\\(label)\u{1b}]8;;\u{1b}\\\u{1b}[0m"
}

@MainActor
private func runCase(_ id: String, _ check: () -> [String]) -> CaseResult {
  let problems = check()
  print("\(problems.isEmpty ? "✓" : "✗") [ios-osc8] \(id)")
  return CaseResult(id: id, problems: problems)
}

@MainActor
@main
struct VerifyFileLinkOsc8 {
  static func main() {
    var results: [CaseResult] = []

    // 1. Exact e34c3022 tmux 3.6a truncated .mts OSC 8 (cell 0 and non-first cell on row 0 & row 1)
    results.append(runCase("osc8-tmux-truncated-mts-rows") {
      let uri = "file:///repo/scripts/evolution-loop/migrate-schedules.mts#L61-L83"
      let raw = "      " + osc8(uri, first: "s", rest: "cripts/evolution-loop/migrate-sch") + "\r\n"
        + "      " + osc8(uri, first: "e", rest: "dules.mts:61-83") + "：导出"
      let terminal = makeTerminal(cols: 43, feed: raw)
      var problems: [String] = []
      for (label, pos) in [("row0-first", Position(col: 6, row: 0)),
                           ("row0-mid", Position(col: 28, row: 0)),
                           ("row1-nonfirst", Position(col: 12, row: 1))] {
        switch TerminalFileTap.resolveSingleTap(in: terminal, hit: pos) {
        case .openFile(let tap):
          guard let ref = tap.reference() else {
            problems.append("\(label): expected parsed reference, got nil")
            continue
          }
          if ref.path != "/repo/scripts/evolution-loop/migrate-schedules.mts" {
            problems.append("\(label): path \(ref.path)")
          }
          if ref.line != 61 || ref.column != 1 {
            problems.append("\(label): line/col \(String(describing: ref.line)):\(String(describing: ref.column))")
          }
        case let other:
          problems.append("\(label): expected .openFile, got \(other)")
        }
      }
      return problems
    })

    // 2. Exact e34c3022 tmux 3.6a truncated .mts where row 1 is `:279-308`
    results.append(runCase("osc8-tmux-truncated-mts-wrapped-line-range") {
      let uri = "file:///repo/scripts/evolution-loop/summary.mts#L279-L308"
      let raw = "      " + osc8(uri, first: "s", rest: "cripts/evolution-loop/summary.mts") + "\r\n"
        + "      " + osc8(uri, first: ":", rest: "279-308") + "：当本轮修复全员"
      let terminal = makeTerminal(cols: 43, feed: raw)
      switch TerminalFileTap.resolveSingleTap(in: terminal, hit: Position(col: 9, row: 1)) {
      case .openFile(let tap):
        guard let ref = tap.reference() else { return ["expected parsed reference"] }
        var problems: [String] = []
        if ref.path != "/repo/scripts/evolution-loop/summary.mts" { problems.append("path \(ref.path)") }
        if ref.line != 279 { problems.append("line \(String(describing: ref.line))") }
        return problems
      case let other:
        return ["expected .openFile, got \(other)"]
      }
    })

    // 3. Unsupported local file:// extension (.lock) on cell 0 AND tmux-truncated non-first cell:
    //    must route to .openFile with unsupportedFileURLTarget (NEVER .incompleteLink or silent .passthrough).
    results.append(runCase("osc8-tmux-truncated-unsupported-extension") {
      let uri = "file:///repo/uv.lock#L10-L20"
      let raw = "  " + osc8(uri, first: "u", rest: "v.lock:10-20") + " 已更新"
      let terminal = makeTerminal(cols: 43, feed: raw)
      var problems: [String] = []
      for (label, pos) in [("first-cell", Position(col: 2, row: 0)),
                           ("nonfirst-cell", Position(col: 6, row: 0))] {
        switch TerminalFileTap.resolveSingleTap(in: terminal, hit: pos) {
        case .openFile(let tap):
          if tap.reference() != nil { problems.append("\(label): expected nil supported reference") }
          guard let unsupported = tap.unsupportedFileURLTarget() else {
            problems.append("\(label): expected unsupportedFileURLTarget")
            continue
          }
          if unsupported.path != "/repo/uv.lock" || unsupported.line != 10 || unsupported.column != 1 {
            problems.append("\(label): target \(unsupported)")
          }
        case let other:
          problems.append("\(label): expected .openFile, got \(other)")
        }
      }
      return problems
    })

    // 4. Unsupported extensionless file (Makefile) with tmux-truncated OSC 8
    results.append(runCase("osc8-tmux-truncated-unsupported-extensionless") {
      let uri = "file:///repo/Makefile#L15"
      let raw = "  " + osc8(uri, first: "M", rest: "akefile:15")
      let terminal = makeTerminal(cols: 43, feed: raw)
      switch TerminalFileTap.resolveSingleTap(in: terminal, hit: Position(col: 5, row: 0)) {
      case .openFile(let tap):
        guard tap.reference() == nil, let target = tap.unsupportedFileURLTarget() else {
          return ["expected unsupportedFileURLTarget for Makefile"]
        }
        return target.path == "/repo/Makefile" && target.line == 15 ? [] : ["target \(target)"]
      case let other:
        return ["expected .openFile, got \(other)"]
      }
    })

    // 5. Unsupported local file:// must NOT bleed across whitespace onto unrelated underlined text
    results.append(runCase("osc8-unsupported-no-whitespace-bleed") {
      let uri = "file:///repo/uv.lock"
      let raw = "  " + osc8(uri, first: "u", rest: "v.lock unrelated")
      let terminal = makeTerminal(cols: 43, feed: raw)
      switch TerminalFileTap.resolveSingleTap(in: terminal, hit: Position(col: 12, row: 0)) {
      case .openFile:
        return ["unrelated token after space must not inherit file:///repo/uv.lock"]
      case .incompleteLink, .passthrough, .openWrappedURL:
        return []
      }
    })

    // 6. Local directory file:///repo/scripts/ must never trigger misleading web .incompleteLink alert
    results.append(runCase("osc8-tmux-truncated-directory-not-incomplete-link") {
      let uri = "file:///repo/scripts/"
      let raw = "  " + osc8(uri, first: "s", rest: "cripts/")
      let terminal = makeTerminal(cols: 43, feed: raw)
      var problems: [String] = []
      for (label, pos) in [("first-cell", Position(col: 2, row: 0)),
                           ("nonfirst-cell", Position(col: 5, row: 0))] {
        switch TerminalFileTap.resolveSingleTap(in: terminal, hit: pos) {
        case .passthrough:
          break
        case let other:
          problems.append("\(label): expected .passthrough, got \(other)")
        }
      }
      return problems
    })

    // 7. Complete https:// OSC 8 passes through to SwiftTerm's requestOpenLink (browser)
    results.append(runCase("osc8-complete-https-passes-through") {
      let raw = "  " + fullOsc8("https://example.com/docs", label: "Example Docs")
      let terminal = makeTerminal(cols: 43, feed: raw)
      switch TerminalFileTap.resolveSingleTap(in: terminal, hit: Position(col: 10, row: 0)) {
      case .passthrough:
        return []
      case let other:
        return ["expected .passthrough for complete https OSC 8, got \(other)"]
      }
    })

    // 8. Truncated underlined https:// without parenthesized URL still surfaces .incompleteLink
    results.append(runCase("osc8-tmux-truncated-https-incomplete-link") {
      let raw = "  " + osc8("https://example.com/very-long-url", first: "E", rest: "xample Link")
      let terminal = makeTerminal(cols: 43, feed: raw)
      switch TerminalFileTap.resolveSingleTap(in: terminal, hit: Position(col: 10, row: 0)) {
      case .incompleteLink:
        return []
      case let other:
        return ["expected .incompleteLink for truncated https OSC 8, got \(other)"]
      }
    })

    // 9. Earlier file:// OSC 8 never hijacks a following plain-text https:// URL on the same underline style
    results.append(runCase("osc8-file-does-not-hijack-https") {
      let raw = "  " + osc8("file:///repo/README.md", first: "R", rest: "EADME.md https://example.com/page")
      let terminal = makeTerminal(cols: 60, feed: raw)
      switch TerminalFileTap.resolveSingleTap(in: terminal, hit: Position(col: 20, row: 0)) {
      case .openFile(let tap):
        return ["https token was hijacked by file:// (\(String(describing: tap.explicit)))"]
      case .passthrough, .openWrappedURL, .incompleteLink:
        return []
      }
    })

    // 10. Non-local file://other-host/ is rejected by continuedFileLink and unsupportedFileURLTarget
    results.append(runCase("osc8-remote-host-file-rejected") {
      let raw = "  " + osc8("file://other-host/repo/README.md", first: "R", rest: "EADME.md")
      let terminal = makeTerminal(cols: 43, feed: raw)
      guard let tap = TerminalFileTap.capture(terminal, hit: Position(col: 2, row: 0), filesOnly: false) else {
        return ["expected tap capture"]
      }
      if tap.reference() != nil || tap.unsupportedFileURLTarget() != nil {
        return ["remote file:// host must be rejected"]
      }
      return []
    })

    // 11. Hard-wrapped parenthesized https:// URL without OSC 8 yields .openWrappedURL(.candidate)
    results.append(runCase("wrapped-parenthesized-https-candidate") {
      let raw = "(https://example.com/a/b/c/d/e/f/g/h/i/j/k/\r\nl/m/n)"
      let terminal = makeTerminal(cols: 43, feed: raw)
      switch TerminalFileTap.resolveSingleTap(in: terminal, hit: Position(col: 2, row: 1)) {
      case .openWrappedURL(.candidate(let target)):
        return target == "https://example.com/a/b/c/d/e/f/g/h/i/j/k/l/m/n" ? [] : ["target \(target)"]
      case let other:
        return ["expected .openWrappedURL(.candidate), got \(other)"]
      }
    })

    // 12. Plain-text 43-col hard-wrapped `:279-308` without OSC 8 opens summary.mts at line 279
    results.append(runCase("plain-43col-wrapped-line-range") {
      let raw = "      scripts/evolution-loop/summary.mts\r\n"
        + "      :279-308：当本轮修复全员"
      let terminal = makeTerminal(cols: 43, feed: raw)
      switch TerminalFileTap.resolveSingleTap(in: terminal, hit: Position(col: 8, row: 1)) {
      case .openFile(let tap):
        guard let ref = tap.reference() else { return ["expected reference"] }
        return ref.path == "scripts/evolution-loop/summary.mts" && ref.line == 279 ? [] : ["got \(ref)"]
      case let other:
        return ["expected .openFile, got \(other)"]
      }
    })

    // 13. Plain-text 43-col 8-row narrow table cell resolves full path from row 4 and row 7
    results.append(runCase("plain-43col-narrow-8row-table") {
      let rows = [
        "   进化修 │ scripts │ ALL    │ AEL-009",
        "   复校验 │ /verify │ PASS   │ 走真实",
        "          │ /evolut │        │ 回归",
        "          │ ion-loo │        │",
        "          │ p/repai │        │",
        "          │ r-pr-de │        │",
        "          │ ploy.mt │        │",
        "          │ s       │        │",
      ]
      let terminal = makeTerminal(cols: 43, feed: rows.joined(separator: "\r\n"))
      var problems: [String] = []
      for (label, pos) in [("row4", Position(col: 13, row: 4)), ("row7", Position(col: 12, row: 7))] {
        switch TerminalFileTap.resolveSingleTap(in: terminal, hit: pos) {
        case .openFile(let tap):
          if tap.reference()?.path != "scripts/verify/evolution-loop/repair-pr-deploy.mts" {
            problems.append("\(label): got \(String(describing: tap.reference()))")
          }
        case let other:
          problems.append("\(label): expected .openFile, got \(other)")
        }
      }
      return problems
    })

    // 14. Plain-text Chinese prose word after fullwidth punctuation is not glued to next-line file
    results.append(runCase("plain-43col-chinese-prose-not-glued") {
      let raw = "  issue_not_ready_for_confirmation。另外\r\n"
        + "  validation.ts L33-L37 限制"
      let terminal = makeTerminal(cols: 43, feed: raw)
      switch TerminalFileTap.resolveSingleTap(in: terminal, hit: Position(col: 5, row: 1)) {
      case .openFile(let tap):
        return tap.reference()?.path == "validation.ts" ? [] : ["got \(String(describing: tap.reference()))"]
      case let other:
        return ["expected .openFile, got \(other)"]
      }
    })

    let failures = results.filter { !$0.problems.isEmpty }
    print("\n\(results.count - failures.count)/\(results.count) SwiftTerm OSC 8 / tap scenarios passed.")
    if !failures.isEmpty {
      for item in failures {
        FileHandle.standardError.write("✗ \(item.id): \(item.problems.joined(separator: "; "))\n".data(using: .utf8)!)
      }
      exit(1)
    }
  }
}
