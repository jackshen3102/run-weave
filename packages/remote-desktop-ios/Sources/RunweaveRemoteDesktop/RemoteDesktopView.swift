import SwiftUI

/// The host owns navigation, privacy masking and presentation lifetime. This view
/// never starts a connection on appearance or changes the host's navigation state.
public struct RemoteDesktopView: View {
    @ObservedObject private var session: RemoteDesktopSession
    @State private var showsKeyboard = false
    @State private var showsShortcuts = false
    @State private var keyboardTop: CGFloat?
    @State private var text = ""
    @State private var modifiers: RemoteModifiers = []
    @State private var showsMenu = false
    @State private var preservesKeyboardState = false
    @AppStorage("remoteDesktop.inputMode") private var preferredInputMode = RemoteInputMode.trackpad.rawValue
    @FocusState private var textEntryFocused: Bool
    private let hostName: String
    private let returnLabel: String
    private let orientationActionTitle: String
    private let isChangingOrientation: Bool
    private let onRotate: (() -> Void)?
    private let onReconnect: (() -> Void)?
    private let onClose: () -> Void
    private let maskTextEntry: (AnyView) -> AnyView

    public init(session: RemoteDesktopSession, hostName: String, onClose: @escaping () -> Void,
                returnLabel: String = "返回",
                orientationActionTitle: String = "切换横屏",
                isChangingOrientation: Bool = false,
                onRotate: (() -> Void)? = nil,
                onReconnect: (() -> Void)? = nil,
                maskTextEntry: @escaping (AnyView) -> AnyView = { $0 }) {
        self.session = session; self.hostName = hostName; self.onClose = onClose
        self.returnLabel = returnLabel
        self.orientationActionTitle = orientationActionTitle
        self.isChangingOrientation = isChangingOrientation
        self.onRotate = onRotate
        self.onReconnect = onReconnect
        self.maskTextEntry = maskTextEntry
    }

    public var body: some View {
        ZStack(alignment: .bottom) {
            desktop
                // Keyboard presentation must not resize the video viewport or reset its zoom.
                .ignoresSafeArea(.keyboard, edges: .bottom)
            if showsKeyboard {
                keyboard
                    .background(.regularMaterial)
                    .background(GeometryReader { geometry in
                        Color.clear.preference(key: RemoteKeyboardTop.self,
                                               value: geometry.frame(in: .global).minY)
                    })
                    .accessibilityIdentifier("remote-desktop-keyboard")
            }
        }
        .onPreferenceChange(RemoteKeyboardTop.self) { keyboardTop = $0 }
        .onAppear { session.inputMode = RemoteInputMode(rawValue: preferredInputMode) ?? .trackpad }
        .onChange(of: session.inputMode) { preferredInputMode = $0.rawValue }
        .onChange(of: session.state) { state in
            // A keyframe recovery temporarily suspends input, not the user's text draft.
            if state != .controllable && state != .waitingForFirstFrame && state != .recoveringVideo && state != .controlPaused {
                modifiers = []; text = ""; showsKeyboard = false
            }
        }
        .onChange(of: showsKeyboard) { value in
            session.setTextEntryActive(value)
            if !value {
                textEntryFocused = false; keyboardTop = nil
                if !preservesKeyboardState { showsShortcuts = false; modifiers = [] }
                preservesKeyboardState = false
            }
        }
        .onDisappear {
            modifiers = []; text = ""; showsKeyboard = false; showsMenu = false
            textEntryFocused = false
            session.setTextEntryActive(false)
        }
    }

    private var desktop: some View {
        ZStack(alignment: .top) {
            RemoteNativeSurface(session: session, keyboardTop: showsKeyboard ? keyboardTop : nil,
                                suspendsInput: showsMenu || isChangingOrientation)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(Color.black)
                .accessibilityLabel("Mac 远程桌面")
                .accessibilityIdentifier("remote-desktop-video")
                .accessibilityHidden(showsMenu)
            if !showsKeyboard {
                RemoteSessionControls(session: session, hostName: hostName, returnLabel: returnLabel, showsMenu: $showsMenu,
                                      openKeyboard: { showsMenu = false; showsKeyboard = true }, onClose: onClose,
                                      orientationActionTitle: orientationActionTitle,
                                      isChangingOrientation: isChangingOrientation,
                                      onRotate: onRotate == nil ? nil : rotate)
            }
            VStack(spacing: 8) {
                if RemoteVideoRendererMode.legacyProbeEnabled {
                    Text("模拟器负例验证 · Legacy 显示入口")
                        .font(.caption).foregroundColor(.orange).padding(6)
                        .accessibilityIdentifier("remote-desktop-legacy-probe")
                }
                if session.state != .controllable {
                    let inProgress: Bool = {
                        switch session.state {
                        case .connecting, .waitingForAuthorization, .waitingForFirstFrame, .recoveringVideo, .disconnected:
                            return true
                        default:
                            return false
                        }
                    }()
                    let canManualReconnect: Bool = {
                        switch session.state {
                        case .disconnected, .failed, .permissionDenied:
                            return onReconnect != nil
                        default:
                            return false
                        }
                    }()
                    VStack(spacing: 8) {
                        HStack(spacing: 8) {
                            if inProgress { ProgressView().controlSize(.small) }
                            ScrollView(.vertical, showsIndicators: true) {
                                Text(session.state.label)
                                    .font(.caption).multilineTextAlignment(.center)
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                            .frame(maxHeight: 140)
                            .fixedSize(horizontal: false, vertical: true)
                        }
                        .padding(.horizontal, 14).padding(.vertical, 10)
                        .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 16))
                        .padding(.horizontal, 12).padding(.top, 12)
                        .accessibilityIdentifier("remote-desktop-status")
                        if session.state == .controlPaused {
                            Button("重新连接以恢复控制") { session.reconnectControl() }
                                .buttonStyle(.borderedProminent)
                                .accessibilityIdentifier("remote-desktop-reconnect-control")
                        } else if canManualReconnect, let onReconnect {
                            Button("重新连接", action: onReconnect)
                                .buttonStyle(.borderedProminent)
                                .accessibilityIdentifier("remote-desktop-reconnect")
                        }
                    }
                }
            }
            .allowsHitTesting({
                switch session.state {
                case .controlPaused: return true
                case .disconnected, .failed, .permissionDenied: return onReconnect != nil
                default: return false
                }
            }())
        }
    }

    private var keyboard: some View {
        VStack(spacing: 8) {
            if showsShortcuts { shortcuts }
            HStack(spacing: 4) {
                Button(action: onClose) {
                    Image(systemName: "chevron.left").frame(minWidth: 44, minHeight: 44)
                }
                .accessibilityLabel(returnLabel)
                .accessibilityIdentifier("remote-desktop-return")
                if onRotate != nil {
                    Button(action: rotate) {
                        Image(systemName: "rotate.right").frame(minWidth: 44, minHeight: 44)
                    }
                    .disabled(isChangingOrientation)
                    .accessibilityLabel(orientationActionTitle)
                    .accessibilityIdentifier("remote-desktop-orientation-toggle")
                }
                Button {
                    showsShortcuts.toggle()
                    if !showsShortcuts { modifiers = [] }
                } label: {
                    Image(systemName: "command").frame(minWidth: 44, minHeight: 44)
                }
                .tint(showsShortcuts ? .blue : .secondary)
                .accessibilityLabel(showsShortcuts ? "收起快捷键" : "展开快捷键")
                .accessibilityIdentifier("remote-desktop-shortcuts-toggle")
                maskTextEntry(AnyView(TextField("输入文字…", text: $text)
                    .focused($textEntryFocused)
                    .textFieldStyle(.roundedBorder)
                    .autocapitalization(.none)
                    .disableAutocorrection(true)
                    .onSubmit(commitText)
                    .accessibilityIdentifier("remote-desktop-text")))
                Button(action: commitText) {
                    Image(systemName: "arrow.up.circle.fill")
                        .font(.title2).frame(minWidth: 44, minHeight: 44)
                }
                .accessibilityLabel("发送")
                .disabled(text.isEmpty || session.state != .controllable)
                Button { showsKeyboard = false } label: {
                    Image(systemName: "keyboard.chevron.compact.down")
                        .frame(minWidth: 44, minHeight: 44)
                }
                .accessibilityLabel("收起远程键盘")
                .accessibilityIdentifier("remote-desktop-keyboard-close")
            }
        }.padding(.horizontal, 8).padding(.vertical, 4)
            .onAppear { textEntryFocused = true }
    }

    private var shortcuts: some View {
        VStack(spacing: 8) {
            HStack {
                modifier("⌘", value: .command)
                modifier("⌃", value: .control)
                modifier("⌥", value: .option)
                modifier("⇧", value: .shift)
                Spacer()
            }
            ScrollView(.horizontal, showsIndicators: false) {
                HStack {
                    ForEach([RemoteKey.escape, .tab, .left, .up, .down, .right, .enter, .backspace], id: \.rawValue) { key in
                        Button(key.label) { session.sendKeyChord(code: key.rawValue, modifiers: modifiers); modifiers = [] }
                            .buttonStyle(.bordered)
                    }
                    ForEach(["A", "C", "V", "X", "Z"], id: \.self) { key in
                        Button(key) {
                            guard let code = RemoteHardwareKeyMap.asciiShortcut(key) else { return }
                            session.sendKeyChord(code: code, modifiers: modifiers)
                            modifiers = []
                        }.buttonStyle(.bordered)
                    }
                }
            }
            .disabled(session.state != .controllable)
        }
        .accessibilityIdentifier("remote-desktop-shortcuts")
    }

    private func modifier(_ title: String, value: RemoteModifiers) -> some View {
        Button(title) {
            if modifiers.contains(value) { modifiers.remove(value) } else { modifiers.insert(value) }
        }.buttonStyle(.bordered).tint(modifiers.contains(value) ? .blue : .gray)
    }

    private func commitText() {
        guard !text.isEmpty, session.state == .controllable else { return }
        session.sendText(text)
        text = ""
    }

    private func rotate() {
        guard !isChangingOrientation, let onRotate else { return }
        session.releaseAllInputs(reason: "screen orientation changing")
        showsMenu = false
        preservesKeyboardState = showsKeyboard
        showsKeyboard = false
        textEntryFocused = false
        keyboardTop = nil
        onRotate()
    }
}

private struct RemoteKeyboardTop: PreferenceKey {
    static var defaultValue: CGFloat? { nil }
    static func reduce(value: inout CGFloat?, nextValue: () -> CGFloat?) { value = nextValue() ?? value }
}
