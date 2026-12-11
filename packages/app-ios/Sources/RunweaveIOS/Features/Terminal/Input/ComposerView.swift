import IOSDiagnostics
import SwiftUI

struct TerminalComposerSheet: View {
  @EnvironmentObject private var quickInputs: BackendQuickInputModel
  let session: AppSession
  let controller: SessionController
  let terminalID: String
  let editor: CommandTextEditor
  @Binding var preventsDismissal: Bool
  @Binding var showingInstantReplies: Bool
  var shortcutsInitiallyVisible = false
  var sideChat: SideChatModel?
  var onSideChat: (() -> Void)?
  let onDismiss: () -> Void

  private var busy: Bool { preventsDismissal || quickInputs.saving }

  var body: some View {
    GeometryReader { geometry in
      ZStack(alignment: .bottom) {
        Color.clear.contentShape(Rectangle())
          .onTapGesture { if !busy { onDismiss() } }
          .accessibilityHidden(true)
        ComposerView(
          session: session, controller: controller, terminalID: terminalID,
          availableHeight: geometry.size.height, preventsDismissal: $preventsDismissal,
          showingInstantReplies: $showingInstantReplies,
          shortcutsInitiallyVisible: shortcutsInitiallyVisible,
          onActionSucceeded: onDismiss, onClose: onDismiss, closeDisabled: busy, onSideChat: onSideChat, sideChat: sideChat, textEditor: editor
        )
        .id(ObjectIdentifier(controller))
      }
    }
  }
}

struct ComposerView: View {
  @State private var sendDiagnostics: ClientDiagnosticOperation?
  let session: AppSession
  let controller: SessionController
  @StateObject private var state: TerminalComposerState
  @StateObject private var modelSettings: TerminalAgentSettingsModel
  private let textEditor: CommandTextEditor
  private let attachmentDrafts: TerminalAttachmentDrafts
  @ObservedObject private var attachmentRecord: TerminalAttachmentDrafts.Record
  let terminalID: String
  var active = true
  let availableHeight: CGFloat
  let onClose: () -> Void
  let closeDisabled: Bool
  @Binding var preventsDismissal: Bool
  @Binding var showingInstantReplies: Bool
  let onActionSucceeded: () -> Void
  let onSideChat: (() -> Void)?
  let sideChat: SideChatModel?
  @Environment(\.verticalSizeClass) private var verticalSizeClass
  @State private var failure: String?
  @State private var queuedNotice = false
  @State private var queuedNoticeTask: Task<Void, Never>?
  @State private var stopping = false
  @State private var submitting = false
  @State private var showingShortcuts = false
  @State private var editing = true
  @State private var inputHeight: CGFloat = 37
  @State private var chromeHeight: CGFloat = 124
  @State private var showingFailure = false
  @State private var accessoryHeight: CGFloat = 0
  @ScaledMetric private var minimumVisibleInput: CGFloat = 32

  private var hasAccessories: Bool {
    state.snapshot.inputBusy || state.snapshot.unconfirmedInput || showingShortcuts || failure != nil || queuedNotice || !attachments.isEmpty
  }
  private var visibleAccessoryHeight: CGFloat {
    hasAccessories ? min(accessoryHeight, max(0, availableHeight - chromeHeight - minimumVisibleInput)) : 0
  }
  private var maximumInputHeight: CGFloat { max(1, availableHeight - chromeHeight - visibleAccessoryHeight) }
  private var visibleInputHeight: CGFloat { min(inputHeight, maximumInputHeight) }

  init(
    session: AppSession, controller: SessionController, terminalID: String, active: Bool = true,
    availableHeight: CGFloat, preventsDismissal: Binding<Bool>,
    showingInstantReplies: Binding<Bool>,
    shortcutsInitiallyVisible: Bool = false,
    onActionSucceeded: @escaping () -> Void, onClose: @escaping () -> Void, closeDisabled: Bool, onSideChat: (() -> Void)? = nil, sideChat: SideChatModel? = nil, textEditor: CommandTextEditor
  ) {
    self.session = session
    self.controller = controller
    self.terminalID = terminalID
    self.active = active
    self.availableHeight = availableHeight
    self.onClose = onClose
    self.closeDisabled = closeDisabled
    self.attachmentDrafts = session.attachmentDrafts
    attachmentRecord = session.attachmentDrafts.record(terminalID)
    _state = StateObject(wrappedValue: TerminalComposerState(
      session: session, controller: controller, terminalID: terminalID))
    _modelSettings = StateObject(wrappedValue: TerminalAgentSettingsModel(
      initial: session.agentSettingsCache.cached(session: session, terminalID: terminalID)))
    _preventsDismissal = preventsDismissal
    _showingInstantReplies = showingInstantReplies
    _showingShortcuts = State(initialValue: shortcutsInitiallyVisible)
    self.onActionSucceeded = onActionSucceeded
    self.onSideChat = onSideChat
    self.sideChat = sideChat
    self.textEditor = textEditor
  }

  private var attachments: [TerminalDraftAttachment] { attachmentRecord.attachments }
  private var hasContent: Bool { hasText || !attachments.isEmpty }
  private var sendDisabled: Bool {
    !state.snapshot.canWrite || !state.snapshot.canSend || stopping || submitting
      || (!showStop && (!hasContent || attachments.contains { $0.path == nil }))
  }
  private var hasText: Bool {
    !state.snapshot.draft.trimmingCharacters(in: .whitespacesAndNewlines)
      .isEmpty
  }
  private var showStop: Bool { state.snapshot.commandActive && !hasContent }
  private var showsResend: Bool {
    state.snapshot.unconfirmedInput && !showStop && !state.snapshot.inputBusy && !stopping
  }
  private var actionLabel: String {
    showStop ? (stopping ? "停止中…" : "停止")
      : (state.snapshot.inputBusy ? "发送中…" : (state.snapshot.unconfirmedInput ? "重新发送" : "发送"))
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      #if DEBUG
        if ProcessInfo.processInfo.arguments.contains("--native-auth-validation"),
          verticalSizeClass != .compact,
          session.api?.baseURL.host == "127.0.0.1" || session.api?.baseURL.host == "localhost"
        {
          Button("调试：撤销远端登录") {
            Task {
              do {
                try await session.withConnection { try await $0.revokeRemoteLoginForValidation() }
                failure = "远端登录已撤销；发送草稿可验证认证失败处理"
              } catch { failure = displayError(error) }
            }
          }.font(.caption).disabled(!state.snapshot.canWrite)
        }
      #endif
      if hasAccessories {
        // On cramped keyboards/landscape, secondary content yields space to the editor and toolbar.
        ScrollView(.vertical) {
          VStack(alignment: .leading, spacing: 8) {
            if state.snapshot.inputBusy {
              Text("正在等待电脑确认；关闭面板不会撤回已发送内容，也不会自动重发。")
                .font(.caption).foregroundColor(.secondary).lineLimit(2)
            }
            if showingShortcuts {
              ShortcutBar(enabled: state.snapshot.canWrite && state.snapshot.canSend && !stopping && !submitting) { sequence in
                guard session.terminal?.id == terminalID, session.terminalController === controller,
                  session.canWrite, controller.canSend, !stopping, !submitting else { return }
                controller.sendRaw(sequence)
              }
            }
            if queuedNotice {
              Label("已加入队列", systemImage: "checkmark.circle.fill")
                .font(.caption.weight(.medium)).foregroundColor(.green)
            }
            if let failure {
              Button { showingFailure = true } label: {
                Text(failure).font(.caption).foregroundColor(.red).lineLimit(2)
              }.buttonStyle(.plain).accessibilityHint("查看完整错误")
            } else if state.snapshot.unconfirmedInput && !state.snapshot.inputBusy {
              Text("上次发送结果未确认，此草稿可能已送达。请先核对终端或会话结果，再决定是否重新发送。")
                .font(.caption).foregroundColor(.orange).fixedSize(horizontal: false, vertical: true)
            }
            ComposerAttachments(drafts: attachmentDrafts, session: session, terminalID: terminalID)
          }
          .frame(maxWidth: .infinity, alignment: .leading)
          .background(composerMeasurement("accessories"))
        }
        .frame(height: visibleAccessoryHeight)
        .background(composerMeasurement("accessoryViewport"))
      }
      VStack(alignment: .leading, spacing: 4) {
        inputCard
      }
      .padding(.horizontal, 10).padding(.top, 6).padding(.bottom, 4)
      .background(TerminalAppearance.panel)
      .clipShape(RoundedRectangle(cornerRadius: 16))
      .overlay(
        RoundedRectangle(cornerRadius: 16).strokeBorder(
          editing ? TerminalAppearance.accent.opacity(0.6) : TerminalAppearance.border,
          lineWidth: 1
        ))
    }
    .padding(.horizontal, 16).padding(.vertical, 8)
    .frame(maxWidth: .infinity)
    .background(TerminalAppearance.background)
    .clipShape(RoundedRectangle(cornerRadius: 20))
    .accessibilityAction(.escape) {
      if !closeDisabled { onClose() }
    }
    .background(composerMeasurement("panel"))
    .onPreferenceChange(ComposerMeasurements.self) { sizes in
      guard let panel = sizes["panel"], let editor = sizes["editor"] else { return }
      if let height = sizes["accessories"], abs(accessoryHeight - height) > 0.5 { accessoryHeight = height }
      let next = ceil(panel - editor - (sizes["accessoryViewport"] ?? 0))
      if abs(chromeHeight - next) > 0.5 { chromeHeight = next }
    }
    .task {
      await modelSettings.refresh(session: session, terminalID: terminalID)
      while !Task.isCancelled {
        try? await Task.sleep(nanoseconds: 10_000_000_000)
        if !Task.isCancelled && modelSettings.page == .input {
          await modelSettings.refresh(session: session, terminalID: terminalID)
        }
      }
    }
    .onDisappear { sendDiagnostics?.stage(.uiUpdated); sendDiagnostics = nil }
    .onChange(of: state.snapshot.draft) { draft in
      if draft.isEmpty { sendDiagnostics?.stage(.uiUpdated); sendDiagnostics = nil }
    }
    .onChange(of: modelSettings.page) { page in
      editing = page == .input
    }
    .alert("操作失败", isPresented: $showingFailure) {
      Button("关闭", role: .cancel) {}
    } message: { Text(failure ?? "") }
  }

  private var inputCard: some View {
    MediaControls(
      session: session, terminalID: terminalID, canWrite: state.snapshot.canWrite,
      visible: active,
      preventsDismissal: $preventsDismissal
    ) { attachment in
      VStack(spacing: 8) {
        if modelSettings.page == .input {
          HStack(alignment: .top, spacing: 4) {
            editor
            Button {
              editing = false
              onClose()
            } label: {
              Image(systemName: "chevron.down")
                .font(.system(size: 14, weight: .semibold))
                .foregroundColor(.secondary)
                .frame(width: 32, height: 32)
                .contentShape(Rectangle())
            }
            .disabled(closeDisabled)
            .accessibilityLabel("收起输入面板")
            .accessibilityIdentifier("terminal-composer-close")
          }
          HStack(spacing: 2) {
            actionsMenu(attachment: attachment)
              .layoutPriority(1)
            if let summary = modelSettings.summary {
              Button {
                editing = false
                modelSettings.showModels()
              } label: {
                HStack(spacing: 3) {
                  Text(summary).font(.caption.weight(.medium)).lineLimit(1).truncationMode(.tail)
                  Image(systemName: "chevron.up.chevron.down").font(.system(size: 9, weight: .semibold)).opacity(0.7)
                }
                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
              }
              .layoutPriority(0.5)
              .accessibilityLabel(modelSettings.accessibilityLabel)
              .accessibilityIdentifier("terminal-agent-settings-open")
              .disabled(modelSettings.saving)
            }
            if let onSideChat {
              Button {
                if let committed = textEditor.commitComposition() { session.setDraft(committed, terminalID: terminalID) }
                editing = false
                onSideChat()
              } label: {
                if let sideChat { SideChatComposerLabel(model: sideChat) }
                else {
                  Image(systemName: "bubble.left.and.bubble.right")
                    .font(.system(size: 16, weight: .medium))
                    .frame(width: 36, height: 44)
                }
              }
              .accessibilityIdentifier("terminal-composer-side-chat").disabled(closeDisabled)
            }
            Spacer(minLength: 0)
            controls.layoutPriority(1)
          }
        } else {
          TerminalAgentSettingsView(
            model: modelSettings, session: session, terminalID: terminalID,
            height: min(320, max(120, availableHeight * 0.52))
          )
          .background(composerMeasurement("editor"))
        }
      }
    }
    .buttonStyle(TerminalControlButtonStyle())
    .foregroundColor(.secondary)
  }

  private var editor: some View {
    CommandTextView(
      text: Binding(
        get: { state.snapshot.draft },
        set: {
          guard session.terminal?.id == terminalID, session.terminalController === controller else { return }
          session.setDraft($0, terminalID: terminalID)
        }),
      isFocused: $editing, collapsesWhenUnfocused: false,
      maximumHeight: maximumInputHeight, onHeightChange: { inputHeight = $0 }, editor: textEditor
    )
    .frame(height: visibleInputHeight)
    .background(composerMeasurement("editor"))
    .overlay(alignment: .topLeading) {
      if state.snapshot.draft.isEmpty {
        Text("输入命令或告诉 Agent 要做什么…")
          .font(.body).foregroundColor(.secondary)
          .padding(.horizontal, 5).padding(.top, 8)
          .allowsHitTesting(false).accessibilityHidden(true)
      }
    }
  }

  private func actionsMenu(attachment: AnyView) -> some View {
    Menu {
      attachment
      if let key = state.snapshot.queueKey {
        Button { submit(queue: true) } label: {
          Label("排队", systemImage: "text.badge.plus")
        }
        .accessibilityIdentifier("terminal-composer-queue")
        .accessibilityHint(
          key == .tab
            ? "使用 Tab 加入 Agent 原生队列"
            : key == .altM ? "加入 AGY 原生消息队列" : "使用 Alt+Enter 加入 Agent 原生队列"
        )
        .disabled(sendDisabled || !hasContent || state.snapshot.inputBusy)
      }
      Button {
        showingInstantReplies.toggle()
        if showingInstantReplies {
          editing = false
          onClose()
        }
      } label: {
        Label(showingInstantReplies ? "收起一键回复" : "关闭输入并展开一键回复", systemImage: "bolt.fill")
      }
      .accessibilityLabel(showingInstantReplies ? "收起一键回复" : "展开一键回复")
      .accessibilityValue(showingInstantReplies ? "已展开" : "已收起")
      .accessibilityHint("在终端底部显示可以、继续和不需要，点击立即发送")
      .accessibilityIdentifier("terminal-instant-replies-toggle")
      .disabled(closeDisabled || state.snapshot.inputBusy)
    } label: {
      Image(systemName: "plus")
        .foregroundColor(TerminalAppearance.accent)
        .frame(width: 44, height: 44)
    }
    .accessibilityLabel("更多输入操作")
    .accessibilityIdentifier("terminal-composer-actions")
  }

  private var controls: some View {
    HStack(spacing: 4) {
      Button {
        showingShortcuts.toggle()
      } label: {
        Image(systemName: "keyboard")
          .foregroundColor(showingShortcuts ? TerminalAppearance.accent : .secondary)
          .frame(width: 44, height: 44)
          .background(showingShortcuts ? TerminalAppearance.accent.opacity(0.14) : .clear)
          .clipShape(RoundedRectangle(cornerRadius: 12))
      }
      .accessibilityLabel(showingShortcuts ? "收起快捷键" : "展开快捷键")
      .accessibilityValue(showingShortcuts ? "已展开" : "已收起")
      .accessibilityIdentifier("terminal-shortcuts-toggle")
      if let key = state.snapshot.queueKey, hasContent, !showStop, !showsResend {
        Button { submit(queue: true) } label: {
          Image(systemName: "text.badge.plus")
            .foregroundColor(TerminalAppearance.accent)
            .frame(width: 44, height: 44)
            .background(TerminalAppearance.accent.opacity(0.14))
            .clipShape(RoundedRectangle(cornerRadius: 12))
        }
        .accessibilityLabel("排队")
        .accessibilityIdentifier("terminal-composer-queue-button")
        .accessibilityHint(
          key == .tab
            ? "使用 Tab 加入 Agent 原生队列"
            : key == .altM ? "加入 AGY 原生消息队列" : "使用 Alt+Enter 加入 Agent 原生队列"
        )
        .disabled(sendDisabled || state.snapshot.inputBusy)
        .opacity(sendDisabled || state.snapshot.inputBusy ? 0.4 : 1)
      }
      sendButton
    }
    .buttonStyle(TerminalControlButtonStyle())
    .foregroundColor(.secondary)
  }

  private var sendButton: some View {
    Button { submit() } label: {
      Group {
        if stopping || state.snapshot.inputBusy {
          ProgressView().tint(TerminalAppearance.background)
        } else if showsResend {
          Text("重新发送").font(.caption.weight(.semibold))
        } else {
          Image(systemName: showStop ? "stop.fill" : "arrow.up")
        }
      }
      .frame(width: showsResend ? 80 : 44, height: 44)
      .foregroundColor(showStop ? .white : TerminalAppearance.background)
      .background(showStop ? Color.red : TerminalAppearance.accent)
      .clipShape(RoundedRectangle(cornerRadius: 12))
    }
    .accessibilityLabel(actionLabel)
    .accessibilityIdentifier("terminal-composer-submit")
    .disabled(sendDisabled)
    .opacity(sendDisabled ? 0.4 : 1)
  }

  private func submit(queue: Bool = false) {
    guard session.terminal?.id == terminalID, session.terminalController === controller,
      session.canWrite, controller.canSend, !stopping, !submitting else { return }
    if let committed = textEditor.commitComposition() {
      session.setDraft(committed, terminalID: terminalID)
    }
    failure = nil
    // Presentation is a deduplicated snapshot; actions always validate the current source state.
    let draft = session.terminalDrafts[terminalID] ?? ""
    guard !queue || (session.composerQueueKey(terminalID: terminalID) != nil
      && (!draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !attachments.isEmpty)) else { return }
    let stop = !queue && session.isCommandActive(terminalID)
      && draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && attachments.isEmpty
    if !stop && !queue {
      editing = false
      showingShortcuts = false
    }
    session.recordUserAction(stop ? "composer.stop" : (queue ? "composer.queue" : "composer.send"), terminalID: terminalID)
    if stop { stopping = true }
    submitting = true
    Task {
      defer { stopping = false; submitting = false }
      do {
        if stop {
          try await session.stopCommand(terminalID)
        } else {
          sendDiagnostics = try await session.sendCommand(terminalID: terminalID, queue: queue)
        }
        if queue {
          editing = true
          UIImpactFeedbackGenerator(style: .light).impactOccurred()
          queuedNotice = true
          queuedNoticeTask?.cancel()
          queuedNoticeTask = Task { @MainActor in
            do { try await Task.sleep(nanoseconds: 1_500_000_000) } catch { return }
            queuedNotice = false
          }
        } else {
          onActionSucceeded()
        }
      } catch {
        if !(error is CancellationError) {
          failure = stop ? displayError(error) : displayInputError(error)
          if !stop && session.suppressedQuickInputDrafts.contains(terminalID) {
            failure = "快捷回复发送未确认，请确认电脑端支持本地快捷回复。不会自动重发或改为记录历史。\n"
              + displayInputError(error)
          }
        }
      }
    }
  }
}

private struct ComposerMeasurements: PreferenceKey {
  static var defaultValue: [String: CGFloat] = [:]
  static func reduce(value: inout [String: CGFloat], nextValue: () -> [String: CGFloat]) {
    value.merge(nextValue()) { _, next in next }
  }
}

private func composerMeasurement(_ key: String) -> some View {
  GeometryReader { geometry in
    Color.clear.preference(key: ComposerMeasurements.self, value: [key: geometry.size.height])
  }
}
