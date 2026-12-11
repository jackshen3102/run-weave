import Clarity
import SwiftUI
import UIKit
import WebKit

struct ImagePreview: UIViewRepresentable {
  let image: UIImage
  var onSingleTap: (() -> Void)? = nil

  func makeCoordinator() -> Coordinator { Coordinator(onSingleTap: onSingleTap) }
  func makeUIView(context: Context) -> UIScrollView {
    let scroll = UIScrollView()
    ClaritySDK.maskView(scroll)
    scroll.minimumZoomScale = 1
    scroll.maximumZoomScale = 5
    scroll.showsHorizontalScrollIndicator = false
    scroll.showsVerticalScrollIndicator = false
    scroll.delegate = context.coordinator
    let view = context.coordinator.imageView
    view.contentMode = .scaleAspectFit
    view.image = image
    scroll.addSubview(view)
    view.translatesAutoresizingMaskIntoConstraints = false
    NSLayoutConstraint.activate([
      view.widthAnchor.constraint(equalTo: scroll.frameLayoutGuide.widthAnchor),
      view.heightAnchor.constraint(equalTo: scroll.frameLayoutGuide.heightAnchor),
      view.leadingAnchor.constraint(equalTo: scroll.contentLayoutGuide.leadingAnchor),
      view.trailingAnchor.constraint(equalTo: scroll.contentLayoutGuide.trailingAnchor),
      view.topAnchor.constraint(equalTo: scroll.contentLayoutGuide.topAnchor),
      view.bottomAnchor.constraint(equalTo: scroll.contentLayoutGuide.bottomAnchor),
    ])
    let doubleTap = UITapGestureRecognizer(
      target: context.coordinator, action: #selector(Coordinator.toggleZoom(_:)))
    doubleTap.numberOfTapsRequired = 2
    scroll.addGestureRecognizer(doubleTap)
    let singleTap = UITapGestureRecognizer(
      target: context.coordinator, action: #selector(Coordinator.handleSingleTap(_:)))
    singleTap.numberOfTapsRequired = 1
    singleTap.require(toFail: doubleTap)
    scroll.addGestureRecognizer(singleTap)
    context.coordinator.singleTap = singleTap
    singleTap.isEnabled = onSingleTap != nil
    return scroll
  }
  func updateUIView(_ view: UIScrollView, context: Context) {
    context.coordinator.imageView.image = image
    context.coordinator.onSingleTap = onSingleTap
    context.coordinator.singleTap?.isEnabled = onSingleTap != nil
  }
  final class Coordinator: NSObject, UIScrollViewDelegate {
    let imageView = UIImageView()
    var onSingleTap: (() -> Void)?
    weak var singleTap: UITapGestureRecognizer?

    init(onSingleTap: (() -> Void)?) {
      self.onSingleTap = onSingleTap
    }

    func viewForZooming(in scrollView: UIScrollView) -> UIView? { imageView }

    func scrollViewDidZoom(_ scrollView: UIScrollView) {
      let offsetX = max((scrollView.bounds.width - scrollView.contentSize.width) * 0.5, 0)
      let offsetY = max((scrollView.bounds.height - scrollView.contentSize.height) * 0.5, 0)
      scrollView.contentInset = UIEdgeInsets(top: offsetY, left: offsetX, bottom: offsetY, right: offsetX)
    }

    @objc func handleSingleTap(_ recognizer: UITapGestureRecognizer) {
      guard let scroll = recognizer.view as? UIScrollView, scroll.zoomScale <= 1.05 else { return }
      onSingleTap?()
    }

    @objc func toggleZoom(_ recognizer: UITapGestureRecognizer) {
      guard let scroll = recognizer.view as? UIScrollView else { return }
      if scroll.zoomScale > 1.05 {
        scroll.setZoomScale(1, animated: true)
      } else {
        let targetScale: CGFloat = 2.5
        let center = recognizer.location(in: imageView)
        let width = scroll.bounds.width / targetScale
        let height = scroll.bounds.height / targetScale
        let rect = CGRect(x: center.x - width / 2, y: center.y - height / 2, width: width, height: height)
        scroll.zoom(to: rect, animated: true)
      }
    }
  }
}

// SVG is untrusted document content: no credentials, JavaScript, network, or input bridge.
struct SVGPreview: UIViewRepresentable {
  let content: String
  func makeCoordinator() -> Coordinator { Coordinator() }
  func makeUIView(context: Context) -> WKWebView {
    let configuration = WKWebViewConfiguration()
    configuration.websiteDataStore = .nonPersistent()
    configuration.defaultWebpagePreferences.allowsContentJavaScript = false
    let view = WKWebView(frame: .zero, configuration: configuration)
    ClaritySDK.maskView(view)
    view.navigationDelegate = context.coordinator
    return view
  }
  func updateUIView(_ view: WKWebView, context: Context) {
    guard context.coordinator.content != content else { return }
    context.coordinator.content = content
    view.loadHTMLString(
      "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'\"><meta name=\"viewport\" content=\"width=device-width, initial-scale=1\"><style>svg{max-width:100%;height:auto}body{margin:0}</style>"
        + content, baseURL: nil)
  }
  final class Coordinator: NSObject, WKNavigationDelegate {
    var content: String?
    func webView(
      _ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction,
      decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
      decisionHandler(
        navigationAction.request.url?.absoluteString == "about:blank" ? .allow : .cancel)
    }
  }
}
