import Clarity
import RunweaveBrowser
import RunweaveMarkdown
import SwiftUI

struct ConversationReaderView: View {
  @Environment(\.scenePhase) private var scenePhase
  @ObservedObject var session: AppSession
  @ObservedObject private var browser: BrowserSession
  let controller: SessionController
  let terminalID: String
  let projectID: String
  @ObservedObject var changes: ProjectChangesModel
  let title: String
  let close: () -> Void
  @StateObject private var model: ConversationReaderModel
  @StateObject private var anchor = ConversationScrollAnchor()
  @State private var fileLink: FileLink?
  @State private var selectionMessage: TerminalConversation.Message?
  @State private var showingMetricsDetail = false
  @State private var activeHandoffSource: ContextHandoffExpectedSource?
  @State private var pendingHandoffFromMetrics: ContextHandoffExpectedSource?

  private struct FileLink: Identifiable {
    let id = UUID()
    let reference: TerminalFileReference
    let panelID: String?
  }

  init(session: AppSession, controller: SessionController, terminalID: String, projectID: String, changes: ProjectChangesModel, title: String, expectedTarget: TerminalConversation.Target? = nil, close: @escaping () -> Void) {
    self.session = session; self.controller = controller; self.terminalID = terminalID; self.title = title
    self.close = close
    self.projectID = projectID; self.changes = changes
    self.browser = session.browser
    _model = StateObject(wrappedValue: ConversationReaderModel(session: session, controller: controller, terminalID: terminalID, expectedTarget: expectedTarget))
  }
  var body: some View {
    NavigationView {
      VStack(spacing: 0) {
        if let failure = model.failure, !model.targetChanged {
          Text(failure).font(.caption).foregroundColor(.orange).frame(maxWidth: .infinity, alignment: .leading).padding(16)
            .accessibilityIdentifier("conversation-error")
        }
        if let sessionMetrics = model.data?.sessionMetrics, sessionMetrics.hasAnyValue {
          TerminalSessionMetricsStrip(
            metrics: sessionMetrics,
            provider: model.data?.target?.provider,
            compact: false,
            onOpenDetail: { showingMetricsDetail = true },
            onHandoff: metricsHandoffSource.map { source in
              { activeHandoffSource = source }
            }
          )
        }
        ScrollView {
          VStack(alignment: .leading, spacing: 24) {
            VStack(alignment: .leading, spacing: 10) {
              Text(model.data?.target?.provider ?? "Agent").font(.caption).foregroundColor(TerminalAppearance.accent)
              Text(title).font(.title2.bold())
              Text("\(model.data?.turns.count ?? 0) 轮对话").font(.caption).foregroundColor(.secondary)
            }
            ForEach(Array((model.data?.turns ?? []).enumerated()), id: \.element.id) { index, turn in
              VStack(alignment: .leading, spacing: 24) {
                Divider()
                ForEach(turn.messages) { message in
                  VStack(alignment: .leading, spacing: 12) {
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                      Text(message.role == "user" ? "你 · 第 \(index + 1) 轮" : model.data?.target?.provider ?? "Agent")
                        .font(.caption).foregroundColor(TerminalAppearance.accent)
                      if message.role == "assistant", let turnSummary = turn.metrics?.inlineSummary {
                        Text(turnSummary)
                          .font(.caption2.monospacedDigit())
                          .foregroundColor(.secondary)
                          .lineLimit(1)
                      }
                      Spacer(minLength: 0)
                    }
                    RunweaveMarkdownView(message.text, density: .document)
                    ConversationCopyActions(message: message) { selectionMessage = message }
                  }
                  .frame(maxWidth: .infinity, alignment: .leading)
                  .padding(message.role == "user" ? 16 : 0)
                  .background(message.role == "user" ? TerminalAppearance.panel : Color.clear)
                  .cornerRadius(12)
                  .background(GeometryReader { geometry in
                    Color.clear.preference(key: ConversationMessageFrames.self, value: [message.id: geometry.frame(in: .global)])
                  })
                }
              }
            }
            if model.data?.turns.isEmpty != false {
              VStack(spacing: 12) {
                Text(model.loading ? "正在读取会话…" : emptyText).foregroundColor(.secondary)
                if !model.loading, model.targetChanged {
                  Button("读取当前会话") { model.reopen() }
                    .buttonStyle(.borderedProminent)
                } else if !model.loading, model.failure != nil, model.data == nil {
                  Button("重新读取") { anchor.captureForRefresh(); model.refresh() }
                    .buttonStyle(.borderedProminent)
                }
              }.frame(maxWidth: .infinity).padding(.vertical, 48)
            }
          }.padding(20).frame(maxWidth: .infinity, alignment: .leading)
            .background(ConversationScrollProbe(anchor: anchor).frame(width: 0, height: 0))
        }.accessibilityIdentifier("conversation-scroll")
          .refreshable {
            if model.targetChanged { model.reopen() }
            else { anchor.captureForRefresh(); model.refresh() }
          }
          .onPreferenceChange(ConversationMessageFrames.self) { anchor.update($0) }
        HStack {
          Text(status).font(.caption2).foregroundColor(.secondary)
          Spacer()
          Button { anchor.latest(animated: !UIAccessibility.isReduceMotionEnabled) } label: {
            Label("回到最新", systemImage: "arrow.down")
          }
          .font(.caption)
          .disabled(model.data?.turns.isEmpty != false)
        }.padding(16).background(TerminalAppearance.panel)
      }
      .background(TerminalAppearance.background)
      .navigationTitle("会话阅读").navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) { Button("终端", action: close) }
        ToolbarItem(placement: .navigationBarTrailing) {
          Button {
            if model.targetChanged { model.reopen(); return }
            anchor.captureForRefresh(); model.refresh()
          } label: {
            if model.loading { ProgressView() } else { Image(systemName: "arrow.clockwise") }
          }.disabled(model.loading).accessibilityLabel(model.targetChanged ? "读取当前会话" : "刷新").accessibilityIdentifier("conversation-refresh")
        }
      }
    }.navigationViewStyle(.stack).tint(TerminalAppearance.accent).clarityMask()
      .sheet(item: $selectionMessage) { message in
        NavigationView {
          ConversationSelectableText(text: message.text)
            .navigationTitle("选择文本").navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("完成") { selectionMessage = nil } } }
        }.navigationViewStyle(.stack).clarityMask()
      }
      .sheet(item: $fileLink) { link in
        TerminalFilePreview(session: session, terminalID: terminalID, projectID: projectID,
          source: .link(link.reference, panelID: link.panelID), close: { fileLink = nil }, model: changes)
          .clarityMask().mobileAnalyticsScreen(.filePreview)
      }
      .sheet(isPresented: $showingMetricsDetail, onDismiss: {
        if let source = pendingHandoffFromMetrics {
          pendingHandoffFromMetrics = nil
          activeHandoffSource = source
        }
      }) {
        TerminalSessionMetricsDetailSheet(
          metrics: model.data?.sessionMetrics,
          provider: model.data?.target?.provider,
          threadID: model.data?.target?.threadId,
          targetLabel: title,
          refreshing: model.loading,
          onRefresh: {
            if model.targetChanged { model.reopen(); return }
            anchor.captureForRefresh(); model.refresh()
          },
          onRequestHandoff: metricsHandoffSource.map { source in
            { pendingHandoffFromMetrics = source }
          }
        ).clarityMask()
      }
      .sheet(item: $activeHandoffSource) { source in
        ContextHandoffSheet(
          session: session,
          terminalID: terminalID,
          expectedSource: source
        )
      }
      .modifier(RunweaveMarkdownBrowserHost(
        session: session,
        returnLabel: "返回阅读",
        isUnavailable: fileLink != nil || selectionMessage != nil || showingMetricsDetail || activeHandoffSource != nil,
        showResumeBar: true,
        resumeAccessibilityIdentifier: "conversation-browser-resume",
        onBeforeOpenLink: {
          anchor.capture()
          anchor.persist()
        },
        onLocalFile: { url in
          guard session.terminal?.id == terminalID, session.terminal?.projectId == projectID,
            session.terminalController === controller, browser.state != .presented, !browser.hasPrompt,
            let reference = TerminalFileReference.parse(url.isFileURL ? url.absoluteString : "file://" + url.absoluteString)
          else { return .discarded }
          anchor.capture(); anchor.persist()
          fileLink = FileLink(reference: reference, panelID: model.data?.target?.panelId)
          return .handled
        }
      ))
      .onAppear { model.open() }
      .onDisappear {
        anchor.persist()
        if browser.state != .presented {
          model.cancel()
        }
      }
      .onChange(of: model.data?.readAt) { _ in
        anchor.bind(model.readingPositionKey)
        anchor.commit()
      }
      .onChange(of: scenePhase) { phase in if phase != .active { anchor.persist() } }
      .onChange(of: session.browserSource) { _ in model.cancel(); close() }
      .onChange(of: session.terminal?.id) { id in if id != terminalID { model.cancel(); close() } }
      .onChange(of: session.terminalController.map(ObjectIdentifier.init)) { identity in
        if identity != ObjectIdentifier(controller) { model.cancel(); close() }
      }
  }
  private var metricsHandoffSource: ContextHandoffExpectedSource? {
    guard session.canEditTerminal(terminalID),
      let target = model.data?.target,
      !target.threadId.isEmpty,
      !target.provider.isEmpty
    else { return nil }
    if let workspace = session.panelWorkspaces.workspace(scope: session.connection?.scope, terminalID: terminalID),
      let panel = workspace.panel(id: target.panelId),
      let ctx = panel.codexContext, !ctx.closed {
      guard let primary = ctx.primaryThreadId, !primary.isEmpty, target.threadId == primary else {
        return nil
      }
    }
    if target.provider == "codex",
      let homeTerminal = session.home.terminal(terminalID),
      let parsedKey = SessionMetricsFormatting.parseConversationKey(homeTerminal.conversationKey),
      parsedKey.provider == "codex",
      (target.panelId == nil || parsedKey.panelID == nil || target.panelId == parsedKey.panelID),
      parsedKey.threadID != target.threadId {
      return nil
    }
    return ContextHandoffExpectedSource(
      panelID: target.panelId,
      threadID: target.threadId,
      provider: target.provider
    )
  }
  private var emptyText: String {
    if model.targetChanged { return "当前终端已切换到新会话" }
    if model.failure != nil && model.data == nil { return "点击刷新重试" }
    switch model.data?.availability {
    case "no_thread": return "未找到当前终端的最新会话"
    case "provider_unsupported": return "当前 Agent 暂不支持会话阅读"
    case "source_missing": return "会话记录已不可用"
    default: return "暂无可读取的对话"
    }
  }
  private var status: String {
    guard let data = model.data else { return "尚未读取" }
    let time = scheduledParseDate(data.readAt).map { $0.formatted(date: .omitted, time: .standard) } ?? data.readAt
    return "读取于 \(time)" + (data.partial ? " · 部分内容不可读" : model.unchanged ? " · 内容无变化" : "")
  }
}
