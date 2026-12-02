import Foundation

extension AppSession {
  func syncAgentProviders(authenticated: Bool) {
    if authenticated { refreshAgentProviders() }
    else { agentProvidersTask?.cancel(); agentProvidersTask = nil; agentProviders = .fallback }
  }

  func refreshAgentProviders() {
    agentProvidersTask?.cancel()
    guard authenticated, let api else {
      agentProviders = .fallback
      return
    }
    let epoch = generation
    agentProvidersTask = Task { @MainActor [weak self] in
      guard let self else { return }
      do {
        let response = try await api.agentProviders()
        guard !Task.isCancelled, self.generation == epoch, self.api === api else { return }
        if !response.providers.isEmpty {
          self.agentProviders = AgentProvidersCatalog(providers: response.providers)
        }
      } catch {
        // Older Backend returning 404 or transient errors silently retain built-in fallback metadata.
      }
    }
  }
}
