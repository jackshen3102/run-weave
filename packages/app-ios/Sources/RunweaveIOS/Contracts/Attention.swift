import Foundation

// Source: packages/shared/src/attention.ts
struct AttentionSnapshot: Codable, Equatable {
  let generatedAt: String
  let slots: [AttentionSlot]
}

struct AttentionSlotHomeKey: Equatable {
  let terminalSessionId: String
  let panelId: String?
  let state: String
  let actionKind: String?
  let source: AttentionSlot.Source
}

struct AttentionSlot: Codable, Identifiable, Equatable {
  struct Source: Codable, Equatable {
    let kind: String
    let evidence: String
  }

  let attentionId: String
  let projectId: String
  let terminalSessionId: String
  let panelId: String?
  let panelLabel: String?
  let state: String
  let actionKind: String?
  let title: String
  let detail: String
  let updatedAt: String
  let source: Source
  let completionRevision: Int?
  var id: String { attentionId }

  /// Semantic subset observed by Home UI and tap routing, excluding volatile poll timestamps.
  var homeKey: AttentionSlotHomeKey {
    AttentionSlotHomeKey(
      terminalSessionId: terminalSessionId,
      panelId: panelId,
      state: state,
      actionKind: actionKind,
      source: source
    )
  }

  static func homeKeys(from slots: [AttentionSlot]) -> [String: AttentionSlotHomeKey] {
    Dictionary(slots.map { ($0.terminalSessionId, $0.homeKey) }, uniquingKeysWith: { first, _ in first })
  }

  var actionLabel: String? {
    guard state == "needs_action" else { return nil }
    switch actionKind {
    case "question": return "需回答"
    case "permission": return "需授权"
    case "auth": return "需认证"
    case "pr_attention": return "PR 待处理"
    default: return "待处理"
    }
  }
}

struct AttentionPanelFocusResponse: Decodable {
  let activePanelId: String
}
