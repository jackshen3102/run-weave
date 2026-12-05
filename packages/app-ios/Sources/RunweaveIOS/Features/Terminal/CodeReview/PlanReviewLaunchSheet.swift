import SwiftUI

private enum PlanReviewerSelection: Equatable {
  case instanceDefault
  case forceHeterogeneous
  case profile(String)
  case builtinCodex
  case builtinAgy
}

struct PlanReviewLaunchSheet: View {
  @ObservedObject var model: TerminalCodeReviewModel
  @ObservedObject var session: AppSession
  let projectID: String
  @Environment(\.dismiss) private var dismiss

  @State private var selectedReviewer: PlanReviewerSelection = .instanceDefault
  @State private var selectedPlanPaths: [String] = []
  @State private var candidates: [ContextHandoffPreview.PlanFile] = []
  @State private var candidatesProjectID: String?
  @State private var loadingCandidates = false
  @State private var candidatesError: String?
  @State private var selectionInitialized = false

  @State private var searchQuery = ""
  @State private var searchResults: [String] = []
  @State private var searching = false
  @State private var searchError: String?
  @State private var selectionNote: String?
  @State private var submitError: String?
  @State private var submitting = false
  @State private var epoch: Int?

  private var effectiveProjectID: String { candidatesProjectID ?? projectID }

  private var continuingSamePlan: Bool {
    guard let latest = model.latestPlan,
      latest.caseStatus == "open",
      latest.reportId != nil,
      let latestPaths = latest.planFilePaths,
      !latestPaths.isEmpty,
      latestPaths.count == selectedPlanPaths.count
    else { return false }
    return Set(latestPaths) == Set(selectedPlanPaths)
  }

  private var normalizedSearch: String {
    let trimmed = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.hasPrefix("./") { return String(trimmed.dropFirst(2)) }
    return trimmed
  }

  private var canAddManualPath: Bool {
    !normalizedSearch.isEmpty
      && normalizedSearch.lowercased().hasSuffix(".md")
      && !normalizedSearch.hasPrefix("/")
      && !searchResults.contains(normalizedSearch)
      && !selectedPlanPaths.contains(normalizedSearch)
  }

  private var reviewerValid: Bool {
    switch selectedReviewer {
    case .instanceDefault, .forceHeterogeneous, .builtinCodex, .builtinAgy:
      return true
    case .profile(let id):
      return model.profiles.first(where: { $0.id == id })?.isAvailable == true
    }
  }

  private var canSubmit: Bool {
    !submitting && !selectedPlanPaths.isEmpty && reviewerValid && model.canStartPlan
  }

  private var instanceDefaultDescription: String {
    if continuingSamePlan, let latest = model.latestPlan {
      let prevProvider = latest.reviewerProvider ?? "codex"
      if let prevProfileID = latest.reviewerProfileId,
        let prevProfile = model.profiles.first(where: { $0.id == prevProfileID })
      {
        return "延续当前事项 Reviewer：\(prevProfile.label)（\(prevProfile.provider)）"
      }
      return "延续当前事项 Reviewer（\(prevProvider)）"
    }
    if let defaultID = model.defaultProfileID,
      let defaultProfile = model.profiles.first(where: { $0.id == defaultID })
    {
      return "将使用实例默认预设：\(defaultProfile.label)（\(defaultProfile.provider)）"
    }
    if model.codeReviewHeterogeneous {
      return "已开启全局异构互审（Codex ↔ AGY），按当前运行会话自动选择异构 Reviewer，缺 AGY 时自动回退 codex"
    }
    return "将使用默认 Codex 配置（codex）"
  }

  var body: some View {
    NavigationView {
      Form {
        Section {
          Text("选中工作区内的 Markdown 计划文件直接审查（即使工作区没有代码改动）；发审时立即冻结当前文本快照，发现 P0/P1 问题自动回传当前终端定位并修复闭环。")
            .font(.footnote)
            .foregroundColor(.secondary)
        }

        Section("选择 Markdown 计划文件（\(selectedPlanPaths.count)/\(terminalPlanReviewMaxFiles)）") {
          if loadingCandidates {
            HStack(spacing: 8) {
              ProgressView()
              Text("正在扫描候选计划文件…")
                .font(.footnote)
                .foregroundColor(.secondary)
            }
          } else if !candidates.isEmpty {
            ForEach(candidates) { file in
              let checked = selectedPlanPaths.contains(file.relativePath)
              Button {
                togglePlanPath(file.relativePath)
              } label: {
                HStack(spacing: 10) {
                  Image(systemName: checked ? "checkmark.circle.fill" : "circle")
                    .foregroundColor(checked ? .accentColor : .secondary)
                  VStack(alignment: .leading, spacing: 2) {
                    Text(file.relativePath)
                      .font(.footnote.monospaced())
                      .foregroundColor(.primary)
                      .lineLimit(2)
                    Text("\(file.source == "mentioned" ? "对话提及" : "最近计划") · \(formatBytes(file.sizeBytes))")
                      .font(.caption2)
                      .foregroundColor(.secondary)
                  }
                  Spacer(minLength: 0)
                }
                .contentShape(Rectangle())
              }
              .buttonStyle(.plain)
              .disabled(submitting)
              .accessibilityIdentifier("plan-review-candidate-\(file.relativePath)")
            }
          } else {
            Text("未检测到近期计划文件，可在下方搜索工作区内的任意 .md 文件。")
              .font(.footnote)
              .foregroundColor(.secondary)
          }

          if let candidatesError {
            Text(candidatesError)
              .font(.footnote)
              .foregroundColor(.orange)
          }
        }

        Section("搜索或输入工作区 .md 路径") {
          HStack(spacing: 8) {
            TextField("搜索 .md 文件或输入相对路径（如 docs/plans/xxx.md）", text: $searchQuery)
              .font(.footnote.monospaced())
              .textInputAutocapitalization(.never)
              .autocorrectionDisabled()
              .disabled(submitting)
              .submitLabel(.done)
              .onSubmit {
                if canAddManualPath { addManualPath() }
              }
              .onChange(of: searchQuery) { _ in
                selectionNote = nil
              }
              .accessibilityIdentifier("plan-review-file-search")

            if !searchQuery.isEmpty {
              Button {
                searchQuery = ""
                selectionNote = nil
              } label: {
                Image(systemName: "xmark.circle.fill")
                  .foregroundColor(.secondary)
              }
              .buttonStyle(.plain)
              .disabled(submitting)
              .accessibilityLabel("清空搜索")
              .accessibilityIdentifier("plan-review-clear-search")
            }

            if canAddManualPath {
              Button("添加路径") { addManualPath() }
                .font(.footnote.weight(.medium))
                .disabled(submitting)
                .accessibilityIdentifier("plan-review-add-manual-path")
            }
          }

          if searching {
            HStack(spacing: 8) {
              ProgressView()
              Text("搜索中…")
                .font(.caption)
                .foregroundColor(.secondary)
            }
          } else if let searchError {
            Text(searchError)
              .font(.caption)
              .foregroundColor(.red)
          } else if !searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            if searchResults.isEmpty {
              Text("未匹配到工作区内的 .md 文件")
                .font(.caption)
                .foregroundColor(.secondary)
            } else {
              let visibleResults = Array(searchResults.prefix(10))
              ForEach(visibleResults, id: \.self) { filePath in
                let checked = selectedPlanPaths.contains(filePath)
                Button {
                  togglePlanPath(filePath)
                } label: {
                  HStack(spacing: 10) {
                    Image(systemName: checked ? "checkmark.circle.fill" : "circle")
                      .foregroundColor(checked ? .accentColor : .secondary)
                    Text(filePath)
                      .font(.footnote.monospaced())
                      .foregroundColor(.primary)
                      .lineLimit(2)
                    Spacer(minLength: 0)
                  }
                  .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(submitting)
                .accessibilityIdentifier("plan-review-search-result-\(filePath)")
              }
              if searchResults.count > visibleResults.count {
                Text("仅展示前 \(visibleResults.count) 项匹配（共 \(searchResults.count) 项），请输入更具体的路径或文件名")
                  .font(.caption2)
                  .foregroundColor(.secondary)
              }
            }
          }
        }

        if !selectedPlanPaths.isEmpty {
          Section("已选计划文件（\(selectedPlanPaths.count)/\(terminalPlanReviewMaxFiles)）") {
            ForEach(selectedPlanPaths, id: \.self) { filePath in
              HStack(spacing: 8) {
                Text(filePath)
                  .font(.footnote.monospaced())
                  .lineLimit(2)
                Spacer(minLength: 0)
                Button {
                  togglePlanPath(filePath)
                } label: {
                  Image(systemName: "xmark.circle.fill")
                    .foregroundColor(.secondary)
                }
                .buttonStyle(.plain)
                .disabled(submitting)
                .accessibilityLabel("移除 \(filePath)")
              }
            }
          }
          .accessibilityIdentifier("plan-review-selected-files")
        }

        if let selectionNote {
          Section {
            Text(selectionNote)
              .font(.footnote)
              .foregroundColor(.orange)
          }
        }

        Section("选择 Reviewer 策略或预设") {
          reviewerOptionRow(
            title: "跟随实例默认策略",
            badge: "默认",
            subtitle: instanceDefaultDescription,
            selected: selectedReviewer == .instanceDefault,
            disabled: submitting,
            identifier: "plan-review-option-instance-default"
          ) {
            selectedReviewer = .instanceDefault
          }

          reviewerOptionRow(
            title: "本轮强制异构（Codex ↔ AGY）",
            badge: nil,
            subtitle: "Codex 写由裸 AGY 审、AGY 写由裸 Codex 审；目标 CLI 不可用或来源非 Codex/AGY 时严格报错，不回退自审",
            selected: selectedReviewer == .forceHeterogeneous,
            disabled: submitting,
            identifier: "plan-review-option-force-heterogeneous"
          ) {
            selectedReviewer = .forceHeterogeneous
          }

          ForEach(model.profiles) { profile in
            let unavailable = !profile.isAvailable
            let detailParts = [
              profile.provider,
              profile.model.flatMap { $0.isEmpty ? nil : $0 },
              profile.reasoningEffort.flatMap { $0.isEmpty ? nil : "(\($0))" },
            ].compactMap { $0 }
            let subtitleLines = [
              detailParts.joined(separator: " · "),
              profile.notes.flatMap { $0.isEmpty ? nil : $0 },
              unavailable ? profile.availabilityReason.map { "不可用：\($0)" } ?? "不可用" : nil,
            ].compactMap { $0 }

            reviewerOptionRow(
              title: profile.label,
              badge: profile.isDefaultCodeReview ? "默认预设" : nil,
              subtitle: subtitleLines.joined(separator: "\n"),
              selected: selectedReviewer == .profile(profile.id),
              disabled: submitting || unavailable,
              identifier: "plan-review-profile-option-\(profile.id)"
            ) {
              selectedReviewer = .profile(profile.id)
            }
          }

          reviewerOptionRow(
            title: "Codex 默认配置",
            badge: "codex",
            subtitle: nil,
            selected: selectedReviewer == .builtinCodex,
            disabled: submitting,
            identifier: "plan-review-profile-option-builtin-codex"
          ) {
            selectedReviewer = .builtinCodex
          }

          reviewerOptionRow(
            title: "AGY 默认配置",
            badge: "agy",
            subtitle: nil,
            selected: selectedReviewer == .builtinAgy,
            disabled: submitting,
            identifier: "plan-review-profile-option-builtin-agy"
          ) {
            selectedReviewer = .builtinAgy
          }
        }

        if let submitError {
          Section {
            Text(submitError)
              .font(.footnote)
              .foregroundColor(.red)
          }
        }

        Section {
          Button {
            Task { await submit() }
          } label: {
            HStack {
              Spacer()
              if submitting {
                ProgressView().padding(.trailing, 6)
                Text("启动中…")
              } else {
                Text(continuingSamePlan ? "重新发起计划 Review" : "发起计划 Review")
              }
              Spacer()
            }
          }
          .disabled(!canSubmit)
          .accessibilityIdentifier("confirm-start-plan-review")
        }
      }
      .navigationTitle(continuingSamePlan ? "重新发起计划 Review" : "发起计划 Review")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button("关闭") { dismiss() }
            .disabled(submitting)
        }
        ToolbarItem(placement: .confirmationAction) {
          Button(continuingSamePlan ? "重新发起" : "发起") {
            Task { await submit() }
          }
          .disabled(!canSubmit)
          .accessibilityIdentifier("confirm-start-plan-review-toolbar")
        }
      }
    }
    .navigationViewStyle(.stack)
    .interactiveDismissDisabled(submitting)
    .accessibilityIdentifier("plan-review-launch-sheet")
    .task {
      epoch = session.generation
      initializeSelection()
      await loadCandidates()
    }
    .task(id: "\(effectiveProjectID):\(searchQuery)") {
      await runSearch()
    }
    .onChange(of: session.generation) { _ in dismiss() }
  }

  @ViewBuilder
  private func reviewerOptionRow(
    title: String,
    badge: String?,
    subtitle: String?,
    selected: Bool,
    disabled: Bool,
    identifier: String,
    action: @escaping () -> Void
  ) -> some View {
    Button(action: action) {
      HStack(alignment: .top, spacing: 10) {
        Image(systemName: selected ? "largecircle.fill.circle" : "circle")
          .foregroundColor(selected ? .accentColor : .secondary)
          .padding(.top, 2)
        VStack(alignment: .leading, spacing: 3) {
          HStack(spacing: 6) {
            Text(title)
              .font(.subheadline.weight(.medium))
              .foregroundColor(disabled ? .secondary : .primary)
            if let badge {
              Text(badge)
                .font(.caption2)
                .padding(.horizontal, 6)
                .padding(.vertical, 1)
                .background(Color.accentColor.opacity(0.15))
                .foregroundColor(.accentColor)
                .clipShape(Capsule())
            }
          }
          if let subtitle, !subtitle.isEmpty {
            Text(subtitle)
              .font(.caption)
              .foregroundColor(.secondary)
          }
        }
        Spacer(minLength: 0)
      }
      .contentShape(Rectangle())
      .opacity(disabled ? 0.6 : 1)
    }
    .buttonStyle(.plain)
    .disabled(disabled)
    .accessibilityIdentifier(identifier)
  }

  private func initializeSelection() {
    if let latest = model.latestPlan,
      latest.caseStatus == "open",
      let paths = latest.planFilePaths,
      !paths.isEmpty
    {
      selectedPlanPaths = paths
      selectionInitialized = true
    } else {
      selectedPlanPaths = []
      selectionInitialized = false
    }
  }

  private func loadCandidates() async {
    loadingCandidates = true
    candidatesError = nil
    defer { loadingCandidates = false }
    do {
      let response = try await model.planCandidates()
      guard epoch == session.generation, !Task.isCancelled else { return }
      candidatesProjectID = response.projectId
      candidates = response.candidates
      if !selectionInitialized {
        selectionInitialized = true
        if selectedPlanPaths.isEmpty, let first = response.candidates.first {
          selectedPlanPaths = [first.relativePath]
        }
      }
    } catch is CancellationError {
      return
    } catch {
      guard epoch == session.generation, !Task.isCancelled else { return }
      if case APIError.http(let status) = error, [404, 501].contains(status) {
        candidatesError = "当前 Backend 版本尚不支持候选计划扫描，请升级电脑端后重试。"
      } else {
        candidatesError = "候选列表读取失败，仍可通过下方搜索或输入相对路径选择 .md 文件。"
      }
    }
  }

  private func runSearch() async {
    let trimmed = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty, !effectiveProjectID.isEmpty else {
      searchResults = []
      searching = false
      searchError = nil
      return
    }
    searching = true
    searchError = nil
    do {
      try await Task.sleep(nanoseconds: 150_000_000)
      let matches = try await model.searchMarkdownFiles(projectID: effectiveProjectID, query: trimmed)
      guard epoch == session.generation, !Task.isCancelled else { return }
      searchResults = matches
      searching = false
    } catch is CancellationError {
      return
    } catch {
      guard epoch == session.generation, !Task.isCancelled else { return }
      searchResults = []
      searching = false
      searchError = displayError(error)
    }
  }

  private func togglePlanPath(_ relativePath: String) {
    selectionInitialized = true
    selectionNote = nil
    submitError = nil
    if let index = selectedPlanPaths.firstIndex(of: relativePath) {
      selectedPlanPaths.remove(at: index)
    } else if selectedPlanPaths.count >= terminalPlanReviewMaxFiles {
      selectionNote = "单次计划 Review 最多选择 \(terminalPlanReviewMaxFiles) 份 Markdown 文件"
    } else {
      selectedPlanPaths.append(relativePath)
    }
  }

  private func addManualPath() {
    let normalized = normalizedSearch
    guard !normalized.isEmpty else { return }
    guard normalized.lowercased().hasSuffix(".md") else {
      selectionNote = "仅支持选择 .md 结尾的 Markdown 计划文件"
      return
    }
    guard !normalized.hasPrefix("/") else {
      selectionNote = "请输入工作区内的相对路径（例如 docs/plans/xxx.md）"
      return
    }
    selectionInitialized = true
    selectionNote = nil
    submitError = nil
    if !selectedPlanPaths.contains(normalized) {
      if selectedPlanPaths.count >= terminalPlanReviewMaxFiles {
        selectionNote = "单次计划 Review 最多选择 \(terminalPlanReviewMaxFiles) 份 Markdown 文件"
        return
      }
      selectedPlanPaths.append(normalized)
    }
    searchQuery = ""
  }

  private func submit() async {
    guard canSubmit else { return }
    submitting = true
    submitError = nil
    defer { submitting = false }

    var profileID: String? = nil
    var provider: String? = nil
    var heterogeneous: Bool? = nil
    switch selectedReviewer {
    case .instanceDefault:
      break
    case .forceHeterogeneous:
      heterogeneous = true
    case .profile(let id):
      profileID = id
    case .builtinCodex:
      provider = "codex"
    case .builtinAgy:
      provider = "agy"
    }

    let failure = await model.startPlan(
      planFilePaths: selectedPlanPaths,
      profileID: profileID,
      provider: provider,
      heterogeneous: heterogeneous
    )
    guard epoch == session.generation, !Task.isCancelled else { return }
    if let failure {
      submitError = failure
    } else {
      dismiss()
    }
  }

  private func formatBytes(_ bytes: Int) -> String {
    if bytes < 1024 { return "\(bytes) B" }
    return String(format: "%.1f KiB", Double(bytes) / 1024.0)
  }
}
