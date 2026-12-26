import SwiftUI

struct MobilePairedStatusPresentation: Equatable {
    enum Phase: Equatable {
        case loading, error, online, outdated, cached, offline, stale, sessionExpired, notLoaded
    }

    let phase: Phase
    let title: String
    let detail: String
    let symbolName: String
    let actionTitle: String?

    static func make(
        connectionState: PairedPatientsConnectionState,
        isWorking: Bool,
        errorMessage: String?,
        reconciliationLine: String,
        cacheIsStale: Bool = false,
        hasPairing: Bool = false,
        awaitsPatientData: Bool = false
    ) -> Self {
        if isWorking {
            return Self(phase: .loading, title: "Aggiornamento in corso", detail: "Mantieni aperto MediFlow.", symbolName: "arrow.triangle.2.circlepath", actionTitle: nil)
        }
        // Session and expiry boundaries must remain visible even if the refresh failed.
        if connectionState == .sessionExpired {
            return Self(phase: .sessionExpired, title: "Sessione scaduta", detail: "Accedi di nuovo per leggere o modificare dati.", symbolName: "person.crop.circle.badge.exclamationmark", actionTitle: "Accedi")
        }
        if cacheIsStale {
            return Self(phase: .stale, title: "Cache scaduta", detail: reconciliationLine, symbolName: "clock.badge.exclamationmark", actionTitle: "Ricollega")
        }
        if let errorMessage {
            return Self(phase: .error, title: "Aggiornamento non riuscito", detail: errorMessage, symbolName: "exclamationmark.triangle.fill", actionTitle: "Riprova")
        }
        switch connectionState {
        case .pairedOnline where awaitsPatientData:
            return Self(phase: .outdated, title: "Dati non ancora aggiornati", detail: "Vedi l’ultima lettura riuscita.", symbolName: "clock.badge.exclamationmark", actionTitle: "Aggiorna")
        case .pairedOnline:
            return Self(phase: .online, title: "Computer collegato", detail: reconciliationLine, symbolName: "checkmark.circle.fill", actionTitle: "Aggiorna")
        case .cached:
            return Self(phase: .cached, title: "Cache locale", detail: reconciliationLine, symbolName: "clock.arrow.circlepath", actionTitle: "Aggiorna")
        case .pairedOfflineDegraded:
            return Self(phase: .offline, title: "Offline, sola lettura", detail: reconciliationLine, symbolName: "wifi.slash", actionTitle: "Riprova")
        case .sessionExpired:
            return Self(phase: .sessionExpired, title: "Sessione scaduta", detail: "Accedi di nuovo per leggere o modificare dati.", symbolName: "person.crop.circle.badge.exclamationmark", actionTitle: "Accedi")
        case .notLoaded where hasPairing:
            return Self(phase: .notLoaded, title: "Accesso richiesto", detail: "Accedi per aprire le cartelle del computer MediFlow.", symbolName: "person.crop.circle", actionTitle: "Accedi")
        case .notLoaded:
            return Self(phase: .notLoaded, title: "Computer non configurato", detail: "Collega al computer MediFlow per aprire le cartelle autorizzate.", symbolName: "link.badge.plus", actionTitle: "Configura")
        }
    }
}

#if os(iOS)
struct MobilePairedStatusView: View {
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.verticalSizeClass) private var verticalSizeClass

    let presentation: MobilePairedStatusPresentation
    var showsCompactSetup = false
    var showsWorkspaceFeedback = false
    let onPrimaryAction: () -> Void

    var body: some View {
        HStack(alignment: showsCompactSetup ? .center : .top, spacing: 12) {
            if showsCompactSetup {
                let isLarge = dynamicTypeSize.isAccessibilitySize
                let layout = isLarge
                    ? AnyLayout(VStackLayout(alignment: .leading, spacing: 4))
                    : AnyLayout(HStackLayout(spacing: 12))
                layout {
                    if !isLarge { statusSymbol.accessibilityHidden(true) }
                    VStack(alignment: .leading, spacing: 3) {
                        Text(presentation.title)
                            .lumeRole(.recordData)
                            .fixedSize(horizontal: false, vertical: true)
                            .accessibilityIdentifier(showsWorkspaceFeedback ? "mobile-connection-state-title" : "workspace-status-message")
                        if showsCompactDetail {
                            Text(presentation.detail).lumeRole(.recordMeta).foregroundStyle(mutedColor)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                    .layoutPriority(1)
                    if !isLarge { Spacer(minLength: 4) }
                    if let title = presentation.actionTitle {
                        Button(action: onPrimaryAction) {
                            Text(title)
                                .lumeRole(.recordRow)
                                .fixedSize()
                                .foregroundStyle(PlatformColors.freshInk)
                                .frame(minWidth: 44, minHeight: 44)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                }
            } else if dynamicTypeSize.isAccessibilitySize {
                // The outer element retains the complete status and detail for
                // assistive technologies. Keeping only the state symbol and its
                // action on screen preserves the first patient row at AX sizes.
                statusSymbol
                    .accessibilityHidden(true) // Complete state is announced by the container.
                Spacer(minLength: 8)
                primaryActionButton(compact: true)
            } else {
                statusSymbol
                    .accessibilityHidden(true) // Complete state is announced by the container.
                VStack(alignment: .leading, spacing: 4) {
                    Text(presentation.title)
                        .lumeRole(.recordIsland)
                        .lineLimit(isShortViewport ? 1 : nil)
                    if !isShortViewport {
                        Text(presentation.detail)
                            .lumeRole(.recordData)
                            .foregroundStyle(mutedColor)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                Spacer(minLength: 8)
                primaryActionButton()
            }
        }
        .padding(showsCompactSetup ? 0 : (dynamicTypeSize.isAccessibilitySize || isShortViewport ? 8 : 14))
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(showsCompactSetup ? .clear : PlatformColors.chartCardSurface)
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Stato operativo")
        .accessibilityValue("\(presentation.title). \(presentation.detail)")
        .accessibilityIdentifier("mobile-paired-status")
    }

    private var showsCompactDetail: Bool {
        switch presentation.phase {
        case .error: true
        case .offline, .outdated, .stale, .sessionExpired: !dynamicTypeSize.isAccessibilitySize
        case .loading, .online, .cached, .notLoaded: false
        }
    }

    @ViewBuilder
    private var statusSymbol: some View {
        if presentation.phase == .loading {
            ProgressView()
                .frame(width: 28, height: 28)
        } else {
            Image(systemName: presentation.symbolName)
                .lumeRole(.recordZone)
                .foregroundStyle(tint)
                .frame(width: 28, height: 28)
        }
    }

    private var tint: Color {
        switch presentation.phase {
        case .online: return LumePalette.success
        case .error, .stale: return LumePalette.critical
        case .offline, .outdated, .sessionExpired: return LumePalette.warning
        case .loading, .cached, .notLoaded: return mutedColor
        }
    }

    @ViewBuilder
    private func primaryActionButton(compact: Bool = false) -> some View {
        if let actionTitle = presentation.actionTitle {
            Button(action: onPrimaryAction) {
                if compact {
                    Image(systemName: actionTitle == "Configura" || actionTitle == "Accedi"
                        ? "slider.horizontal.3"
                        : "arrow.clockwise")
                        .lumeRole(.recordZone)
                } else {
                    Text(actionTitle)
                        .fixedSize()
                        .foregroundStyle(colorScheme == .dark ? Color.black : Color.white)
                }
            }
            .buttonStyle(.borderedProminent)
            .tint(.primary)
            .controlSize(.large)
            .frame(minWidth: 48, minHeight: 48)
            .contentShape(.interaction, Rectangle())
            .hoverEffect(.highlight)
            .keyboardShortcut("r", modifiers: .command)
            .accessibilityLabel(actionTitle)
            .accessibilityHint("Aggiorna lo stato del collegamento con il computer.")
        }
    }

    private var isShortViewport: Bool {
        verticalSizeClass == .compact
    }

    private var mutedColor: Color {
        LumePalette.palette(for: colorScheme, isGuardia: false).inkMuted
    }
}

#if DEBUG
#Preview("iPhone, offline, light") {
    MobilePairedStatusView(
        presentation: .make(connectionState: .pairedOfflineDegraded, isWorking: false, errorMessage: nil, reconciliationLine: "Cache cifrata locale. Nessuna scrittura offline."),
        onPrimaryAction: {}
    )
    .padding()
    .preferredColorScheme(.light)
}

#Preview("iPad, cache scaduta, dark") {
    MobilePairedStatusView(
        presentation: .make(connectionState: .cached, isWorking: false, errorMessage: nil, reconciliationLine: "Snapshot locale.", cacheIsStale: true),
        onPrimaryAction: {}
    )
    .padding()
    .frame(width: 744)
    .preferredColorScheme(.dark)
}
#endif
#endif
