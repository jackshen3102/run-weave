import SwiftUI
import WebKit

struct BrowserWebView: UIViewRepresentable {
  let page: BrowserPage
  var bottomContentInset: CGFloat = 0
  var onControlsHiddenChange: ((Bool) -> Void)? = nil

  func makeCoordinator() -> Coordinator { Coordinator(onControlsHiddenChange: onControlsHiddenChange) }

  func makeUIView(context: Context) -> WKWebView {
    context.coordinator.attach(to: page.webView.scrollView)
    return page.webView
  }

  func updateUIView(_ view: WKWebView, context: Context) {
    context.coordinator.onControlsHiddenChange = onControlsHiddenChange
    context.coordinator.attach(to: view.scrollView)
    // Keep the document scrollable above floating controls without modifying the website.
    if view.scrollView.contentInset.bottom != bottomContentInset {
      view.scrollView.contentInset.bottom = bottomContentInset
      view.scrollView.verticalScrollIndicatorInsets.bottom = bottomContentInset
    }
  }

  final class Coordinator: NSObject {
    var onControlsHiddenChange: ((Bool) -> Void)?
    private weak var observedScrollView: UIScrollView?
    private var offsetObservation: NSKeyValueObservation?
    private var lastOffsetY: CGFloat = 0
    private var lastHidden = false

    init(onControlsHiddenChange: ((Bool) -> Void)?) {
      self.onControlsHiddenChange = onControlsHiddenChange
    }

    func attach(to scrollView: UIScrollView) {
      guard observedScrollView !== scrollView else { return }
      offsetObservation?.invalidate()
      observedScrollView = scrollView
      lastOffsetY = scrollView.contentOffset.y
      lastHidden = false
      offsetObservation = scrollView.observe(\.contentOffset, options: [.new]) { [weak self] scroll, _ in
        Task { @MainActor [weak self, weak scroll] in
          guard let self, let scroll else { return }
          self.handleScroll(scroll)
        }
      }
    }

    @MainActor
    private func handleScroll(_ scroll: UIScrollView) {
      let y = scroll.contentOffset.y
      let maxOffsetY = max(0, scroll.contentSize.height - scroll.bounds.height + scroll.adjustedContentInset.bottom)
      defer { lastOffsetY = y }

      if maxOffsetY <= 40 || y <= 20 || y >= maxOffsetY - 60 {
        setHidden(false)
        return
      }
      guard scroll.isDragging || scroll.isTracking else { return }
      let delta = y - lastOffsetY
      if delta > 10 {
        setHidden(true)
      } else if delta < -8 {
        setHidden(false)
      }
    }

    @MainActor
    private func setHidden(_ hidden: Bool) {
      guard lastHidden != hidden else { return }
      lastHidden = hidden
      onControlsHiddenChange?(hidden)
    }

    deinit {
      offsetObservation?.invalidate()
    }
  }
}
