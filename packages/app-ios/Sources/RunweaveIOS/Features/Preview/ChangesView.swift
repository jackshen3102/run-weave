import SwiftUI

struct ChangesView: View {
  @ObservedObject var session: AppSession
  let projectID: String
  let active: Bool
  @ObservedObject var model: ProjectChangesModel
  @State private var filter = "all"
  @State private var selected: SelectedFile?
  @State private var showingPreview = false
  @State private var previewID = UUID()
  @State private var viewed = Set<String>()
  @State private var mutation: PreviewMutation?

  private var branchLabel: String {
    if let baseRef = model.branchChanges?.baseRef ?? model.branchCommits?.baseRef {
      return "相对 \(baseRef)"
    }
    return "相对主分支"
  }

  private var branchScopePickerLabel: String {
    if let baseRef = model.branchChanges?.baseRef ?? model.branchCommits?.baseRef, baseRef.count <= 8 {
      return "相对 \(baseRef)"
    }
    return "相对主分支"
  }

  private var stagedItems: [PreviewChange] { model.changes?.staged ?? [] }
  private var workingItems: [PreviewChange] { model.changes?.working ?? [] }

  private var activeScopeLoading: Bool {
    switch model.scope {
    case "working": return model.loading
    case "branch": return model.branchLoading
    case "commits": return model.commitsLoading
    default: return false
    }
  }

  var body: some View {
    VStack(spacing: 6) {
      Picker(
        "变更模式",
        selection: Binding(
          get: { model.scope },
          set: { model.selectScope($0) }
        )
      ) {
        Text("未提交").tag("working")
        Text(branchScopePickerLabel).tag("branch")
        Text("本分支提交").tag("commits")
      }
      .pickerStyle(.segmented)
      .padding(.horizontal)
      .accessibilityIdentifier("changes-scope-picker")

      if model.scope == "working" {
        Picker("未提交分组", selection: $filter) {
          Text("全部 (\(stagedItems.count + workingItems.count))").tag("all")
          Text("已暂存 (\(stagedItems.count))").tag("staged")
          Text("未暂存 (\(workingItems.count))").tag("working")
        }
        .pickerStyle(.segmented)
        .padding(.horizontal)

        if model.loading && model.changes == nil { ProgressView() }
        if let failure = model.failure {
          errorBanner(model.changes == nil ? failure : "更新失败，显示上次结果：\(failure)")
        }
      } else if model.scope == "branch" {
        if model.branchLoading && model.branchChanges == nil { ProgressView() }
        if let failure = model.branchFailure {
          errorBanner(model.branchChanges == nil ? failure : "更新失败，显示上次结果：\(failure)")
        }
      } else if model.scope == "commits" {
        if model.commitsLoading && model.branchCommits == nil { ProgressView() }
        if let failure = model.commitsFailure {
          errorBanner(model.branchCommits == nil ? failure : "更新失败，显示上次结果：\(failure)")
        }
      }

      ScrollViewReader { scrollProxy in
      List {
        if model.scope == "working" {
          ForEach(["staged", "working"], id: \.self) { kind in
            if filter == "all" || filter == kind {
              let items = kind == "staged" ? stagedItems : workingItems
              if !items.isEmpty {
                Section(header: Text(kind == "staged" ? "已暂存 (\(items.count))" : "未暂存 (\(items.count))")) {
                  ForEach(items) { item in
                    let file = SelectedFile(path: item.path, changeKind: kind, changeStatus: item.status)
                    Button {
                      open(file)
                    } label: {
                      changeRow(item: item, isViewed: viewed.contains(file.id))
                    }
                    .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                      if item.status != "deleted" {
                        Button(role: .destructive) {
                          mutation = .delete(path: item.path)
                        } label: {
                          Label("删除", systemImage: "trash")
                        }
                        .disabled(model.mutating)
                      }
                      Button {
                        mutation = .reset(path: item.path, kind: kind, status: item.status)
                      } label: {
                        Label(kind == "staged" ? "取消暂存" : "丢弃", systemImage: "arrow.uturn.backward")
                      }
                      .tint(.orange)
                      .disabled(model.mutating)
                    }
                    .contextMenu {
                      Button(kind == "staged" ? "Reset · 取消暂存" : "Reset · 丢弃修改", role: .destructive) {
                        mutation = .reset(path: item.path, kind: kind, status: item.status)
                      }.disabled(model.mutating)
                      if item.status != "deleted" {
                        Button("删除文件", role: .destructive) { mutation = .delete(path: item.path) }
                          .disabled(model.mutating)
                      }
                    }
                  }
                }
              }
            }
          }
          if model.count == 0, model.failure == nil {
            VStack(alignment: .leading, spacing: 6) {
              Text("当前工作区暂无未提交变更")
              Text("若 Agent 已提交修改，可切换到上方「\(branchLabel)」或「本分支提交」只读审阅本分支改动。")
                .font(.caption)
                .foregroundColor(.secondary)
            }
            .padding(.vertical, 4)
          } else if filter == "staged", stagedItems.isEmpty {
            Text("暂无已暂存变更")
              .foregroundColor(.secondary)
          } else if filter == "working", workingItems.isEmpty {
            Text("暂无未暂存变更")
              .foregroundColor(.secondary)
          }
        } else if model.scope == "branch" {
          if let unavailable = model.branchChanges?.unavailableDescription {
            Section {
              Text(unavailable)
                .foregroundColor(.orange)
                .accessibilityIdentifier("changes-branch-unavailable")
            }
          } else if let branchChanges = model.branchChanges {
            Section(
              header: Text(
                "相对 \(branchChanges.baseRef ?? "主分支")"
                  + (branchChanges.mergeBaseOid.map { " · @\($0.prefix(7))" } ?? "")
                  + " · 只读"
              )
            ) {
              if branchChanges.files.isEmpty {
                Text("相对 \(branchChanges.baseRef ?? "主分支") 暂无变更")
                  .foregroundColor(.secondary)
              } else {
                ForEach(branchChanges.files) { item in
                  let file = SelectedFile(
                    path: item.path,
                    changeKind: "branch",
                    changeStatus: item.status,
                    baseOid: branchChanges.mergeBaseOid,
                    readonly: true
                  )
                  Button {
                    open(file)
                  } label: {
                    changeRow(item: item, isViewed: viewed.contains(file.id))
                  }
                }
              }
            }
          }
        } else if model.scope == "commits" {
          if let unavailable = model.branchCommits?.unavailableDescription {
            Section {
              Text(unavailable)
                .foregroundColor(.orange)
                .accessibilityIdentifier("changes-commits-unavailable")
            }
          } else if let branchCommits = model.branchCommits {
            Section(
              header: Text(
                "本分支提交 (\(branchCommits.commits.count)\(branchCommits.truncated ? "+" : ""))"
                  + (branchCommits.truncated ? " · 仅展示最近 50 个提交" : "")
              )
            ) {
              if branchCommits.commits.isEmpty {
                Text("相对 \(branchCommits.baseRef ?? "主分支") 暂无本分支独占提交")
                  .foregroundColor(.secondary)
              } else {
                ForEach(branchCommits.commits) { commit in
                  let isSelected = commit.oid == branchCommits.selectedCommitOid
                  Button {
                    model.selectCommit(commit.oid)
                    withAnimation(.easeOut(duration: 0.25)) {
                      scrollProxy.scrollTo("commit-files-section", anchor: .top)
                    }
                  } label: {
                    VStack(alignment: .leading, spacing: 3) {
                      HStack {
                        Text(commit.shortOid)
                          .font(.system(.caption, design: .monospaced))
                          .foregroundColor(.accentColor)
                        Text(commit.subject)
                          .font(.subheadline.weight(isSelected ? .semibold : .regular))
                          .foregroundColor(.primary)
                          .lineLimit(1)
                        Spacer()
                        if isSelected {
                          Image(systemName: "checkmark.circle.fill")
                            .foregroundColor(.accentColor)
                        }
                      }
                      HStack {
                        Text(commit.authorName)
                        Spacer()
                        Text(String(commit.committedAt.prefix(10)))
                      }
                      .font(.caption2)
                      .foregroundColor(.secondary)
                    }
                  }
                  .accessibilityIdentifier("branch-commit-\(commit.shortOid)")
                }
              }
            }
            if let selectedCommitOid = branchCommits.selectedCommitOid {
              Section {
                if model.commitsLoading {
                  HStack(spacing: 8) {
                    ProgressView().controlSize(.small)
                    Text("正在读取提交变更…").font(.caption).foregroundColor(.secondary)
                  }
                }
                if branchCommits.files.isEmpty && !model.commitsLoading {
                  Text("此提交在当前项目目录下无文件变更")
                    .foregroundColor(.secondary)
                } else {
                  ForEach(branchCommits.files) { item in
                    let file = SelectedFile(
                      path: item.path,
                      changeKind: "commit",
                      changeStatus: item.status,
                      commitOid: selectedCommitOid,
                      readonly: true
                    )
                    Button {
                      open(file)
                    } label: {
                      changeRow(item: item, isViewed: viewed.contains(file.id))
                    }
                  }
                }
              } header: {
                HStack(spacing: 6) {
                  Text("提交 \(selectedCommitOid.prefix(7)) 变更文件 · 只读")
                  if model.commitsLoading { ProgressView().controlSize(.small) }
                }
              }
              .id("commit-files-section")
            }
          }
        }
      }
      .refreshable { await model.refreshActiveScope(force: true) }
      }
    }
    .modifier(PreviewMutationConfirmation(model: model, target: $mutation))
    .onChange(of: model.mutationRevision) { _ in viewed.removeAll() }
    .task(id: "\(active):\(model.scope)") {
      if active {
        await model.refreshActiveScope()
      }
    }
    .background {
      NavigationLink(isActive: $showingPreview) {
        if let selected {
          FilePreview(
            session: session, projectID: projectID, file: selected, model: model,
            didLoad: { viewed.insert(selected.id) }
          ).id(previewID)
        }
      } label: {
        EmptyView()
      }
      .hidden()
    }
  }
  private func open(_ file: SelectedFile) {
    selected = file
    previewID = UUID()
    showingPreview = true
  }

  private func errorBanner(_ message: String) -> some View {
    HStack(spacing: 8) {
      Text(message)
        .foregroundColor(.red)
        .font(.caption)
        .frame(maxWidth: .infinity, alignment: .leading)
      Button("重试") {
        Task { await model.refreshActiveScope(force: true) }
      }
      .font(.caption.weight(.semibold))
      .buttonStyle(.bordered)
      .controlSize(.mini)
      .disabled(activeScopeLoading)
    }
    .padding(.horizontal)
  }

  private func changeRow(item: PreviewChange, isViewed: Bool) -> some View {
    let nsPath = item.path as NSString
    let basename = nsPath.lastPathComponent
    let dirname = nsPath.deletingLastPathComponent
    let statusColor = Self.statusColor(item.status)
    return HStack(spacing: 8) {
      VStack(alignment: .leading, spacing: 2) {
        Text(basename)
          .font(.subheadline.weight(.medium))
          .foregroundColor(.primary)
          .lineLimit(1)
        if !dirname.isEmpty {
          Text(dirname)
            .font(.caption)
            .foregroundColor(.secondary)
            .lineLimit(1)
            .truncationMode(.middle)
        }
        if let oldPath = item.oldPath, !oldPath.isEmpty, oldPath != item.path {
          Text("原：\(oldPath)")
            .font(.caption2)
            .foregroundColor(.secondary)
            .lineLimit(1)
            .truncationMode(.middle)
        }
      }
      Spacer(minLength: 6)
      Text(item.status)
        .font(.caption2.weight(.semibold))
        .foregroundColor(statusColor)
        .padding(.horizontal, 6)
        .padding(.vertical, 2)
        .background(statusColor.opacity(0.12), in: Capsule())
      if isViewed {
        Image(systemName: "checkmark")
          .font(.caption.weight(.semibold))
          .foregroundColor(.secondary)
      }
    }
  }

  private static func statusColor(_ status: String) -> Color {
    switch status.lowercased() {
    case "added", "untracked", "a", "?": return .green
    case "deleted", "d": return .red
    case "renamed", "copied", "r", "c": return .blue
    case "modified", "m": return .orange
    default: return .secondary
    }
  }
}
