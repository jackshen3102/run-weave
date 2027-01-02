import Clarity
import SwiftUI
import WebKit

struct HtmlPreview: UIViewRepresentable {
  let resource: PreviewResource

  func makeCoordinator() -> Coordinator { Coordinator(resource) }

  func makeUIView(context: Context) -> WKWebView {
    let configuration = WKWebViewConfiguration()
    configuration.websiteDataStore = .nonPersistent()
    configuration.defaultWebpagePreferences.allowsContentJavaScript = true
    let view = WKWebView(frame: .zero, configuration: configuration)
    ClaritySDK.maskView(view)
    view.navigationDelegate = context.coordinator
    view.load(URLRequest(url: resource.url, cachePolicy: .reloadIgnoringLocalCacheData))
    return view
  }

  func updateUIView(_ view: WKWebView, context: Context) {}

  static func dismantleUIView(_ view: WKWebView, coordinator: Coordinator) {
    view.stopLoading()
    view.navigationDelegate = nil
  }

  final class Coordinator: NSObject, WKNavigationDelegate {
    let resource: PreviewResource
    init(_ resource: PreviewResource) { self.resource = resource }

    func webView(_ webView: WKWebView, didReceive challenge: URLAuthenticationChallenge,
                 completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
      ConnectionRedirectGuard.respond(to: challenge, route: resource.link, completionHandler: completionHandler)
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
      let target = navigationAction.request.url
      decisionHandler(target == resource.url ? .allow : .cancel)
    }
  }
}
