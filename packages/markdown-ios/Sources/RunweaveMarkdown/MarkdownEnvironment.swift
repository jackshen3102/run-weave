import SwiftUI

public enum MarkdownLinkTarget: Sendable, Equatable {
  /// Strict http / https URL (host still enforces BrowserURLPolicy).
  case web(URL)
  /// file:// URL or single-slash absolute path.
  case localFile(URL)
}

public enum MarkdownLinkOutcome: Sendable, Equatable {
  case handled
  case discarded
}

public enum MarkdownRemoteImagePolicy: Sendable, Equatable {
  /// Block both block-level and inline remote image network requests with offline placeholders.
  case blocked
}

public typealias MarkdownLinkHandler = (MarkdownLinkTarget) -> MarkdownLinkOutcome
public typealias MarkdownOverlayMask = (AnyView) -> AnyView

private struct MarkdownLinkHandlerKey: EnvironmentKey {
  static let defaultValue: MarkdownLinkHandler? = nil
}

private struct MarkdownPaletteKey: EnvironmentKey {
  static let defaultValue: MarkdownPalette = .system
}

private struct MarkdownOverlayMaskKey: EnvironmentKey {
  static let defaultValue: MarkdownOverlayMask? = nil
}

public extension EnvironmentValues {
  var markdownLinkHandler: MarkdownLinkHandler? {
    get { self[MarkdownLinkHandlerKey.self] }
    set { self[MarkdownLinkHandlerKey.self] = newValue }
  }

  var markdownPalette: MarkdownPalette {
    get { self[MarkdownPaletteKey.self] }
    set { self[MarkdownPaletteKey.self] = newValue }
  }

  var markdownOverlayMask: MarkdownOverlayMask? {
    get { self[MarkdownOverlayMaskKey.self] }
    set { self[MarkdownOverlayMaskKey.self] = newValue }
  }
}

extension View {
  @ViewBuilder
  func applyMarkdownOverlayMask(_ mask: MarkdownOverlayMask?) -> some View {
    if let mask {
      mask(AnyView(self))
    } else {
      self
    }
  }
}
