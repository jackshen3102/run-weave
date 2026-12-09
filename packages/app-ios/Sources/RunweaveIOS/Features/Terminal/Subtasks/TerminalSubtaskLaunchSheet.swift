import Clarity
import SwiftUI

struct TerminalSubtaskLaunchSheet: View {
  @Environment(\.dismiss) private var dismiss
  @ObservedObject var session: AppSession
  let parentTerminalID: String
  let projectID: String
  let cwd: String

  private struct AgentTargetOption: Identifiable, Hashable {
    let id: String
    let label: String
    let provider: String
    let profileID: String?
    let model: String?
    let reasoningEffort: String?
    let available: Bool
  }

  @State private var goal = ""
  @State private var dispatchText = ""
  @State private var verifyCommandsText = ""
  @State private var profiles: [AgentProfile] = []
  @State private var loadingProfiles = true
  @State private var selectedTargetID = "bare:codex"

  // Idempotent submission identity kept stable across retries of unchanged form content.
  @State private var taskID = TerminalSubtaskLaunchSheet.newTaskID()
  @State private var dispatchID = "r1"
  @State private var lockedReplyPanelID: String?
  @State private var replyPanelResolved = false

  @State private var submitting = false
  @State private var failure: String?

  private static let maxDispatchTextLength = 64_000

  private static func newTaskID() -> String {
    "sub-\(UUID().uuidString.prefix(8).lowercased())"
  }

  private var targetOptions: [AgentTargetOption] {
    var options: [AgentTargetOption] = profiles
      .filter { $0.provider == "codex" || $0.provider == "agy" }
      .map { profile in
        AgentTargetOption(
          id: "profile:\(profile.id)",
          label: profile.isAvailable
            ? profile.summaryLabel
            : "\(profile.summaryLabel)（不可用）",
          provider: profile.provider,
          profileID: profile.id,
          model: nil,
          reasoningEffort: nil,
          available: profile.isAvailable
        )
      }
    options.append(
      AgentTargetOption(
        id: "bare:codex",
        label: "Codex（默认 provider）",
        provider: "codex",
        profileID: nil,
        model: nil,
        reasoningEffort: nil,
        available: true
      )
    )
    options.append(
      AgentTargetOption(
        id: "bare:agy",
        label: "AGY（默认 provider）",
        provider: "agy",
        profileID: nil,
        model: nil,
        reasoningEffort: nil,
        available: true
      )
    )
    return options
  }

  private var selectedOption: AgentTargetOption {
    targetOptions.first(where: { $0.id == selectedTargetID })
      ?? targetOptions.first(where: \.available)
      ?? AgentTargetOption(
        id: "bare:codex",
        label: "Codex（默认 provider）",
        provider: "codex",
        profileID: nil,
        model: nil,
        reasoningEffort: nil,
        available: true
      )
  }

  private var trimmedGoal: String {
    goal.trimmingCharacters(in: .whitespacesAndNewlines)
  }

  private var trimmedDispatchText: String {
    dispatchText.trimmingCharacters(in: .whitespacesAndNewlines)
  }

  private var parsedVerifyCommands: [String] {
    verifyCommandsText
      .split(whereSeparator: \.isNewline)
      .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
      .filter { !$0.isEmpty }
  }

  private var canSubmit: Bool {
    !submitting
      && session.canWrite
      && !trimmedGoal.isEmpty
      && !trimmedDispatchText.isEmpty
      && dispatchText.count <= Self.maxDispatchTextLength
      && selectedOption.available
  }

  private func resetIdempotencyKey() {
    taskID = Self.newTaskID()
    dispatchID = "r1"
    lockedReplyPanelID = nil
    replyPanelResolved = false
  }

  private func loadProfiles() async {
    loadingProfiles = true
    defer { loadingProfiles = false }
    guard let api = session.api, session.authenticated else { return }
    do {
      let response = try await TerminalTaskService(api: api).profiles()
      profiles = response.profiles
      if let firstAvailable = targetOptions.first(where: { $0.profileID != nil && $0.available }) {
        selectedTargetID = firstAvailable.id
      }
    } catch {
      // Fall back to bare codex/agy options when profiles endpoint fails.
    }
  }

  private func submit() {
    guard canSubmit, let api = session.api else { return }
    submitting = true
    failure = nil
    let service = TerminalTaskService(api: api)
    let option = selectedOption
    let currentTaskID = taskID
    let currentDispatchID = dispatchID
    let currentGoal = trimmedGoal
    let currentText = dispatchText
    let currentVerify = parsedVerifyCommands

    Task { @MainActor in
      defer { submitting = false }
      do {
        if !replyPanelResolved {
          lockedReplyPanelID = try await service.resolveActivePanelID(terminalID: parentTerminalID)
          replyPanelResolved = true
        }
        let replyTo = lockedReplyPanelID.map { TerminalTaskReplyLocator(panelId: $0) }
        let request = CreateSubtaskRequest(
          taskId: currentTaskID,
          projectId: projectID,
          cwd: cwd,
          goal: currentGoal,
          sourceTerminalSessionId: parentTerminalID,
          provider: option.profileID == nil ? option.provider : nil,
          profileId: option.profileID,
          model: option.model,
          reasoningEffort: option.reasoningEffort,
          replyTo: replyTo,
          dispatchId: currentDispatchID,
          dispatchText: currentText,
          verifyCommands: currentVerify
        )
        let created = try await service.createSubtask(request)
        session.subtasks.upsert(created)
        session.subtasks.scheduleRefresh(session: session, immediate: true)
        dismiss()
      } catch {
        if !(error is CancellationError) {
          failure = displayError(error)
        }
      }
    }
  }

  var body: some View {
    NavigationView {
      Form {
        Section {
          Text("在当前同工作区下创建子任务终端并自动回传回执到当前面板；创建后焦点保持在父终端。")
            .font(.caption)
            .foregroundColor(.secondary)
        }

        Section("职责目标（必填）") {
          TextField("例如：排查登录态刷新并发竞态", text: $goal)
            .accessibilityIdentifier("subtask-launch-goal")
            .onChange(of: goal) { _ in resetIdempotencyKey() }
        }

        Section {
          TextEditor(text: $dispatchText)
            .frame(minHeight: 110)
            .accessibilityIdentifier("subtask-launch-text")
            .onChange(of: dispatchText) { _ in resetIdempotencyKey() }
        } header: {
          Text("任务说明（必填）")
        } footer: {
          Text("\(dispatchText.count) / \(Self.maxDispatchTextLength) 字符")
            .foregroundColor(dispatchText.count > Self.maxDispatchTextLength ? .red : .secondary)
        }

        Section("执行 Agent") {
          if loadingProfiles {
            ProgressView("加载 Agent 预设…")
          }
          Picker("目标 Agent", selection: $selectedTargetID) {
            ForEach(targetOptions) { option in
              Text(option.label).tag(option.id)
            }
          }
          .accessibilityIdentifier("subtask-launch-agent-picker")
          .onChange(of: selectedTargetID) { _ in resetIdempotencyKey() }
          if !selectedOption.available {
            Text("所选预设当前不可用，请切换其他预设或默认 provider。")
              .font(.caption)
              .foregroundColor(.orange)
          }
        }

        Section {
          TextEditor(text: $verifyCommandsText)
            .font(.caption.monospaced())
            .autocapitalization(.none)
            .disableAutocorrection(true)
            .frame(minHeight: 60)
            .accessibilityIdentifier("subtask-launch-verify")
            .onChange(of: verifyCommandsText) { _ in resetIdempotencyKey() }
        } header: {
          Text("验证命令（可选，每行一条）")
        }

        if let failure {
          Section {
            Text(failure)
              .font(.caption)
              .foregroundColor(.red)
              .accessibilityIdentifier("subtask-launch-error")
          }
        }
      }
      .disabled(submitting)
      .navigationTitle("派发子任务")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button("取消") { dismiss() }
            .disabled(submitting)
        }
        ToolbarItem(placement: .confirmationAction) {
          Button(submitting ? "派发中…" : "派发") {
            submit()
          }
          .disabled(!canSubmit)
          .accessibilityIdentifier("subtask-launch-submit")
        }
      }
    }
    .navigationViewStyle(.stack)
    .interactiveDismissDisabled(submitting)
    .task { await loadProfiles() }
    .clarityMask()
    .accessibilityIdentifier("terminal-subtask-launch-sheet")
  }
}
