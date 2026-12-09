import Clarity
import RunweaveBrowser
import RunweaveMarkdown
import SwiftUI
import UIKit

private struct SuijiOpenLinkKey: EnvironmentKey {
  static let defaultValue: ((URL) -> Void)? = nil
}

extension EnvironmentValues {
  var suijiOpenLink: ((URL) -> Void)? {
    get { self[SuijiOpenLinkKey.self] }
    set { self[SuijiOpenLinkKey.self] = newValue }
  }
}

/// Single-session presentation stack shared by the root Suiji host and all modal sheets.
/// Guarantees only one `BrowserSession` exists across the entire app while letting each
/// visible modal sheet present `BrowserScreen` on top of itself and return in place.
@MainActor
final class SuijiBrowserPresentationCoordinator: ObservableObject {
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

/// Root-owned presentation survives list/detail navigation and owns no business requests.
struct SuijiBrowserHost: ViewModifier {
  @ObservedObject var session: SuijiSession
  @ObservedObject private var browser: BrowserSession
  @ObservedObject private var coordinator: SuijiBrowserPresentationCoordinator
  @Binding var settingsPresented: Bool
  @StateObject private var presentation = SuijiBrowserPresentation()

  init(session: SuijiSession, settingsPresented: Binding<Bool>) {
    self.session = session
    self.browser = session.browser
    self.coordinator = session.browserPresentation
    self._settingsPresented = settingsPresented
  }

  private var isActiveHost: Bool {
    coordinator.activeHostID == presentation.id
  }

  func body(content: Content) -> some View {
    // Reserve layout height outside TabView so destinations that hide the tab bar
    // keep their own bottom actions above the browser controls.
    VStack(spacing: 0) {
      content
      browserControls
    }
      .environment(\.suijiOpenLink, open)
      .environment(\.markdownLinkHandler, handleMarkdownLink)
      .suijiMarkdownEnvironment()
      .background(SuijiBrowserAnchor(presentation: presentation, coordinator: coordinator, browser: browser, session: session, invalidateOnDismantle: true))
      .fullScreenCover(isPresented: Binding(
        get: { isActiveHost && browser.state == .presented },
        set: { if !$0 && isActiveHost { browser.collapse() } }
      )) { BrowserScreen(browser: browser).clarityMask().mobileAnalyticsScreen(.browser) }
      .modifier(BrowserPromptPresenter(browser: browser, active: isActiveHost && browser.state != .presented))
      .onAppear {
        presentation.isVisible = true
        activateRoot()
      }
      .onChange(of: session.browserSource) { _, _ in
        coordinator.update(makeEntry(), browser: browser, source: session.browserSource)
      }
  }

  @ViewBuilder
  private var browserControls: some View {
    if isActiveHost && (browser.state == .collapsed || browser.dataStatus != nil) {
      VStack(spacing: 4) {
        if browser.state == .collapsed, let title = browser.pageTitle {
          Button {
            guard let source = session.browserSource else { return }
            coordinator.update(makeEntry(), browser: browser, source: source)
            if browser.hostPresentationAvailable(source: source, registrationID: presentation.id) {
              browser.resume()
            }
          } label: {
            Label("继续浏览：\(title)", systemImage: "globe").clarityMask().lineLimit(1)
          }
          .accessibilityIdentifier("suiji-browser-resume")
          .disabled(browser.clearing)
        }
        if let status = browser.dataStatus {
          Text(status).clarityMask().font(.footnote).foregroundStyle(.secondary)
            .accessibilityIdentifier("suiji-browser-status")
        }
      }
      .frame(maxWidth: .infinity).padding(10).background(.regularMaterial)
    }
  }

  private func makeEntry() -> SuijiBrowserPresentationCoordinator.Entry {
    let settings = $settingsPresented
    let presentation = self.presentation
    return SuijiBrowserPresentationCoordinator.Entry(
      id: presentation.id,
      hostID: ObjectIdentifier(presentation),
      returnLabel: "回随记"
    ) { [weak session, weak browser, weak presentation] in
      guard let session, let browser, let presentation,
        session.browserSource != nil, session.editor == nil, !settings.wrappedValue,
        browser.state != .presented, !browser.hasPrompt,
        UIApplication.shared.applicationState == .active
      else { return false }
      return presentation.rootAvailable
    }
  }

  private func activateRoot() {
    coordinator.activate(makeEntry(), browser: browser, source: session.browserSource)
  }

  private func open(_ url: URL) {
    guard let source = session.browserSource else { return }
    coordinator.update(makeEntry(), browser: browser, source: source)
    browser.open(
      BrowserOpenIntent(target: url.absoluteString, origin: .host, action: .internalOpen),
      source: source,
      presentationAvailable: browser.hostPresentationAvailable(source: source, registrationID: presentation.id)
    )
  }

  private func handleMarkdownLink(_ target: MarkdownLinkTarget) -> MarkdownLinkOutcome {
    switch target {
    case .web(let url):
      open(url)
      return .handled
    case .localFile:
      return .discarded
    }
  }
}

/// Modal Sheet host that reuses the single `SuijiSession.browser` via `SuijiBrowserPresentationCoordinator`.
struct SuijiModalBrowserHost: ViewModifier {
  @ObservedObject var session: SuijiSession
  @ObservedObject private var browser: BrowserSession
  @ObservedObject private var coordinator: SuijiBrowserPresentationCoordinator
  let returnLabel: String
  @StateObject private var presentation = SuijiBrowserPresentation()

  init(session: SuijiSession, returnLabel: String) {
    self.session = session
    self.browser = session.browser
    self.coordinator = session.browserPresentation
    self.returnLabel = returnLabel
  }

  private var isActiveHost: Bool {
    coordinator.activeHostID == presentation.id
  }

  func body(content: Content) -> some View {
    VStack(spacing: 0) {
      content
      modalControls
    }
    .environment(\.suijiOpenLink, open)
    .environment(\.markdownLinkHandler, handleMarkdownLink)
    .suijiMarkdownEnvironment()
    .background(SuijiBrowserAnchor(presentation: presentation, coordinator: coordinator, browser: browser, session: session, invalidateOnDismantle: false))
    .fullScreenCover(isPresented: Binding(
      get: { isActiveHost && browser.state == .presented },
      set: { if !$0 && isActiveHost { browser.collapse() } }
    )) {
      BrowserScreen(browser: browser, returnLabel: returnLabel)
        .clarityMask()
        .mobileAnalyticsScreen(.browser)
    }
    .modifier(BrowserPromptPresenter(browser: browser, active: isActiveHost && browser.state != .presented))
    .onAppear {
      presentation.isVisible = true
      coordinator.activate(makeEntry(), browser: browser, source: session.browserSource)
    }
    .onDisappear {
      presentation.isVisible = false
      if browser.state != .presented {
        coordinator.deactivate(id: presentation.id, browser: browser, source: session.browserSource)
      }
    }
    .onChange(of: session.browserSource) { _, _ in
      guard presentation.isVisible else { return }
      coordinator.update(makeEntry(), browser: browser, source: session.browserSource)
    }
  }

  @ViewBuilder
  private var modalControls: some View {
    if isActiveHost && (browser.state == .collapsed || browser.dataStatus != nil) {
      VStack(spacing: 4) {
        if browser.state == .collapsed, let title = browser.pageTitle {
          Button {
            guard let source = session.browserSource else { return }
            coordinator.update(makeEntry(), browser: browser, source: source)
            if browser.hostPresentationAvailable(source: source, registrationID: presentation.id) {
              browser.resume()
            }
          } label: {
            Label("继续浏览：\(title)", systemImage: "globe").clarityMask().lineLimit(1)
          }
          .accessibilityIdentifier("suiji-modal-browser-resume")
          .disabled(browser.clearing)
        }
        if let status = browser.dataStatus {
          Text(status).clarityMask().font(.footnote).foregroundStyle(.secondary)
            .accessibilityIdentifier("suiji-browser-status")
        }
      }
      .frame(maxWidth: .infinity).padding(10).background(.regularMaterial)
    }
  }

  private func makeEntry() -> SuijiBrowserPresentationCoordinator.Entry {
    let presentation = self.presentation
    return SuijiBrowserPresentationCoordinator.Entry(
      id: presentation.id,
      hostID: ObjectIdentifier(presentation),
      returnLabel: returnLabel
    ) { [weak session, weak browser, weak presentation] in
      guard let session, let browser, let presentation,
        presentation.isVisible,
        session.browserSource != nil,
        browser.state != .presented, !browser.hasPrompt,
        UIApplication.shared.applicationState == .active
      else { return false }
      return presentation.modalAvailable
    }
  }

  private func open(_ url: URL) {
    guard let source = session.browserSource else { return }
    if isActiveHost {
      coordinator.update(makeEntry(), browser: browser, source: source)
    }
    browser.open(
      BrowserOpenIntent(target: url.absoluteString, origin: .host, action: .internalOpen),
      source: source,
      presentationAvailable: browser.hostPresentationAvailable(source: source, registrationID: presentation.id)
    )
  }

  private func handleMarkdownLink(_ target: MarkdownLinkTarget) -> MarkdownLinkOutcome {
    switch target {
    case .web(let url):
      open(url)
      return .handled
    case .localFile:
      return .discarded
    }
  }
}

@MainActor
private final class SuijiBrowserPresentation: ObservableObject {
  let id = UUID()
  var isVisible = false
  weak var anchor: UIView?

  var rootAvailable: Bool {
    guard let anchor, let root = anchor.window?.rootViewController else { return false }
    // Covers sheets presented by a NavigationStack child as well as by its window root.
    func busy(_ controller: UIViewController) -> Bool {
      controller.presentedViewController != nil || controller.isBeingDismissed
        || controller.children.contains(where: busy)
    }
    return !busy(root)
  }

  var modalAvailable: Bool {
    guard let anchor, anchor.window != nil else { return false }
    guard let controller = nearestViewController(from: anchor) else { return true }
    func busy(_ vc: UIViewController) -> Bool {
      vc.presentedViewController != nil || vc.isBeingDismissed
        || vc.children.contains(where: busy)
    }
    return !busy(controller)
  }

  private func nearestViewController(from view: UIView) -> UIViewController? {
    var responder: UIResponder? = view.next
    while let current = responder {
      if let vc = current as? UIViewController {
        return vc
      }
      responder = current.next
    }
    return nil
  }
}

private struct SuijiBrowserAnchor: UIViewRepresentable {
  let presentation: SuijiBrowserPresentation
  let coordinator: SuijiBrowserPresentationCoordinator
  let browser: BrowserSession
  let session: SuijiSession
  let invalidateOnDismantle: Bool

  func makeCoordinator() -> Coordinator {
    Coordinator(
      presentation: presentation,
      coordinator: coordinator,
      browser: browser,
      session: session,
      invalidateOnDismantle: invalidateOnDismantle
    )
  }

  func makeUIView(context: Context) -> UIView {
    let view = UIView()
    view.isUserInteractionEnabled = false
    presentation.anchor = view
    return view
  }

  func updateUIView(_ uiView: UIView, context: Context) {}

  static func dismantleUIView(_ uiView: UIView, coordinator: Coordinator) {
    let presentation = coordinator.presentation
    let stack = coordinator.coordinator
    let browser = coordinator.browser
    let session = coordinator.session
    let shouldInvalidate = coordinator.invalidateOnDismantle
    Task { @MainActor in
      stack.deactivate(id: presentation.id, browser: browser, source: session.browserSource)
      if shouldInvalidate {
        // Dismantling means the account root is destroyed, unlike onDisappear for a cover.
        browser.invalidate()
      }
    }
  }

  final class Coordinator {
    let presentation: SuijiBrowserPresentation
    let coordinator: SuijiBrowserPresentationCoordinator
    let browser: BrowserSession
    let session: SuijiSession
    let invalidateOnDismantle: Bool

    init(
      presentation: SuijiBrowserPresentation,
      coordinator: SuijiBrowserPresentationCoordinator,
      browser: BrowserSession,
      session: SuijiSession,
      invalidateOnDismantle: Bool
    ) {
      self.presentation = presentation
      self.coordinator = coordinator
      self.browser = browser
      self.session = session
      self.invalidateOnDismantle = invalidateOnDismantle
    }
  }
}
