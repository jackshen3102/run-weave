import Foundation

struct PreviewEntry: Decodable, Identifiable {
  let kind: String
  let path: String
  let basename: String
  let dirname: String
  let sizeBytes: Int?
  var id: String { path }
}
struct PreviewDirectory: Decodable {
  let path: String
  let entries: [PreviewEntry]
  let truncated: Bool
}
struct PreviewSearch: Decodable {
  let items: [PreviewSearchItem]
  let truncated: Bool
}
struct PreviewSearchItem: Decodable, Identifiable {
  let path: String
  let basename: String
  let dirname: String
  let gitStatus: String?
  var id: String { path }
}
struct PreviewFile: Decodable {
  let path: String
  let absolutePath: String
  let language: String
  let content: String
  let sizeBytes: Int
  let readonly: Bool
  let base: String?
  let mtimeMs: Double?
}

struct VideoPreviewTicket: Decodable {
  let path: String
  let expiresIn: Int
  let mimeType: String
  let sizeBytes: Int64
}

struct HtmlPreviewTicket: Decodable {
  let path: String
  let expiresIn: Int
}
struct PreviewChange: Decodable, Identifiable, Equatable {
  let path: String
  let oldPath: String?
  let status: String
  var id: String { path }
}
struct PreviewChanges: Decodable {
  let staged: [PreviewChange]
  let working: [PreviewChange]
}
struct PreviewBranchCommitItem: Decodable, Identifiable, Equatable {
  let oid: String
  let shortOid: String
  let subject: String
  let authorName: String
  let committedAt: String
  var id: String { oid }
}
struct PreviewBranchChanges: Decodable {
  let state: String
  let reason: String?
  let baseRef: String?
  let baseOid: String?
  let mergeBaseOid: String?
  let headOid: String?
  let files: [PreviewChange]

  var unavailableDescription: String? {
    guard state == "unavailable" else { return nil }
    return describePreviewUnavailableReason(reason)
  }
}
struct PreviewBranchCommits: Decodable {
  let state: String
  let reason: String?
  let baseRef: String?
  let mergeBaseOid: String?
  let headOid: String?
  let truncated: Bool
  let commits: [PreviewBranchCommitItem]
  let selectedCommitOid: String?
  let files: [PreviewChange]

  var unavailableDescription: String? {
    guard state == "unavailable" else { return nil }
    return describePreviewUnavailableReason(reason)
  }
}

func describePreviewUnavailableReason(_ reason: String?) -> String {
  switch reason {
  case "not-repository":
    return "当前项目不是 Git 仓库"
  case "shallow-repository":
    return "浅克隆仓库（shallow repository）无法计算相对主分支的共同祖先"
  case "base-unavailable":
    return "无法解析远端主分支基准引用，请检查远端或项目主分支设置"
  case "no-merge-base":
    return "当前分支与主分支没有共同历史（no merge-base），无法对比"
  default:
    return "当前仓库状态暂不支持分支对比"
  }
}
struct PreviewContentSide: Decodable {
  let source: String
  let path: String
  let state: String
  let contentKind: String?
  let sizeBytes: Int?
  let mimeType: String?
  let version: String?

  var problem: String? {
    switch state {
    case "too-large": return "文件太大，无法预览"
    case "unsupported": return "此文件不支持内容预览"
    case "read-failed": return "读取文件失败，请重试"
    default: return nil
    }
  }
}
struct PreviewDiff: Decodable {
  let path: String
  let oldContent: String
  let newContent: String
  let status: String?
  let oldPath: String?
  let contentKind: String?
  let diffState: String?
  let oldSide: PreviewContentSide?
  let newSide: PreviewContentSide?

  var previewSide: PreviewContentSide? { status == "deleted" ? oldSide : newSide }
  var previewContent: String { status == "deleted" ? oldContent : newContent }
  var problem: String? {
    if contentKind == "image" { return previewSide?.problem }
    return newSide?.problem ?? oldSide?.problem
  }
  var versionLabel: String {
    let source = previewSide?.source
    let label: String
    switch source {
    case "index": label = "暂存版本"
    case "head": label = "已提交版本"
    case "merge-base": label = "主分支共同祖先版本"
    case "commit-parent": label = "提交前版本"
    case "commit": label = "该提交版本"
    default: label = "工作区版本"
    }
    return status == "deleted" ? "已删除 · 删除前版本 · " + label : label
  }
}
struct SelectedFile: Identifiable, Equatable {
  let path: String
  var changeKind: String?
  var changeStatus: String?
  var baseOid: String?
  var commitOid: String?
  var readonly = false
  var id: String {
    [changeKind ?? "file", baseOid ?? commitOid ?? "", path].joined(separator: ":")
  }
}

enum PreviewMutation {
  case delete(path: String, mtimeMs: Double? = nil)
  case reset(path: String, kind: String, status: String?)

  var path: String {
    switch self {
    case .delete(let path, _), .reset(let path, _, _): return path
    }
  }
  var title: String {
    switch self {
    case .delete: return "删除文件"
    case .reset(_, "staged", _): return "Reset · 取消暂存"
    case .reset: return "Reset · 丢弃修改"
    }
  }
  var message: String {
    let effect: String
    switch self {
    case .delete: effect = "将从电脑磁盘删除此文件，不会移入回收站。"
    case .reset(_, "staged", _): effect = "仅取消此文件的暂存，保留工作区文件内容。"
    case .reset(_, _, "untracked"): effect = "此文件尚未被 Git 跟踪，Reset 将直接删除文件，不会移入回收站。"
    case .reset: effect = "将此文件恢复到暂存区版本，丢弃未暂存的修改。"
    }
    return "\(path)\n\n\(effect)"
  }
}

func previewMutationError(_ error: Error) -> String {
  if case APIError.http(409) = error {
    return "操作未执行：文件或变更状态可能已变化，或项目路径不可用。请刷新后检查并重试。"
  }
  if case APIError.http(404) = error { return "文件已不存在，请刷新列表。" }
  if case APIError.http(403) = error { return "无法操作项目范围外的文件，或当前连接没有操作权限。" }
  if case APIError.http(400) = error { return "此操作只支持项目内的单个文件，不支持目录。" }
  return displayError(error)
}

func previewError(_ error: Error) -> String {
  if case APIError.http(409) = error { return "请先设置项目路径，再使用 Files 和 Changes" }
  if case APIError.http(413) = error { return "文件太大，无法预览" }
  if case APIError.http(415) = error { return "此二进制文件不支持预览" }
  return displayError(error)
}
func isPreviewImage(_ path: String) -> Bool {
  ["png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "avif"].contains(
    (path as NSString).pathExtension.lowercased())
}

func isPreviewVideo(_ path: String) -> Bool {
  ["mp4", "m4v", "mov", "webm"].contains((path as NSString).pathExtension.lowercased())
}

// Mirrors shared/terminal/preview-core.ts isSupportedTerminalFileLinkPath.
// The Files browser still supports generic text; terminal detection is conservative.
private let terminalFileLinkExtensions: Set<String> = [
  "png", "jpg", "jpeg", "gif", "webp", "avif", "mp4", "m4v", "mov", "webm",
  "ts", "tsx", "js", "jsx", "mjs", "cjs", "json", "md", "mdx",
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
struct TerminalFileCandidate: Decodable, Identifiable {
  let path: String
  let absolutePath: String
  let base: String
  var id: String { absolutePath }
}
struct TerminalFileResolution: Decodable { let candidates: [TerminalFileCandidate] }

struct TerminalFileLinkContext {
  let linePrefix: String
  let precedingLines: [String]
}
