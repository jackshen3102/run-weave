import Clarity
import SwiftUI

struct ConfigurationView: View {
  @Environment(\.dismiss) private var dismiss
  @ObservedObject var session: AppSession
  var embedded = false
  @State private var snapshot: ConfigurationSnapshot?
  @State private var draft: [String: String] = [:]
  @State private var removed = Set<String>()
  @State private var replacing = Set<String>()
  @State private var failure: String?
  @State private var savedNotice: String?
  @State private var busy = false
  @State private var saving = false
  @State private var confirmingDiscard = false
  @State private var work: Task<Void, Never>?
  @State private var noticeWork: Task<Void, Never>?
  @State private var catalogs: AgentModelCatalogs?
  @State private var catalogLoading = false
  @State private var catalogWork: Task<Void, Never>?

  private var hasUnsavedChanges: Bool {
    !draft.isEmpty || !removed.isEmpty || !replacing.isEmpty
  }

  private var canSave: Bool {
    guard let snapshot else { return false }
    return !busy && snapshot.savedRevision != nil && hasUnsavedChanges
  }

  var body: some View {
    Group {
      if embedded {
        formContent
          .navigationBarBackButtonHidden(hasUnsavedChanges || busy)
          .toolbar {
            ToolbarItem(placement: .navigationBarLeading) {
              if hasUnsavedChanges || busy {
                Button("返回") { requestClose() }.disabled(busy)
              }
            }
            ToolbarItem(placement: .confirmationAction) { saveToolbarButton }
          }
      } else {
        NavigationView {
          formContent
            .toolbar {
              ToolbarItem(placement: .cancellationAction) {
                Button("关闭") { requestClose() }.disabled(busy)
              }
              ToolbarItem(placement: .confirmationAction) { saveToolbarButton }
            }
        }
        .navigationViewStyle(.stack)
      }
    }
    .interactiveDismissDisabled(hasUnsavedChanges || busy)
    .confirmationDialog("放弃未保存的配置修改？", isPresented: $confirmingDiscard, titleVisibility: .visible) {
      Button("放弃修改", role: .destructive) { dismiss() }
      Button("继续编辑", role: .cancel) {}
    } message: {
      Text("当前页面有尚未保存的配置改动，返回后这些改动会丢失。")
    }
    .onAppear { load() }
    .onDisappear { work?.cancel(); catalogWork?.cancel(); noticeWork?.cancel(); draft = [:]; replacing = []; removed = [] }
    .onChange(of: session.generation) { _ in work?.cancel(); catalogWork?.cancel(); dismiss() }
    .onChange(of: session.authenticated) { if !$0 { work?.cancel(); catalogWork?.cancel(); dismiss() } }
    .onChange(of: session.foreground) {
      if !$0 { work?.cancel(); catalogWork?.cancel(); busy = false; saving = false; catalogLoading = false }
    }
  }

  @ViewBuilder
  private var saveToolbarButton: some View {
    if let snapshot {
      Button {
        save(snapshot)
      } label: {
        if saving { ProgressView() } else { Text("保存") }
      }
      .disabled(!canSave)
    }
  }

  private var formContent: some View {
    Form {
      Section(header: Text("当前连接电脑")) {
        Text(session.connection?.name ?? "当前连接")
        Text(session.connection?.url ?? "").font(.caption)
        Button("重新加载") { load() }.disabled(busy)
      }
      if let savedNotice {
        Section {
          Label(savedNotice, systemImage: "checkmark.circle.fill").foregroundColor(.green)
        }
      }
      if let failure { Section { Text(failure).foregroundColor(.red) } }
      if snapshot == nil, busy {
        Section {
          HStack(spacing: 10) {
            ProgressView()
            Text("正在加载配置…").foregroundColor(.secondary)
          }
        }
      }
      if let snapshot {
        Section {
          Text("\(snapshot.environment.kind == "stable" ? "Stable" : "Dev Session") · \(snapshot.environment.instanceId)")
          Text("保存版本：\(snapshot.savedRevision.map(String.init) ?? "不可读取")").font(.caption)
          if snapshot.diskError != nil { Text("磁盘配置无法读取，请在当前电脑运行 rw config doctor。") }
        }
        ForEach(snapshot.fields.filter { field in
          !field.path.contains("<") && !snapshot.fields.contains { $0.modelSelection?.effortPath == field.path }
        }) { field in
          Section(header: Text(field.modelSelection?.label ?? field.description)) {
            if let consumer = snapshot.consumers[field.domain] {
              Text(consumer.label + (consumer.appliedRevision.map { " · 生效版本 \($0)" } ?? ""))
                .font(.caption).foregroundColor(.secondary)
            }
            if let selection = field.modelSelection,
              let effortField = snapshot.fields.first(where: { $0.path == selection.effortPath }) {
              Text(field.description).font(.caption).foregroundColor(.secondary)
              ConfigurationModelSettingView(
                field: field, effortField: effortField,
                model: binding(field.path).wrappedValue,
                effort: binding(effortField.path).wrappedValue,
                catalog: catalogs?.catalogs[selection.provider], loading: catalogLoading,
                onRetry: { loadCatalogs() },
                onChange: { model, effort in
                  setDraftValue(model ?? "", for: field.path)
                  setDraftValue(effort ?? "", for: effortField.path)
                }
              )
            } else if field.sensitive {
              Picker("凭据操作", selection: Binding(get: {
                removed.contains(field.path) ? "delete" : replacing.contains(field.path) ? "replace" : "keep"
              }, set: { action in
                removed.remove(field.path); replacing.remove(field.path); draft.removeValue(forKey: field.path)
                if action == "delete" { removed.insert(field.path) }
                if action == "replace" { replacing.insert(field.path) }
              })) {
                Text(snapshot.values[field.path + ".configured"]?.text == "true" ? "保留现有值" : "保持未配置").tag("keep")
                Text("替换").tag("replace")
                Text("删除").tag("delete")
              }
              if replacing.contains(field.path) { SecureField("新凭据", text: binding(field.path)).autocapitalization(.none).clarityMask() }
            } else if field.type == "boolean" {
              Picker("开关值", selection: Binding(
                get: {
                  let raw = binding(field.path).wrappedValue.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                  return (raw == "true" || raw == "false") ? raw : ""
                },
                set: { setDraftValue($0, for: field.path) }
              )) {
                Text("恢复默认").tag("")
                Text("开启 (true)").tag("true")
                Text("关闭 (false)").tag("false")
              }
            } else {
              TextField(field.type.hasPrefix("array") ? "JSON 数组" : "留空恢复默认值", text: binding(field.path))
                .keyboardType(field.type == "number" || field.type == "integer" ? .numbersAndPunctuation : .default)
                .autocapitalization(.none).disableAutocorrection(true).clarityMask()
            }
          }.disabled(busy)
        }
        Section {
          if let failure {
            Text(failure).font(.caption).foregroundColor(.red)
          }
          Button {
            save(snapshot)
          } label: {
            if saving {
              HStack(spacing: 8) {
                ProgressView()
                Text("正在保存…")
              }
            } else {
              Text("保存配置")
            }
          }
          .disabled(!canSave)
        }
      }
    }
    .interactiveScrollDismissesKeyboard()
    .navigationTitle("电脑配置")
    .navigationBarTitleDisplayMode(.inline)
  }

  private func requestClose() {
    guard !busy else { return }
    if hasUnsavedChanges { confirmingDiscard = true } else { dismiss() }
  }

  private func setDraftValue(_ value: String, for key: String) {
    let original = snapshot?.values[key]?.text ?? ""
    if !replacing.contains(key), value == original {
      draft.removeValue(forKey: key)
    } else {
      draft[key] = value
    }
  }

  private func binding(_ key: String) -> Binding<String> {
    Binding(
      get: { draft[key] ?? (replacing.contains(key) ? "" : snapshot?.values[key]?.text ?? "") },
      set: { setDraftValue($0, for: key) }
    )
  }
  private func load() {
    guard let api = session.api, session.authenticated else { return }
    work?.cancel(); busy = true; saving = false; failure = nil
    let generation = session.generation
    work = Task { @MainActor in
      defer { if generation == session.generation, !Task.isCancelled { busy = false } }
      do {
        let value = try await api.configuration()
        guard generation == session.generation, !Task.isCancelled else { return }
        snapshot = value; draft = [:]; removed = []; replacing = []
        loadCatalogs()
      } catch { if !Task.isCancelled { failure = displayError(error) } }
    }
  }
  private func loadCatalogs() {
    guard let api = session.api, session.authenticated else { return }
    catalogWork?.cancel(); catalogLoading = true
    let generation = session.generation
    catalogWork = Task { @MainActor in
      defer { if generation == session.generation, !Task.isCancelled { catalogLoading = false } }
      do {
        let value = try await api.agentModelCatalogs()
        guard generation == session.generation, !Task.isCancelled else { return }
        catalogs = value
      } catch { /* Preserve the saved selection; the row provides retry. */ }
    }
  }
  private func save(_ current: ConfigurationSnapshot) {
    guard let api = session.api, session.authenticated else { return }
    var changes: [String: Any] = [:]
    do {
      for field in current.fields where draft[field.path] != nil || replacing.contains(field.path) || removed.contains(field.path) {
        let text = draft[field.path] ?? ""
        if removed.contains(field.path) || !field.sensitive && text.isEmpty { changes[field.path] = NSNull() }
        else if field.sensitive && text.isEmpty { failure = "替换凭据时请填写新值。"; return }
        else if field.type == "string" { changes[field.path] = text }
        else { changes[field.path] = try JSONSerialization.jsonObject(with: Data(text.utf8), options: [.fragmentsAllowed]) }
      }
    } catch { failure = "请检查布尔值、数字或数组的格式。"; return }
    work?.cancel(); busy = true; saving = true; failure = nil; savedNotice = nil
    let generation = session.generation
    work = Task { @MainActor in
      defer {
        if generation == session.generation, !Task.isCancelled {
          busy = false
          saving = false
        }
      }
      do {
        let value = try await api.saveConfiguration(current, changes: changes)
        guard generation == session.generation, !Task.isCancelled else { return }
        snapshot = value; draft = [:]; removed = []; replacing = []
        let notice = value.savedRevision.map { "已保存 · 版本 \($0)" } ?? "已保存"
        savedNotice = notice
        noticeWork?.cancel()
        noticeWork = Task { @MainActor in
          do { try await Task.sleep(nanoseconds: 2_500_000_000) } catch { return }
          if savedNotice == notice { savedNotice = nil }
        }
      } catch APIError.http(409) { failure = "配置已被其他操作修改，请重新加载后再保存。" }
      catch { if !Task.isCancelled { failure = displayError(error) } }
    }
  }
}
