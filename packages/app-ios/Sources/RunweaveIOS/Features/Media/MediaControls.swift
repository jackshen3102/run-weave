import SwiftUI
import UniformTypeIdentifiers

struct MediaControls<Content: View>: View {
  let session: AppSession
  let terminalID: String
  let canWrite: Bool
  let visible: Bool
  @Binding var preventsDismissal: Bool
  @ViewBuilder let content: (AnyView) -> Content
  @State private var picking = false
  @State private var pickingFile = false
  @State private var pickerGeneration = 0
  @State private var busy = false
  @State private var failure: String?
  @State private var showingFailure = false
  @State private var scope: String?
  @State private var active = false
  @State private var operation: Task<Void, Never>?

  var body: some View {
    VStack(alignment: .leading, spacing: 2) {
      if busy {
        HStack(spacing: 6) {
          ProgressView().controlSize(.small)
          Text("正在读取文件…").font(.caption).foregroundColor(.secondary)
        }.padding(.bottom, 2)
      }
      if let failure {
        Button { showingFailure = true } label: {
          Text(failure).font(.caption).foregroundColor(.red).lineLimit(1)
        }.buttonStyle(.plain).accessibilityHint("查看完整错误")
      }
      content(AnyView(attachmentButton))
    }
    .alert("媒体操作失败", isPresented: $showingFailure) {
      Button("关闭", role: .cancel) {}
    } message: { Text(failure ?? "") }
    .sheet(isPresented: $picking) {
      ImagePicker { result in
        picking = false
        guard active, pickerGeneration == session.generation, scope == session.connection?.scope
        else { return }
        switch result {
        case .success(let value):
          if let (data, type) = value {
            do {
              try session.attachmentDrafts.add(
                data: data, mimeType: type, terminalID: terminalID, session: session)
            } catch { failure = displayError(error) }
          }
        case .failure(let error): failure = displayError(error)
        }
      }
    }
    .fileImporter(isPresented: $pickingFile, allowedContentTypes: [.data], allowsMultipleSelection: true) { result in
      guard active, pickerGeneration == session.generation, scope == session.connection?.scope else { return }
      switch result {
      case .success(let urls): importFiles(urls)
      case .failure(let error): failure = displayError(error)
      }
    }
    .onAppear {
      active = visible
      scope = session.connection?.scope
      syncDismissalState()
    }
    .onDisappear {
      active = false
      operation?.cancel()
      preventsDismissal = false
    }
    .onChange(of: visible) { value in
      active = value
      if !value {
        operation?.cancel()
        busy = false
      }
      syncDismissalState()
    }
    .onChange(of: busy) { _ in syncDismissalState() }
  }

  private var attachmentButton: some View {
    Group {
      Button {
        failure = nil
        pickerGeneration = session.generation
        picking = true
      } label: {
        Label("添加图片", systemImage: "photo")
      }.accessibilityLabel("添加图片")
        .disabled(busy || !canWrite)
      Button {
        failure = nil
        pickerGeneration = session.generation
        pickingFile = true
      } label: {
        Label("添加文件", systemImage: "doc.badge.plus")
      }.accessibilityLabel("添加文件")
        .disabled(busy || !canWrite)
    }
  }

  private func importFiles(_ urls: [URL]) {
    busy = true
    failure = nil
    let generation = pickerGeneration
    operation = Task {
      defer { busy = false }
      var failures: [String] = []
      for url in urls {
        guard !Task.isCancelled, active, generation == session.generation,
          scope == session.connection?.scope else { return }
        do {
          let file = try await Task.detached(priority: .userInitiated) {
            try ImportedTerminalFile.read(url)
          }.value
          guard !Task.isCancelled, active, generation == session.generation,
            scope == session.connection?.scope else { return }
          try session.attachmentDrafts.addFile(data: file.data, fileName: file.name, terminalID: terminalID, session: session)
        } catch {
          if Task.isCancelled { return }
          failures.append("\(url.lastPathComponent)：\(displayError(error))")
        }
      }
      if !failures.isEmpty {
        failure = failures.joined(separator: "\n")
      }
    }
  }

  private func syncDismissalState() {
    preventsDismissal = visible && busy
  }
}
