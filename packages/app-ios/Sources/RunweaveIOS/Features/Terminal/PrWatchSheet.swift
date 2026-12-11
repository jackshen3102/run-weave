import Clarity
import SwiftUI

struct PrWatchSheet: View {
  @Environment(\.dismiss) private var dismiss
  @ObservedObject var session: AppSession
  let terminalID: String
  @State private var response: PrWatchResponse?
  @State private var selection = ""
  @State private var loadingInitial = true
  @State private var refreshing = false
  @State private var mutating = false
  @State private var confirmingClose = false
  @State private var failure: String?
  private var path: String { "/api/terminal/session/\(APIClient.pathComponent(terminalID))/pr-watch" }

  private var trimmedSelection: String {
    selection.trimmingCharacters(in: .whitespacesAndNewlines)
  }

  private var parsedPRNumber: Int? {
    let raw = trimmedSelection.hasPrefix("#") ? String(trimmedSelection.dropFirst()) : trimmedSelection
    guard !raw.isEmpty, let number = Int(raw), number > 0 else { return nil }
    return number
  }

  private var isSelectionURL: Bool {
    trimmedSelection.hasPrefix("https://")
  }

  private var canStartWatch: Bool {
    if trimmedSelection.isEmpty { return response?.candidatePr != nil }
    return isSelectionURL || parsedPRNumber != nil
  }

  var body: some View {
    NavigationView {
      Form {
        if loadingInitial && response == nil && failure == nil {
          Section {
            HStack(spacing: 10) {
              ProgressView()
              Text("正在读取 PR 值守状态…").foregroundColor(.secondary)
            }
          }
        } else if let watch = response?.watch {
          Section("当前值守") {
            Text("\(watch.repoNameWithOwner) #\(watch.prNumber) · \(watch.prTitle)").font(.headline)
            Text("\(watch.statusTitle) · 纯评论唤醒 \(watch.commentWakeCount)/10 · 连续读取失败 \(watch.consecutiveReadFailures)/8")
              .font(.caption).foregroundColor(.secondary)
            if let summary = watch.lastSummary { Text(summary).font(.subheadline) }
          }
          Section("操作") {
            if watch.status == "watching" {
              Button {
                change("pause", watch)
              } label: {
                actionLabel("暂停值守")
              }.disabled(mutating)
            }
            if (watch.status == "paused" && watch.pauseReason != "thread_changed") || watch.status == "error" {
              let draft = watch.pauseReason == "draft_unconfirmed"
              let title = draft ? "确认输入框为空并发送" : watch.status == "error" ? "已核实面板，恢复值守" : "恢复值守"
              Button {
                change(draft ? "confirm_empty_draft_and_deliver" : "resume", watch)
              } label: {
                actionLabel(title)
              }.disabled(mutating)
            }
            Button(role: .destructive) {
              confirmingClose = true
            } label: {
              actionLabel("关闭值守")
            }.disabled(mutating)
          }
        } else {
          Section("开启 PR 值守") {
            if let pr = response?.candidatePr {
              Text("当前分支 · #\(pr.prNumber) \(pr.prTitle)").font(.subheadline)
            } else if response != nil {
              Text("未在当前分支自动检测到 PR，可输入同仓库 PR 编号或链接。")
                .font(.caption).foregroundColor(.secondary)
            }
            TextField("同仓库 PR 编号（如 123）或 https:// 链接", text: $selection)
              .textInputAutocapitalization(.never).autocorrectionDisabled()
              .disabled(mutating)
            if !trimmedSelection.isEmpty && !canStartWatch {
              Text("请输入正整数 PR 编号（支持带 # 前缀）或完整 https:// 链接。")
                .font(.caption).foregroundColor(.orange)
            }
            Button {
              var body: [String: Any] = ["operationId": UUID().uuidString]
              if isSelectionURL { body["prUrl"] = trimmedSelection }
              else if let number = parsedPRNumber { body["prNumber"] = number }
              else { body["prUrl"] = response?.candidatePr?.prUrl }
              Task { await mutate("POST", body) }
            } label: {
              actionLabel("开启值守")
            }.disabled(mutating || !canStartWatch)
          }
        }
        if let failure {
          Section { Text(failure).foregroundStyle(.red) }
        }
      }
      .interactiveScrollDismissesKeyboard()
      .refreshable { await fetchStatus(detect: response?.watch == nil) }
      .navigationTitle("PR 值守")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .confirmationAction) { Button("完成") { dismiss() } }
      }
      .confirmationDialog("关闭 PR 值守？", isPresented: $confirmingClose, titleVisibility: .visible) {
        Button("关闭值守", role: .destructive) { Task { await mutate("DELETE") } }
        Button("取消", role: .cancel) {}
      } message: {
        Text("停止监听当前 PR 的评论与状态变化，不会影响终端本身。")
      }
      .task {
        loadingInitial = true
        await fetchStatus(detect: true)
        loadingInitial = false
        while !Task.isCancelled {
          do { try await Task.sleep(nanoseconds: 5_000_000_000) } catch { return }
          if response?.watch != nil && !mutating { await fetchStatus(detect: false) }
        }
      }
      .onChange(of: session.generation) { _ in dismiss() }
    }
    .navigationViewStyle(.stack)
    .clarityMask()
  }

  @ViewBuilder
  private func actionLabel(_ title: String) -> some View {
    if mutating {
      HStack(spacing: 8) {
        ProgressView()
        Text(title)
      }
    } else {
      Text(title)
    }
  }

  private func change(_ action: String, _ watch: TerminalPrWatchState) {
    var body: [String: Any] = ["action": action, "expectedRevision": watch.revision]
    body["expectedInputVersion"] = response?.inputVersion
    Task { await mutate("PATCH", body) }
  }

  @MainActor private func fetchStatus(detect: Bool) async {
    guard !refreshing, !mutating, let api = session.api else { return }
    refreshing = true
    defer { refreshing = false }
    do {
      response = try await api.authorized(path + (detect ? "?detect=true" : ""), method: "GET", retryUnauthorized: true)
      failure = nil
    } catch {
      if !Task.isCancelled { failure = displayError(error) }
    }
  }

  @MainActor private func mutate(_ method: String, _ body: [String: Any]? = nil) async {
    guard !mutating, let api = session.api else { return }
    mutating = true
    defer { mutating = false }
    do {
      if method == "DELETE" {
        let _: EmptyResponse = try await api.authorized(path, method: method, retryUnauthorized: false)
        response = nil
        response = try await api.authorized(path + "?detect=true")
      } else {
        response = try await api.authorized(path, method: method, body: body, retryUnauthorized: false)
      }
      failure = nil
    } catch APIError.http(409) {
      response = try? await api.authorized(path)
      failure = "值守或输入已变化，请核对最新状态后重试。"
    } catch { if !Task.isCancelled { failure = displayError(error) } }
  }
}
