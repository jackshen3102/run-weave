import Clarity
import SwiftUI

struct FilesView: View {
  @ObservedObject var session: AppSession
  let projectID: String
  let active: Bool
  @ObservedObject var model: ProjectChangesModel
  @State private var path = ""
  @State private var query = ""
  @State private var directory: PreviewDirectory?
  @State private var search: PreviewSearch?
  @State private var selected: SelectedFile?
  @State private var showingPreview = false
  @State private var previewID = UUID()
  @FocusState private var searchFocused: Bool
  @State private var failure: String?
  @State private var loading = false
  @State private var loadID = UUID()
  @State private var mutation: PreviewMutation?

  private var trimmedQuery: String { query.trimmingCharacters(in: .whitespacesAndNewlines) }
  private var isSearching: Bool { !trimmedQuery.isEmpty }
  private var directoryRequestID: String { "\(active):dir:\(path):\(isSearching):\(model.mutationRevision)" }
  private var searchRequestID: String { "\(active):search:\(trimmedQuery):\(model.mutationRevision)" }

  var body: some View {
    VStack(spacing: 6) {
      HStack(spacing: 6) {
        Image(systemName: "magnifyingglass")
          .font(.footnote)
          .foregroundColor(.secondary)
        TextField("搜索文件", text: $query)
          .autocapitalization(.none)
          .disableAutocorrection(true)
          .submitLabel(.search)
          .focused($searchFocused)
          .clarityMask()
        if !query.isEmpty {
          Button {
            query = ""
          } label: {
            Image(systemName: "xmark.circle.fill")
              .foregroundColor(.secondary)
          }
          .buttonStyle(.plain)
          .accessibilityLabel("清除搜索")
        }
      }
      .padding(.horizontal, 10)
      .padding(.vertical, 7)
      .background(Color(uiColor: .secondarySystemBackground), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
      .padding(.horizontal)

      if isSearching {
        HStack(spacing: 6) {
          if loading { ProgressView().controlSize(.small) }
          Text("全局搜索（整个项目）")
            .font(.caption)
            .foregroundColor(.secondary)
          Spacer(minLength: 4)
          Button("返回目录") {
            query = ""
            searchFocused = false
          }
          .font(.caption.weight(.medium))
        }
        .padding(.horizontal)
      } else {
        let parts = Array(path.split(separator: "/").enumerated())
        ScrollViewReader { proxy in
          ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 4) {
              if loading { ProgressView().controlSize(.small) }
              Button {
                path = ""
                query = ""
              } label: {
                Text("root")
                  .font(.subheadline.weight(parts.isEmpty ? .semibold : .regular))
                  .foregroundColor(parts.isEmpty ? .primary : .accentColor)
              }
              .id("crumb-root")
              ForEach(parts, id: \.offset) { part in
                let isCurrent = part.offset == parts.count - 1
                Text("/")
                  .font(.caption)
                  .foregroundColor(.secondary)
                Button {
                  path = parts.prefix(part.offset + 1).map { String($0.element) }.joined(separator: "/")
                  query = ""
                } label: {
                  Text(String(part.element))
                    .font(.subheadline.weight(isCurrent ? .semibold : .regular))
                    .foregroundColor(isCurrent ? .primary : .accentColor)
                }
                .id("crumb-\(part.offset)")
              }
              Color.clear.frame(width: 1, height: 1).id("crumb-tail")
            }
            .padding(.horizontal)
          }
          .onChange(of: path) { _ in
            withAnimation(.easeOut(duration: 0.2)) {
              proxy.scrollTo("crumb-tail", anchor: .trailing)
            }
          }
        }
      }
      if let failure { Text(failure).foregroundColor(.red).font(.caption).padding(.horizontal) }
      List {
        if !isSearching {
          ForEach(
            (directory?.entries ?? []).sorted { left, right in
              left.kind != right.kind
                ? left.kind == "directory"
                : left.basename.localizedStandardCompare(right.basename) == .orderedAscending
            }
          ) { entry in
            Button {
              if entry.kind == "directory" {
                path = entry.path
              } else {
                open(SelectedFile(path: entry.path))
              }
            } label: {
              HStack(spacing: 8) {
                Image(systemName: entry.kind == "directory" ? "folder.fill" : "doc")
                  .foregroundColor(entry.kind == "directory" ? .accentColor : .secondary)
                  .frame(width: 20)
                Text(entry.basename)
                  .foregroundColor(.primary)
                  .lineLimit(1)
                Spacer(minLength: 6)
                if let change = change(entry.path) {
                  statusPill(change.1)
                }
                if entry.kind == "directory" {
                  Image(systemName: "chevron.right")
                    .font(.caption.weight(.semibold))
                    .foregroundColor(Color(uiColor: .tertiaryLabel))
                }
              }
            }
            .swipeActions(edge: .trailing, allowsFullSwipe: false) {
              if entry.kind == "file" {
                Button(role: .destructive) {
                  mutation = .delete(path: entry.path)
                } label: {
                  Label("删除", systemImage: "trash")
                }
                .disabled(model.mutating)
              }
            }
            .contextMenu {
              if entry.kind == "file" {
                Button("删除文件", role: .destructive) { mutation = .delete(path: entry.path) }
                  .disabled(model.mutating)
              }
            }
          }
          if directory?.entries.isEmpty == true { Text("此目录为空").foregroundColor(.secondary) }
          if directory?.truncated == true {
            Text("目录结果已截断（最多 400 项），可搜索文件缩小范围")
              .font(.caption)
              .foregroundColor(.secondary)
          }
        } else {
          ForEach(search?.items ?? []) { item in
            let status = item.gitStatus ?? change(item.path)?.1
            Button {
              open(SelectedFile(path: item.path))
            } label: {
              HStack(spacing: 8) {
                VStack(alignment: .leading, spacing: 2) {
                  Text(item.basename)
                    .font(.subheadline.weight(.medium))
                    .foregroundColor(.primary)
                    .lineLimit(1)
                  if !item.dirname.isEmpty {
                    Text(item.dirname)
                      .font(.caption)
                      .foregroundColor(.secondary)
                      .lineLimit(1)
                      .truncationMode(.middle)
                  }
                }
                Spacer(minLength: 6)
                if let status, !status.isEmpty {
                  statusPill(status)
                }
              }
            }
            .swipeActions(edge: .trailing, allowsFullSwipe: false) {
              Button(role: .destructive) {
                mutation = .delete(path: item.path)
              } label: {
                Label("删除", systemImage: "trash")
              }
              .disabled(model.mutating)
            }
            .contextMenu {
              Button("删除文件", role: .destructive) { mutation = .delete(path: item.path) }
                .disabled(model.mutating)
            }
          }
          if search?.items.isEmpty == true { Text("没有匹配文件").foregroundColor(.secondary) }
          if search?.truncated == true {
            Text("搜索结果已截断（最多 50 项）")
              .font(.caption)
              .foregroundColor(.secondary)
          }
        }
      }
      .interactiveScrollDismissesKeyboard()
      .refreshable { await load(force: true) }
    }
    .modifier(PreviewMutationConfirmation(model: model, target: $mutation))
    .task(id: directoryRequestID) {
      guard active, !isSearching else { return }
      await load()
    }
    .task(id: searchRequestID) {
      guard active, isSearching else { return }
      do { try await Task.sleep(nanoseconds: 200_000_000) } catch { return }
      await load()
    }
    .background {
      NavigationLink(isActive: $showingPreview) {
        if let selected {
          FilePreview(
            session: session, projectID: projectID, file: selected, model: model,
            relatedChange: change(selected.path).map {
              SelectedFile(path: selected.path, changeKind: $0.0, changeStatus: $0.1)
            }
          ).id(previewID).mobileAnalyticsScreen(.filePreview)
        }
      } label: {
        EmptyView()
      }
      .hidden()
    }
  }
  private func open(_ file: SelectedFile) {
    searchFocused = false
    // Retain the destination through the native pop animation; refresh on the next open.
    selected = file
    previewID = UUID()
    showingPreview = true
  }
  private func change(_ path: String) -> (String, String)? {
    if let item = model.changes?.working.first(where: { $0.path == path }) {
      return ("working", item.status)
    }
    if let item = model.changes?.staged.first(where: { $0.path == path }) {
      return ("staged", item.status)
    }
    return nil
  }
  private func load(force: Bool = false) async {
    let request = UUID()
    loadID = request
    loading = true
    failure = nil
    defer { if !Task.isCancelled, loadID == request { loading = false } }
    do {
      let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
      if let api = session.api {
        if trimmed.isEmpty {
          let saved: PreviewDirectory? = await api.previewSnapshot(
            projectID: projectID,
            resource: "directory", query: ["path": path, "limit": "400"])
          guard !Task.isCancelled, loadID == request else { return }
          if let saved { directory = saved }
        } else {
          let saved: PreviewSearch? = await api.previewSnapshot(
            projectID: projectID,
            resource: "files/search", query: ["q": trimmed, "limit": "50"])
          guard !Task.isCancelled, loadID == request else { return }
          if let saved { search = saved }
        }
      }
      if trimmed.isEmpty {
        let value = try await session.withConnection {
          try await $0.directory(projectID: projectID, path: path, force: force)
        }
        guard !Task.isCancelled, loadID == request else { return }
        directory = value
      } else {
        let value = try await session.withConnection {
          try await $0.searchFiles(projectID: projectID, query: trimmed, force: force)
        }
        guard !Task.isCancelled, loadID == request else { return }
        search = value
      }
      guard !Task.isCancelled, loadID == request else { return }
      await model.refresh(force: force)
    } catch { if !Task.isCancelled, loadID == request { failure = previewError(error) } }
  }

  private func statusPill(_ status: String) -> some View {
    let color: Color = switch status.lowercased() {
    case "added", "untracked", "a", "?": .green
    case "deleted", "d": .red
    case "renamed", "copied", "r", "c": .blue
    case "modified", "m": .orange
    default: .orange
    }
    return Text(status)
      .font(.caption2.weight(.semibold))
      .foregroundColor(color)
      .padding(.horizontal, 6)
      .padding(.vertical, 2)
      .background(color.opacity(0.12), in: Capsule())
  }
}
