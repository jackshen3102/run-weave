import SwiftUI
import Clarity

struct ConnectionRouteEditor: View {
  @Environment(\.dismiss) private var dismiss
  @ObservedObject var store: ConnectionStore
  let computerID: String
  let route: ConnectionRoute?
  @State private var name = ""
  @State private var url = ""
  @State private var failure: String?
  @State private var scanning = false
  @State private var link: PublicLinkRoute?
  @State private var checking = false

  var body: some View {
    NavigationView {
      Form {
        if let link {
          Section("外网 · Hub") {
            Text(link.origin).clarityMask()
            if let lan = link.lanOrigin { Text(lan).clarityMask() }
            Text(link.lanOrigin == nil ? "验证电脑身份后启用自动选路。" : "验证电脑身份后优先使用加密局域网直连，无法连接时使用 Hub。")
            Button("重新扫描") { self.link = nil; scanning = true; failure = nil }
          }
        } else if scanning {
          Section {
            QrScannerView(onCode: scanned, onFailure: { scanning = false; failure = $0 })
              .frame(height: 280)
            Button("手动添加普通线路") { scanning = false }
          }
        } else {
          if route == nil {
            Section {
              Button { scanning = true; failure = nil } label: {
                Label("扫描 Hub 线路", systemImage: "qrcode.viewfinder")
              }
            } footer: { Text("请扫描 Mac 上「外网访问」生成的二维码。") }
          }
          Section {
            TextField("线路名称", text: $name).clarityMask().accessibilityIdentifier("connection-route-name")
            TextField("HTTP 或 HTTPS 地址", text: $url).keyboardType(.URL)
              .autocapitalization(.none).disableAutocorrection(true).clarityMask()
              .accessibilityIdentifier("connection-route-url")
          } footer: { Text("添加通向同一台电脑的地址。连接前会验证电脑身份。") }
        }
        if let failure { Section { Text(failure).foregroundColor(.red) } }
      }
      .disabled(checking)
      .interactiveDismissDisabled(checking)
      .navigationTitle(route == nil ? "添加线路" : "编辑线路").navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() }.disabled(checking) }
        ToolbarItem(placement: .confirmationAction) {
          Button(checking ? "验证中…" : "保存") {
            checking = true
            Task { @MainActor in
              defer { checking = false }
              do {
                if let link { try await store.addLink(link, computerID: computerID) }
                else { try store.saveRoute(computerID: computerID, routeID: route?.id, name: name, url: url) }
                dismiss()
              } catch { failure = displayError(error) }
            }
          }.disabled(checking || scanning || (link == nil && (name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || url.isEmpty)))
        }
      }.onAppear { name = route?.name ?? ""; url = route?.url ?? "" }
    }.navigationViewStyle(.stack)
  }

  private func scanned(_ text: String) -> Bool {
    do {
      let value = try JSONDecoder().decode(PublicLinkRoute.self, from: Data(text.utf8))
      try value.validate()
      link = value
      failure = nil
      scanning = false
      return true
    } catch {
      failure = "请扫描这台 Mac 的 Hub 线路二维码。"
      return false
    }
  }
}
