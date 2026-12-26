import SwiftUI

struct PatientClinicalOverview: View {
    @ObservedObject var model: PairedPatientsWorkspaceModel
    let detail: HomeBasePatientDetail
    var showsMonitoring = true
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
        VStack(alignment: .leading, spacing: 20) {
            Text("Stabile").lumeRole(.recordZone).accessibilityAddTraits(.isHeader)
                .accessibilityIdentifier("patient-overview-heading")
            problems
            activeTherapies
            HStack(spacing: 8) {
                Text("Cambiato").lumeRole(.recordZone).accessibilityAddTraits(.isHeader)
                if model.selectedPatientEntriesRead,
                   MobilePatientChanges.hasChanges(patientID: detail.id, entries: model.entries,
                                                   observations: model.observations, therapies: model.therapies) {
                    Circle().fill(MobileChartV2Palette(scheme: scheme).accent).frame(width: 8, height: 8)
                        .accessibilityHidden(true)
                }
            }
            if model.selectedPatientEntriesRead {
                MobilePatientChanges(patientID: detail.id, entries: model.entries, observations: model.observations,
                                     therapies: model.therapies)
            } else {
                table("Dall’ultima visita", count: nil, identifier: "changes") {
                    Text("Diario non ancora letto.").lumeRole(.recordData).foregroundStyle(PlatformColors.secondaryInk)
                        .frame(minHeight: LumeGeometry.rowHeight)
                }
            }
            if showsMonitoring {
                Text("Contesto").lumeRole(.recordZone).accessibilityAddTraits(.isHeader)
                openCheckups
                recentMeasures
            }
        }
        #else
        VStack(alignment: .leading, spacing: 20) {
            VStack(alignment: .leading, spacing: 20) {
                problems
                activeTherapies
            }
            if showsMonitoring {
                VStack(alignment: .leading, spacing: 20) {
                    recentMeasures
                    openCheckups
                }
            }
        }
        #endif
        }
        .inkRegister()
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("patient-clinical-overview")
    }

    private struct Problem: Identifiable {
        let id: Int
        let diagnosis: ClinicalDiagnosis
    }

    private var problems: some View {
        let diagnoses = PatientStructuredFields.diagnoses(detail.diagnoses)
        return VStack(alignment: .leading, spacing: 0) {
            table("Problemi", count: model.isPatientFieldLocked(.diagnoses) || diagnoses.isUnreadable ? nil : diagnoses.count.map(String.init), identifier: "problems") {
                if model.isPatientFieldLocked(.diagnoses) {
                    Label("Diagnosi protette. Sblocca la sessione per consultarle.", systemImage: "lock.fill")
                        .frame(minHeight: LumeGeometry.rowHeight)
                        .accessibilityIdentifier("patient-diagnoses-locked")
                } else if diagnoses.isUnreadable {
                    Text("Diagnosi non leggibili.").frame(minHeight: LumeGeometry.rowHeight)
                } else if let values = diagnoses.values, !values.isEmpty {
                    rows(values.enumerated().map { Problem(id: $0.offset, diagnosis: $0.element) }) { problem in
                        problemRow(problem.diagnosis)
                            .accessibilityElement(children: .combine)
                            .accessibilityLabel(problem.diagnosis.displayText)
                    }
                } else {
                    Text("Nessuna diagnosi registrata.").foregroundStyle(.recordSecondary)
                        .frame(minHeight: LumeGeometry.rowHeight)
                        .accessibilityIdentifier("patient-diagnoses-empty")
                }
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("patient-detail-diagnoses")
    }

    @ViewBuilder
    private func problemRow(_ diagnosis: ClinicalDiagnosis) -> some View {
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
            if let provenance = diagnosis.provenance {
                Text(provenance).mobileChartRole(.metadata).foregroundStyle(palette.secondary)
            }
            if let date = diagnosis.date,
               let recorded = (try? Date.ISO8601FormatStyle(includingFractionalSeconds: true).parse(date))
                   ?? (try? Date.ISO8601FormatStyle().parse(date)) {
                Text("Registrata il \(ClinicalDatePresentation.recordDay.string(from: recorded))")
                    .lumeRole(.recordMeta).foregroundStyle(palette.secondary)
            }
        }
        #else
        HStack(alignment: .firstTextBaseline, spacing: 12) {
            Text(diagnosis.code).codice().foregroundStyle(.secondary)
            Text([diagnosis.description, diagnosis.provenance].compactMap { $0 }.joined(separator: " · ")).frame(maxWidth: .infinity, alignment: .leading)
        }
        #endif
    }

    private var activeTherapies: some View {
        table("Terapie attive", count: count(therapies.count, loaded: model.therapies.count), identifier: "therapies") {
            if therapies.isEmpty {
                Text("Nessuna terapia attiva caricata.").foregroundStyle(.recordSecondary)
                    .frame(minHeight: LumeGeometry.rowHeight)
            }
            rows(therapies) { therapy in
                #if os(iOS)
                VStack(alignment: .leading, spacing: 4) {
                    Text(therapy.drugName).mobileChartRole(.item)
                    Text(therapy.dosage).mobileChartRole(.value)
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
        }
    }

    private var recentMeasures: some View {
        table("Parametri recenti", count: count(measures.count, loaded: model.observations.count), identifier: "measures") {
            if measures.isEmpty {
                Text("Nessuna misura caricata.").foregroundStyle(.recordSecondary)
                    .frame(minHeight: LumeGeometry.rowHeight)
            }
            rows(measures) { measure in
                #if os(iOS)
                let palette = MobileChartV2Palette(scheme: scheme)
                VStack(alignment: .leading, spacing: 4) {
                    HStack(alignment: .firstTextBaseline, spacing: 12) {
                        Text(measure.display).lumeRole(.recordRow)
                        Spacer(minLength: 0)
                        Text("\(measure.value) \(measure.unitCode)").lumeRole(.recordRow)
                    }
                    Text(ClinicalDatePresentation.recordDay.string(from: measure.observedAt))
                        .lumeRole(.recordMeta).foregroundStyle(palette.secondary)
                }
                #else
                VStack(alignment: .leading, spacing: 4) {
                    HStack(alignment: .firstTextBaseline, spacing: 12) {
                        Text(measure.display)
                        Spacer(minLength: 0)
                        Text("\(measure.value) \(measure.unitCode)").fontWeight(.semibold).monospacedDigit()
                    }
                    Text(ClinicalDatePresentation.day.string(from: measure.observedAt)).font(.caption).foregroundStyle(.secondary)
                }
                #endif
            }
        }
    }

    private var openCheckups: some View {
        table("Controlli aperti", count: count(checkups.count, loaded: model.checkups.count), identifier: "checkups") {
            if checkups.isEmpty {
                Text("Nessun controllo aperto caricato.").foregroundStyle(.recordSecondary)
                    .frame(minHeight: LumeGeometry.rowHeight)
            }
            rows(checkups) { checkup in
                #if os(iOS)
                let palette = MobileChartV2Palette(scheme: scheme)
                HStack(alignment: .firstTextBaseline, spacing: 12) {
                    Text(checkup.title).lumeRole(.recordText)
                    Spacer(minLength: 0)
                    Text(ClinicalDatePresentation.recordDay.string(from: checkup.date))
                        .lumeRole(.recordMeta).foregroundStyle(palette.secondary)
                }
                #else
                HStack(alignment: .firstTextBaseline, spacing: 12) {
                    Text(checkup.title)
                    Spacer(minLength: 0)
                    Text(ClinicalDatePresentation.day.string(from: checkup.date)).font(.caption).foregroundStyle(.secondary)
                }
                #endif
            }
        }
    }

    @ViewBuilder
    private func rows<Item: Identifiable, Row: View>(_ items: [Item], @ViewBuilder row: @escaping (Item) -> Row) -> some View {
        #if os(iOS)
        MobileChartV2Rows(items: items, row: row)
        #else
        ForEach(items) { item in
            row(item)
                .frame(minHeight: LumeGeometry.rowHeight)
                .overlay(alignment: .bottom) { Divider() }
        }
        #endif
    }

    private func count(_ value: Int, loaded: Int) -> String {
        ClinicalSignalCount.fromLoadedList(count: value, loadedCount: loaded,
            limit: PairedPatientsWorkspaceSupport.clinicalPreviewCap).displayText
    }

    private func table<Content: View>(_ title: String, count: String?, identifier: String,
                                      @ViewBuilder content: () -> Content) -> some View {
        Group {
        #if os(iOS)
        VStack(alignment: .leading, spacing: 8) {
            MobileChartV2IslandTitle(title: title, metadata: count)
                .accessibilityIdentifier("patient-overview-title-\(identifier)")
            VStack(alignment: .leading, spacing: 0) { content() }
                .padding(.horizontal, 14)
                .frame(maxWidth: .infinity, alignment: .leading)
                .mobileChartIsland()
        }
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
