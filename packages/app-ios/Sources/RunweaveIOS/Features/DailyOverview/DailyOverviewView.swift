import Clarity
import SwiftUI

struct DailyOverviewView: View {
  @ObservedObject var session: AppSession
  let manageConnections: () -> Void
  @StateObject private var model: DailyOverviewModel
  @State private var showingTaskDetail = false
  @State private var selectedQualityIssue: DailyOpenQualityIssue?
  @State private var visible = false

  init(session: AppSession, manageConnections: @escaping () -> Void) {
    self.session = session
    self.manageConnections = manageConnections
    _model = StateObject(wrappedValue: DailyOverviewModel(session: session))
  }

  private var polling: Bool {
    visible && session.foreground && session.authenticated && session.health.status == .online
  }

  var body: some View {
    ScrollView {
      LazyVStack(alignment: .leading, spacing: 14) {
        windowPicker

        if let err = model.errorMessage {
          errorCard(err)
        }

        if model.loading && model.data == nil {
          ProgressView("正在读取异常快照…")
            .frame(maxWidth: .infinity)
            .padding(24)
        } else if let data = model.data {
          let aiDegraded = data.aiAnalysis.status == "failed" || data.aiAnalysis.status == "unavailable"
          heroCard(data)

          if data.totalAnomalyCount == 0 {
            if !aiDegraded {
              zeroAnomalyCard(data)
            }
            if aiDegraded {
              aiAnomaliesSection(data.aiAnalysis)
            }
          } else {
            if !data.aiAnalysis.anomalies.isEmpty || aiDegraded {
              aiAnomaliesSection(data.aiAnalysis)
            }
            if !data.abnormalTasks.isEmpty {
              abnormalTasksSection(data)
            }
            if data.qualityAnomalies.storageFull || !data.qualityAnomalies.openIssues.isEmpty {
              qualityAnomaliesSection(data.qualityAnomalies)
            }
          }
        }
      }
      .padding(16)
    }
    .background {
      NavigationLink(isActive: $showingTaskDetail) {
        ScheduledTasksView(session: session, manageConnections: manageConnections)
          .id(session.connectionIdentityKey)
      } label: {
        EmptyView()
      }
      .hidden()
    }
    .navigationTitle("每日大盘")
    .navigationBarTitleDisplayMode(.inline)
    .toolbar {
      ToolbarItem(placement: .navigationBarTrailing) {
        Button(action: manageConnections) {
          HStack(spacing: 4) {
            Text(session.connection?.name ?? "当前电脑")
              .font(.caption)
              .lineLimit(1)
            Image(systemName: "chevron.down")
              .font(.caption2)
          }
        }
        .accessibilityLabel("切换电脑连接")
        .accessibilityIdentifier("daily-overview-connection-switcher")
      }
    }
    .refreshable {
      await model.refresh()
    }
    .sheet(item: $selectedQualityIssue) { issue in
      NavigationView {
        List {
          Section("问题标识") {
            Text(issue.issueId).font(.headline)
            Text("状态：\(issue.status) · 归因：\(issue.attribution)")
              .font(.caption)
              .foregroundColor(.secondary)
          }
          Section("摘要与影响") {
            Text(issue.summary)
            Text("影响：\(issue.impact)")
              .font(.subheadline)
              .foregroundColor(.secondary)
          }
          Section("建议动作") {
            Text(issue.nextAction)
          }
        }
        .navigationTitle("质量问题证据")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
          ToolbarItem(placement: .navigationBarTrailing) {
            Button("关闭") { selectedQualityIssue = nil }
          }
        }
      }
    }
    .onAppear { visible = true }
    .onDisappear { visible = false }
    .onChange(of: showingTaskDetail) { active in
      if !active { session.clearScheduledNavigationState() }
    }
    .onChange(of: session.generation) { generation in
      model.resetIfGenerationChanged(generation)
    }
    .onChange(of: model.windowHours) { _ in
      Task { await model.refresh() }
    }
    .task(id: "\(session.generation):\(polling):\(model.isAiRunning)") {
      guard polling else { return }
      while !Task.isCancelled {
        await model.refresh()
        let sleepNs: UInt64 = model.isAiRunning ? 2_500_000_000 : 30_000_000_000
        do {
          try await Task.sleep(nanoseconds: sleepNs)
        } catch {
          return
        }
      }
    }
    .mobileAnalyticsScreen(.dailyOverview)
  }

  private var windowPicker: some View {
    HStack(spacing: 10) {
      Picker("统计窗口", selection: $model.windowHours) {
        Text("近 24 小时").tag(24)
        Text("近 7 天").tag(168)
      }
      .pickerStyle(.segmented)
      .accessibilityIdentifier("daily-overview-window-picker")

      Button {
        Task { await model.triggerAiAnalysis() }
      } label: {
        Text(model.isAiRunning ? "分析中…" : "重算 AI")
          .font(.caption.bold())
          .padding(.horizontal, 10)
          .padding(.vertical, 7)
          .background(Color.purple.opacity(0.2))
          .foregroundColor(.purple)
          .clipShape(RoundedRectangle(cornerRadius: 8))
      }
      .disabled(model.isAiRunning || session.health.status != .online)
      .accessibilityIdentifier("daily-overview-rerun-ai")
    }
  }

  private func heroCard(_ data: DailyOverviewResponse) -> some View {
    let aiDegraded = data.aiAnalysis.status == "failed" || data.aiAnalysis.status == "unavailable"
    let hasAnomalies = data.totalAnomalyCount != 0
    let clean = !hasAnomalies && !aiDegraded
    let cardColor: Color = clean ? .green : hasAnomalies ? .red : .orange
    let headline: LocalizedStringKey
    if clean {
      headline = "今日无异常"
    } else if hasAnomalies {
      headline = "共 \(data.totalAnomalyCount) 项本机异常待关注"
    } else if data.aiAnalysis.status == "unavailable" {
      headline = "未发现明确异常，AI 巡检不可用"
    } else {
      headline = "未发现明确异常，AI 巡检失败"
    }
    return VStack(alignment: .leading, spacing: 6) {
      HStack {
        Image(systemName: clean ? "checkmark.circle.fill" : "exclamationmark.triangle.fill")
          .foregroundColor(clean ? .green : .orange)
        Text(headline)
          .font(.headline)
        Spacer()
        Text(aiBadgeLabel(data.aiAnalysis))
          .font(.caption2)
          .padding(.horizontal, 8)
          .padding(.vertical, 3)
          .background((aiDegraded ? Color.orange : Color.purple).opacity(0.18))
          .clipShape(Capsule())
      }

      Text(
        "已静默过滤：\(data.filteredNormalCounts.succeededTaskCount) 项成功定时任务 · \(data.filteredNormalCounts.closedOrObservingQualityCount) 项已闭环/观察中质量记录"
      )
      .font(.caption)
      .foregroundColor(.secondary)
      .accessibilityIdentifier("daily-overview-filtered-proof")
    }
    .padding(14)
    .background(
      RoundedRectangle(cornerRadius: 14)
        .fill(cardColor.opacity(0.12))
    )
    .overlay(
      RoundedRectangle(cornerRadius: 14)
        .stroke(cardColor.opacity(0.35), lineWidth: 1)
    )
    .accessibilityIdentifier("daily-overview-hero")
  }

  private func zeroAnomalyCard(_ data: DailyOverviewResponse) -> some View {
    VStack(alignment: .leading, spacing: 6) {
      Text("全部指标与任务运行正常")
        .font(.subheadline.bold())
        .foregroundColor(.green)
      Text(
        data.aiAnalysis.headline
          ?? "所有启用定时任务与质量记录均无待处理异常，成功运行项已自动隐藏。"
      )
      .font(.footnote)
      .foregroundColor(.secondary)
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .padding(16)
    .background(Color(uiColor: .secondarySystemGroupedBackground))
    .clipShape(RoundedRectangle(cornerRadius: 14))
    .accessibilityIdentifier("daily-overview-zero-banner")
  }

  private func aiAnomaliesSection(_ ai: DailyAiAnalysisSnapshot) -> some View {
    VStack(alignment: .leading, spacing: 10) {
      HStack {
        Text("AI 识别数据异常 (\(ai.anomalies.count))")
          .font(.subheadline.bold())
        Spacer()
        Text("正常指标已隐藏")
          .font(.caption2)
          .foregroundColor(.secondary)
      }

      if ai.status == "failed" || ai.status == "unavailable" {
        let message = ai.errorMessage ?? (ai.status == "unavailable" ? "AI 巡检当前不可用" : "AI 巡检执行失败")
        Text(message)
          .font(.caption)
          .foregroundColor(.orange)
      }

      if let headline = ai.headline, !headline.isEmpty {
        Text(headline)
          .font(.footnote)
          .padding(10)
          .frame(maxWidth: .infinity, alignment: .leading)
          .background(Color.purple.opacity(0.12))
          .clipShape(RoundedRectangle(cornerRadius: 10))
      }

      ForEach(ai.anomalies) { item in
        VStack(alignment: .leading, spacing: 5) {
          Text(item.title)
            .font(.subheadline.bold())
          Text(item.summary)
            .font(.footnote)
            .foregroundColor(.secondary)
          Text("基线对比：\(item.baselineEvidence)")
            .font(.caption)
            .foregroundColor(.purple)

          if item.target.kind == "scheduled-task", let taskID = item.target.taskId {
            Button("查看关联定时任务") {
              openScheduledTask(taskID: taskID, runID: item.target.runId ?? "")
            }
            .font(.caption.bold())
            .padding(.top, 4)
          }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color(uiColor: .tertiarySystemGroupedBackground))
        .clipShape(RoundedRectangle(cornerRadius: 10))
        .accessibilityIdentifier("daily-overview-ai-card")
      }
    }
    .padding(14)
    .background(Color(uiColor: .secondarySystemGroupedBackground))
    .clipShape(RoundedRectangle(cornerRadius: 14))
  }

  private func abnormalTasksSection(_ data: DailyOverviewResponse) -> some View {
    VStack(alignment: .leading, spacing: 10) {
      HStack {
        Text("失败与受阻任务 (\(data.abnormalTasks.count))")
          .font(.subheadline.bold())
        Spacer()
        Text("已隐藏 \(data.filteredNormalCounts.succeededTaskCount) 项成功")
          .font(.caption2)
          .foregroundColor(.secondary)
      }

      ForEach(data.abnormalTasks) { task in
        VStack(alignment: .leading, spacing: 6) {
          HStack {
            Text(task.badgeText)
              .font(.caption2.bold())
              .padding(.horizontal, 7)
              .padding(.vertical, 2)
              .background(Color.orange.opacity(0.22))
              .foregroundColor(.orange)
              .clipShape(Capsule())
            Text(task.name)
              .font(.subheadline.bold())
              .lineLimit(2)
          }

          Text(task.run.errorMessage ?? task.run.summary ?? "运行异常，请点击查看详情")
            .font(.footnote)
            .foregroundColor(.secondary)
            .lineLimit(4)

          Button {
            openScheduledTask(taskID: task.taskId, runID: task.run.runId)
          } label: {
            Text("打开定时任务处理")
              .font(.caption.bold())
              .padding(.horizontal, 12)
              .padding(.vertical, 7)
              .background(Color.blue)
              .foregroundColor(.white)
              .clipShape(RoundedRectangle(cornerRadius: 8))
          }
          .padding(.top, 2)
          .accessibilityIdentifier("daily-overview-open-task")
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color(uiColor: .tertiarySystemGroupedBackground))
        .clipShape(RoundedRectangle(cornerRadius: 10))
        .accessibilityIdentifier("daily-overview-abnormal-task")
      }
    }
    .padding(14)
    .background(Color(uiColor: .secondarySystemGroupedBackground))
    .clipShape(RoundedRectangle(cornerRadius: 14))
  }

  private func qualityAnomaliesSection(_ quality: DailyQualityAnomalies) -> some View {
    VStack(alignment: .leading, spacing: 10) {
      HStack {
        Text("未闭环质量异常 (\(quality.openIssues.count + (quality.storageFull ? 1 : 0)))")
          .font(.subheadline.bold())
        Spacer()
        Text("已关闭问题已隐藏")
          .font(.caption2)
          .foregroundColor(.secondary)
      }

      if quality.storageFull {
        Text("诊断证据存储已满（storage_full）")
          .font(.footnote.bold())
          .foregroundColor(.red)
      }

      ForEach(quality.openIssues) { issue in
        VStack(alignment: .leading, spacing: 6) {
          Text("\(issue.issueId)：\(issue.summary)")
            .font(.subheadline.bold())
          Text("影响：\(issue.impact)")
            .font(.footnote)
            .foregroundColor(.secondary)
            .lineLimit(3)
          Button("查看问题证据") {
            selectedQualityIssue = issue
          }
          .font(.caption.bold())
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color(uiColor: .tertiarySystemGroupedBackground))
        .clipShape(RoundedRectangle(cornerRadius: 10))
      }
    }
    .padding(14)
    .background(Color(uiColor: .secondarySystemGroupedBackground))
    .clipShape(RoundedRectangle(cornerRadius: 14))
  }

  private func errorCard(_ message: String) -> some View {
    Text(message)
      .font(.footnote)
      .foregroundColor(.red)
      .padding(12)
      .frame(maxWidth: .infinity, alignment: .leading)
      .background(Color.red.opacity(0.12))
      .clipShape(RoundedRectangle(cornerRadius: 12))
  }

  private func openScheduledTask(taskID: String, runID: String) {
    if !runID.isEmpty {
      session.scheduledSource = ScheduledTaskSource(
        type: "scheduled-task",
        taskId: taskID,
        runId: runID
      )
    }
    showingTaskDetail = true
  }

  private func aiBadgeLabel(_ ai: DailyAiAnalysisSnapshot) -> String {
    if ai.status == "running" { return "AI 分析中" }
    if ai.status == "unavailable" { return "AI 不可用" }
    if ai.status == "failed" {
      if let at = ai.generatedAt, let date = scheduledParseDate(at) {
        let fmt = DateFormatter()
        fmt.dateFormat = "HH:mm"
        return "AI 失败 \(fmt.string(from: date))"
      }
      return "AI 失败"
    }
    if let at = ai.generatedAt, let date = scheduledParseDate(at) {
      let fmt = DateFormatter()
      fmt.dateFormat = "HH:mm"
      return "AI \(fmt.string(from: date))"
    }
    return "AI 待巡检"
  }
}
