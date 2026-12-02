import CoreGraphics
import Foundation

// Source: packages/shared/src/agent-providers/index.ts
struct AgentProvidersResponse: Codable, Equatable {
  let schemaVersion: Int
  let checkedAt: String
  let providers: [AgentProviderSnapshot]
}

struct AgentProviderSnapshot: Codable, Equatable, Identifiable {
  struct CapabilityState: Codable, Equatable {
    let status: String
    let reason: String?
  }

  struct Features: Codable, Equatable {
    let hasModelCatalog: Bool
    let hasHeadless: Bool
    let hasControlRpc: Bool
    let hasQuota: Bool
    let supportsImages: Bool
    let supportsMcp: Bool
    let supportsHeadlessResume: Bool
  }

  struct CatalogSummary: Codable, Equatable {
    let source: String?
    let modelCount: Int?
    let refreshedAt: String?
  }

  let manifest: AgentProviderManifest
  let availability: CapabilityState
  let version: String?
  let binaryPath: String?
  let capabilities: [String: CapabilityState]
  let features: Features
  let catalogSummary: CatalogSummary

  var id: String { manifest.id }
}

struct AgentProviderManifest: Codable, Equatable, Identifiable {
  struct TerminalInteraction: Codable, Equatable {
    let queueSubmitKey: String?
    let liveModelSelectionMode: String
    let fallbackEfforts: [String]
    let iosScrollSensitivity: Double?
  }

  let id: String
  let aliases: [String]
  let displayName: String
  let cliLabel: String
  let defaultBinary: String
  let configDomain: String
  let docsUrl: String?
  let knownNpmPackages: [String]
  let profileEligible: Bool
  let codeReviewEligible: Bool
  let terminalLaunchEligible: Bool
  let integrationVerified: Bool
  let terminalInteraction: TerminalInteraction
}

/// Data-driven catalog built from GET /api/agent-providers, with silent fallback for older Backends.
struct AgentProvidersCatalog: Equatable {
  let providers: [AgentProviderSnapshot]

  static let fallback = AgentProvidersCatalog(providers: Self.builtInFallbackProviders)

  var terminalLaunchProviders: [AgentProviderManifest] {
    providers.map(\.manifest).filter(\.terminalLaunchEligible)
  }

  func normalizeProviderID(_ raw: String?) -> String? {
    guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
      !trimmed.isEmpty else { return nil }
    for provider in providers {
      if provider.manifest.id == trimmed || provider.manifest.defaultBinary == trimmed
        || provider.manifest.aliases.contains(trimmed) {
        return provider.manifest.id
      }
    }
    return nil
  }

  func snapshot(for raw: String?) -> AgentProviderSnapshot? {
    guard let id = normalizeProviderID(raw) else { return nil }
    return providers.first { $0.manifest.id == id }
  }

  func displayName(for raw: String?) -> String {
    guard let raw else { return "" }
    return snapshot(for: raw)?.manifest.displayName ?? raw
  }

  func queueSubmitKey(for raw: String?) -> TerminalPromptSubmitKey? {
    guard let key = snapshot(for: raw)?.manifest.terminalInteraction.queueSubmitKey else {
      return nil
    }
    switch key {
    case "tab": return .tab
    case "alt_enter": return .altEnter
    case "alt_m": return .altM
    default: return nil
    }
  }

  func liveModelSelectionMode(for raw: String?) -> String {
    snapshot(for: raw)?.manifest.terminalInteraction.liveModelSelectionMode ?? "unsupported"
  }

  func commitsModelOnSelection(for raw: String?) -> Bool {
    liveModelSelectionMode(for: raw) == "single_step_variant"
  }

  func canFork(_ raw: String?) -> Bool {
    snapshot(for: raw)?.capabilities["fork"]?.status == "available"
  }

  func scrollSensitivity(for rawCommand: String?) -> CGFloat {
    guard let sensitivity = snapshot(for: rawCommand)?.manifest.terminalInteraction.iosScrollSensitivity else {
      return 1
    }
    return CGFloat(sensitivity)
  }

  private static func fallbackSnapshot(
    id: String,
    aliases: [String] = [],
    displayName: String,
    cliLabel: String,
    profileEligible: Bool = false,
    codeReviewEligible: Bool = false,
    integrationVerified: Bool = true,
    queueSubmitKey: String?,
    liveModelSelectionMode: String,
    fallbackEfforts: [String] = [],
    iosScrollSensitivity: Double? = nil,
    forkAvailable: Bool = false
  ) -> AgentProviderSnapshot {
    let capState = AgentProviderSnapshot.CapabilityState(
      status: integrationVerified ? "available" : "unavailable",
      reason: integrationVerified ? nil : "integration_unverified"
    )
    let forkState = AgentProviderSnapshot.CapabilityState(
      status: forkAvailable ? "available" : "unavailable",
      reason: forkAvailable ? nil : (integrationVerified ? "integration_unavailable" : "integration_unverified")
    )
    return AgentProviderSnapshot(
      manifest: AgentProviderManifest(
        id: id,
        aliases: aliases,
        displayName: displayName,
        cliLabel: cliLabel,
        defaultBinary: id,
        configDomain: "agents.\(id)",
        docsUrl: nil,
        knownNpmPackages: [],
        profileEligible: profileEligible,
        codeReviewEligible: codeReviewEligible,
        terminalLaunchEligible: true,
        integrationVerified: integrationVerified,
        terminalInteraction: .init(
          queueSubmitKey: queueSubmitKey,
          liveModelSelectionMode: liveModelSelectionMode,
          fallbackEfforts: fallbackEfforts,
          iosScrollSensitivity: iosScrollSensitivity
        )
      ),
      availability: capState,
      version: nil,
      binaryPath: nil,
      capabilities: ["fork": forkState],
      features: .init(
        hasModelCatalog: id == "codex" || id == "agy" || id == "traex",
        hasHeadless: id == "codex" || id == "agy" || id == "traex",
        hasControlRpc: id == "codex" || id == "traex",
        hasQuota: id == "codex" || id == "agy",
        supportsImages: id == "codex",
        supportsMcp: id == "codex" || id == "traex",
        supportsHeadlessResume: id == "codex" || id == "agy"
      ),
      catalogSummary: .init(source: nil, modelCount: nil, refreshedAt: nil)
    )
  }

  private static let builtInFallbackProviders: [AgentProviderSnapshot] = [
    fallbackSnapshot(
      id: "codex",
      displayName: "Codex",
      cliLabel: "Codex CLI",
      profileEligible: true,
      codeReviewEligible: true,
      queueSubmitKey: "tab",
      liveModelSelectionMode: "two_step_model_effort",
      fallbackEfforts: ["low", "medium", "high", "xhigh"],
      forkAvailable: true
    ),
    fallbackSnapshot(
      id: "agy",
      displayName: "Antigravity CLI",
      cliLabel: "Antigravity CLI (agy)",
      profileEligible: true,
      codeReviewEligible: true,
      queueSubmitKey: "alt_m",
      liveModelSelectionMode: "single_step_variant",
      fallbackEfforts: ["low", "medium", "high", "xhigh", "max"]
    ),
    fallbackSnapshot(
      id: "traex",
      aliases: ["trae", "traecli"],
      displayName: "TraeX",
      cliLabel: "TraeX CLI",
      queueSubmitKey: "tab",
      liveModelSelectionMode: "two_step_model_effort",
      fallbackEfforts: ["low", "medium", "high", "xhigh"]
    ),
    fallbackSnapshot(
      id: "claude",
      displayName: "Claude Code",
      cliLabel: "Claude Code CLI",
      integrationVerified: false,
      queueSubmitKey: nil,
      liveModelSelectionMode: "unsupported",
      iosScrollSensitivity: 0.75
    ),
    fallbackSnapshot(
      id: "pi",
      displayName: "Pi Coding Agent",
      cliLabel: "Pi Coding Agent",
      queueSubmitKey: "alt_enter",
      liveModelSelectionMode: "unsupported"
    ),
  ]
}

extension APIClient {
  func agentProviders(refresh: Bool = false) async throws -> AgentProvidersResponse {
    let path = refresh ? "/api/agent-providers?refresh=1" : "/api/agent-providers"
    return try await authorized(path)
  }
}
