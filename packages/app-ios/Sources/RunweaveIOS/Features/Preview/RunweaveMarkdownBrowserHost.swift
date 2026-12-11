import Clarity
import RunweaveBrowser
import RunweaveMarkdown
import SwiftUI
import UIKit

/// Single-session presentation stack shared across RunweaveIOS pages and modal sheets.
/// Guarantees only the topmost visible host registers with the single `BrowserSession`
/// and presents `BrowserScreen` / `BrowserPromptPresenter`.
@MainActor
final class BrowserPresentationCoordinator: ObservableObject {
  struct Entry {
    let id: UUID
    let hostID: ObjectIdentifier
    let returnLabel: String
    let isAvailable: () -> Bool
  }

  @Published private(set) var activeHostID: UUID?
  private var stack: [Entry] = []

  func activate(_ entry: Entry, browser: BrowserSession, source: BrowserContext?) {
    if let index = stack.firstIndex(where: { $0.id == entry.id }) {
      stack[index] = entry
    } else {
      stack.append(entry)
    }
    syncTop(browser: browser, source: source)
  }

  func update(_ entry: Entry, browser: BrowserSession, source: BrowserContext?) {
    guard let index = stack.firstIndex(where: { $0.id == entry.id }) else { return }
    stack[index] = entry
    syncTop(browser: browser, source: source)
  }

  func deactivate(id: UUID, browser: BrowserSession, source: BrowserContext?) {
    guard let index = stack.firstIndex(where: { $0.id == id }) else { return }
    let removed = stack.remove(at: index)
    if stack.isEmpty {
      browser.unregisterHostPresentation(id: removed.id, hostID: removed.hostID)
    }
    syncTop(browser: browser, source: source)
  }

  func syncSource(_ source: BrowserContext?, browser: BrowserSession) {
    syncTop(browser: browser, source: source)
  }

  private func syncTop(browser: BrowserSession, source: BrowserContext?) {
    guard let top = stack.last else {
      activeHostID = nil
      return
    }
    activeHostID = top.id
    guard let source else { return }
    browser.registerHostPresentation(
      id: top.id,
      source: source,
      hostID: top.hostID,
      isAvailable: top.isAvailable
    )
  }
}

@MainActor
private final class RunweaveBrowserHostToken: ObservableObject {
  let id = UUID()
  var isVisible = false
  var isUnavailable = false
  weak var coordinator: BrowserPresentationCoordinator?
  weak var browser: BrowserSession?
  weak var session: AppSession?
}

private struct RunweaveBrowserHostAnchor: UIViewRepresentable {
  let token: RunweaveBrowserHostToken

  func makeCoordinator() -> Coordinator { Coordinator(token: token) }

  func makeUIView(context: Context) -> UIView {
    let view = UIView()
    view.isUserInteractionEnabled = false
    return view
  }

  func updateUIView(_ uiView: UIView, context: Context) {}

  static func dismantleUIView(_ uiView: UIView, coordinator: Coordinator) {
    let token = coordinator.token
    Task { @MainActor in
      guard let browser = token.browser, let hostCoordinator = token.coordinator else { return }
      hostCoordinator.deactivate(
        id: token.id,
        browser: browser,
        source: token.session?.activeBrowserSource
      )
    }
  }

  final class Coordinator {
    let token: RunweaveBrowserHostToken
    init(token: RunweaveBrowserHostToken) { self.token = token }
  }
}

/// Reusable Runweave page / Sheet host that bridges `RunweaveMarkdown` links to the single
/// `AppSession.browser` via `AppSession.browserPresentation`.
struct RunweaveMarkdownBrowserHost: ViewModifier {
  @ObservedObject var session: AppSession
  @ObservedObject private var browser: BrowserSession
  @ObservedObject private var presentation: BrowserPresentationCoordinator
  let returnLabel: String
  var isUnavailable: Bool = false
  var showResumeBar: Bool = true
  var resumeAccessibilityIdentifier: String = "markdown-browser-resume"
  var onBeforeOpenLink: (() -> Void)? = nil
  var onLocalFile: ((URL) -> MarkdownLinkOutcome)? = nil
  var onDismissBrowser: (() -> Void)? = nil

  @StateObject private var token = RunweaveBrowserHostToken()

  init(
    session: AppSession,
    returnLabel: String,
    isUnavailable: Bool = false,
    showResumeBar: Bool = true,
    resumeAccessibilityIdentifier: String = "markdown-browser-resume",
    onBeforeOpenLink: (() -> Void)? = nil,
    onLocalFile: ((URL) -> MarkdownLinkOutcome)? = nil,
    onDismissBrowser: (() -> Void)? = nil
  ) {
    self.session = session
    self.browser = session.browser
    self.presentation = session.browserPresentation
    self.returnLabel = returnLabel
    self.isUnavailable = isUnavailable
    self.showResumeBar = showResumeBar
    self.resumeAccessibilityIdentifier = resumeAccessibilityIdentifier
    self.onBeforeOpenLink = onBeforeOpenLink
    self.onLocalFile = onLocalFile
    self.onDismissBrowser = onDismissBrowser
  }

  private var isActiveHost: Bool {
    presentation.activeHostID == token.id
  }

  func body(content: Content) -> some View {
    ZStack {
      content
    }
    .environment(\.markdownLinkHandler, handleLink)
      .environment(\.markdownOverlayMask) { view in
        AnyView(view.clarityMask())
      }
      .background(RunweaveBrowserHostAnchor(token: token))
      .safeAreaInset(edge: .bottom) {
        if showResumeBar && isActiveHost && browser.state == .collapsed {
          Button {
            guard let source = session.activeBrowserSource else { return }
            presentation.syncSource(source, browser: browser)
            if browser.hostPresentationAvailable(source: source, registrationID: token.id) {
              browser.resume()
            }
          } label: {
            Label(
              browser.pageTitle.map { "继续浏览网页：\($0)" } ?? "继续浏览网页",
              systemImage: "globe"
            )
            .lineLimit(1)
            .frame(maxWidth: .infinity)
            .padding(12)
          }
          .background(.regularMaterial)
          .disabled(browser.clearing)
          .accessibilityIdentifier(resumeAccessibilityIdentifier)
        }
      }
      .overlay(alignment: .top) {
        if isActiveHost, let status = browser.dataStatus {
          HStack(spacing: 10) {
            if browser.openingTarget != nil { ProgressView() }
            VStack(alignment: .leading, spacing: 2) {
              Text(status).font(.caption)
              if let target = browser.openingTarget {
                Text(URLComponents(string: target)?.host ?? target)
                  .font(.caption2).foregroundStyle(.secondary).lineLimit(1).truncationMode(.middle)
              }
            }
            Spacer(minLength: 0)
            if browser.isDataStatusDismissible {
              Button {
                browser.dismissDataStatus()
              } label: {
                Image(systemName: "xmark")
                  .font(.caption.weight(.semibold))
                  .foregroundStyle(.secondary)
                  .frame(width: 28, height: 28)
                  .contentShape(Rectangle())
              }
              .buttonStyle(.plain)
              .accessibilityLabel("关闭提示")
            }
          }
          .padding(.horizontal, 12).padding(.vertical, 8)
          .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
          .padding(.horizontal, 16).padding(.top, 8)
          .allowsHitTesting(browser.isDataStatusDismissible)
          .accessibilityIdentifier("browser-data-status")
        }
      }
      .fullScreenCover(
        isPresented: Binding(
          get: { isActiveHost && browser.state == .presented },
          set: { if !$0 && isActiveHost { browser.collapse() } }
        ),
        onDismiss: { onDismissBrowser?() }
      ) {
        BrowserScreen(browser: browser, returnLabel: returnLabel)
          .clarityMask()
          .mobileAnalyticsScreen(.browser)
      }
      .modifier(BrowserPromptPresenter(browser: browser, active: isActiveHost && browser.state != .presented))
      .onAppear {
        token.coordinator = presentation
        token.browser = browser
        token.session = session
        token.isVisible = true
        token.isUnavailable = isUnavailable
        activateHost()
      }
      .onDisappear {
        token.isVisible = false
        if browser.state != .presented {
          presentation.deactivate(id: token.id, browser: browser, source: session.activeBrowserSource)
        }
      }
      .onChange(of: isUnavailable) { next in
        token.isUnavailable = next
        updateHost()
      }
      .onChange(of: returnLabel) { _ in
        updateHost()
      }
      .onChange(of: session.activeBrowserSource) { _ in
        updateHost()
      }
  }

  private func makeEntry() -> BrowserPresentationCoordinator.Entry {
    let token = self.token
    return BrowserPresentationCoordinator.Entry(
      id: token.id,
      hostID: ObjectIdentifier(token),
      returnLabel: returnLabel
    ) { [weak session, weak browser, weak token] in
      guard let session, let browser, let token,
            token.isVisible, !token.isUnavailable,
            session.activeBrowserSource != nil,
            browser.state != .presented, !browser.hasPrompt
      else { return false }
      return true
    }
  }

  private func activateHost() {
    presentation.activate(makeEntry(), browser: browser, source: session.activeBrowserSource)
  }

  private func updateHost() {
    guard token.isVisible else { return }
    presentation.update(makeEntry(), browser: browser, source: session.activeBrowserSource)
  }

  private func handleLink(_ target: MarkdownLinkTarget) -> MarkdownLinkOutcome {
    switch target {
    case .localFile(let url):
      return onLocalFile?(url) ?? .discarded
    case .web(let url):
      guard let source = session.activeBrowserSource else { return .discarded }
      onBeforeOpenLink?()
      if isActiveHost {
        presentation.update(makeEntry(), browser: browser, source: source)
      }
      browser.open(
        BrowserOpenIntent(target: url.absoluteString, origin: .host, action: .internalOpen),
        source: source,
        presentationAvailable: browser.hostPresentationAvailable(source: source, registrationID: token.id)
      )
      return .handled
    }
  }
}
