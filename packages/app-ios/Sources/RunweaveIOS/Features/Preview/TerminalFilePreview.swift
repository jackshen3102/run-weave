import SwiftUI

struct TerminalFilePreview: View {
  enum Source {
    case terminal(TerminalFileTap)
    case link(TerminalFileReference, panelID: String?)
  }
  @ObservedObject var session: AppSession
  let terminalID: String
  let projectID: String
  let source: Source
  let close: () -> Void
  @ObservedObject var model: ProjectChangesModel
  @State private var candidates: [TerminalFileCandidate] = []
  @State private var ambiguousSplit = false
  @State private var primaryMatched = true
  @State private var reference: TerminalFileReference?
  @State private var selected: TerminalFileCandidate?
  @State private var failure: Failure?
  @State private var loading = true
  @State private var copied = false

  /// Reason plus the path the client actually extracted and the paths the server tried.
  struct Failure {
    let reason: String
    var extractedPath: String? = nil
    var triedPaths: [String] = []
  }

  var body: some View {
    NavigationView {
      Group {
        if let selected {
          FilePreview(session: session, projectID: projectID,
            file: SelectedFile(path: selected.path, readonly: selected.base == "filesystem"), model: model,
            targetLine: reference?.line, targetColumn: reference?.column, onClose: close)
        } else if let failure {
          failureView(failure)
        } else if loading {
          ProgressView("正在查找文件…")
        } else {
          List {
            if !candidates.isEmpty, candidates.allSatisfy({ $0.matchKind == "project-fallback" }) {
              let isBareFilename = reference.map {
                !$0.path.contains("/") && !$0.path.contains("\\") && !$0.path.hasPrefix("~")
              } ?? false
              Text(isBareFilename
                ? "该文件名不含目录路径，请确认要打开哪个项目文件"
                : "未在原路径找到文件，以下为当前项目内按文件名匹配的候选，请确认是否打开")
                .font(.footnote).foregroundColor(.orange)
                .accessibilityIdentifier("terminal-file-link-fallback-notice")
            } else if !candidates.isEmpty, ambiguousSplit, !primaryMatched {
              Text("未找到折行拼接后的完整路径，请确认是否打开单行路径")
                .font(.footnote).foregroundColor(.orange)
                .accessibilityIdentifier("terminal-file-link-fallback-notice")
            } else if !candidates.isEmpty, ambiguousSplit {
              Text("该折行路径可能对应拼接前或拼接后的文件，请确认要打开哪一个")
                .font(.footnote).foregroundColor(.orange)
                .accessibilityIdentifier("terminal-file-link-fallback-notice")
            } else if candidates.contains(where: { $0.matchKind == "project-fallback" }) {
              Text("项目内存在多个同名文件，请确认要打开哪一个")
                .font(.footnote).foregroundColor(.orange)
                .accessibilityIdentifier("terminal-file-link-fallback-notice")
            }
            ForEach(candidates) { candidate in
              Button { selected = candidate } label: {
                VStack(alignment: .leading, spacing: 4) {
                  Text(candidate.path)
                  Text(candidate.absolutePath).font(.caption).foregroundColor(.secondary)
                }
              }
            }
          }
        }
      }
      .navigationTitle(selected == nil ? "选择文件" : (selected!.path as NSString).lastPathComponent)
      .toolbar { ToolbarItem(placement: .cancellationAction) { Button("关闭", action: close) } }
    }
    .navigationViewStyle(.stack)
    .task { await resolve() }
  }

  private func failureView(_ failure: Failure) -> some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 12) {
        Text(failure.reason).foregroundColor(.primary)
        if let path = failure.extractedPath {
          VStack(alignment: .leading, spacing: 4) {
            Text("提取路径").font(.caption).foregroundColor(.secondary)
            Text(path).font(.system(.footnote, design: .monospaced)).textSelection(.enabled)
          }
          if !failure.triedPaths.isEmpty {
            VStack(alignment: .leading, spacing: 4) {
              Text("已尝试路径").font(.caption).foregroundColor(.secondary)
              ForEach(failure.triedPaths.prefix(3), id: \.self) { item in
                Text(item).font(.system(.caption, design: .monospaced)).foregroundColor(.secondary)
              }
            }
          }
          Button(copied ? "已复制" : "复制路径") {
            UIPasteboard.general.string = path
            copied = true
          }
          .accessibilityIdentifier("terminal-file-link-copy-path")
        }
      }
      .frame(maxWidth: .infinity, alignment: .leading)
      .padding()
    }
    .accessibilityIdentifier("terminal-file-link-error")
  }

  private static func display(_ reference: TerminalFileReference) -> String {
    display(path: reference.path, line: reference.line, column: reference.column)
  }

  private static func display(path: String, line: Int?, column: Int?) -> String {
    guard let line else { return path }
    return path + ":\(line)" + ((column ?? 1) > 1 ? ":\(column!)" : "")
  }

  private func resolve() async {
    guard let api = session.api else { failure = Failure(reason: "当前连接不可用"); loading = false; return }
    do {
      var panelID: String?
      var target: TerminalFileReference?
      switch source {
      case .link(let reference, let id):
        target = reference
        panelID = id
      case .terminal(let tap):
        if tap.reference() == nil, let unsupported = tap.unsupportedFileURLTarget() {
          failure = Failure(
            reason: TerminalFileLinkResolutionError.reason(code: "terminal_file_link_unsupported_format")!,
            extractedPath: Self.display(path: unsupported.path, line: unsupported.line, column: unsupported.column))
          loading = false
          return
        }
        let workspace = try await api.terminalFileWorkspace(terminalID: terminalID)
        try Task.checkCancellation()
        target = tap.reference()
        if workspace.panels.count > 1 {
          if let sourcePaneId = tap.sourcePaneId, !sourcePaneId.isEmpty {
            let matched = workspace.panels.first(where: { $0.tmuxPaneId == sourcePaneId })
              ?? workspace.panels.first(where: { $0.panelId == workspace.activePanelId })
              ?? workspace.panels.first
            panelID = matched?.panelId
          } else {
            guard let panel = workspace.panels.first(where: { panel in
              guard let g = panel.geometry, g.windowWidth == tap.cols, g.windowHeight <= tap.rows else { return false }
              return tap.col >= g.paneLeft && tap.col < g.paneLeft + g.paneWidth
                && tap.viewportRow >= g.paneTop && tap.viewportRow < g.paneTop + g.paneHeight
            }) else { failure = Failure(reason: "终端分屏布局已变化，请重新点击文件。"); loading = false; return }
            panelID = panel.panelId
            target = tap.reference(geometry: panel.geometry)
          }
        } else if let id = workspace.panels.first?.panelId, id != "default" { panelID = id }
      }
      guard let target else { failure = Failure(reason: "无法识别此文件路径。"); loading = false; return }
      reference = target
      let hasAlternatePath = target.alternatePath != nil && target.alternatePath != target.path
      ambiguousSplit = hasAlternatePath
      let merged: [TerminalFileCandidate]
      if let alternatePath = target.alternatePath, alternatePath != target.path {
        var collected: [TerminalFileCandidate] = []
        var primaryError: Error?
        var primaryFound = false
        do {
          let primary = try await api.resolveTerminalFile(projectID: projectID, terminalID: terminalID,
            path: target.path, panelID: panelID, context: target.context)
          primaryFound = !primary.candidates.isEmpty
          collected.append(contentsOf: primary.candidates)
        } catch is CancellationError { throw CancellationError() } catch { primaryError = error }
        try Task.checkCancellation()
        do {
          let secondary = try await api.resolveTerminalFile(projectID: projectID, terminalID: terminalID,
            path: alternatePath, panelID: panelID, context: target.context)
          for item in secondary.candidates where !collected.contains(where: { $0.absolutePath == item.absolutePath }) {
            collected.append(item)
          }
        } catch is CancellationError { throw CancellationError() } catch { if primaryError == nil { primaryError = error } }
        try Task.checkCancellation()
        if collected.isEmpty, let primaryError { throw primaryError }
        primaryMatched = primaryFound
        merged = collected
      } else {
        let response = try await api.resolveTerminalFile(projectID: projectID, terminalID: terminalID,
          path: target.path, panelID: panelID, context: target.context)
        try Task.checkCancellation()
        primaryMatched = !response.candidates.isEmpty
        merged = response.candidates
      }
      candidates = merged
      // Project-wide name matches and ambiguous extension splits always need confirmation.
      if shouldAutoOpenTerminalFile(candidates, ambiguous: hasAlternatePath) { selected = candidates[0] }
      else if candidates.isEmpty {
        failure = Failure(reason: TerminalFileLinkResolutionError.reason(code: "terminal_file_link_not_found")!,
          extractedPath: Self.display(target))
      }
      loading = false
    } catch is CancellationError {} catch {
      // Map only the server `code`; without one, show the server message. Never guess from the status.
      let extracted = reference.map(Self.display)
      if let resolution = error as? TerminalFileLinkResolutionError {
        failure = Failure(reason: resolution.errorDescription ?? displayError(error),
          extractedPath: extracted, triedPaths: resolution.details?.triedPaths ?? [])
      } else {
        failure = Failure(reason: displayError(error), extractedPath: extracted)
      }
      loading = false
    }
  }
}
