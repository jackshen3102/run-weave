import Clarity
import SwiftUI

struct TaskSupervisionSheet: View {
  @Environment(\.dismiss) private var dismiss
  @ObservedObject var session: AppSession
  @ObservedObject var model: TaskSupervisionModel
  let terminalTitle: String
  @State private var confirmingDisable = false
  @State private var confirmingReset = false
  @State private var navigationResetID = UUID()

  var body: some View {
    NavigationView {
      VStack(spacing: 0) {
        ScrollView {
          VStack(alignment: .leading, spacing: 23) {
            notices
            Toggle(isOn: Binding(
              get: { model.watch?.enabled ?? false },
              set: { next in
                if next {
                  model.setEnabled(true)
                } else if model.watch?.enabled == true {
                  confirmingDisable = true
                }
              }
            )) {
              VStack(alignment: .leading, spacing: 5) {
                Text("监听此终端").font(.subheadline.weight(.medium))
                Text("关闭将清空此终端的监控数据，再次开启重新开始。").font(.caption2).foregroundColor(.secondary)
              }
            }.tint(TerminalAppearance.accent).disabled(!model.canToggle)
              .accessibilityIdentifier("terminal-task-supervision-switch")
            if let watch = model.watch {
              watchContent(watch)
            } else if model.loading {
              ProgressView("正在读取终端监控…").frame(maxWidth: .infinity).padding(.vertical, 30)
            } else {
              emptyContent
            }
          }.padding(20)
        }.refreshable { await model.refresh() }
        footer
      }
      .background(TerminalAppearance.panel.ignoresSafeArea())
      .navigationTitle("长任务监控")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .principal) {
          VStack(spacing: 3) {
            Text("长任务监控").font(.headline)
            Text("\(terminalTitle) · \(session.connection?.name ?? "电脑")")
              .font(.caption2).foregroundColor(.secondary).lineLimit(1)
          }
        }
        ToolbarItem(placement: .navigationBarTrailing) {
          Button { dismiss() } label: { Image(systemName: "xmark.circle.fill").foregroundColor(.secondary) }
            .accessibilityLabel("关闭监控面板")
        }
      }
      .clarityMask()
    }.id(navigationResetID).navigationViewStyle(.stack).tint(TerminalAppearance.accent)
      .onChange(of: model.watch == nil) { cleared in
        if cleared { navigationResetID = UUID() }
      }
      .confirmationDialog("关闭终端监控？", isPresented: $confirmingDisable, titleVisibility: .visible) {
        Button("关闭并清空监控数据", role: .destructive) { model.setEnabled(false) }
        Button("取消", role: .cancel) {}
      } message: {
        Text("关闭后将清空此终端当前的监控目标、判断记录与续接状态，Agent 对话本身不受影响。")
      }
      .confirmationDialog("从最新请求重置监控？", isPresented: $confirmingReset, titleVisibility: .visible) {
        Button("确认重置", role: .destructive) { model.reset() }
        Button("取消", role: .cancel) {}
      } message: {
        Text("将清空当前监控历史、目标与续接状态，并从最近一条用户请求重新开始判断。Agent 对话保留。")
      }
      .modifier(TaskSupervisionDetents())
      .mobileAnalyticsScreen(.taskSupervision)
  }

  @ViewBuilder private var notices: some View {
    if !session.foreground || session.health.status != .online {
      Text("电脑暂时离线，显示上次同步的状态。连接恢复后将更新；当前无法修改监控。")
        .font(.caption).foregroundColor(.orange)
    }
    if let failure = model.failure {
      Text(failure).font(.caption).foregroundColor(.orange).textSelection(.enabled)
      Button("重新读取") { Task { await model.refresh() } }.font(.caption).disabled(!model.canRead || model.loading)
    }
    if let failure = model.actionFailure { Text(failure).font(.caption).foregroundColor(.orange) }
    if let error = model.watch?.error { Text(error).font(.caption).foregroundColor(.orange).textSelection(.enabled) }
    if model.watch?.enabled != true, let capability = model.discovery?.capability, !capability.supported {
      Text(capability.reason ?? "当前终端没有 Agent，启动 Agent 后即可开启监控。")
        .font(.caption).foregroundColor(.orange)
    }
  }

  private var emptyContent: some View {
    VStack(spacing: 14) {
      Image(systemName: "eye").font(.largeTitle).foregroundColor(TerminalAppearance.accent)
      Text("让任务持续推进").font(.headline)
      Text("最终回复到达后判断任务状态，\n需要继续时，自动向原会话问询进展。")
        .font(.subheadline).foregroundColor(.secondary).multilineTextAlignment(.center)
      Text("从原会话自动读取用户任务，无需手工填写目标。")
        .font(.caption).foregroundColor(.secondary).multilineTextAlignment(.center)
    }.frame(maxWidth: .infinity).padding(.vertical, 24)
  }

  @ViewBuilder private func watchContent(_ watch: TaskWatch) -> some View {
    HStack(alignment: .top, spacing: 10) {
      Image(systemName: watch.statusSymbol)
      VStack(alignment: .leading, spacing: 6) {
        Text(model.writing ? "正在同步…" : watch.statusTitle).font(.subheadline.weight(.semibold))
          .accessibilityIdentifier("task-supervision-status")
        Text(watch.statusSummary).font(.caption).foregroundColor(.secondary).fixedSize(horizontal: false, vertical: true)
      }
    }.foregroundColor(watch.statusColor).frame(maxWidth: .infinity, alignment: .leading)
      .padding(14).background(watch.statusColor.opacity(0.06)).cornerRadius(13)
      .overlay(RoundedRectangle(cornerRadius: 13).stroke(watch.statusColor.opacity(0.15)))

    SupervisionGoalCard(watch: watch, model: model)
    VStack(alignment: .leading, spacing: 8) {
      Button("从最新请求重置", role: .destructive) { confirmingReset = true }
        .buttonStyle(.bordered).tint(.red)
        .disabled(!model.canToggle || model.discovery?.capability.supported != true)
        .accessibilityIdentifier("task-supervision-reset")
      Text("清空此终端的监控历史、目标与续接状态，从最近一条用户请求开始判断。Agent 对话保留。")
        .font(.caption2).foregroundColor(.secondary)
    }
    VStack(alignment: .leading, spacing: 9) {
      HStack {
        Text("本任务自动续接").font(.caption).foregroundColor(.secondary)
        Spacer()
        Text("\(watch.continuationCount) / \(watch.continuationLimit) 次").font(.caption)
          .accessibilityIdentifier("task-supervision-quota")
      }
      HStack(spacing: 5) {
        ForEach(0..<watch.continuationLimit, id: \.self) { index in
          Capsule().fill(index < watch.continuationCount ? watch.statusColor : Color.secondary.opacity(0.15)).frame(height: 4)
        }
      }.accessibilityHidden(true)
      Text("新会话重置任务；同会话的新输入更新要求并重置本轮额度。").font(.caption2).foregroundColor(.secondary)
      if watch.currentDecisions.contains(where: { ["offered", "unknown"].contains($0.delivery) }) {
        Text("有续接尚未确认接收，已保留额度，不会重复发送。").font(.caption2).foregroundColor(.orange)
      }
    }
    if let decision = watch.currentDecisions.last {
      section(watch.status == "classifying" || (decision.goalVersion ?? 0) < (watch.goalDefinition?.version ?? 0)
        ? "上次判断（正在重新判断）" : "最新判断") {
        HStack {
          Text(decision.outcomeLabel).font(.subheadline.weight(.semibold))
          Spacer()
          Text(supervisionTime(decision.createdAt)).font(.caption2).foregroundColor(.secondary)
        }
        Text(decision.verdict == nil && decision.isHeld ? (decision.assessment?.note ?? "候选判断未采用，暂不自动续接。") : decision.reason).font(.subheadline).foregroundColor(.secondary).textSelection(.enabled)
        if decision.verdict?.loopAction == .continue || (decision.verdict == nil && decision.outcome == .continue && !decision.isHeld) { Text(decision.deliveryLabel).font(.caption).foregroundColor(.secondary) }
        if watch.enabled && watch.draftUnconfirmed {
          Button("确认输入框为空并重试") { model.retryContinuation() }
            .font(.caption).disabled(!model.canRead || model.writing || model.discovery?.inputVersion == nil)
            .accessibilityIdentifier("task-supervision-retry")
        }
        NavigationLink { TaskSupervisionDecisionView(decision: decision, watchID: watch.watchId, model: model) } label: {
          Label("查看判断依据", systemImage: "chevron.right").font(.caption)
        }.accessibilityIdentifier("task-supervision-decision-open")
      }
    }
    VStack(alignment: .leading, spacing: 12) {
      HStack {
        Text("最近活动").font(.caption).foregroundColor(.secondary)
        Spacer()
        NavigationLink("全部") { TaskSupervisionActivityView(watch: watch, model: model) }.font(.caption)
          .accessibilityIdentifier("task-supervision-activity-open")
      }
      if let decision = watch.currentDecisions.last {
        activity(decision.deliveryLabel, time: decision.createdAt)
      }
      activity(watch.enabled ? "已开启终端监控" : "监控已关闭", time: watch.enabled ? watch.enabledAt : watch.updatedAt)
    }
  }

  private var footer: some View {
    VStack(spacing: 8) {
      if model.watch?.enabled == true {
        Button { dismiss() } label: { Label(model.watch?.returnLabel ?? "回到终端", systemImage: "arrow.right")
          .frame(maxWidth: .infinity).frame(minHeight: 36) }
          .buttonStyle(.borderedProminent).tint(TerminalAppearance.accent).foregroundColor(TerminalAppearance.background)
          .accessibilityIdentifier("task-supervision-return")
        Text("返回终端不会关闭监控").font(.caption2).foregroundColor(.secondary)
      } else {
        Button { model.setEnabled(true) } label: {
          Label(model.writing ? "正在同步…" : "开启监控", systemImage: "eye")
            .frame(maxWidth: .infinity).frame(minHeight: 36)
        }.buttonStyle(.borderedProminent).tint(TerminalAppearance.accent).foregroundColor(TerminalAppearance.background)
          .disabled(!model.canToggle).accessibilityIdentifier("task-supervision-enable")
      }
    }.padding(16).frame(maxWidth: .infinity).background(TerminalAppearance.panel)
      .overlay(alignment: .top) { Rectangle().fill(TerminalAppearance.border).frame(height: 0.5) }
  }

  private func section<Content: View>(_ title: String, @ViewBuilder content: () -> Content) -> some View {
    VStack(alignment: .leading, spacing: 10) {
      Text(title).font(.caption).foregroundColor(.secondary)
      content()
    }.frame(maxWidth: .infinity, alignment: .leading)
  }
  private func activity(_ label: String, time: String) -> some View {
    HStack(spacing: 9) {
      Circle().fill(Color.secondary).frame(width: 4, height: 4)
      Text(label).font(.caption)
      Spacer()
      Text(supervisionTime(time)).font(.caption2).foregroundColor(.secondary)
    }
  }
}

private struct TaskSupervisionDetents: ViewModifier {
  func body(content: Content) -> some View {
    if #available(iOS 16.0, *) {
      content.presentationDetents([.fraction(0.87), .large]).presentationDragIndicator(.visible)
    } else { content }
  }
}
