import SwiftUI

struct SessionSearchView: View {
  @ObservedObject var session: AppSession
  @StateObject private var model = SessionSearchModel()
  @FocusState private var queryFocused: Bool
  @State private var filtersExpanded = false
  @State private var indexExpanded = false

  private var filterSummary: String {
    let providerLabel = model.provider.isEmpty ? "全部 Agent" : providerDisplayName(model.provider)
    let levelLabel = model.level == "work" ? "对话与操作" : model.level == "full" ? "含工具输出" : "对话"
    return model.others ? "\(providerLabel) · \(levelLabel) · 含后台" : "\(providerLabel) · \(levelLabel)"
  }

  private var indexSummary: String {
    guard let status = model.status else { return "原生记录索引" }
    return "原生记录索引 · \(indexStateLabel(status.state))"
  }

  private var canSearch: Bool {
    !model.loading && !model.projectID.isEmpty && !model.query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
  }

  var body: some View {
    List {
      Section {
        HStack(spacing: 8) {
          TextField("关键词、文件名或错误码", text: $model.query).autocorrectionDisabled()
            .textInputAutocapitalization(.never).submitLabel(.search)
            .focused($queryFocused)
            .onSubmit { triggerSearch() }
            .accessibilityIdentifier("session-search-query")
          if !model.query.isEmpty {
            Button {
              model.query = ""
              model.clear()
            } label: {
              Image(systemName: "xmark.circle.fill").foregroundColor(.secondary)
            }.buttonStyle(.borderless).accessibilityLabel("清除关键词")
          }
        }
        Picker("项目", selection: $model.projectID) {
          Text("全部项目（此电脑）").tag("all")
          ForEach((session.overview?.projects ?? []).filter { $0.path != nil }) { Text($0.name).tag($0.id) }
        }.accessibilityIdentifier("session-search-project")
        DisclosureGroup(isExpanded: $filtersExpanded) {
          Picker("Agent", selection: $model.provider) {
            Text("全部 Agent").tag("")
            Text("Codex").tag("codex"); Text("Pi").tag("pi"); Text("Claude").tag("claude"); Text("AGY").tag("agy")
          }
          Picker("内容", selection: $model.level) {
            Text("对话").tag("chat"); Text("对话与操作").tag("work"); Text("含工具输出").tag("full")
          }
          Toggle("包含后台、子 Agent 与审查记录", isOn: $model.others)
        } label: {
          HStack {
            Text("筛选条件")
            Spacer()
            Text(filterSummary).font(.caption).foregroundColor(.secondary).lineLimit(1)
          }
        }
        Button(action: triggerSearch) {
          if model.loading {
            HStack(spacing: 8) {
              ProgressView()
              Text("正在搜索…")
            }
          } else {
            Text("搜索")
          }
        }
        .disabled(!canSearch)
        .accessibilityIdentifier("session-search-submit")
      }
      if let failure = model.failure {
        Section { Text(failure).foregroundColor(.orange) }
      }
      if model.page != nil || !model.hits.isEmpty {
        Section("搜索结果（\(model.hits.count)）") {
          if model.page?.partial == true { Text("结果覆盖不完整，请查看下方索引状态。").font(.caption).foregroundColor(.secondary) }
          if model.hits.isEmpty && !model.loading {
            Text("没有匹配的会话。可减少关键词或扩大筛选范围。").foregroundColor(.secondary)
          }
          ForEach(model.hits) { hit in
            NavigationLink { SessionSearchDetail(session: session, hitID: hit.id).id(session.generation) } label: {
              VStack(alignment: .leading, spacing: 6) {
                Text(hit.title).font(.headline).lineLimit(2)
                Text("\(providerDisplayName(hit.provider)) · \(sessionKindLabel(hit.kind)) · \(compactPath(hit.projectPath))")
                  .font(.caption).foregroundColor(.secondary).lineLimit(1).truncationMode(.middle)
                Text(hit.text).font(.subheadline).lineLimit(4)
              }.padding(.vertical, 4)
            }
          }
          if model.page?.nextCursor != nil {
            Button { Task { await model.search(session: session, more: true) } } label: {
              if model.loading {
                HStack(spacing: 8) { ProgressView(); Text("加载中…") }
              } else {
                Text("加载更多会话")
              }
            }.disabled(model.loading)
          }
        }
      }
      Section {
        DisclosureGroup(indexSummary, isExpanded: $indexExpanded) {
          if let status = model.status {
            Text("\(status.node) · \(indexStateLabel(status.state))").font(.caption).foregroundColor(.secondary)
            ForEach(status.sources) { source in
              let title = "\(providerDisplayName(source.provider)) · \(source.sessions) 个会话 · \(sourceStatusLabel(source.status))"
              if source.issues.isEmpty {
                Text(title).font(.subheadline)
              } else {
                DisclosureGroup(title) {
                  ForEach(source.issues, id: \.self) { Text($0).font(.caption).textSelection(.enabled) }
                }
              }
            }
          } else {
            Text("正在读取索引状态…").font(.caption).foregroundColor(.secondary)
          }
          Button("更新索引") { Task { await model.refresh(session: session) } }.disabled(model.status?.state == "indexing")
        }
      }
    }
    .interactiveScrollDismissesKeyboard()
    .navigationTitle("会话搜索")
    .onChange(of: model.projectID) { _ in model.clear() }
    .onChange(of: model.provider) { _ in model.clear() }
    .onChange(of: model.level) { _ in model.clear() }
    .onChange(of: model.others) { _ in model.clear() }
    .onChange(of: session.generation) { _ in model.reset() }
    .onDisappear { model.suspend() }
    .task(id: "\(session.generation):\(session.foreground):\(session.authenticated)") {
      guard session.foreground, session.authenticated else { return }
      if model.projectID.isEmpty {
        model.projectID = session.overview?.projects.first(where: { !$0.isDefault && $0.path != nil })?.id ?? "all"
      }
      while !Task.isCancelled {
        await model.poll(session: session)
        do { try await Task.sleep(nanoseconds: 3_000_000_000) } catch { return }
      }
    }
  }

  private func triggerSearch() {
    guard canSearch else { return }
    queryFocused = false
    Task { await model.search(session: session) }
  }

  private func providerDisplayName(_ provider: String) -> String {
    switch provider.lowercased() {
    case "codex": return "Codex"
    case "pi": return "Pi"
    case "claude": return "Claude"
    case "agy": return "AGY"
    default: return provider
    }
  }

  private func compactPath(_ path: String) -> String {
    let name = URL(fileURLWithPath: path).lastPathComponent
    return name.isEmpty ? path : name
  }

  private func indexStateLabel(_ state: String) -> String {
    switch state {
    case "indexing": return "索引中"
    case "ready": return "就绪"
    case "starting": return "尚未扫描"
    case "unavailable": return "不可用"
    default: return state
    }
  }
  private func sourceStatusLabel(_ status: String) -> String {
    switch status {
    case "ready": return "可用"
    case "indexing": return "索引中"
    case "unavailable": return "来源不可用"
    case "partial": return "部分覆盖"
    default: return status
    }
  }
}

private func sessionKindLabel(_ kind: String) -> String {
  switch kind {
  case "user": return "用户消息"
  case "assistant": return "助手回复"
  case "tool_call": return "工具调用"
  case "tool_result": return "工具结果"
  case "reasoning": return "思考过程"
  case "system": return "系统记录"
  default: return kind
  }
}

private struct SessionSearchDetail: View {
  @ObservedObject var session: AppSession
  let hitID: String
  @State private var context: SessionSearchContext?
  @State private var failure: String?
  var body: some View {
    List {
      if let failure { Text(failure).foregroundColor(.orange) }
      if let context {
        Text(context.sourceState == "verified" ? "已核对原文" : "原文已变化或缺失，请更新索引后重新搜索。")
        if context.partial { Text("这是局部上下文，存在长度限制或覆盖缺口。").foregroundColor(.secondary) }
        Section("命中记录") { record(context.hit) }
        if !context.paired.isEmpty {
          Section("同一调用的请求与结果") { ForEach(context.paired) { record($0) } }
        }
        Section { DisclosureGroup("前后记录") { ForEach(context.records.filter { $0.id != context.hit.id }) { record($0) } } }
      } else if failure == nil { ProgressView() }
    }.navigationTitle("原生记录").navigationBarTitleDisplayMode(.inline)
      .task(id: "\(session.generation):\(hitID)") {
        context = nil; failure = nil
        guard let api = session.api, session.authenticated else { return }
        let epoch = session.generation
        do {
          let value = try await SessionSearchService(api: api).context(hitID)
          guard session.generation == epoch, !Task.isCancelled else { return }
          context = value
        } catch {
          guard session.generation == epoch, !Task.isCancelled else { return }
          failure = "无法读取原文，请返回并重新搜索。"
          await session.handle(error, epoch: epoch, reportFailure: false)
        }
      }
  }
  private func record(_ hit: SessionSearchHit) -> some View {
    VStack(alignment: .leading, spacing: 8) {
      Text("\(sessionKindLabel(hit.kind)) · \(hit.toolName ?? hit.provider)").font(.caption).foregroundColor(.secondary)
      Text(hit.text.isEmpty ? "原文无法核对" : hit.text).font(.system(.footnote, design: .monospaced)).textSelection(.enabled)
      Text("\(hit.location.path):\(hit.location.line)").font(.caption2).foregroundColor(.secondary).textSelection(.enabled)
    }.padding(.vertical, 5)
  }
}
