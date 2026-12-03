import SwiftUI

struct PatientClinicalOverview: View {
    @ObservedObject var model: PairedPatientsWorkspaceModel
    let detail: HomeBasePatientDetail
    var showsMonitoring = true
    var showsVisitChanges = false
    #if os(iOS)
    @Environment(\.colorScheme) private var scheme
    #endif

    private var therapies: [HomeBaseTherapySummary] {
        model.therapies.filter { $0.deletedAt == nil && $0.status == "active" }
    }
    private var measures: [HomeBaseObservationSummary] {
        model.observations.filter { $0.deletedAt == nil }.sorted { $0.observedAt > $1.observedAt }
    }
    private var checkups: [HomeBaseCheckupSummary] {
        model.checkups.filter { $0.deletedAt == nil && $0.status == "pending" }.sorted { $0.date < $1.date }
    }

    var body: some View {
        Group {
        #if os(iOS)
        VStack(alignment: .leading, spacing: 16) {
            zone("Stabile") { stableGroups }
            if showsVisitChanges {
                if model.selectedPatientEntriesRead {
                    MobilePatientChanges(patientID: detail.id, entries: model.entries, observations: model.observations,
                                         therapies: model.therapies, expandsFirstReading: false)
                } else {
                    zone("Cambiato") { Text("Diario non ancora letto.").foregroundStyle(PlatformColors.secondaryInk) }
                }
            }
            if showsMonitoring { zone("Contesto") { monitoringGroups } }
        }
        #else
        VStack(alignment: .leading, spacing: 20) {
            stableGroups
            if showsMonitoring { monitoringGroups }
        }
        #endif
        }
        .inkRegister()
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("patient-clinical-overview")
    }

    private var groupSpacing: CGFloat {
        #if os(iOS)
        12
        #else
        20
        #endif
    }

    private var stableGroups: some View {
        VStack(alignment: .leading, spacing: groupSpacing) {
            let diagnoses = PatientStructuredFields.diagnoses(detail.diagnoses)
            VStack(alignment: .leading, spacing: 0) {
                table("Problemi", count: model.isPatientFieldLocked(.diagnoses) || diagnoses.isUnreadable ? nil : diagnoses.count.map(String.init), identifier: "problems") {
                    if model.isPatientFieldLocked(.diagnoses) {
                        Label("Diagnosi protette. Sblocca la sessione per consultarle.", systemImage: "lock.fill")
                            .accessibilityIdentifier("patient-diagnoses-locked")
                    } else if diagnoses.isUnreadable {
                        Text("Diagnosi non leggibili.")
                    } else if let values = diagnoses.values, !values.isEmpty {
                        ForEach(Array(values.enumerated()), id: \.offset) { _, diagnosis in
                            Group {
                            #if os(iOS)
                            let palette = MobileChartV2Palette(scheme: scheme)
                            VStack(alignment: .leading, spacing: 4) {
                                HStack(alignment: .firstTextBaseline, spacing: 10) {
                                    Text(diagnosis.description.isEmpty ? diagnosis.code : diagnosis.description)
                                        .mobileChartRole(.item)
                                        .frame(maxWidth: .infinity, alignment: .leading)
                                    if !diagnosis.description.isEmpty && !diagnosis.code.isEmpty {
                                        Text(diagnosis.code).mobileChartRole(.code)
                                            .foregroundStyle(palette.secondary)
                                    }
                                }
                                if let date = diagnosis.date,
                                   let recorded = (try? Date.ISO8601FormatStyle(includingFractionalSeconds: true).parse(date))
                                       ?? (try? Date.ISO8601FormatStyle().parse(date)) {
                                    Text(ClinicalDatePresentation.day.string(from: recorded))
                                        .mobileChartRole(.metadata).foregroundStyle(palette.secondary)
                                }
                            }
                            #else
                            HStack(alignment: .firstTextBaseline, spacing: 12) {
                                Text(diagnosis.code).codice().foregroundStyle(.secondary)
                                Text(diagnosis.description).frame(maxWidth: .infinity, alignment: .leading)
                            }
                            #endif
                            }
                            .frame(minHeight: LumeGeometry.rowHeight)
                            .accessibilityElement(children: .combine)
                            .accessibilityLabel(diagnosis.displayText)
                            .overlay(alignment: .bottom) { Divider() }
                        }
                    } else {
                        Text("Nessuna diagnosi registrata.").foregroundStyle(.secondary)
                            .accessibilityIdentifier("patient-diagnoses-empty")
                    }
                }
            }
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("patient-detail-diagnoses")
            table("Terapie attive", count: count(therapies.count, loaded: model.therapies.count), identifier: "therapies") {
                if therapies.isEmpty { Text("Nessuna terapia attiva caricata.").foregroundStyle(.secondary) }
                ForEach(therapies) { therapy in
                    Group {
                    #if os(iOS)
                    VStack(alignment: .leading, spacing: 4) {
                        Text(therapy.drugName).mobileChartRole(.item)
                        Text(therapy.dosage).mobileChartRole(.prose)
                            .foregroundStyle(MobileChartV2Palette(scheme: scheme).secondary)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    #else
                    HStack(alignment: .firstTextBaseline, spacing: 12) {
                        Text(therapy.drugName).fontWeight(.semibold)
                        Spacer(minLength: 0)
                        Text(therapy.dosage).foregroundStyle(.secondary)
                    }
                    #endif
                    }
                    .frame(minHeight: LumeGeometry.rowHeight)
                    .overlay(alignment: .bottom) { Divider() }
                }
            }
        }
    }

    private var monitoringGroups: some View {
        VStack(alignment: .leading, spacing: groupSpacing) {
            table("Parametri recenti", count: count(measures.count, loaded: model.observations.count), identifier: "measures") {
                if measures.isEmpty { Text("Nessuna misura caricata.").foregroundStyle(.secondary) }
                ForEach(measures) { measure in
                    VStack(alignment: .leading, spacing: 4) {
                        HStack(alignment: .firstTextBaseline, spacing: 12) {
                            Text(measure.display)
                            Spacer(minLength: 0)
                            Text("\(measure.value) \(measure.unitCode)").fontWeight(.semibold).monospacedDigit()
                        }
                        Text(ClinicalDatePresentation.day.string(from: measure.observedAt)).font(.caption).foregroundStyle(.secondary)
                    }
                    .frame(minHeight: LumeGeometry.rowHeight)
                    .overlay(alignment: .bottom) { Divider() }
                }
            }
            table("Controlli aperti", count: count(checkups.count, loaded: model.checkups.count), identifier: "checkups") {
                if checkups.isEmpty { Text("Nessun controllo aperto caricato.").foregroundStyle(.secondary) }
                ForEach(checkups) { checkup in
                    HStack(alignment: .firstTextBaseline, spacing: 12) {
                        Text(checkup.title)
                        Spacer(minLength: 0)
                        Text(ClinicalDatePresentation.day.string(from: checkup.date)).font(.caption).foregroundStyle(.secondary)
                    }
                    .frame(minHeight: LumeGeometry.rowHeight)
                    .overlay(alignment: .bottom) { Divider() }
                }
            }
        }
    }

    #if os(iOS)
    private func zone<Content: View>(_ title: String, @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(title).mobileChartRole(.zone).accessibilityAddTraits(.isHeader)
            content()
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
    #endif

    private func count(_ value: Int, loaded: Int) -> String {
        ClinicalSignalCount.fromLoadedList(count: value, loadedCount: loaded,
            limit: PairedPatientsWorkspaceSupport.clinicalPreviewCap).displayText
    }

    private func table<Content: View>(_ title: String, count: String?, identifier: String,
                                      @ViewBuilder content: () -> Content) -> some View {
        Group {
        #if os(iOS)
        let symbol = switch identifier {
        case "problems": "heart"
        case "therapies": "pill"
        case "measures": "waveform.path.ecg"
        default: "checklist"
        }
        VStack(alignment: .leading, spacing: 10) {
            MobileChartV2IslandTitle(title: title, symbol: symbol, metadata: count)
                .accessibilityIdentifier("patient-overview-title-\(identifier)")
            content()
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .mobileChartIsland(raised: true)
        #else
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .firstTextBaseline) {
                Text(title).font(.caption.weight(.semibold))
                    .textCase(.uppercase).tracking(0.6)
                    .accessibilityIdentifier("patient-overview-title-\(identifier)")
                Spacer(minLength: 8)
                if let count { Text(count).font(.caption).foregroundStyle(.secondary).monospacedDigit() }
            }
            .accessibilityAddTraits(.isHeader)
            Divider()
            content()
        }
        #endif
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("patient-overview-\(identifier)")
    }
}
