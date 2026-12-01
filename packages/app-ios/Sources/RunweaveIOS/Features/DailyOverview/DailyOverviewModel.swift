import Foundation

@MainActor
final class DailyOverviewModel: ObservableObject {
  @Published private(set) var data: DailyOverviewResponse?
  @Published private(set) var loading = false
  @Published private(set) var analyzing = false
  @Published var errorMessage: String?
  @Published var windowHours = 24

  private weak var session: AppSession?
  private var observedGeneration: Int

  init(session: AppSession) {
    self.session = session
    self.observedGeneration = session.generation
  }

  var isAiRunning: Bool {
    analyzing || data?.aiAnalysis.status == "running"
  }

  func resetIfGenerationChanged(_ currentGeneration: Int) {
    guard observedGeneration != currentGeneration else { return }
    observedGeneration = currentGeneration
    data = nil
    loading = false
    analyzing = false
    errorMessage = nil
  }

  func refresh() async {
    guard let session, let api = session.api, session.authenticated else { return }
    let epoch = session.generation
    resetIfGenerationChanged(epoch)
    let requestedWindow = windowHours
    loading = true
    defer {
      if session.generation == epoch {
        loading = false
      }
    }

    do {
      let response = try await api.dailyOverview(windowHours: requestedWindow)
      guard session.generation == epoch, windowHours == requestedWindow, !Task.isCancelled else {
        return
      }
      data = response
      errorMessage = nil
    } catch is CancellationError {
      return
    } catch {
      guard session.generation == epoch, !Task.isCancelled else { return }
      errorMessage = error.localizedDescription
    }
  }

  func triggerAiAnalysis() async {
    guard let session, let api = session.api, session.authenticated, !isAiRunning else { return }
    let epoch = session.generation
    analyzing = true
    defer {
      if session.generation == epoch {
        analyzing = false
      }
    }

    do {
      let snapshot = try await api.triggerDailyOverviewAnalysis(windowHours: windowHours)
      guard session.generation == epoch, !Task.isCancelled else { return }
      if let existing = data {
        data = DailyOverviewResponse(
          protocolVersion: existing.protocolVersion,
          generatedAt: existing.generatedAt,
          windowHours: existing.windowHours,
          filteredNormalCounts: existing.filteredNormalCounts,
          aiAnalysis: snapshot,
          abnormalTasks: existing.abnormalTasks,
          qualityAnomalies: existing.qualityAnomalies
        )
      }
      errorMessage = nil
      await refresh()
    } catch is CancellationError {
      return
    } catch {
      guard session.generation == epoch, !Task.isCancelled else { return }
      errorMessage = error.localizedDescription
    }
  }
}
