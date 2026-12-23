// A21 parity: privacy shield. Clinical content is sensitive, so redact the whole
// surface when the app is not active (the iOS app-switcher snapshot). Pure
// scene-phase logic is unit-testable; the overlay is applied at the root.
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
        case openingVisits
        case failed

        var allowsOfflineVisits: Bool { self == .awaitingMac || self == .failed }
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

    static func coversPresentations(gate: ForegroundGate, platform: Platform = .current) -> Bool {
        platform == .iOS && gate != .open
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
            .background(PrivacyCoverAnchor(cover: PrivacyShield.coversPresentations(gate: gate)
                ? PrivacyGateCover(gate: gate, retry: retry, lock: lockAndVerify, visits: visits)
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
                    .font(.largeTitle)
                    .foregroundStyle(.secondary)
                Text("Contenuto clinico protetto")
                    .font(.headline)
                    .foregroundStyle(.secondary)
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
    let retry: () -> Void
    let lock: () -> Void
    var visits: (@MainActor () -> Void)?

    var body: some View {
        VStack(spacing: 16) {
            Image(systemName: "lock.shield")
                .font(.largeTitle)
                .foregroundStyle(.secondary)
                .accessibilityHidden(true)
            Text("Contenuto clinico protetto")
                .font(.headline)
            if gate == .failed {
                Text("Il Mac non ha confermato la sessione.")
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
                Button("Riprova", action: retry)
                    .buttonStyle(LumePrimaryButtonStyle())
                    .accessibilityIdentifier("privacy-shield-retry")
            } else {
                ProgressView("Verifica con il Mac")
            }
            if let visits {
                Button("Vai alle visite senza rete", action: visits)
                    .buttonStyle(LumePrimaryButtonStyle())
                    .accessibilityIdentifier("privacy-shield-visits")
            }
            Button("Blocca la sessione", action: lock)
                .buttonStyle(.bordered)
                .accessibilityIdentifier("privacy-shield-lock")
        }
        .padding(24)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(PlatformColors.groupedBackground.ignoresSafeArea())
        .tint(PlatformColors.freshInk)
        .foregroundStyle(PlatformColors.ink)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("privacy-shield-gate")
    }
}

private struct PrivacyCoverAnchor: UIViewRepresentable {
    let cover: PrivacyGateCover?

    func makeUIView(context: Context) -> PrivacyCoverHostView { PrivacyCoverHostView() }

    func updateUIView(_ view: PrivacyCoverHostView, context: Context) { view.cover = cover }

    static func dismantleUIView(_ view: PrivacyCoverHostView, coordinator: ()) { view.cover = nil }
}

private final class PrivacyCoverHostView: UIView {
    var cover: PrivacyGateCover? { didSet { synchronizeCover() } }
    private var coverWindow: UIWindow?
    private weak var previousKeyWindow: UIWindow?
    private weak var coveredWindow: UIWindow?
    private var wasAccessibilityHidden = false

    override func didMoveToWindow() {
        super.didMoveToWindow()
        synchronizeCover()
    }

    private func synchronizeCover() {
        guard var cover, let window, let scene = window.windowScene else { return hideCover() }
        if let visits = cover.visits {
            cover.visits = { [weak window] in
                window?.rootViewController?.dismiss(animated: false)
                visits()
            }
        }
        if let host = coverWindow?.rootViewController as? UIHostingController<PrivacyGateCover> {
            host.rootView = cover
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
        previousKeyWindow = scene.keyWindow
        coverWindow.makeKeyAndVisible()
        self.coverWindow = coverWindow
        UIAccessibility.post(notification: .screenChanged, argument: host.view)
    }

    private func hideCover() {
        guard let coverWindow else { return }
        coverWindow.isHidden = true
        self.coverWindow = nil
        coveredWindow?.accessibilityElementsHidden = wasAccessibilityHidden
        coveredWindow = nil
        previousKeyWindow?.makeKey()
        UIAccessibility.post(notification: .screenChanged, argument: nil)
    }
}
#endif

extension View {
    func privacyShield(
        appearance: AppleAppearanceStore,
        gate: Binding<PrivacyShield.ForegroundGate>,
        verify: @escaping @MainActor () async -> Bool,
        lock: @escaping @MainActor () async -> Void,
        visits: (@MainActor () -> Void)?
    ) -> some View {
        modifier(PrivacyShieldModifier(appearance: appearance, gate: gate, verify: verify, lock: lock, visits: visits))
    }
}
