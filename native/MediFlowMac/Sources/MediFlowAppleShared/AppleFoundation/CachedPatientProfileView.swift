import SwiftUI
import MediFlowCore

struct CachedPatientProfileView: View {
    let profile: HomeBasePatientDetail
    let metadata: HomeBasePatientCacheMetadata?
    let lockedFields: Set<String>

    var allergyText: String {
        guard !lockedFields.contains("Allergie"), let raw = profile.allergies else { return "Dato non leggibile in questa copia" }
        switch PatientAllergiesCodec.decodeResult(raw) {
        case .absent: return "Nessuna allergia registrata"
        case .unreadable: return "Dato non leggibile in questa copia"
        case .present(let values): return PatientAllergiesCodec.summary(values)
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            Label("Profilo offline · sola lettura", systemImage: "wifi.slash")
                .lumeRole(.recordIsland, mac: .headline)
            Text("\(profile.lastName) \(profile.firstName)")
                #if os(macOS)
                .font(.title2.bold())
                #else
                .lumeRole(.recordPerson)
                #endif
                .accessibilityHeading(.h1)
            field("Allergie", allergyText)
            if let metadata {
                Text(metadata.reviewLine).lumeRole(.recordData, mac: .subheadline).foregroundStyle(.recordSecondary)
            }
            Text("Versione \(profile.version) acquisita dal computer. Le altre sezioni della cartella richiedono il collegamento.")
                .lumeRole(.recordData, mac: .subheadline)
            Divider()
            ForEach(PairedPatientsWorkspaceSupport.identityRows(taxCode: profile.taxCode, identifierType: profile.identifierType, birthDate: profile.birthDate, birthDatePrecision: profile.birthDatePrecision, birthYear: profile.birthYear), id: \.label) { row in
                field(row.label, row.value)
            }
            field("Indirizzo", profile.address)
            field("Telefono", profile.phone)
            field("Caregiver", profile.caregiver)
            field("Diagnosi", DiagnosesCodec.decode(profile.diagnoses).map(\.displayText).joined(separator: "\n"))
            field("Esenzioni", ExemptionCodesCodec.decode(profile.exemptions).joined(separator: ", "))
            field("Note", profile.notes)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("patient-cached-profile")
    }

    @ViewBuilder
    private func field(_ title: String, _ value: String?) -> some View {
        // Missing optional fields do not turn the historical profile into empty boxes.
        if lockedFields.contains(title) || value?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false {
            VStack(alignment: .leading, spacing: 4) {
                Text(title).lumeRole(.recordRow, mac: .subheadline.weight(.semibold))
                if lockedFields.contains(title) && title != "Allergie" {
                    Label("Dato cifrato non leggibile", systemImage: "lock.fill")
                } else if let value {
                    Text(value)
                }
            }
            .fixedSize(horizontal: false, vertical: true)
        }
    }
}
