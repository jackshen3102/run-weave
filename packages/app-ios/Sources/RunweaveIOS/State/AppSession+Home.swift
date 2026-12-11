import Foundation

extension AppSession {
  func openDevelopmentResources() {
    if showingScheduledTasks { clearScheduledNavigationState() }
    showingScheduledTasks = false
    showingEnergyMonitor = false
    closeTerminal()
    showingDevelopmentResources = true
  }

  func openScheduledTasks() {
    showingDevelopmentResources = false
    showingEnergyMonitor = false
    closeTerminal()
    showingScheduledTasks = true
  }

  func openEnergyMonitor() {
    if showingScheduledTasks { clearScheduledNavigationState() }
    showingDevelopmentResources = false
    showingScheduledTasks = false
    closeTerminal()
    showingEnergyMonitor = true
  }

  func refreshHomeConversationPreviews(ids: [String]) async {
    guard authenticated, foreground, health.status == .online, terminal == nil, let api else { return }
    let epoch = generation
    let revision = overviewRevision
    let targets = overview?.sessions.filter { ids.contains($0.id) && $0.conversationKey != nil } ?? []
    guard !targets.isEmpty else { return }
    let requestedKeys = Dictionary(uniqueKeysWithValues: targets.compactMap { target in
      target.conversationKey.map { (target.id, $0) }
    })
    let response: HomeConversationPreviewsResponse
    var failed = false
    do {
      response = try await api.homeConversationPreviews(ids: targets.map(\.id))
    } catch {
      if isRequestCancellation(error) || Task.isCancelled { return }
      failed = true
      response = HomeOverviewEventPatcher.failedConversationPreviews(for: targets)
    }
    guard generation == epoch,
      foreground, terminal == nil, revision == overviewRevision, !Task.isCancelled, var value = overview else { return }
    let needsOverviewReload = HomeOverviewEventPatcher.patchConversationPreviews(
      response, into: &value, requestedKeys: failed ? nil : requestedKeys)
    overview = value
    if needsOverviewReload { scheduleReload() }
  }

  func createProject(name: String, path: String?) async throws -> TerminalProject {
    guard canWrite, let api else { throw APIError.offline }
    let epoch = generation
    writing = true
    defer { if epoch == generation { writing = false } }
    do {
      let value = try await api.createProject(name: name, path: path)
      guard epoch == generation, !Task.isCancelled else { throw CancellationError() }
      await reload()
      return value
    } catch {
      if epoch == generation { await handle(error, epoch: epoch) }
      throw error
    }
  }

  func createTerminal(projectID: String) async {
    guard canWrite, let api else {
      error = APIError.offline.localizedDescription
      return
    }
    let epoch = generation
    writing = true
    defer { if epoch == generation { writing = false } }
    do {
      let value = try await api.createTerminal(projectID: projectID)
      guard epoch == generation, !Task.isCancelled else { return }
      await reload()
      guard epoch == generation else { return }
      await openTerminal(value.terminalSessionId)
    } catch { if epoch == generation { await handle(error, epoch: epoch) } }
  }
}
