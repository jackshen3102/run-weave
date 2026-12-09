import Foundation

@MainActor
final class TerminalCodeReviewModel: ObservableObject {
  @Published var showingReport = false
  @Published var selectedReportReviewID: String?
  @Published var showingPlanLaunch = false
  @Published private(set) var page: TerminalCodeReviewPage?
  @Published private(set) var profiles: [AgentProfile] = []
  @Published private(set) var defaultProfileID: String?
  @Published private(set) var codeReviewHeterogeneous = false
  @Published private(set) var writingCode = false
  @Published private(set) var writingPlan = false
  @Published private(set) var failure: String?
  @Published private(set) var codeActionFailure: String?
  @Published private(set) var planActionFailure: String?
  @Published private(set) var closingCode = false
  @Published private(set) var closingPlan = false
  private weak var session: AppSession?
  private weak var controller: SessionController?
  let terminalID: String
  private let generation: Int
  private var lifecycleSequence = 0
  private var codeSequence = 0
  private var planSequence = 0
  private var loading = false
  private var codeRequestID: String?
  private var codeRequestOptions: TerminalCodeReviewStartOptions?
  private var planRequestID: String?
  private var planRequestOptions: TerminalCodeReviewStartOptions?
  private var codeOperation: Task<Void, Never>?
  private var planOperation: Task<Void, Never>?

  init(session: AppSession, controller: SessionController, terminalID: String) {
    self.session = session
    self.controller = controller
    self.terminalID = terminalID
    generation = session.generation
  }

  private var current: Bool {
    guard let session, let controller else { return false }
    return session.generation == generation && session.terminal?.id == terminalID && session.terminalController === controller
  }

  var canRead: Bool { current && session?.foreground == true && session?.authenticated == true && session?.health.status == .online }
  var currentThreadRuns: [TerminalCodeReviewRun] {
    guard let page else { return [] }
    guard let target = page.target else { return page.runs }
    let currentThreadID = target.expectedTarget.threadId
    return page.runs.filter { $0.matchesSourceThread(currentThreadID) }
  }
  var latest: TerminalCodeReviewRun? { currentThreadRuns.first ?? page?.runs.first }
  var latestCode: TerminalCodeReviewRun? { currentThreadRuns.first(where: { !$0.isPlan }) }
  var latestPlan: TerminalCodeReviewRun? { currentThreadRuns.first(where: { $0.isPlan }) }
  var activeReportReviewID: String? { selectedReportReviewID ?? latest?.reviewId }
  var isPresentingSheet: Bool { showingReport || showingPlanLaunch }

  var canStartCode: Bool { canRead && !writingCode && !closingCode && latestCode?.busy != true }
  var canStartPlan: Bool { canRead && !writingPlan && !closingPlan && latestPlan?.busy != true }
  var codeReviewAgain: Bool { latestCode?.caseStatus == "open" && latestCode?.reportId != nil }
  var planReviewAgain: Bool { latestPlan?.caseStatus == "open" && latestPlan?.reportId != nil }

  func run(for kind: TerminalCodeReviewKind) -> TerminalCodeReviewRun? {
    kind == .plan ? latestPlan : latestCode
  }

  func writing(for kind: TerminalCodeReviewKind) -> Bool {
    kind == .plan ? writingPlan : writingCode
  }

  func actionFailure(for kind: TerminalCodeReviewKind) -> String? {
    kind == .plan ? planActionFailure : codeActionFailure
  }

  func canDismissStatus(for kind: TerminalCodeReviewKind) -> Bool {
    let busyAction = kind == .plan ? (writingPlan || closingPlan) : (writingCode || closingCode)
    guard canRead, !busyAction, let target = run(for: kind) else { return false }
    return !target.caseEnded && !target.busy
  }

  func statusVisible(for kind: TerminalCodeReviewKind) -> Bool {
    let target = run(for: kind)
    return writing(for: kind) || actionFailure(for: kind) != nil || (target != nil && target?.caseEnded != true)
  }

  func openReport(reviewID: String? = nil) {
    guard let target = reviewID ?? latest?.reviewId else { return }
    selectedReportReviewID = target
    showingReport = true
  }

  func dismissStatus(for kind: TerminalCodeReviewKind) {
    guard canDismissStatus(for: kind), let target = run(for: kind), let session else { return }
    let life = lifecycleSequence
    let revision: Int
    if kind == .plan {
      planSequence += 1
      revision = planSequence
      closingPlan = true
      planActionFailure = nil
    } else {
      codeSequence += 1
      revision = codeSequence
      closingCode = true
      codeActionFailure = nil
    }
    let task = Task { [weak self] in
      guard let self else { return }
      defer {
        if self.lifecycleSequence == life {
          if kind == .plan, self.planSequence == revision { self.closingPlan = false; self.planOperation = nil }
          if kind == .code, self.codeSequence == revision { self.closingCode = false; self.codeOperation = nil }
        }
      }
      do {
        _ = try await session.withConnection(reportFailure: false) {
          try await TerminalCodeReviewService(api: $0).close(target.reviewId)
        }
      } catch {
        guard self.current, self.lifecycleSequence == life,
          (kind == .plan ? self.planSequence == revision : self.codeSequence == revision),
          !Task.isCancelled else { return }
        if kind == .plan { self.planActionFailure = self.message(error, kind: .plan) }
        else { self.codeActionFailure = self.message(error, kind: .code) }
      }
      guard self.current, self.lifecycleSequence == life,
        (kind == .plan ? self.planSequence == revision : self.codeSequence == revision),
        !Task.isCancelled else { return }
      if kind == .plan { self.closingPlan = false } else { self.closingCode = false }
      await self.refresh()
      if self.run(for: kind)?.caseEnded == true {
        if kind == .plan { self.planActionFailure = nil } else { self.codeActionFailure = nil }
      }
    }
    if kind == .plan { planOperation = task } else { codeOperation = task }
  }

  func poll() async {
    while canRead && !Task.isCancelled {
      await refresh()
      if failure == "此电脑尚不支持代码 Review" { return }
      do { try await Task.sleep(nanoseconds: 5_000_000_000) } catch { return }
    }
  }

  private func message(_ error: Error, kind: TerminalCodeReviewKind = .code) -> String {
    if case APIError.http(let status) = error, [404, 501].contains(status) {
      return kind == .plan ? "此电脑尚不支持计划 Review" : "此电脑尚不支持代码 Review"
    }
    return displayError(error)
  }

  func refresh() async {
    guard canRead, !loading, let session else { return }
    let life = lifecycleSequence
    loading = true
    defer { if lifecycleSequence == life { loading = false } }
    do {
      let panelID = session.home.terminal(terminalID)?.activePanelId
      let (value, profileResponse) = try await session.withConnection(reportFailure: false) { api -> (TerminalCodeReviewPage, AgentProfilesResponse?) in
        let service = TerminalCodeReviewService(api: api)
        let page = try await service.list(terminalID: self.terminalID, panelID: panelID)
        let profiles = try? await service.profiles()
        return (page, profiles)
      }
      guard current, lifecycleSequence == life, !Task.isCancelled else { return }
      let previousThreadID = page?.target?.expectedTarget.threadId
      let nextThreadID = value.target?.expectedTarget.threadId
      if page?.target != nil && value.target != nil && previousThreadID != nextThreadID {
        codeActionFailure = nil
        planActionFailure = nil
      }
      page = value
      failure = nil
      if let profileResponse {
        profiles = profileResponse.profiles
        defaultProfileID = profileResponse.defaultCodeReviewProfileId
        codeReviewHeterogeneous = profileResponse.codeReviewHeterogeneous == true
      }
      if let codeRequestID, value.runs.contains(where: { $0.requestId == codeRequestID }) {
        self.codeRequestID = nil
        self.codeRequestOptions = nil
      }
      if let planRequestID, value.runs.contains(where: { $0.requestId == planRequestID }) {
        self.planRequestID = nil
        self.planRequestOptions = nil
      }
    } catch {
      guard current, lifecycleSequence == life, !Task.isCancelled, !(error is CancellationError) else { return }
      failure = message(error)
    }
  }

  func startCode(profileID: String? = nil) {
    guard canStartCode, let session else { return }
    let panelID = session.home.terminal(terminalID)?.activePanelId
    let options = TerminalCodeReviewStartOptions(kind: .code, panelID: panelID, profileID: profileID)
    let life = lifecycleSequence
    codeSequence += 1
    let revision = codeSequence
    writingCode = true
    codeActionFailure = nil
    if codeRequestID == nil || codeRequestOptions != options {
      codeRequestID = UUID().uuidString
      codeRequestOptions = options
    }
    let requestID = codeRequestID!
    codeOperation = Task { [weak self] in
      guard let self else { return }
      defer {
        if self.lifecycleSequence == life, self.codeSequence == revision {
          self.writingCode = false
          self.codeOperation = nil
        }
      }
      do {
        _ = try await session.withConnection(reportFailure: false) {
          try await TerminalCodeReviewService(api: $0).start(terminalID: self.terminalID, requestID: requestID, options: options)
        }
        guard self.current, self.lifecycleSequence == life, self.codeSequence == revision, !Task.isCancelled else { return }
        self.codeRequestID = nil
        self.codeRequestOptions = nil
      } catch {
        guard self.current, self.lifecycleSequence == life, self.codeSequence == revision, !Task.isCancelled, !(error is CancellationError) else { return }
        self.codeActionFailure = self.message(error, kind: .code)
      }
      guard self.current, self.lifecycleSequence == life, self.codeSequence == revision, !Task.isCancelled else { return }
      self.writingCode = false
      await self.refresh()
    }
  }

  func startPlan(
    planFilePaths: [String],
    profileID: String? = nil,
    provider: String? = nil,
    heterogeneous: Bool? = nil
  ) async -> String? {
    guard canStartPlan, let session else { return "当前连接不可用，请稍后重试" }
    let panelID = session.home.terminal(terminalID)?.activePanelId
    let options = TerminalCodeReviewStartOptions(
      kind: .plan,
      planFilePaths: planFilePaths,
      panelID: panelID,
      profileID: profileID,
      provider: provider,
      heterogeneous: heterogeneous
    )
    let life = lifecycleSequence
    planSequence += 1
    let revision = planSequence
    writingPlan = true
    planActionFailure = nil
    if planRequestID == nil || planRequestOptions != options {
      planRequestID = UUID().uuidString
      planRequestOptions = options
    }
    let requestID = planRequestID!
    defer {
      if lifecycleSequence == life, planSequence == revision {
        writingPlan = false
      }
    }
    do {
      _ = try await session.withConnection(reportFailure: false) {
        try await TerminalCodeReviewService(api: $0).start(terminalID: self.terminalID, requestID: requestID, options: options)
      }
      guard current, lifecycleSequence == life, planSequence == revision, !Task.isCancelled else { return nil }
      planRequestID = nil
      planRequestOptions = nil
      writingPlan = false
      await refresh()
      return nil
    } catch {
      guard current, lifecycleSequence == life, planSequence == revision, !Task.isCancelled, !(error is CancellationError) else {
        return nil
      }
      let text = message(error, kind: .plan)
      planActionFailure = text
      writingPlan = false
      await refresh()
      return text
    }
  }

  func planCandidates() async throws -> TerminalCodeReviewPlanCandidatesResponse {
    guard canRead, let session else { throw CancellationError() }
    let value = try await session.withConnection(reportFailure: false) {
      try await TerminalCodeReviewService(api: $0).planCandidates(terminalID: self.terminalID)
    }
    guard current, !Task.isCancelled else { throw CancellationError() }
    return value
  }

  func searchMarkdownFiles(projectID: String, query: String) async throws -> [String] {
    guard canRead, let session else { throw CancellationError() }
    let response = try await session.withConnection(reportFailure: false) {
      try await $0.searchFiles(projectID: projectID, query: query)
    }
    guard current, !Task.isCancelled else { throw CancellationError() }
    return response.items.map(\.path).filter { $0.lowercased().hasSuffix(".md") }
  }

  func detail(_ id: String) async throws -> TerminalCodeReviewDetail {
    guard canRead, let session else { throw CancellationError() }
    let value = try await session.withConnection(reportFailure: false) {
      try await TerminalCodeReviewService(api: $0).detail(id)
    }
    guard current, !Task.isCancelled, value.run.reviewId == id else { throw CancellationError() }
    return value
  }

  func artifact(reviewID: String, artifact: TerminalCodeReviewReport.Artifact) async throws -> URL {
    guard canRead, let session else { throw CancellationError() }
    let url = try await session.withConnection(reportFailure: false) {
      try await TerminalCodeReviewService(api: $0).artifact(reviewID: reviewID, artifact: artifact)
    }
    guard current, !Task.isCancelled else {
      try? FileManager.default.removeItem(at: url.deletingLastPathComponent())
      throw CancellationError()
    }
    return url
  }

  func suspend() {
    lifecycleSequence += 1
    codeSequence += 1
    planSequence += 1
    codeOperation?.cancel()
    codeOperation = nil
    planOperation?.cancel()
    planOperation = nil
    loading = false
    writingCode = false
    writingPlan = false
    closingCode = false
    closingPlan = false
    // Cancelling UI work never cancels the Backend run. Retain request keys after uncertain writes.
  }
}
