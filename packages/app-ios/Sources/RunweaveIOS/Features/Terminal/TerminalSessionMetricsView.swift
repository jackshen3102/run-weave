import SwiftUI

struct TerminalSessionMetricsHost: View {
  @ObservedObject var model: TerminalSessionMetricsModel
  @ObservedObject var session: AppSession
  @ObservedObject var controller: SessionController
  let terminalID: String
  let title: String
  let snapshot: TerminalPresentationSnapshot
  let active: Bool
  let onDismissSheet: () -> Void
  @State private var pendingHandoffSource: ContextHandoffExpectedSource?
  @State private var activeHandoffSource: ContextHandoffExpectedSource?

  private var syncKey: String {
    [
      String(session.generation),
      String(active),
      String(model.workspaceRevision),
      String(controller.connectionStatus == "已连接"),
      snapshot.status ?? "",
      snapshot.state?.state ?? "",
      snapshot.state?.agent ?? "",
      snapshot.programStatus?.state ?? "",
      snapshot.conversationKey ?? "",
      snapshot.conversationRevision ?? "",
      snapshot.threadId ?? "",
      snapshot.threadProvider ?? "",
      snapshot.lastThreadId ?? "",
      snapshot.lastThreadProvider ?? "",
      snapshot.lastThreadUpdatedAt ?? "",
      snapshot.activePanelId ?? "",
      snapshot.panelCount.map(String.init) ?? "",
      snapshot.completionRevision.map(String.init) ?? "",
    ].joined(separator: "|")
  }

  private var availableHandoffSource: ContextHandoffExpectedSource? {
    guard session.canEditTerminal(terminalID) else { return nil }
    return model.handoffSource
  }

  var body: some View {
    VStack(spacing: 0) {
      if let metrics = model.metrics {
        TerminalSessionMetricsStrip(
          metrics: metrics,
          provider: model.provider,
          compact: true,
          onOpenDetail: {
            controller.surface.view.window?.endEditing(true)
            model.refreshOnOpen()
            model.showingDetail = true
          },
          onHandoff: availableHandoffSource.map { source in
            {
              controller.surface.view.window?.endEditing(true)
              activeHandoffSource = source
              model.showingHandoff = true
            }
          }
        )
      }
    }
    .task(id: syncKey) {
      model.sync(snapshot: snapshot, active: active)
      if active {
        await model.pollWhileRunning()
      }
    }
    .onChange(of: session.generation) { _ in model.resetForGenerationChange() }
    .onChange(of: model.metrics) { metrics in
      if metrics == nil { model.showingDetail = false }
    }
    .onDisappear { model.suspend() }
    .sheet(isPresented: $model.showingDetail, onDismiss: {
      if let source = pendingHandoffSource {
        pendingHandoffSource = nil
        activeHandoffSource = source
        model.showingHandoff = true
      } else {
        onDismissSheet()
      }
    }) {
      TerminalSessionMetricsDetailSheet(
        metrics: model.metrics,
        provider: model.provider,
        threadID: model.threadID,
        targetLabel: model.displayTargetLabel(fallbackTitle: title),
        refreshing: model.refreshing,
        onRefresh: { model.manualRefresh() },
        onRequestHandoff: availableHandoffSource.map { source in
          { pendingHandoffSource = source }
        }
      ).clarityMask()
    }
    .sheet(isPresented: $model.showingHandoff, onDismiss: {
      activeHandoffSource = nil
      onDismissSheet()
    }) {
      ContextHandoffSheet(
        session: session,
        terminalID: terminalID,
        expectedSource: activeHandoffSource
      )
    }
  }
}

struct TerminalSessionMetricsStrip: View {
  let metrics: TerminalConversation.SessionMetrics
  let provider: String?
  let compact: Bool
  let onOpenDetail: () -> Void
  let onHandoff: (() -> Void)?

  var body: some View {
    if let summary = metrics.summaryText(compact: compact) {
      let nearLimit = metrics.nearLimit
      let providerLabel = SessionMetricsFormatting.providerLabel(provider)
      HStack(spacing: 8) {
        Button(action: onOpenDetail) {
          HStack(spacing: 5) {
            Image(systemName: "gauge")
              .font(.system(size: 11, weight: .semibold))
              .foregroundColor(nearLimit ? .orange : TerminalAppearance.accent)
            Text(summary)
              .font(.caption2.weight(.medium).monospacedDigit())
              .lineLimit(1)
          }
          .foregroundColor(nearLimit ? .orange : .primary)
          .padding(.horizontal, 10)
          .padding(.vertical, 5)
          .background(nearLimit ? Color.orange.opacity(0.14) : TerminalAppearance.panel, in: Capsule())
          .overlay(
            Capsule().strokeBorder(
              nearLimit ? Color.orange.opacity(0.45) : TerminalAppearance.border,
              lineWidth: 0.75
            )
          )
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("session-metrics-pill-trigger")
        .accessibilityLabel("\(providerLabel) 会话指标，\(summary)")
        .accessibilityHint("点击查看上下文占用与缓存明细")

        if nearLimit, let onHandoff {
          Button(action: onHandoff) {
            HStack(spacing: 4) {
              Image(systemName: "arrow.left.arrow.right")
                .font(.system(size: 10, weight: .semibold))
              Text("上下文交接")
                .font(.caption2.weight(.semibold))
                .lineLimit(1)
            }
            .foregroundColor(.orange)
            .padding(.horizontal, 9)
            .padding(.vertical, 5)
            .background(Color.orange.opacity(0.18), in: Capsule())
            .overlay(Capsule().strokeBorder(Color.orange.opacity(0.5), lineWidth: 0.75))
          }
          .buttonStyle(.plain)
          .accessibilityIdentifier("conversation-context-handoff-cta")
        }

        Spacer(minLength: 0)

        if !nearLimit, let model = metrics.trimmedModel {
          Text(model)
            .font(.system(size: 10, design: .monospaced))
            .foregroundColor(.secondary)
            .lineLimit(1)
            .truncationMode(.middle)
        }
      }
      .padding(.horizontal, 12)
      .padding(.vertical, 5)
      .background(TerminalAppearance.background)
      .overlay(alignment: .bottom) {
        Rectangle().fill(TerminalAppearance.border).frame(height: 0.5)
      }
      .accessibilityElement(children: .contain)
      .accessibilityIdentifier(compact ? "header-session-metrics" : "conversation-session-metrics")
    }
  }
}

struct TerminalSessionMetricsDetailSheet: View {
  @Environment(\.dismiss) private var dismiss
  let metrics: TerminalConversation.SessionMetrics?
  let provider: String?
  let threadID: String?
  let targetLabel: String?
  let refreshing: Bool
  let onRefresh: (() -> Void)?
  let onRequestHandoff: (() -> Void)?

  var body: some View {
    let providerLabel = SessionMetricsFormatting.providerLabel(provider)
    let targetAnchor = SessionMetricsFormatting.targetAnchor(targetLabel: targetLabel, threadID: threadID)
    let sheet = NavigationView {
      Form {
        if let metrics, metrics.hasAnyValue {
          if metrics.trimmedModel != nil || targetAnchor != nil {
            Section {
              if let model = metrics.trimmedModel {
                HStack(spacing: 12) {
                  Text("模型").foregroundColor(.secondary)
                  Spacer(minLength: 8)
                  Text(model)
                    .font(.caption.monospaced())
                    .multilineTextAlignment(.trailing)
                    .textSelection(.enabled)
                }
              }
              if let targetAnchor {
                HStack(spacing: 12) {
                  Text("会话").foregroundColor(.secondary)
                  Spacer(minLength: 8)
                  Text(targetAnchor)
                    .font(.caption.monospaced())
                    .foregroundColor(.secondary)
                    .lineLimit(1)
                    .truncationMode(.middle)
                    .accessibilityIdentifier("session-metrics-target-anchor")
                }
              }
            }
          }

          Section("上下文与缓存") {
            if let contextDetail = metrics.contextUsageDetailText {
              VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 12) {
                  Text("Context 占用").foregroundColor(.secondary)
                  Spacer(minLength: 8)
                  Text(contextDetail)
                    .font(.subheadline.weight(.medium).monospacedDigit())
                    .multilineTextAlignment(.trailing)
                }
                if let ratio = metrics.contextRatio {
                  ProgressView(value: min(1.0, max(0.0, ratio)))
                    .tint(metrics.nearLimit ? .orange : TerminalAppearance.accent)
                }
              }
            }
            if let cachePercent = metrics.cachePercent {
              HStack(spacing: 12) {
                Text("缓存命中率").foregroundColor(.secondary)
                Spacer(minLength: 8)
                Text("\(cachePercent)%")
                  .font(.subheadline.weight(.medium).monospacedDigit())
                  .foregroundColor(TerminalAppearance.accent)
              }
            }
            if let totalOutput = metrics.totalOutputDetailText {
              HStack(spacing: 12) {
                Text("累计输出 Token").foregroundColor(.secondary)
                Spacer(minLength: 8)
                Text(totalOutput)
                  .font(.subheadline.weight(.medium).monospacedDigit())
              }
            }
            if let elapsed = metrics.lastTurnElapsedDetailText {
              HStack(spacing: 12) {
                Text("最近轮次耗时").foregroundColor(.secondary)
                Spacer(minLength: 8)
                Text(elapsed)
                  .font(.subheadline.weight(.medium).monospacedDigit())
              }
            }
          }

          if metrics.nearLimit, let percent = metrics.contextPercent {
            Section {
              VStack(alignment: .leading, spacing: 10) {
                Text("上下文已达 \(percent)%，建议发起上下文交接以保持干净上下文。")
                  .font(.footnote)
                  .foregroundColor(.orange)
                if let onRequestHandoff {
                  Button {
                    onRequestHandoff()
                    dismiss()
                  } label: {
                    Label("立即发起上下文交接", systemImage: "arrow.left.arrow.right")
                      .font(.subheadline.weight(.medium))
                  }
                  .tint(.orange)
                  .accessibilityIdentifier("session-metrics-handoff-button")
                }
              }
              .padding(.vertical, 2)
            }
          }
        } else {
          Section {
            Text("当前暂无可用的会话指标")
              .foregroundColor(.secondary)
          }
        }
      }
      .navigationTitle("\(providerLabel) 会话指标")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .navigationBarLeading) {
          if let onRefresh {
            Button(action: onRefresh) {
              if refreshing {
                ProgressView()
              } else {
                Image(systemName: "arrow.clockwise")
              }
            }
            .disabled(refreshing)
            .accessibilityLabel("刷新会话指标")
            .accessibilityIdentifier("session-metrics-refresh")
          }
        }
        ToolbarItem(placement: .navigationBarTrailing) {
          Button("关闭") { dismiss() }
        }
      }
    }
    .navigationViewStyle(.stack)
    .tint(TerminalAppearance.accent)

    if #available(iOS 16.0, *) {
      sheet
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
    } else {
      sheet
    }
  }
}
