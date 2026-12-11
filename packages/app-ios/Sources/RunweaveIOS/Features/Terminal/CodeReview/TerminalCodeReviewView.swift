import Clarity
import QuickLook
import RunweaveMarkdown
import SwiftUI

struct TerminalCodeReviewStrip: View {
  @ObservedObject var model: TerminalCodeReviewModel
  @ObservedObject var session: AppSession
  let projectID: String
  var onDismissSheet: () -> Void = {}

  var body: some View {
    VStack(spacing: 0) {
      statusRow(for: .plan)
      statusRow(for: .code)
    }
    .task(id: "\(session.generation):\(session.foreground):\(session.authenticated):\(session.health.status)") {
      if model.canRead { await model.poll() } else { model.suspend() }
    }.onDisappear { model.suspend() }
      .sheet(isPresented: $model.showingReport, onDismiss: onDismissSheet) {
        if let reviewID = model.activeReportReviewID {
          TerminalCodeReviewView(session: session, model: model, reviewID: reviewID)
        }
      }
      .background {
        Color.clear.sheet(isPresented: $model.showingPlanLaunch, onDismiss: onDismissSheet) {
          PlanReviewLaunchSheet(model: model, session: session, projectID: projectID)
        }
      }
  }

  @ViewBuilder
  private func statusRow(for kind: TerminalCodeReviewKind) -> some View {
    if model.statusVisible(for: kind) {
      let run = model.run(for: kind)
      let writing = model.writing(for: kind)
      let failureText = model.actionFailure(for: kind)
      let baseText = writing
        ? (kind == .plan ? "准备计划审查" : "准备审查")
        : (failureText ?? run?.status ?? "")
      let prefixParts = [
        kind == .plan ? (run?.planTag ?? "计划 Review") : nil,
        run?.reviewerBadge,
      ].compactMap { $0 }
      let headline = prefixParts.isEmpty || baseText.isEmpty
        ? baseText
        : "[\(prefixParts.joined(separator: " · "))] \(baseText)"

      VStack(alignment: .leading, spacing: 4) {
        HStack {
          Text(headline)
            .font(.caption).lineLimit(2)
          Spacer(minLength: 0)
          if let run {
            Button("查看报告") { model.openReport(reviewID: run.reviewId) }.font(.caption)
          }
          if let id = run?.reviewerTerminalId {
            Button("评审终端") { Task { await session.openTerminal(id) } }.font(.caption)
          }
          if model.canDismissStatus(for: kind) {
            Button(action: { model.dismissStatus(for: kind) }) { Image(systemName: "xmark").padding(6) }
              .accessibilityLabel(kind == .plan ? "结束计划审查事项" : "结束审查事项")
              .accessibilityIdentifier(kind == .plan ? "plan-review-status-dismiss" : "code-review-status-dismiss")
          }
        }
        if let note = run?.reviewerSelectionNote, !note.isEmpty {
          Text(note).font(.caption2).foregroundColor(.orange)
        }
        if let error = run?.deliveryError { Text(error).font(.caption2).foregroundStyle(.secondary) }
        if model.failure != nil && run != nil { Text("显示上次状态，刷新失败").font(.caption2) }
      }.padding(.horizontal, 12).padding(.vertical, 6)
        .background(TerminalAppearance.background)
        .accessibilityIdentifier(kind == .plan ? "plan-review-status" : "code-review-status")
    }
  }
}

struct TerminalMonitoringStrips: View {
  @ObservedObject var codeReview: TerminalCodeReviewModel
  @ObservedObject var supervision: TaskSupervisionModel
  @ObservedObject var session: AppSession
  let controller: SessionController
  let terminalID: String
  let projectID: String
  let subtaskReceipts: [TerminalSubtaskReceiptItem]
  let onOpenSubtaskReceipt: (SubtaskReceiptSheetTarget) -> Void
  @Binding var showingSupervision: Bool
  var onDismissReviewSheet: () -> Void = {}
  var body: some View {
    TerminalCodeReviewStrip(model: codeReview, session: session, projectID: projectID, onDismissSheet: onDismissReviewSheet)
    TerminalSubtaskReceiptStrip(
      session: session,
      parentTerminalID: terminalID,
      receipts: subtaskReceipts,
      onOpenReceipt: onOpenSubtaskReceipt
    )
    if let watch = supervision.watch, watch.enabled {
      TaskSupervisionStrip(watch: watch, stale: !supervision.canRead || supervision.failure != nil) {
        controller.surface.view.window?.endEditing(true)
        showingSupervision = true
      }
    }
  }
}

struct TerminalCodeReviewView: View {
  @ObservedObject var session: AppSession
  @ObservedObject var model: TerminalCodeReviewModel
  let reviewID: String
  @Environment(\.dismiss) private var dismiss
  @State private var selectedReviewID: String?
  private var activeReviewID: String { selectedReviewID ?? reviewID }
  @State private var detail: TerminalCodeReviewDetail?
  @State private var failure: String?
  @State private var preview: URL?
  @State private var artifacts: [URL] = []
  @State private var loadingArtifactID: String?
  @State private var artifactFailure: String?

  private var isPlan: Bool {
    if let run = detail?.run { return run.isPlan }
    return model.page?.runs.first(where: { $0.reviewId == activeReviewID })?.isPlan == true
  }

  private func scopeDescription(_ scope: String?) -> String {
    switch scope {
    case "plan": return "本轮范围：仅计划文档，未核验用户目标。"
    case "plan_and_goals": return "本轮范围：计划文档及用户目标。"
    case "code": return "本轮范围：仅代码，未核验用户目标。"
    case "code_and_goals": return "本轮范围：代码及用户目标。"
    default: return "旧报告未单独声明目标核验范围。"
    }
  }

  var body: some View {
    NavigationView {
      List {
        if let runs = model.page?.runs, runs.count > 1 {
          Section {
            Menu("本终端最近的报告") {
              ForEach(runs) { run in
                Button("\(run.isPlan ? "[计划]" : "[代码]") \(run.createdAt) · \(run.status)") {
                  detail = nil
                  failure = nil
                  selectedReviewID = run.reviewId
                }
              }
            }
          }
        }
        if let failure { Text(failure).foregroundColor(.red) }
        if let detail {
          Section {
            Text(detail.run.status)
            if detail.run.isPlan, let files = detail.run.planFilePaths, !files.isEmpty {
              Text("受审计划：\(files.joined(separator: ", "))")
                .font(.caption.monospaced())
                .foregroundStyle(.secondary)
                .textSelection(.enabled)
            }
            Text(detail.run.createdAt).font(.caption).foregroundStyle(.secondary)
            if let round = detail.run.round {
              let reviewerText = detail.run.reviewerProfileId.map { "\($0) (\(detail.run.reviewerProvider ?? "codex"))" } ?? (detail.run.reviewerProvider ?? "codex")
              let reportedText = detail.run.caseReportedRounds.map { "（本事项有效报告 \($0) 轮）" } ?? ""
              Text("第 \(round) 轮审查\(reportedText) · Reviewer：\(reviewerText)").font(.caption).foregroundStyle(.secondary)
            }
            if detail.run.caseStatus == "open", detail.run.autoRoundLimitReached == true {
              Text("本事项已达自动复审上限（最多 3 轮有效审查 / 5 次自动尝试）；如需继续可手动重新发起 Review 或关闭当前事项。")
                .font(.caption)
                .foregroundColor(.orange)
            }
            if detail.run.stale {
              Text(detail.run.isPlan
                ? "计划文件在发审后已修改，旧报告仅对应发审时的冻结版本，不能作为当前新版本的通过结论。"
                : "审查期间代码或需求已变化，结论仅对应原冻结输入。")
                .foregroundColor(.orange)
            }
            if let fingerprint = detail.snapshot?.fingerprint { Text(fingerprint).font(.caption.monospaced()).textSelection(.enabled) }
          }
          if let report = detail.report {
            Section("结论") {
              Text(scopeDescription(report.scope))
              RunweaveMarkdownView(report.summary, density: .compact)
              Text(report.coverageComplete ? "已声明覆盖完整，仍需核对证据" : "覆盖存在缺口")
            }
            Section("问题（\(report.findings.count)）") {
              ForEach(Array(report.findings.enumerated()), id: \.offset) { _, finding in
                VStack(alignment: .leading, spacing: 6) {
                  Text("\(finding.severity) · \(finding.title)").font(.headline)
                  Text("\(finding.path):\(finding.lineStart)–\(finding.lineEnd) · \(finding.changeKind)/\(finding.side) · \(finding.basis)").font(.caption)
                  RunweaveMarkdownView(finding.impact, density: .compact)
                  evidence(finding.evidenceRefs, report: report)
                }
              }
            }
            Section("验证与目标核验") {
              ForEach(Array(report.checks.enumerated()), id: \.offset) { _, check in
                VStack(alignment: .leading, spacing: 6) {
                  Text("\(check.description) · \(check.status)")
                  Text(check.environment).font(.caption).foregroundStyle(.secondary)
                  RunweaveMarkdownView(check.observedResult, density: .compact)
                  evidence(check.evidenceRefs, report: report)
                }
              }
            }
            Section("覆盖与清理") {
              ForEach(Array(report.limitations.enumerated()), id: \.offset) { _, text in Text(text) }
              Text(report.cleanup)
              DisclosureGroup("\(detail.run.isPlan ? "受审计划文件" : "受审文件")（\(report.reviewedChanges.count)）") {
                ForEach(Array(report.reviewedChanges.enumerated()), id: \.offset) { _, entry in Text("\(entry.changeKind) · \(entry.path)").font(.caption) }
              }
            }
          } else {
            Text("报告尚未完成")
            ForEach(Array((detail.snapshot?.omissions ?? []).enumerated()), id: \.offset) { _, text in Text(text) }
          }
          Text(detail.run.isPlan
            ? "计划 Review 将 P0/P1 阻断问题回传主 Agent，由主 Agent 定位并修复计划文档后发起复审闭环；未验证项保留在报告中。"
            : "Review 将已复现问题回传主 Agent，由主 Agent 按当前任务已有授权修复并验证；未验证项保留在报告中。")
            .font(.caption).foregroundStyle(.secondary)
        } else if failure == nil { ProgressView("读取报告…") }
      }.navigationTitle(isPlan ? "计划 Review" : "代码 Review").navigationBarTitleDisplayMode(.inline)
        .toolbar { ToolbarItem(placement: .confirmationAction) { Button("关闭") { dismiss() } } }
        .refreshable { await load() }
    }.navigationViewStyle(.stack).task(id: "\(activeReviewID):\(model.canRead)") {
      while model.canRead && !Task.isCancelled {
        await load()
        if let run = detail?.run, !run.busy { break }
        do { try await Task.sleep(nanoseconds: 5_000_000_000) } catch { break }
      }
    }.quickLookPreview($preview)
      .onDisappear { for url in artifacts { try? FileManager.default.removeItem(at: url.deletingLastPathComponent()) } }
      .modifier(RunweaveMarkdownBrowserHost(
        session: session,
        returnLabel: "返回审查",
        isUnavailable: preview != nil,
        showResumeBar: true,
        resumeAccessibilityIdentifier: "code-review-browser-resume"
      ))
      .alert("无法打开证据", isPresented: Binding(get: { artifactFailure != nil }, set: { if !$0 { artifactFailure = nil } })) {
        Button("好", role: .cancel) { artifactFailure = nil }
      } message: {
        Text(artifactFailure ?? "")
      }
      .clarityMask().accessibilityIdentifier("code-review-report")
  }
  @ViewBuilder private func evidence(_ ids: [String], report: TerminalCodeReviewReport) -> some View {
    ForEach(ids, id: \.self) { id in
      if let artifact = report.artifacts.first(where: { $0.artifactId == id }) {
        Button {
          guard loadingArtifactID == nil else { return }
          loadingArtifactID = id
          artifactFailure = nil
          Task {
            defer { loadingArtifactID = nil }
            do { let url = try await model.artifact(reviewID: activeReviewID, artifact: artifact); artifacts.append(url); preview = url }
            catch { if !(error is CancellationError) { artifactFailure = displayError(error) } }
          }
        } label: {
          HStack(spacing: 6) {
            if loadingArtifactID == id {
              ProgressView().controlSize(.small)
            } else {
              Image(systemName: "paperclip")
            }
            Text("证据：\(id)")
          }
          .font(.caption.weight(.medium))
          .padding(.horizontal, 10).padding(.vertical, 6)
          .background(Color.accentColor.opacity(0.12), in: Capsule())
        }
        .buttonStyle(.borderless)
        .disabled(loadingArtifactID != nil)
      }
    }
  }
  private func load() async {
    do { detail = try await model.detail(activeReviewID); failure = nil }
    catch { if !(error is CancellationError) { failure = displayError(error) } }
  }
}
