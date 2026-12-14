import RunweaveMarkdown
import SwiftUI

struct ScheduledTaskDetailView: View {
  @ObservedObject var session: AppSession
  @ObservedObject var model: ScheduledTasksModel
  let edit: (ScheduledTaskRecord) -> Void
  @State private var positionedRun: String?
  var body: some View {
    ScrollViewReader { proxy in
      List {
        ScheduledStatusView(session: session, model: model)
        if let task = model.detail {
          Section {
            HStack {
              Text(task.config.name).font(.title2.bold())
              Spacer()
              if task.config.origin?.kind != "quick-input" {
                ScheduledTaskActions(model: model, task: task, edit: { edit(task) })
              }
            }
            Text("\(task.config.origin?.label ?? "定时任务") · \(task.config.provider)").font(.subheadline)
            if task.config.origin?.kind != "quick-input" {
              Text(task.config.schedule.label)
              Text(task.config.misfirePolicy.label).font(.caption).foregroundColor(.secondary)
              Text(task.enabled ? "下次运行：\(scheduledDate(task.nextRunAt, timezone: task.config.schedule.timezone))" : "已暂停后续安排")
            }
            if task.deletedAt != nil { Text("此任务已删除，历史仍可查看和打开。").foregroundColor(.secondary) }
            DisclosureGroup("任务提示词") {
              RunweaveMarkdownView(task.config.prompt, density: .compact, preserveSingleLineBreaks: true)
            }
            Text("模型：\(task.config.model ?? "默认") · 推理：\(task.config.effort ?? "默认") · 备选：\(ScheduledFallbackPolicy.summary(for: task.config))")
              .font(.caption).foregroundColor(.secondary)
          }
        }
        Section("运行历史") {
          ForEach(model.runs) { run in
            ScheduledRunView(session: session, model: model, run: run, highlighted: model.highlightedRun == run.id)
              .id(run.id)
          }
          if model.loading { ProgressView("正在加载…") }
          if !model.loading && model.runs.isEmpty && model.failure == nil { Text("还没有运行记录").foregroundColor(.secondary) }
          if model.runsCursor != nil {
            Button("加载更多记录") { Task { await model.refresh(more: true) } }.disabled(model.loading)
          }
        }
      }
      .refreshable { await model.refresh() }
      .onAppear {
        scrollToAnchorIfNeeded(proxy)
      }
      .onChange(of: model.runs.map(\.id)) { _ in
        scrollToAnchorIfNeeded(proxy)
      }
    }
  }

  private func scrollToAnchorIfNeeded(_ proxy: ScrollViewProxy) {
    let target = model.highlightedRun ?? session.scheduledNavigationState.anchorRunID
    guard let id = target, positionedRun != id, model.runs.contains(where: { $0.id == id }) else { return }
    proxy.scrollTo(id, anchor: .center)
    positionedRun = id
  }
}
