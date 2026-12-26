#if os(iOS)
import MediFlowCore
import SwiftUI

struct MobileVisitPreparationView: View {
    @ObservedObject var workspace: PairedPatientsWorkspaceModel
    @ObservedObject var model: MobileVisitModel
    let message: String?
    let isWorking: Bool
    let preparing: HomeBasePatientSummary?
    let choose: (HomeBasePatientSummary) -> Void
    let open: (MobileVisitRetainedNote) -> Void

    @State private var search = ""

    var body: some View {
        ClinicalRegisterList {
            if let message { VisitNotice(message) }
            if workspace.connectionState == .pairedOnline {
                if patients.isEmpty { Text("Nessuna persona trovata.").foregroundStyle(PlatformColors.secondaryInk) }
                ForEach(patients) { patient in
                    let visit = prepared(patient)
                    Button { if let visit { open(visit) } else { choose(patient) } } label: { row(patient, visit) }
                        .disabled(isWorking)
                        .accessibilityIdentifier("mobile-visit-prepare")
                }
            } else {
                Text("Si prepara con il Mac.").accessibilityIdentifier("mobile-visit-needs-mac")
            }
        }
        .searchable(text: $search, placement: .navigationBarDrawer(displayMode: .always), prompt: "Cerca")
        .navigationTitle("Prepara una visita")
        .navigationBarTitleDisplayMode(.inline)
        .overlay {
            if isWorking {
                ProgressView(preparing.map { "Preparo la copia di \($0.identityLine)" } ?? "Preparo la copia")
                    .multilineTextAlignment(.center)
                    .padding(VisitMetrics.inner)
                    .onVisitField()
                    .padding(VisitMetrics.margin)
                    .accessibilityIdentifier("mobile-visit-preparing")
            }
        }
    }

    private var patients: [HomeBasePatientSummary] {
        let words = search.split(separator: " ")
        return workspace.patients.filter { patient in
            guard patient.deletedAt == nil else { return false }
            return words.allSatisfy { "\(patient.lastName) \(patient.firstName)".localizedStandardContains($0) }
        }
        .sorted { "\($0.lastName) \($0.firstName)".localizedStandardCompare("\($1.lastName) \($1.firstName)") == .orderedAscending }
    }

    private func prepared(_ patient: HomeBasePatientSummary) -> MobileVisitRetainedNote? {
        model.retainedNotes.first { $0.context.patientID == patient.id && $0.status == .empty && !$0.dossierExpired }
    }

    private func row(_ patient: HomeBasePatientSummary, _ visit: MobileVisitRetainedNote?) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(patient.identityLine)
                .lumeRole(.recordRow).foregroundStyle(PlatformColors.ink)
            if let birth = patient.birthLine {
                Text(birth).lumeRole(.recordData).foregroundStyle(PlatformColors.secondaryInk)
            }
            if let visit { VisitStateLabel(state: visit.state).lumeRole(.recordData) }
        }
        .frame(maxWidth: .infinity, minHeight: LumeGeometry.rowHeight, alignment: .leading)
        .contentShape(.rect)
    }
}

struct MobileVisitAccessView: View {
    @ObservedObject var workspace: PairedPatientsWorkspaceModel
    let message: String?
    let isWorking: Bool
    let signIn: () -> Void
    let cancel: () -> Void

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: VisitMetrics.inner) {
                Text("Accedi al Mac").lumeRole(.recordPerson).accessibilityAddTraits(.isHeader)
                if let message { Text(message).fixedSize(horizontal: false, vertical: true).accessibilityIdentifier("mobile-visit-message") }
                if let error = workspace.errorMessage {
                    Text(error).foregroundStyle(PlatformColors.signal(.critical))
                        .fixedSize(horizontal: false, vertical: true)
                        .accessibilityIdentifier("mobile-visit-error")
                }
                TextField("Utente", text: $workspace.username).textContentType(.username).modifier(AccessField())
                    .textInputAutocapitalization(.never).autocorrectionDisabled()
                    .accessibilityIdentifier("mobile-visit-username")
                SecureField("Passphrase o PIN precedente", text: $workspace.password).textContentType(.password).modifier(AccessField())
                    .submitLabel(.go).onSubmit(signIn)
                    .accessibilityIdentifier("mobile-visit-password")
                if isWorking {
                    ProgressView("Chiedo al Mac").frame(maxWidth: .infinity, minHeight: 50)
                } else {
                    VisitMainAction("Accedi e continua", symbol: "arrow.right", action: signIn)
                        .accessibilityIdentifier("mobile-visit-authenticate")
                }
                Button(role: .cancel, action: cancel) {
                    Text("Annulla").frame(maxWidth: .infinity, minHeight: LumeGeometry.rowHeight).contentShape(.rect)
                }
                    .accessibilityIdentifier("mobile-visit-cancel-access")
            }
            .foregroundStyle(PlatformColors.ink)
            .padding(VisitMetrics.inner)
            .onVisitField()
            .frame(maxWidth: 480)
            .padding(VisitMetrics.margin)
            .frame(maxWidth: .infinity)
        }
        .navigationTitle("Accesso")
        .toolbar(removing: .title)
        .navigationBarTitleDisplayMode(.inline)
    }
}

private struct AccessField: ViewModifier {
    func body(content: Content) -> some View {
        content
            .textFieldStyle(.plain)
            .padding(.horizontal, 12)
            .frame(minHeight: LumeGeometry.rowHeight)
            .background(PlatformColors.writing, in: RoundedRectangle(cornerRadius: LumeGeometry.planeRadius, style: .continuous))
            .overlay { RoundedRectangle(cornerRadius: LumeGeometry.planeRadius, style: .continuous).strokeBorder(PlatformColors.draftRule) }
    }
}
#endif
