import Combine
import SwiftUI
import UIKit

private struct HomeBranchBadgeBounds: PreferenceKey {
  static var defaultValue: Anchor<CGRect>? { nil }
  static func reduce(value: inout Anchor<CGRect>?, nextValue: () -> Anchor<CGRect>?) {
    value = nextValue() ?? value
  }
}

struct HomeTerminalRow: View, Equatable {
  @ObservedObject var session: AppSession
  private let initialTerminal: HomeTerminal
  private let record: HomeState.TerminalRecord
  private let connectionScope: String?
  @StateObject private var state: StateProjection<HomeState.TerminalSnapshot>
  let projectName: String?
  let inAttentionSection: Bool
  let attentionSlot: AttentionSlot?
  var branchStatus: HomeBranchStatus? = nil
  var parentSubtaskBadge: HomeParentSubtaskBadge? = nil
  var toggleSubtasksExpanded: (() -> Void)? = nil
  var isIndentedChild: Bool = false
  var childTask: TerminalTask? = nil
  var parentSourceTitle: String? = nil
  var pendingReceiptCount: Int = 0
  var manualReceiptCount: Int = 0
  let showBranchUpdates: () -> Void
  let rename: () -> Void
  let move: () -> Void
  let delete: () -> Void
  @State private var handoff = false
  @State private var showingCopied = false
  @State private var forkFailure: String?
  private var terminal: HomeTerminal { state.value.terminal ?? initialTerminal }

  init(session: AppSession, terminal: HomeTerminal, projectName: String?, inAttentionSection: Bool = false, attentionSlot: AttentionSlot? = nil,
    branchStatus: HomeBranchStatus? = nil,
    parentSubtaskBadge: HomeParentSubtaskBadge? = nil,
    toggleSubtasksExpanded: (() -> Void)? = nil,
    isIndentedChild: Bool = false,
    childTask: TerminalTask? = nil,
    parentSourceTitle: String? = nil,
    pendingReceiptCount: Int = 0,
    manualReceiptCount: Int = 0,
    showBranchUpdates: @escaping () -> Void, rename: @escaping () -> Void,
    move: @escaping () -> Void, delete: @escaping () -> Void) {
    self.session = session; initialTerminal = terminal; self.projectName = projectName
    self.inAttentionSection = inAttentionSection
    self.attentionSlot = attentionSlot
    self.branchStatus = branchStatus
    self.parentSubtaskBadge = parentSubtaskBadge
    self.toggleSubtasksExpanded = toggleSubtasksExpanded
    self.isIndentedChild = isIndentedChild
    self.childTask = childTask
    self.parentSourceTitle = parentSourceTitle
    self.pendingReceiptCount = pendingReceiptCount
    self.manualReceiptCount = manualReceiptCount
    self.showBranchUpdates = showBranchUpdates
    self.rename = rename; self.move = move; self.delete = delete
    connectionScope = session.connection?.scope
    let record = session.home.record(terminal.id)
    self.record = record
    _state = StateObject(wrappedValue: StateProjection(
      changes: Publishers.Merge(record.objectWillChange, session.objectWillChange).eraseToAnyPublisher(),
      isVisible: {
        session.authenticated && session.foreground && session.terminal == nil
          && !session.showingScheduledTasks && !session.showingEnergyMonitor && !session.showingDevelopmentResources
      }) {
      record.snapshot
    })
  }

  static func == (lhs: Self, rhs: Self) -> Bool {
    // HomeView's actions target this stable record and its State bindings; they
    // read the latest terminal on invocation instead of capturing a row snapshot.
    lhs.session === rhs.session && lhs.record === rhs.record
      && lhs.projectName == rhs.projectName && lhs.inAttentionSection == rhs.inAttentionSection
      && lhs.branchStatus == rhs.branchStatus
      && lhs.attentionSlot?.homeKey == rhs.attentionSlot?.homeKey
      && lhs.parentSubtaskBadge == rhs.parentSubtaskBadge
      && lhs.isIndentedChild == rhs.isIndentedChild
      && lhs.childTask == rhs.childTask
      && lhs.parentSourceTitle == rhs.parentSourceTitle
      && lhs.pendingReceiptCount == rhs.pendingReceiptCount
      && lhs.manualReceiptCount == rhs.manualReceiptCount
      && lhs.connectionScope == rhs.connectionScope
  }
  private var pinned: Bool { terminal.pinnedAt != nil }
  private var pinLabel: String { pinned ? "取消置顶" : "置顶" }
  private var isDone: Bool { terminal.doneAt != nil }
  private var doneLabel: String { isDone ? "取消已完成" : "标记已完成" }
  private var hasConversation: Bool { terminal.conversationKey != nil || terminal.terminalState.agent != nil }
  private var previewStatus: String {
    guard session.health.status == .online else { return "离线，预览暂停更新" }
    guard terminal.conversationKey != nil else { return "尚未关联会话记录" }
    guard let preview = terminal.conversationPreview else { return "正在加载对话预览…" }
    switch preview.availability {
    case "source_missing": return "未找到会话记录"
    case "provider_unsupported": return "此 Agent 暂不支持对话预览"
    case "read_failed": return "对话预览加载失败，稍后自动重试"
    case "loading": return "正在加载对话预览…"
    default: return "对话预览暂不可用"
    }
  }

  private func setPinned() {
    Task {
      guard session.connection?.scope == connectionScope, let current = record.snapshot.terminal else { return }
      do { try await session.updateTerminal(current.id, change: .pinned(current.pinnedAt == nil)) }
      catch { if !(error is CancellationError) { session.error = displayError(error) } }
    }
  }

  private func setDone() {
    Task {
      guard session.connection?.scope == connectionScope, let current = record.snapshot.terminal else { return }
      do { try await session.updateTerminal(current.id, change: .done(current.doneAt == nil)) }
      catch { if !(error is CancellationError) { session.error = displayError(error) } }
    }
  }

  var body: some View {
    ZStack {
      HStack(alignment: .center, spacing: 8) {
        if isIndentedChild {
          Image(systemName: "arrow.turn.down.right")
            .font(.caption2)
            .foregroundColor(.secondary)
            .padding(.leading, 10)
            .accessibilityHidden(true)
        }
        Button {
          Task {
            guard session.connection?.scope == connectionScope, let current = record.snapshot.terminal else { return }
            if let attentionSlot { await session.openAttentionSlot(attentionSlot) }
            else { await session.openTerminal(current.id) }
          }
        } label: {
          VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 5) {
              if isDone {
                Image(systemName: "checkmark.circle.fill")
                  .font(.caption)
                  .foregroundColor(.green)
                  .accessibilityLabel("已标记完成")
              }
              Text(terminal.title).font(isIndentedChild ? .subheadline.weight(.medium) : .headline)
                .foregroundColor(isDone ? .secondary : .primary)
                .lineLimit(1)
                .layoutPriority(1)
              TerminalAttentionBadge(
                unread: terminal.hasUnreadCompletion, bell: state.value.bell,
                showLabel: false)
              if pinned {
                Image(systemName: "pin.fill").font(.caption).foregroundColor(.secondary)
                  .accessibilityLabel("已置顶")
              }
              Spacer(minLength: 4)
              if state.value.metadataWriting { ProgressView() }
              TerminalStatusBadge(terminal: terminal).fixedSize()
            }
            if childTask != nil || attentionSlot?.actionLabel != nil || manualReceiptCount > 0 || pendingReceiptCount > 0 {
              HStack(spacing: 6) {
                if let childTask {
                  Text(childTask.isHumanControlled ? "人工接管" : "子任务")
                    .font(.caption2.weight(.semibold))
                    .padding(.horizontal, 5)
                    .padding(.vertical, 1)
                    .background((childTask.isHumanControlled ? Color.orange : Color.blue).opacity(0.15))
                    .foregroundColor(childTask.isHumanControlled ? .orange : .blue)
                    .cornerRadius(4)
                    .fixedSize()
                }
                if let actionLabel = attentionSlot?.actionLabel {
                  Text(actionLabel).font(.caption2).fontWeight(.semibold)
                    .padding(.horizontal, 5)
                    .padding(.vertical, 1)
                    .background(Color.orange.opacity(0.14))
                    .foregroundColor(.orange)
                    .cornerRadius(4)
                    .fixedSize()
                    .accessibilityIdentifier(
                      inAttentionSection
                        ? "home-attention-\(attentionSlot?.actionKind ?? "pending")-\(terminal.id)"
                        : "home-project-attention-\(attentionSlot?.actionKind ?? "pending")-\(terminal.id)"
                    )
                }
                if manualReceiptCount > 0 {
                  Text("待看回执 \(manualReceiptCount)")
                    .font(.caption2.weight(.semibold))
                    .padding(.horizontal, 5)
                    .padding(.vertical, 1)
                    .background(Color.orange.opacity(0.16))
                    .foregroundColor(.orange)
                    .cornerRadius(4)
                    .fixedSize()
                    .accessibilityIdentifier("home-receipt-manual-\(terminal.id)")
                } else if pendingReceiptCount > 0 {
                  Text("待送 \(pendingReceiptCount)")
                    .font(.caption2.weight(.semibold))
                    .padding(.horizontal, 5)
                    .padding(.vertical, 1)
                    .background(Color.blue.opacity(0.16))
                    .foregroundColor(.blue)
                    .cornerRadius(4)
                    .fixedSize()
                    .accessibilityIdentifier("home-receipt-pending-\(terminal.id)")
                }
              }
            }
            if projectName != nil || parentSourceTitle != nil {
              HStack(spacing: 5) {
                if let projectName {
                  Text(projectName).lineLimit(1).truncationMode(.middle)
                }
                if let parentSourceTitle {
                  if projectName != nil { Text("·") }
                  Text("来自 \(parentSourceTitle)")
                    .lineLimit(1)
                    .truncationMode(.tail)
                    .foregroundColor(.blue)
                    .accessibilityIdentifier("home-subtask-parent-\(terminal.id)")
                }
                if let branchStatus, branchStatus.state != "not-repository" {
                  Text("·")
                  HomeBranchStatusLabel(status: branchStatus)
                    .frame(maxWidth: 160, alignment: .leading)
                    .fixedSize(horizontal: true, vertical: false).layoutPriority(1)
                    .hidden()
                    .anchorPreference(key: HomeBranchBadgeBounds.self, value: .bounds) { $0 }
                }
              }.font(.caption).foregroundColor(.secondary).lineLimit(1)
            }
            if isIndentedChild, let goal = childTask?.goal, !goal.isEmpty {
              Text("目标：\(goal)")
                .lineLimit(1)
                .font(.caption)
                .foregroundColor(.secondary)
            }
            if hasConversation {
              if let preview = terminal.conversationPreview, preview.available {
                Text("最近输入：\(preview.userText ?? "暂无输入记录")").lineLimit(1).frame(maxWidth: .infinity, alignment: .leading)
                  .font(.caption).foregroundColor(.secondary)
                Text("最近回复：\(preview.agentText ?? "尚无回复")").lineLimit(1).frame(maxWidth: .infinity, alignment: .leading)
                  .font(.caption).foregroundColor(.secondary)
              } else {
                Text(previewStatus).lineLimit(1).font(.caption).foregroundColor(.secondary)
              }
            } else {
              Text(terminal.subtitle).lineLimit(1).font(.caption).foregroundColor(.secondary)
            }
          }.padding(.vertical, 4).opacity(isDone ? 0.68 : 1.0).contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier(
          isIndentedChild
            ? "home-subtask-child-row-\(terminal.id)"
            : (inAttentionSection ? "home-attention-row-\(terminal.id)" : "home-project-row-\(terminal.id)")
        )

        if let badge = parentSubtaskBadge, let toggle = toggleSubtasksExpanded {
          Button(action: toggle) {
            HStack(spacing: 3) {
              Text(badge.label)
              Image(systemName: badge.isExpanded ? "chevron.up" : "chevron.down")
                .font(.system(size: 9, weight: .semibold))
            }
            .font(.caption2.weight(.semibold))
            .padding(.horizontal, 8)
            .padding(.vertical, 5)
            .background(badge.tone.color.opacity(0.16))
            .foregroundColor(badge.tone.color)
            .cornerRadius(8)
            .frame(minHeight: 32)
            .contentShape(Rectangle())
          }
          .buttonStyle(.borderless)
          .accessibilityLabel("\(badge.label)，\(badge.isExpanded ? "收起" : "展开")子任务")
          .accessibilityIdentifier("home-subtask-badge-\(terminal.id)")
        }
      }
    }
    .overlayPreferenceValue(HomeBranchBadgeBounds.self) { anchor in
      GeometryReader { geometry in
        if let anchor, let branchStatus {
          let bounds = geometry[anchor]
          // Keep the original text layout and avoid bleeding vertically into adjacent title/preview lines.
          Button(action: showBranchUpdates) {
            HomeBranchStatusLabel(status: branchStatus).font(.caption)
              .frame(width: max(36, bounds.width + 8), height: max(26, bounds.height + 6))
              .contentShape(Rectangle())
          }.buttonStyle(.borderless)
            .position(x: bounds.midX, y: bounds.midY)
            .accessibilityIdentifier("home-branch-updates-\(terminal.id)")
        }
      }
    }
    .swipeActions(edge: .leading, allowsFullSwipe: false) {
      Button(action: setPinned) { Label(pinLabel, systemImage: pinned ? "pin.slash" : "pin") }
        .tint(.orange).disabled(!session.canEditTerminal(terminal.id))
    }
    .swipeActions(edge: .trailing, allowsFullSwipe: false) {
      Button(action: setDone) {
        Label(doneLabel, systemImage: isDone ? "arrow.uturn.backward.circle" : "checkmark.circle")
      }
      .tint(.green)
      .disabled(!session.canEditTerminal(terminal.id))
    }
    .contextMenu {
      Button(action: setDone) {
        Label(doneLabel, systemImage: isDone ? "arrow.uturn.backward.circle" : "checkmark.circle")
      }
      .disabled(!session.canEditTerminal(terminal.id))
      .accessibilityIdentifier("terminal-toggle-done")
      Button { handoff = true } label: { Label("换 Agent / 交接…", systemImage: "arrow.left.arrow.right") }
        .disabled(!session.canEditTerminal(terminal.id))
      Button {
        Task {
          guard session.connection?.scope == connectionScope, let current = record.snapshot.terminal else { return }
          do { try await session.forkTerminal(current.id) }
          catch { if !(error is CancellationError) { forkFailure = displayError(error) } }
        }
      } label: { Label("Fork Thread", systemImage: "arrow.triangle.branch") }
        .disabled(!session.canEditTerminal(terminal.id) || terminal.status != "running"
          || !session.agentProviders.canFork(terminal.terminalState.agent) || terminal.terminalState.state != "agent_idle")
        .accessibilityIdentifier("terminal-fork-codex")
      Button {
        UIPasteboard.general.string = terminal.id
        showingCopied = true
      } label: {
        Label("复制终端 ID", systemImage: "doc.on.doc")
      }
      if terminal.hasUnreadCompletion {
        Button("标记已读") {
          Task {
            guard session.connection?.scope == connectionScope, let current = record.snapshot.terminal else { return }
            await session.acknowledgeTerminal(current.id)
          }
        }
          .disabled(!session.canWrite || session.acknowledgementWrites.contains(terminal.id))
      }
      Button(action: setPinned) { Label(pinLabel, systemImage: pinned ? "pin.slash" : "pin") }
        .disabled(!session.canEditTerminal(terminal.id))
      Button("重命名", action: rename).disabled(!session.canEditTerminal(terminal.id))
      Button(action: move) { Label("移动到项目", systemImage: "folder") }
        .disabled(!session.canEditTerminal(terminal.id)
          || !state.value.canMove)
        .accessibilityIdentifier("terminal-move-project")
      Button("删除终端", role: .destructive, action: delete)
        .disabled(!session.canEditTerminal(terminal.id))
    }
    .sheet(isPresented: $handoff) { ContextHandoffSheet(session: session, terminalID: terminal.id) }
    .alert("已复制终端 ID", isPresented: $showingCopied) {
      Button("好", role: .cancel) {}
    } message: {
      Text(terminal.id)
    }
    .alert("Fork 未确认", isPresented: Binding(get: { forkFailure != nil }, set: { if !$0 { forkFailure = nil } })) {
      Button("好", role: .cancel) { forkFailure = nil }
    } message: { Text(forkFailure ?? "") }
    .onAppear { state.setActive(true) }
    .onDisappear { state.setActive(false) }
    .disabled(session.connection?.scope != connectionScope || state.value.terminal == nil)
  }
}
