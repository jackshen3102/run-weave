import SwiftUI
import UIKit
import WebKit

@MainActor
public final class BrowserSession: ObservableObject {
  public enum State { case empty, presented, collapsed }
  public enum DiagnosticEvent { case started, rejected, awaitingConfirmation, presentationRequested, visible, loaded, failed, cancelled }
  public var diagnosticEvent: ((UUID, DiagnosticEvent, Error?) -> Void)?
  private var openingDiagnosticID: UUID?
  func reportDiagnostic(_ event: DiagnosticEvent, error: Error? = nil, operationID: UUID? = nil) {
    guard let id = operationID ?? openingDiagnosticID else { return }
    diagnosticEvent?(id, event, error)
    if id == openingDiagnosticID && (event == .failed || event == .cancelled) { openingDiagnosticID = nil }
  }
  func reportVisible() { reportDiagnostic(.visible) }

  struct Prompt: Identifiable {
    enum Kind {
      case replace(URL)
      case open(URL)
      case close, clear
      case address(String)
      case share(URL)
      case application(BrowserURLPolicy.ApplicationLink)
      case message
    }
    let id = UUID()
    let kind: Kind
    let message: String
    let source: BrowserContext
    let identity: UUID?
    let navigationRevision: Int?
    let lifetime: UUID
  }

  @Published public private(set) var state: State = .empty
  @Published private(set) var page: BrowserPage?
  @Published public private(set) var clearing = false
  @Published var prompt: Prompt?
  @Published public private(set) var dataStatus: String?
  @Published public private(set) var openingTarget: String?
  public var prepareLocalPreview: ((BrowserLocalTarget, BrowserContext) async throws -> BrowserLocalPreview)?
  private var preparation: Task<Void, Never>?
  private var dataStatusDismissTask: Task<Void, Never>?
  public var currentSource: (() -> BrowserContext?)?
  public var pageTitle: String? { page?.title }
  public var hasPrompt: Bool { prompt != nil }
  public var isDataStatusDismissible: Bool {
    dataStatus != nil && openingTarget == nil && !clearing && retiringPages.isEmpty
  }

  public func dismissDataStatus() {
    guard isDataStatusDismissible else { return }
    setDataStatus(nil)
  }

  private func setDataStatus(_ text: String?, autoDismissSeconds: Double? = nil) {
    dataStatusDismissTask?.cancel()
    dataStatusDismissTask = nil
    dataStatus = text
    guard let text, let seconds = autoDismissSeconds else { return }
    dataStatusDismissTask = Task { [weak self] in
      try? await Task.sleep(nanoseconds: UInt64(seconds * 1_000_000_000))
      guard let self, !Task.isCancelled, self.dataStatus == text, self.isDataStatusDismissible else { return }
      self.dataStatus = nil
    }
  }
  let configuration: BrowserPresentationConfiguration

  public init(configuration: BrowserPresentationConfiguration) {
    self.configuration = configuration
  }

  private let store = WKWebsiteDataStore.default()
  private var lifetime = UUID()
  private struct HostPresentation {
    let id: UUID
    let source: BrowserContext
    let hostID: ObjectIdentifier
    let isAvailable: () -> Bool
  }
  private var hostPresentation: HostPresentation?

  public func registerHostPresentation(
    id: UUID, source: BrowserContext, hostID: ObjectIdentifier,
    isAvailable: @escaping () -> Bool
  ) {
    guard valid(source) else { return }
    hostPresentation = HostPresentation(
      id: id, source: source, hostID: hostID, isAvailable: isAvailable)
  }

  @discardableResult
  public func unregisterHostPresentation(id: UUID, hostID: ObjectIdentifier) -> Bool {
    guard hostPresentation?.id == id, hostPresentation?.hostID == hostID else {
      return false
    }
    hostPresentation = nil
    return true
  }

  public func hostPresentationAvailable(source: BrowserContext, registrationID: UUID) -> Bool {
    guard valid(source), let registration = hostPresentation,
      registration.id == registrationID, registration.source == source
    else { return false }
    return registration.isAvailable()
  }
  // Retain every closing page until its controlled blank document finishes. SwiftUI may
  // still retain its UIView; removal from the visible session is not an unload barrier.
  @Published private var retiringPages: [UUID: BrowserPage] = [:]

  func valid(_ source: BrowserContext, identity: UUID? = nil) -> Bool {
    guard currentSource?() == source else { return false }
    return identity == nil || page?.id == identity
  }

  func isCurrent(_ candidate: BrowserPage) -> Bool {
    !clearing && page === candidate && valid(candidate.source, identity: candidate.id)
  }

  public func open(_ intent: BrowserOpenIntent, source: BrowserContext, presentationAvailable: Bool) {
    reportDiagnostic(.cancelled)
    let diagnosticID = UUID()
    openingDiagnosticID = diagnosticID
    diagnosticEvent?(diagnosticID, .started, nil)
    var accepted = false
    var rejectionCode = 1
    defer { if !accepted { reportDiagnostic(.rejected, error: NSError(domain: "RunweaveBrowser.Open", code: rejectionCode)); openingDiagnosticID = nil } }
    guard valid(source, identity: intent.sessionIdentity), !clearing else { return }
    rejectionCode = 2
    guard retiringPages.isEmpty else {
      setDataStatus("旧网页尚未安全卸载，不能打开新网页。若卸载失败，请重启应用后重试。")
      return
    }
    rejectionCode = 3
    if intent.origin == .page {
      // Native Menu owns its dismissal/presentation transition. Treating it as
      // a competing modal drops the user's action while the menu is still open.
      guard intent.sessionIdentity != nil, state == .presented
      else { return }
    }
    rejectionCode = 4
    guard presentationAvailable else {
      setDataStatus("请先完成当前输入、媒体或系统操作，再打开网页。", autoDismissSeconds: 3.5)
      return
    }
    accepted = true
    setDataStatus(nil)
    // Disclose the original target before copying, even for a rejected OSC 8 link.
    // Only navigation must pass the web policy.
    switch intent.action {
    case .incompleteLink:
      reportDiagnostic(.rejected, error: NSError(domain: "RunweaveBrowser.Open", code: 5))
      message("终端未保留完整链接目标，未打开可能被截断的地址。请点击括号中的完整网址，或从会话阅读中打开原始链接。" + (intent.target.isEmpty ? "" : "\n\n已识别部分：\(intent.target)"), source: source)
      return
    case .link:
      reportDiagnostic(.awaitingConfirmation)
      setPrompt(.address(intent.target), message: intent.target, source: source)
      return
    case .internalOpen, .externalOpen, .confirmInternalOpen: break
    }
    let local = prepareLocalPreview != nil && BrowserLocalTarget(intent.target) != nil
    if local && intent.action == .externalOpen {
      reportDiagnostic(.rejected, error: NSError(domain: "RunweaveBrowser.Open", code: 5))
      message("电脑本地预览仅能在当前 App 的电脑连接中打开。", source: source)
      return
    }
    guard case .web(let url) = BrowserURLPolicy.classify(intent.target, allowLocal: local) else {
      reportDiagnostic(.rejected, error: NSError(domain: "RunweaveBrowser.Open", code: 5))
      if case .denied(let reason) = BrowserURLPolicy.classify(intent.target) {
        message("\(reason)\n\n目标地址：\(intent.target)", source: source)
      }
      return
    }
    switch intent.action {
    case .link, .incompleteLink: break
    case .confirmInternalOpen:
      reportDiagnostic(.awaitingConfirmation)
      setPrompt(.open(url), message: "终端网址跨行显示，请核对完整地址后打开：\n\n\(intent.target)", source: source)
    case .externalOpen: openExternal(url, source: source, identity: intent.sessionIdentity)
    case .internalOpen:
      if let page {
        guard page.source == source else { return }
        if page.currentURL.absoluteString == url.absoluteString || (page.localPreview != nil && page.exportURL.absoluteString == url.absoluteString) {
          resume()
          return
        }
        reportDiagnostic(.awaitingConfirmation)
        setPrompt(.replace(url), message: "打开以下地址并替换当前网页？\n\n\(url.absoluteString)\n\n未提交内容可能丢失。", source: source)
      } else {
        create(url, source: source)
      }
    }
  }

  private func create(_ url: URL, source: BrowserContext) {
    guard !clearing, valid(source), case .web = BrowserURLPolicy.classify(url.absoluteString, allowLocal: prepareLocalPreview != nil) else {
      return
    }
    guard let presentation = hostPresentation, presentation.source == source else {
      reportDiagnostic(.rejected, error: NSError(domain: "RunweaveBrowser.Open", code: 6))
      setDataStatus("当前界面不可呈现网页，请返回来源页面后主动重试。", autoDismissSeconds: 3.5)
      return
    }
    let presentationID = presentation.id
    let diagnosticID = openingDiagnosticID
    openingDiagnosticID = nil
    invalidate()
    openingDiagnosticID = diagnosticID
    openingTarget = url.absoluteString
    setDataStatus("正在准备打开网页…")
    let expectedLifetime = lifetime
    preparation = Task { [weak self] in
      guard let self else { return }
      defer {
        if self.lifetime == expectedLifetime { self.openingTarget = nil }
      }
      guard await self.waitForRetiredPages(), self.lifetime == expectedLifetime,
        self.valid(source), !self.clearing, self.page == nil
      else { return }
      // This is a live host query, not the Bool captured at the first open.
      // No suspension occurs from this check through construction and load.
      guard self.hostPresentationAvailable(source: source, registrationID: presentationID)
      else {
        self.setDataStatus("请先完成当前输入、媒体或系统操作，再主动重新打开网页。", autoDismissSeconds: 3.5)
        return  // Drop the intent; becoming available later must not replay it.
      }
      var preview: BrowserLocalPreview?
      do {
        if let target = BrowserLocalTarget(url.absoluteString), let prepare = self.prepareLocalPreview {
          self.setDataStatus("正在连接电脑本地页面…")
          preview = try await prepare(target, source)
          try Task.checkCancellation()
          try await preview?.configure()
        }
      } catch {
        if let diagnosticID { self.reportDiagnostic(.failed, error: error, operationID: diagnosticID) }
        preview?.close()
        if self.lifetime == expectedLifetime && self.valid(source) {
          self.setDataStatus(nil)
          self.message("本地预览未能打开：\(error.localizedDescription) 请主动重试。", source: source)
        }
        return
      }
      guard self.lifetime == expectedLifetime, self.valid(source), !Task.isCancelled,
        self.hostPresentationAvailable(source: source, registrationID: presentationID) else {
        preview?.close()
        return
      }
      self.setDataStatus(nil)
      let pageURL = preview?.url ?? url
      let next = BrowserPage(url: pageURL, source: source, store: preview?.store ?? self.store,
        owner: self, localPreview: preview, diagnosticID: diagnosticID)
      self.page = next
      self.state = .presented
      if let diagnosticID { self.reportDiagnostic(.presentationRequested, operationID: diagnosticID) }
      next.load(pageURL)
    }
  }

  public func resume() {
    guard let page, isCurrent(page) else { return }
    state = .presented
  }

  public func collapse() {
    // Leaving local UI must remain possible after the host connection changes.
    // Navigation and resume still validate the page's source independently.
    state = page == nil ? .empty : .collapsed
    cancelApplicationRequest()
    if case .share = prompt?.kind { prompt = nil }
    page?.cancelJavaScriptDialog()
    page?.webView.endEditing(true)
  }

  /// Invalidates callbacks synchronously, then retires the document without clearing identity.
  public func invalidate() {
    reportDiagnostic(.cancelled)
    lifetime = UUID()
    openingTarget = nil
    // Preparation notices belong to their source, even before a page exists.
    if preparation != nil && page == nil && !clearing { setDataStatus(nil) }
    preparation?.cancel()
    preparation = nil
    page?.localPreview?.close()
    let previous = page
    page = nil
    state = .empty
    prompt = nil
    previous?.cancelJavaScriptDialog()
    if let previous {
      retiringPages[previous.id] = previous
      setDataStatus("正在安全卸载旧网页…")
      Task { [weak self] in
        let unloaded = await previous.unload()
        guard let self else { return }
        if unloaded {
          self.retiringPages.removeValue(forKey: previous.id)
          // A later retirement waiter must not erase the create task's retry-required notice.
          if !self.clearing && self.retiringPages.isEmpty && self.dataStatus == "正在安全卸载旧网页…" {
            self.setDataStatus(nil)
          }
        } else {
          self.setDataStatus("无法确认旧网页已安全卸载，未清除网站数据。请重启应用后重试。")
        }
      }
    }
  }

  private func waitForRetiredPages() async -> Bool {
    for retired in Array(retiringPages.values) {
      guard await retired.unload() else { return false }
      retiringPages.removeValue(forKey: retired.id)
    }
    return retiringPages.isEmpty
  }

  func changed(_ candidate: BrowserPage) {
    guard isCurrent(candidate) else { return }
    objectWillChange.send()
  }

  func message(_ text: String, source: BrowserContext) {
    setPrompt(.message, message: text, source: source)
  }

  func request(_ kind: Prompt.Kind, message: String) {
    guard let page, isCurrent(page), state == .presented else { return }
    if case .application = kind { setDataStatus(nil) }
    setPrompt(kind, message: message, source: page.source)
  }

  func shareCurrentPage() {
    guard let page, isCurrent(page), state == .presented, prompt == nil else { return }
    guard page.localPreview == nil else {
      message("电脑本地预览地址仅当前连接可用，不能分享为网页链接。", source: page.source)
      return
    }
    guard case .web(let url) = BrowserURLPolicy.classify(page.exportURL.absoluteString) else { return }
    page.cancelJavaScriptDialog()
    page.webView.endEditing(true)
    setPrompt(.share(url), message: "分享当前网页链接", source: page.source)
  }

  func cancelApplicationRequest() {
    if case .application = prompt?.kind { prompt = nil }
  }

  private func setPrompt(_ kind: Prompt.Kind, message: String, source: BrowserContext) {
    guard valid(source), !clearing else { return }
    prompt = Prompt(
      kind: kind, message: message, source: source, identity: page?.id,
      navigationRevision: page?.navigationRevision, lifetime: lifetime)
  }

  func confirm(_ value: Prompt) {
    // Do not deliver an old source's UI into a different host context.
    guard valid(value.source), !clearing else { return }
    guard value.lifetime == lifetime, page?.id == value.identity else {
      setDataStatus("网页会话已变化，请重新操作。", autoDismissSeconds: 3.5)
      return
    }
    prompt = nil
    switch value.kind {
    case .close, .clear: break  // A page cannot defeat these actions by continuously changing URL.
    case .replace, .open, .address, .share, .message, .application:
      guard page?.navigationRevision == value.navigationRevision else {
        setDataStatus("网页地址已变化，请重新选择操作。", autoDismissSeconds: 3.5)
        return
      }
    }
    switch value.kind {
    case .open(let url):
      open(BrowserOpenIntent(target: url.absoluteString, origin: .host, action: .internalOpen),
        source: value.source, presentationAvailable: true)
    case .replace(let url): create(url, source: value.source)
    case .close: invalidate()
    case .clear: clearData()
    case .address(let target):
      UIPasteboard.general.string = target
      UIImpactFeedbackGenerator(style: .light).impactOccurred()
      setDataStatus("已复制链接", autoDismissSeconds: 2.0)
    case .share: break  // The system activity sheet owns completion; no navigation is performed.
    case .application(let link): page?.openApplication(link)
    case .message: break
    }
  }

  func openExternal(
    _ url: URL, source: BrowserContext, identity: UUID?
  ) {
    guard valid(source, identity: identity), !clearing else { return }
    switch BrowserURLPolicy.classify(url.absoluteString) {
    case .web: break
    default:
      message("不能打开此链接。", source: source)
      return
    }
    let expectedLifetime = lifetime
    let expectedIdentity = page?.id
    let revision = page?.navigationRevision
    UIApplication.shared.open(url, options: [:]) { [weak self] success in
      Task { @MainActor in
        guard let self, self.lifetime == expectedLifetime, self.valid(source),
          self.page?.id == expectedIdentity,
          self.page?.navigationRevision == revision, !self.clearing
        else { return }
        if success {
          self.collapse()
        } else {
          self.message("系统无法打开此链接。请复制地址后手动继续。", source: source)
        }
      }
    }
  }

  private func clearData() {
    guard !clearing else { return }
    clearing = true
    let localStores = (Array(retiringPages.values) + [page].compactMap { $0 }).compactMap { $0.localPreview?.store }
    invalidate()
    setDataStatus("正在卸载全部旧网页，尚未开始清除网站数据…")
    Task { [weak self] in
      guard let self else { return }
      guard await self.waitForRetiredPages() else {
        self.clearing = false
        self.setDataStatus("旧网页卸载失败，未开始清除网站数据。请重启应用后重试。")
        return
      }
      self.setDataStatus("正在清除本机全部内置网站数据…")
      // No retired document can execute when deletion starts. The retiring page's delegate
      // still rejects navigation even if SwiftUI retains its now-blank UIView after this point.
      // WebKit has no error-bearing deletion API, so verify records after its callback.
      let types = WKWebsiteDataStore.allWebsiteDataTypes()
      for localStore in localStores {
        await localStore.removeData(ofTypes: types, modifiedSince: .distantPast)
      }
      self.store.removeData(ofTypes: types, modifiedSince: .distantPast) { [weak self] in
        Task { @MainActor in
          guard let self else { return }
          self.store.fetchDataRecords(ofTypes: types) { [weak self] records in
            Task { @MainActor in
              guard let self else { return }
              self.clearing = false
              if records.isEmpty {
                self.setDataStatus("已清除本机内置网站数据。", autoDismissSeconds: 3.5)
              } else {
                self.setDataStatus("未能完全清除网页数据，请重新打开网页后重试。", autoDismissSeconds: 5.0)
              }
            }
          }
        }
      }
    }
  }
}
