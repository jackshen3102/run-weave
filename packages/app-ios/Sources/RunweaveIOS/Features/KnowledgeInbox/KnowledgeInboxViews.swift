import SwiftUI

struct KnowledgeInboxRow: View {
  let item: InboxItem
  var body: some View {
    VStack(alignment: .leading, spacing: 9) {
      HStack {
        Text("\(item.projectName) · \(item.sourceLabel)").font(.caption).foregroundColor(.secondary)
        Spacer()
        if item.hasUpdate { Text("有更新").font(.caption).foregroundColor(.orange) }
        if item.processedAt != nil { Image(systemName: "checkmark.circle").foregroundColor(.mint) }
      }
      Text(item.title).font(.headline).lineLimit(2)
      if !item.excerpt.isEmpty { Text(item.excerpt).font(.subheadline).lineLimit(3).foregroundColor(.secondary) }
      Text(item.updatedLabel).font(.caption2).foregroundColor(.secondary)
    }.padding(.vertical, 6)
  }
}
struct KnowledgeInboxList: View {
  @ObservedObject var session: AppSession
  @ObservedObject var model: KnowledgeInboxModel
  var body: some View {
    List {
      Section {
        Picker("成果来源", selection: $model.source) {
          Text("自进化").tag("evolution")
          Text("经验").tag("experience")
          Text("全部").tag("")
        }.pickerStyle(.segmented)
          .accessibilityIdentifier("knowledge-inbox-source")
        Picker("处理状态", selection: $model.state) {
          Text("待处理").tag("pending")
          Text("已处理").tag("processed")
        }.pickerStyle(.segmented)
        Picker("项目", selection: $model.repositoryID) {
          Text("全部项目").tag("")
          ForEach(model.repositories) { Text($0.displayName).tag($0.id) }
        }
      }
      if let failure = model.failure { Text(failure).foregroundColor(.orange) }
      if model.partial { Text("部分来源暂不可用，列表不完整").foregroundColor(.orange) }
      ForEach(model.items) { item in
        NavigationLink { KnowledgeInboxDetail(session: session, model: model, item: item) }
          label: { KnowledgeInboxRow(item: item) }
      }
      if model.loading { ProgressView() }
      if !model.loading && model.items.isEmpty && model.failure == nil && !model.partial {
        Text(model.state == "pending" ? "当前筛选下没有待处理成果" : "当前筛选下暂无处理历史").foregroundColor(.secondary)
      }
      if model.nextCursor != nil { Button("加载更多") { Task { await model.refreshList(more: true) } }.disabled(model.loading) }
    }
    .navigationTitle(model.source == "evolution" ? "自进化" : model.source == "experience" ? "经验" : "知识收件箱")
    .refreshable { await model.refreshList() }
    .task(id: "\(session.generation):\(session.foreground):\(model.state):\(model.source):\(model.repositoryID)") {
      if session.foreground { await model.poll("list") }
    }
  }
}
struct KnowledgeInboxDetail: View {
  @ObservedObject var session: AppSession
  @ObservedObject var model: KnowledgeInboxModel
  let item: InboxItem
  @State private var initialized = false
  var body: some View {
    let value = model.detail?.id == item.id ? model.detail! : item
    ScrollView {
      VStack(alignment: .leading, spacing: 22) {
        Text("\(value.projectName) · \(value.sourceLabel)").font(.caption).foregroundColor(.secondary)
        Text(value.title).font(.title2.bold())
        Text("\(value.validationLabel)\n\(value.updatedLabel)").font(.caption).foregroundColor(.secondary)
        if value.availability != "available" { Text("已失效 / 暂不可用").foregroundColor(.orange) }
        if value.currentContentVersion != nil { Text("这是处理时的正文，当前已有新版本。") .foregroundColor(.orange) }
        if let failure = model.failure { Text(failure).foregroundColor(.orange) }
        if let failure = model.detailFailure { Text(failure).foregroundColor(.orange) }
        if let failure = model.actionFailure { Text(failure).foregroundColor(.red) }
        if !value.statement.isEmpty { Text(value.statement).textSelection(.enabled) }
        if !value.applicability.isEmpty { section("适用条件", [value.applicability]) }
        section("建议", value.guidance)
        section("步骤", value.actions)
        section("避坑", value.avoid)
        section("验证说明", value.verification)
        Button {
          Task { await model.copyForAgent() }
        } label: {
          Label(model.copying ? "正在生成引用…" : "复制给 Agent", systemImage: "doc.on.doc")
        }
        .buttonStyle(.bordered)
        .disabled(!model.canWrite || model.copying || !session.foreground || session.health.status == .offline || value.availability != "available")
        if let message = model.copyMessage { Text(message).font(.caption).foregroundColor(.secondary) }
      }.frame(maxWidth: .infinity, alignment: .leading).padding(24)
    }
    .navigationTitle("成果详情").navigationBarTitleDisplayMode(.inline)
    .safeAreaInset(edge: .bottom) {
      let actionDisabled = !model.canWrite || !session.foreground || session.health.status == .offline || value.availability != "available"
      let disableReason: String? = value.availability != "available"
        ? "该条目已失效或暂不可用，无法操作。"
        : (session.health.status == .offline || !model.canWrite)
          ? "当前离线或不可写，恢复连接后可操作。"
          : nil
      let buttonTitle = model.writing
        ? "正在保存…"
        : value.currentContentVersion != nil
          ? "查看当前版本"
          : value.processedAt == nil
            ? "标记为已处理"
            : "恢复待处理"
      let buttonIcon = value.currentContentVersion != nil
        ? "doc.text.magnifyingglass"
        : value.processedAt == nil
          ? "checkmark.circle"
          : "arrow.uturn.backward"
      VStack(spacing: 6) {
        if let disableReason, !model.writing {
          Text(disableReason).font(.caption).foregroundColor(.secondary)
        }
        Button {
          Task { await model.change() }
        } label: {
          Label(buttonTitle, systemImage: buttonIcon)
            .frame(maxWidth: .infinity).padding(.vertical, 8)
        }.buttonStyle(.borderedProminent).tint(.mint)
          .disabled(actionDisabled)
      }
      .padding().background(.regularMaterial)
    }
    .refreshable { await model.refreshDetail() }
    .onDisappear { model.cancelShare() }
    .task(id: "\(session.generation):\(session.foreground):\(item.id)") {
      if session.foreground {
        if !initialized { model.select(item); initialized = true }
        await model.poll("detail")
      }
    }
  }
  @ViewBuilder private func section(_ title: String, _ lines: [String]?) -> some View {
    if let lines, !lines.isEmpty {
      VStack(alignment: .leading, spacing: 10) {
        Text(title).font(.headline)
        ForEach(Array(lines.enumerated()), id: \.offset) { _, line in Text(line).textSelection(.enabled) }
      }
    }
  }
}
