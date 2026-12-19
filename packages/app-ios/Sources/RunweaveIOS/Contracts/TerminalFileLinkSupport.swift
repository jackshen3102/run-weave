import Foundation

// Terminal file link contracts without SwiftTerm/UIKit dependencies, so the corpus
// verifier can compile this file directly with `swiftc -parse-as-library`.
// Mirrors packages/shared/src/terminal/file-link.ts and preview-core.ts.

// Mirrors shared/terminal/preview-core.ts isSupportedTerminalFileLinkPath.
// The Files browser still supports generic text; terminal detection is conservative.
private let terminalFileLinkExtensions: Set<String> = [
  "png", "jpg", "jpeg", "gif", "webp", "avif", "mp4", "m4v", "mov", "webm", "pdf",
  "ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs", "json", "md", "mdx",
  "css", "scss", "less", "html", "htm", "xml", "svg", "yaml", "yml",
  "py", "pyi", "go", "rs", "rb", "java", "kt", "swift", "c", "cpp", "h", "hpp",
  "cs", "sh", "bash", "zsh", "sql", "graphql", "gql", "toml", "dockerfile",
  "lua", "php", "r", "vue", "txt", "log", "csv", "tsv", "ini", "conf",
]

func isSupportedTerminalFileLinkPath(_ path: String) -> Bool {
  guard !path.hasSuffix("/"), !path.hasSuffix("\\") else { return false }
  let basename = path.replacingOccurrences(of: "\\", with: "/").components(separatedBy: "/").last ?? ""
  guard let dot = basename.lastIndex(of: "."), dot != basename.startIndex else { return false }
  return terminalFileLinkExtensions.contains(String(basename[basename.index(after: dot)...]).lowercased())
}

/// Display rows a client sends above the clicked reference.
let terminalFileLinkContextLines = 6

/// Snapshot at click time, clipped to the source pane. Lines are oldest first.
struct TerminalFileLinkContext: Equatable {
  let linePrefix: String
  let precedingLines: [String]
}

struct TerminalFileCandidate: Decodable, Identifiable {
  let path: String
  let absolutePath: String
  let base: String
  /// `direct`, `wrapped` or `project-fallback`; older Backends omit it.
  var matchKind: String? = nil
  var id: String { absolutePath }
}

struct TerminalFileResolution: Decodable { let candidates: [TerminalFileCandidate] }

struct TerminalFilePanel: Decodable {
  struct Geometry: Decodable {
    let paneLeft: Int
    let paneTop: Int
    let paneWidth: Int
    let paneHeight: Int
    let windowWidth: Int
    let windowHeight: Int
  }
  let panelId: String
  let tmuxPaneId: String?
  let geometry: Geometry?
}
struct TerminalFileWorkspace: Decodable {
  let activePanelId: String?
  let panels: [TerminalFilePanel]
}

/// Auto-open only one non-fallback candidate from an unambiguous reference.
func shouldAutoOpenTerminalFile(
  _ candidates: [TerminalFileCandidate],
  ambiguous: Bool = false
) -> Bool {
  !ambiguous && candidates.count == 1 && candidates[0].matchKind != "project-fallback"
}

struct TerminalFileLinkErrorDetails: Decodable, Equatable {
  let requestedPath: String
  let triedPaths: [String]
  var fallbackTimedOut: Bool? = nil
}

private let gitOctalEscapeRegex = try! NSRegularExpression(pattern: #"\\[0-7]{3}"#)
private let edgeQuoteRegex = try! NSRegularExpression(pattern: #"^["'`]|["'`]$"#)
private let quotedGitDiffHeaderRegex = try! NSRegularExpression(
  pattern: #"(?:^|[\s│┃▎▏▌▐>|/\\:*)\]])([+-]?)(?:---|\+\+\+|diff\s+--git(?:\s+(?:"[^"]+"|\S+))?)\s+$"#
)

/// Decode Git C-style octal-escaped UTF-8 bytes inside a double-quoted path (core.quotePath=true).
func unescapeGitQuotedPath(_ raw: String) -> String {
  let ns = raw as NSString
  guard gitOctalEscapeRegex.firstMatch(in: raw, range: NSRange(location: 0, length: ns.length)) != nil else {
    return raw
  }
  let input = Array(raw.utf8)
  var bytes: [UInt8] = []
  bytes.reserveCapacity(input.count)
  var i = 0
  while i < input.count {
    if input[i] == 0x5C, i + 1 < input.count {
      if i + 3 < input.count,
        (0x30...0x37).contains(input[i + 1]),
        (0x30...0x37).contains(input[i + 2]),
        (0x30...0x37).contains(input[i + 3]) {
        let value = Int(input[i + 1] - 0x30) * 64 + Int(input[i + 2] - 0x30) * 8 + Int(input[i + 3] - 0x30)
        guard value <= 255 else { return raw }
        bytes.append(UInt8(value))
        i += 4
        continue
      }
      let mapped: UInt8? = switch input[i + 1] {
      case 0x22: 0x22
      case 0x5C: 0x5C
      case 0x74: 0x09
      case 0x6E: 0x0A
      case 0x72: 0x0D
      default: nil
      }
      if let mapped {
        bytes.append(mapped)
        i += 2
        continue
      }
    }
    bytes.append(input[i])
    i += 1
  }
  return String(bytes: bytes, encoding: .utf8) ?? raw
}

func unwrapTerminalFileOuterQuotes(_ raw: String) -> String {
  guard raw.count >= 2, let first = raw.first, "\"'`".contains(first), raw.last == first else { return raw }
  let inner = String(raw.dropFirst().dropLast())
  return first == "\"" ? unescapeGitQuotedPath(inner) : inner
}

func stripTerminalFileEdgeQuotes(_ raw: String) -> String {
  if raw.count >= 2, raw.hasPrefix("\""), raw.hasSuffix("\"") {
    return unescapeGitQuotedPath(String(raw.dropFirst().dropLast()))
  }
  return edgeQuoteRegex.stringByReplacingMatches(
    in: raw, range: NSRange(location: 0, length: (raw as NSString).length), withTemplate: "")
}

func isQuotedGitDiffHeaderPrefix(_ prefix: String) -> Bool {
  quotedGitDiffHeaderRegex.firstMatch(in: prefix, range: NSRange(location: 0, length: (prefix as NSString).length)) != nil
}
