import MediFlowCore
import SwiftUI

struct HomeBasePairingConfirmationView: View {
    @ObservedObject var router: ClinicalNavigationRouter
    @ObservedObject var model: PairedPatientsWorkspaceModel
    let offer: HomeBasePairingLink
    let navigate: @MainActor (ClinicalNavigationArea) -> Void

    var body: some View {
        let previousClientID = model.pairingReplacementID
        ScrollView {
            VStack(alignment: .leading, spacing: 20) {
                Label(previousClientID == nil ? "Collega a MediFlow" : "Sostituisci collegamento",
                      systemImage: "link")
                    .lumeRole(.recordZone, mac: .title2.weight(.semibold))
                    .accessibilityAddTraits(.isHeader)
                VStack(alignment: .leading, spacing: 5) {
                    Text(offer.computer).lumeRole(.recordIsland, mac: .headline)
                    Text(offer.origin.absoluteString).lumeRole(.recordData, mac: .subheadline)
                        .foregroundStyle(PlatformColors.secondaryInk)
                        .textSelection(.enabled)
                }
                VStack(alignment: .leading, spacing: 10) {
                    Label("Impronta SHA-256", systemImage: "checkmark.shield")
                        .lumeRole(.recordIsland, mac: .headline)
                    Text(displayedFingerprint)
                        #if os(macOS)
                        .font(.system(.body, design: .monospaced))
                        #else
                        .codice()
                        #endif
                        .lineSpacing(4)
                        .fixedSize(horizontal: false, vertical: true)
                        .textSelection(.enabled)
                        .accessibilityLabel(offer.fingerprint)
                        .accessibilityIdentifier("homebase-offer-fingerprint")
                    Text("Confronta l’impronta con quella in Impostazioni sul computer.")
                        .lumeRole(.recordMeta, mac: .footnote)
                        .foregroundStyle(PlatformColors.secondaryInk)
                }
                .padding(16)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(PlatformColors.groupedBackground, in: RoundedRectangle(cornerRadius: LumeGeometry.planeRadius))
                if let message = router.pairingMessage { Text(message).foregroundStyle(.recordSecondary) }
                if router.pairingInProgress { ProgressView("Collegamento in corso") }
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: 12) { actions(previousClientID) }
                    VStack(alignment: .leading, spacing: 12) { actions(previousClientID) }
                }
                .controlSize(.large)
                .frame(maxWidth: .infinity, alignment: .trailing)
            }
            .padding(24)
            .frame(maxWidth: 560)
            .frame(maxWidth: .infinity)
        }
        .interactiveDismissDisabled(router.pairingInProgress)
        #if os(macOS)
        .frame(width: 460, height: 390)
        #else
        .presentationDetents([.fraction(0.78), .large])
        .presentationBackground(PlatformColors.chartCardSurface)
        .presentationDragIndicator(.visible)
        #endif
    }

    private var displayedFingerprint: String {
        let bytes = Array(offer.fingerprint.utf8)
        let groups = stride(from: 0, to: bytes.count, by: 4)
            .map { String(decoding: bytes[$0..<min($0 + 4, bytes.count)], as: UTF8.self) }
        return stride(from: 0, to: groups.count, by: 4)
            .map { groups[$0..<min($0 + 4, groups.count)].joined(separator: " ") }.joined(separator: "\n")
    }

    @ViewBuilder
    private func actions(_ previousClientID: String?) -> some View {
        Button(router.pairingMessage == nil ? "Annulla" : "Chiudi", role: .cancel) { router.dismissPairing() }
            #if os(iOS)
            .buttonStyle(LumeSecondaryButtonStyle())
            #else
            .buttonStyle(.bordered)
            #endif
            .disabled(router.pairingInProgress)
        Button(previousClientID == nil ? "Collega" : "Sostituisci") {
            Task { await router.confirmPairing(offer, model: model, replacing: previousClientID, navigate: navigate) }
        }
        .buttonStyle(LumePrimaryButtonStyle())
        .disabled(router.pairingInProgress || router.pairingMessage != nil || !model.canConfirmPairing)
        .accessibilityIdentifier("homebase-confirm-link")
    }
}

struct HomeBasePairingLoginView: View {
    @ObservedObject var model: PairedPatientsWorkspaceModel
    let dismiss: () -> Void
    @FocusState private var focusesPassword: Bool

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                Text("Dispositivo collegato").lumeRole(.recordIsland, mac: .headline)
                SecureField("Passphrase o PIN precedente", text: $model.password)
                    .focused($focusesPassword)
                    .accessibilityIdentifier("homebase-pairing-password")
                    .onSubmit { signIn() }
                DisclosureGroup("Usa un nome utente") {
                    TextField("Nome utente", text: $model.username)
                        .autocorrectionDisabled()
                        #if os(iOS)
                        .textInputAutocapitalization(.never)
                        #endif
                }
                if let error = model.errorMessage { Text(error).foregroundStyle(.recordSecondary) }
                HStack {
                    Button("Chiudi", role: .cancel) { model.password = ""; dismiss() }
                        .disabled(model.isWorking)
                    Button("Accedi", action: signIn)
                        #if os(iOS)
                        .buttonStyle(LumePrimaryButtonStyle())
                        #else
                        .buttonStyle(.borderedProminent)
                        #endif
                        .disabled(model.password.isEmpty || model.isWorking)
                }
            }
            .padding(24)
        }
        .textFieldStyle(.roundedBorder)
        .interactiveDismissDisabled()
        .onAppear { focusesPassword = true }
        #if os(macOS)
        .frame(width: 440, height: 305)
        #endif
    }

    private func signIn() {
        guard !model.password.isEmpty, !model.isWorking else { return }
        Task {
            await model.login()
            if model.clinicalWorkspaceConnection != nil { dismiss() }
        }
    }
}
