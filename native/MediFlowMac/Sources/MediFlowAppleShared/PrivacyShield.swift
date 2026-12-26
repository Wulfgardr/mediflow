// A21 parity: privacy shield. Clinical content is sensitive, so redact the whole
// surface when the app is not active (the iOS app-switcher snapshot). Pure
// scene-phase logic is unit-testable; the overlay is applied at the root.
import Combine
import SwiftUI
#if os(iOS)
import UIKit
#endif

enum PrivacyShield {
    enum Platform {
        case iOS
        case macOS

        static var current: Platform {
            #if os(iOS)
            return .iOS
            #else
            return .macOS
            #endif
        }
    }

    enum ForegroundGate: Equatable {
        case open
        case awaitingMac
        case preservingDiary(UUID)
        case confirmProfile
        case confirmDiaryLoss
        case unlockFailed
        case openingVisits
        case failed

        var allowsOfflineVisits: Bool { self == .awaitingMac || self == .failed || self == .unlockFailed }
    }

    static func failureMessage(gate: ForegroundGate, hasDiaryDraft: Bool) -> String {
        guard gate == .unlockFailed else { return "Il Mac non ha confermato la sessione." }
        return hasDiaryDraft ? "Archivio delle visite non aperto. La bozza è ancora nel diario."
            : "Archivio delle visite non aperto."
    }

    static func shouldRedact(
        scenePhase: ScenePhase,
        forced: Bool,
        userEnabled: Bool,
        gate: ForegroundGate = .open,
        platform: Platform = .current
    ) -> Bool {
        forced || userEnabled || hidesClinicalInterface(scenePhase: scenePhase, gate: gate, platform: platform)
    }

    static func hidesClinicalInterface(scenePhase: ScenePhase, gate: ForegroundGate, platform: Platform = .current) -> Bool {
        platform == .iOS && (scenePhase != .active || gate != .open)
    }

    static func coversPresentations(gate: ForegroundGate, scenePhase: ScenePhase = .active, platform: Platform = .current) -> Bool {
        hidesClinicalInterface(scenePhase: scenePhase, gate: gate, platform: platform)
    }

    static func gate(_ gate: ForegroundGate, entering phase: ScenePhase, platform: Platform = .current) -> ForegroundGate {
        platform == .iOS && phase == .background ? .awaitingMac : gate
    }

    static func shouldVerify(scenePhase: ScenePhase, gate: ForegroundGate) -> Bool {
        scenePhase == .active && gate == .awaitingMac
    }

    static func gate(afterVerification safeToShow: Bool) -> ForegroundGate {
        safeToShow ? .open : .failed
    }

    static func observesPatientData(scenePhase: ScenePhase, gate: ForegroundGate, platform: Platform = .current) -> Bool {
        platform == .iOS && scenePhase == .active && gate == .open
    }
}

private struct PrivacyShieldModifier: ViewModifier {
    private struct VerificationRequest: Equatable {
        let scenePhase: ScenePhase
        let gate: PrivacyShield.ForegroundGate
        let attempt: Int
    }

    @Environment(\.scenePhase) private var scenePhase
    let sessionEnded: AnyPublisher<Void, Never>
    let hasDiaryDraft: Bool
    @ObservedObject var appearance: AppleAppearanceStore
    @Binding var gate: PrivacyShield.ForegroundGate
    let verify: @MainActor () async -> Bool
    let lock: @MainActor () async -> Void
    let visits: (@MainActor () -> Void)?
    @State private var attempt = 0
    @State private var locksBeforeVerifying = false

    func body(content: Content) -> some View {
        let hidesInterface = PrivacyShield.hidesClinicalInterface(scenePhase: scenePhase, gate: gate)
        content
            .accessibilityHidden(hidesInterface)
            .allowsHitTesting(!hidesInterface)
            .overlay {
                if PrivacyShield.shouldRedact(
                    scenePhase: scenePhase,
                    forced: Self.forcedForUITest,
                    userEnabled: appearance.privacyShieldEnabled,
                    gate: gate
                ) {
                    privacyOverlay
                }
            }
            #if os(iOS)
            .background(PrivacyCoverAnchor(sessionEnded: sessionEnded, cover: PrivacyShield.coversPresentations(gate: gate, scenePhase: scenePhase)
                ? PrivacyGateCover(gate: gate, hasDiaryDraft: hasDiaryDraft, active: scenePhase == .active, retry: retry,
                                   lock: lockAndVerify, stay: { gate = .failed }, visits: visits)
                : nil))
            #endif
            .onChange(of: scenePhase) { phase in
                let next = PrivacyShield.gate(gate, entering: phase)
                if next != gate { gate = next }
            }
            .task(id: VerificationRequest(scenePhase: scenePhase, gate: gate, attempt: attempt)) {
                guard PrivacyShield.shouldVerify(scenePhase: scenePhase, gate: gate) else { return }
                if locksBeforeVerifying {
                    locksBeforeVerifying = false
                    await lock()
                }
                guard !Task.isCancelled, gate == .awaitingMac else { return }
                let safeToShow = await verify()
                guard !Task.isCancelled, gate == .awaitingMac else { return }
                gate = PrivacyShield.gate(afterVerification: safeToShow)
            }
    }

    private func retry() {
        guard gate.allowsOfflineVisits else { return }
        attempt += 1
        gate = .awaitingMac
    }

    private func lockAndVerify() {
        guard gate.allowsOfflineVisits else { return }
        locksBeforeVerifying = true
        retry()
    }

    private var privacyOverlay: some View {
        ZStack {
            Rectangle()
                .fill(.regularMaterial)
                .ignoresSafeArea()
            VStack(spacing: 10) {
                Image(systemName: "lock.shield")
                    .lumeRole(.recordPerson, mac: .largeTitle)
                    .foregroundStyle(.recordSecondary)
                Text("Contenuto clinico protetto")
                    .lumeRole(.recordIsland, mac: .headline)
                    .foregroundStyle(.recordSecondary)
            }
        }
        .accessibilityIdentifier("privacy-shield")
    }

    private static var forcedForUITest: Bool {
        #if DEBUG
        return ProcessInfo.processInfo.environment["MEDIFLOW_APPLE_UITEST_FORCE_PRIVACY"] == "1"
        #else
        return false
        #endif
    }
}

#if os(iOS)
private struct PrivacyGateCover: View {
    let gate: PrivacyShield.ForegroundGate
    let hasDiaryDraft: Bool
    let active: Bool
    let retry: () -> Void
    let lock: () -> Void
    let stay: () -> Void
    let visits: (@MainActor () -> Void)?

    var body: some View {
        ViewThatFits(in: .vertical) {
            message
            ScrollView { message }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(PlatformColors.groupedBackground.ignoresSafeArea())
        .tint(PlatformColors.freshInk)
        .foregroundStyle(PlatformColors.ink)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("privacy-shield-gate")
    }

    private var message: some View {
        VStack(alignment: .leading, spacing: 12) {
            if active {
                controls
            } else {
                Label("Contenuto clinico protetto", systemImage: "lock.shield")
                    .lumeRole(.recordIsland)
            }
        }
        .frame(maxWidth: 340, alignment: active ? .leading : .center)
        .padding(20)
    }

    @ViewBuilder private var controls: some View {
        switch gate {
        case .confirmProfile, .confirmDiaryLoss:
            phrase(gate == .confirmProfile
                   ? "Le modifiche alla scheda non sono salvate. Se vai alle visite si perdono."
                   : "La bozza del diario non è conservata. Se vai alle visite si perde.")
            Button(action: stay) { Text("Resta qui").frame(maxWidth: .infinity) }
                .buttonStyle(LumePrimaryButtonStyle())
            if let visits {
                secondary("Vai alle visite", role: .destructive, action: visits)
            }
        case .preservingDiary, .openingVisits:
            waiting("Apertura delle visite")
        case .awaitingMac, .failed, .unlockFailed:
            if gate == .awaitingMac {
                waiting("Verifica con il Mac")
            } else {
                phrase(PrivacyShield.failureMessage(gate: gate, hasDiaryDraft: hasDiaryDraft))
            }
            if let visits {
                Button(action: visits) {
                    Label("Vai alle visite senza rete", systemImage: "arrow.right")
                        .frame(maxWidth: .infinity)
                }
                .buttonStyle(LumePrimaryButtonStyle())
                .accessibilityIdentifier("privacy-shield-visits")
            }
            if gate != .awaitingMac {
                secondary("Riprova", action: retry)
                    .accessibilityIdentifier("privacy-shield-retry")
            }
            Button(action: lock) {
                Text("Blocca la sessione").frame(maxWidth: .infinity, minHeight: 44).contentShape(.rect)
            }
            .buttonStyle(.plain)
            .foregroundStyle(PlatformColors.freshInk)
                .accessibilityIdentifier("privacy-shield-lock")
        case .open: EmptyView()
        }
    }

    private func phrase(_ text: String) -> some View {
        Text(text)
            .lumeRole(.recordPerson)
            .fixedSize(horizontal: false, vertical: true)
            .padding(.bottom, 8)
    }

    private func waiting(_ text: String) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 12) {
            phrase(text)
            ProgressView()
        }
    }

    private func secondary(_ title: String, role: ButtonRole? = nil, action: @escaping () -> Void) -> some View {
        Button(role: role, action: action) {
            Text(title).frame(maxWidth: .infinity)
        }
        .buttonStyle(LumeSecondaryButtonStyle())
    }
}

private struct PrivacyCoverAnchor: UIViewRepresentable {
    let sessionEnded: AnyPublisher<Void, Never>
    let cover: PrivacyGateCover?

    func makeUIView(context: Context) -> PrivacyCoverHostView {
        let view = PrivacyCoverHostView()
        view.sessionObservation = sessionEnded.sink { [weak view] in
            guard let root = view?.window?.rootViewController, root.presentedViewController != nil else { return }
            root.dismiss(animated: false)
        }
        return view
    }

    func updateUIView(_ view: PrivacyCoverHostView, context: Context) { view.cover = cover }

    static func dismantleUIView(_ view: PrivacyCoverHostView, coordinator: ()) { view.cover = nil }
}

private final class PrivacyCoverHostView: UIView {
    var sessionObservation: AnyCancellable?
    var cover: PrivacyGateCover? { didSet { synchronizeCover() } }
    private var coverWindow: UIWindow?
    private weak var previousKeyWindow: UIWindow?
    private weak var coveredWindow: UIWindow?
    private var wasAccessibilityHidden = false

    override func didMoveToWindow() {
        super.didMoveToWindow()
        NotificationCenter.default.removeObserver(self, name: UIScene.didEnterBackgroundNotification, object: nil)
        if let scene = window?.windowScene {
            NotificationCenter.default.addObserver(self, selector: #selector(leaveKeyboard),
                name: UIScene.didEnterBackgroundNotification, object: scene)
        }
        synchronizeCover()
    }

    @objc private func leaveKeyboard() {
        UIView.performWithoutAnimation { window?.endEditing(true) }
    }

    private func synchronizeCover() {
        guard let cover, let window, let scene = window.windowScene else { return hideCover() }
        if let host = coverWindow?.rootViewController as? UIHostingController<PrivacyGateCover> {
            host.rootView = cover
            if cover.active, let coverWindow, !coverWindow.isKeyWindow {
                showControls(in: coverWindow)
            }
            return
        }
        let host = UIHostingController(rootView: cover)
        host.safeAreaRegions = .container
        host.view.accessibilityViewIsModal = true
        let coverWindow = UIWindow(windowScene: scene)
        coverWindow.windowLevel = .alert + 1
        coverWindow.overrideUserInterfaceStyle = window.overrideUserInterfaceStyle
        coverWindow.rootViewController = host
        coveredWindow = window
        wasAccessibilityHidden = window.accessibilityElementsHidden
        window.accessibilityElementsHidden = true
        self.coverWindow = coverWindow
        coverWindow.isHidden = false
        if cover.active { showControls(in: coverWindow) }
    }

    private func showControls(in window: UIWindow) {
        previousKeyWindow = window.windowScene?.keyWindow
        UIView.performWithoutAnimation { window.makeKey() }
        UIAccessibility.post(notification: .screenChanged, argument: window.rootViewController?.view)
    }

    private func hideCover() {
        guard let coverWindow else { return }
        coverWindow.isHidden = true
        self.coverWindow = nil
        coveredWindow?.accessibilityElementsHidden = wasAccessibilityHidden
        coveredWindow = nil
        if let previousKeyWindow {
            previousKeyWindow.makeKey()
            self.previousKeyWindow = nil
            UIAccessibility.post(notification: .screenChanged, argument: nil)
        }
    }
}
#endif

extension View {
    func privacyShield(
        sessionEnded: AnyPublisher<Void, Never>,
        hasDiaryDraft: Bool,
        appearance: AppleAppearanceStore,
        gate: Binding<PrivacyShield.ForegroundGate>,
        verify: @escaping @MainActor () async -> Bool,
        lock: @escaping @MainActor () async -> Void,
        visits: (@MainActor () -> Void)?
    ) -> some View {
        modifier(PrivacyShieldModifier(sessionEnded: sessionEnded, hasDiaryDraft: hasDiaryDraft, appearance: appearance, gate: gate, verify: verify, lock: lock, visits: visits))
    }
}
