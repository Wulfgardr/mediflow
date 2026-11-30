#if os(iOS)
import SwiftUI

struct MobilePatientChanges: View {
    @Environment(\.colorScheme) private var scheme
    @State private var expandedReading: ReadingExpansion = .first
    let patientID: String
    let entries: [HomeBaseEntrySummary]
    let observations: [HomeBaseObservationSummary]
    let therapies: [HomeBaseTherapySummary]
    var expandsFirstReading = true

    private enum ReadingExpansion {
        case first
        case reading(String)
        case closed

        func includes(_ id: String, first firstID: String?) -> Bool {
            switch self {
            case .first: id == firstID
            case .reading(let expandedID): id == expandedID
            case .closed: false
            }
        }
    }

    private struct ReadingKey: Hashable {
        let codeSystem: String
        let code: String
        let unitSystem: String
        let unitCode: String

        init(_ observation: HomeBaseObservationSummary) {
            codeSystem = observation.codeSystem
            code = observation.code
            unitSystem = observation.unitSystem
            unitCode = observation.unitCode
        }
    }

    private struct Comparison: Identifiable {
        let before: HomeBaseObservationSummary
        let after: HomeBaseObservationSummary

        var id: String { after.id }
    }

    private var lastVisit: Date? {
        entries.filter { $0.patientId == patientID && $0.deletedAt == nil && $0.type == "visit" }
            .map(\.date).max()
    }

    var body: some View {
        let palette = MobileChartV2Palette(scheme: scheme)
        VStack(alignment: .leading, spacing: 12) {
            Label("Cambiato", systemImage: "circle.fill")
                .mobileChartRole(.zone)
                .labelStyle(MobileChangesZoneLabel(accent: palette.accent))
                .accessibilityAddTraits(.isHeader)
            VStack(alignment: .leading, spacing: 14) {
                MobileChartV2IslandTitle(
                    title: "Dall’ultima visita", symbol: "clock.arrow.circlepath",
                    metadata: lastVisit.map { ClinicalDatePresentation.day.string(from: $0) }
                )
                if let lastVisit {
                    let readings = comparisons(since: lastVisit)
                    let updated = suspendedTherapies(since: lastVisit)
                    if readings.isEmpty && updated.isEmpty {
                        Text("Nessun confronto disponibile.").mobileChartRole(.value)
                    }
                    ForEach(updated) { therapy in
                        HStack(alignment: .top, spacing: 8) {
                            VStack(alignment: .leading, spacing: 4) {
                                Text(therapy.drugName).mobileChartRole(.item)
                                if !therapy.dosage.isEmpty {
                                    Text(therapy.dosage).mobileChartRole(.value)
                                }
                                if let updatedAt = therapy.updatedAt {
                                    Text("Aggiornata il \(ClinicalDatePresentation.day.string(from: updatedAt))")
                                        .mobileChartRole(.metadata).foregroundStyle(palette.secondary)
                                }
                            }
                            .frame(maxWidth: .infinity, alignment: .leading)
                            MobileChartV2Badge(text: "Sospeso", ink: palette.warning, fill: palette.warningFill)
                        }
                    }
                    let defaultReadingID = expandsFirstReading ? readings.first?.id : nil
                    ForEach(readings) { comparison in
                        let expansion = Binding(
                            get: { expandedReading.includes(comparison.id, first: defaultReadingID) },
                            set: { expandedReading = $0 ? .reading(comparison.id) : .closed }
                        )
                        DisclosureGroup(isExpanded: expansion) {
                            VStack(alignment: .leading, spacing: 6) {
                                fact("Prima", reading(comparison.before))
                                fact("Dopo", reading(comparison.after))
                                if let source = sourceLabel(comparison.after.source) {
                                    fact("Fonte", source)
                                }
                            }
                            .padding(9)
                            .mobileChartIsland(raised: true)
                        } label: {
                            HStack(alignment: .firstTextBaseline, spacing: 8) {
                                Text(comparison.after.display).mobileChartRole(.item)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                if !expansion.wrappedValue {
                                    Text(value(comparison.after)).mobileChartRole(.value)
                                        .foregroundStyle(palette.secondary)
                                }
                            }
                        }
                        .tint(palette.accent)
                    }
                } else {
                    Text("Ultima visita non disponibile.").mobileChartRole(.value)
                }
            }
            .padding(12)
            .frame(maxWidth: .infinity, alignment: .leading)
            .mobileChartIsland(changed: true)
        }
        .foregroundStyle(palette.ink)
        .padding(10)
        .mobileChartTray()
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("patient-v2-changes")
    }

    private func comparisons(since date: Date) -> [Comparison] {
        let valid = observations.filter {
            $0.patientId == patientID && $0.deletedAt == nil && !$0.code.isEmpty
                && Double($0.value.replacingOccurrences(of: ",", with: "."))?.isFinite == true
        }
        let groups = Dictionary(grouping: valid, by: ReadingKey.init)
        return groups.values.compactMap { readings -> Comparison? in
            guard let before = readings.filter({ $0.observedAt < date }).max(by: { $0.observedAt < $1.observedAt }),
                  let after = readings.filter({ $0.observedAt >= date }).max(by: { $0.observedAt < $1.observedAt }),
                  Double(before.value.replacingOccurrences(of: ",", with: "."))
                    != Double(after.value.replacingOccurrences(of: ",", with: ".")) else { return nil }
            return Comparison(before: before, after: after)
        }
        .sorted { ($0.after.observedAt, $0.id) > ($1.after.observedAt, $1.id) }
    }

    private func suspendedTherapies(since date: Date) -> [HomeBaseTherapySummary] {
        therapies.filter { therapy in
            therapy.patientId == patientID && therapy.deletedAt == nil && therapy.status == "suspended"
                && therapy.updatedAt.map { $0 >= date } == true
        }
    }

    private func value(_ observation: HomeBaseObservationSummary) -> String {
        "\(observation.value) \(observation.unitCode)"
    }

    private func reading(_ observation: HomeBaseObservationSummary) -> String {
        "\(value(observation)) · \(ClinicalDatePresentation.day.string(from: observation.observedAt))"
    }

    private func sourceLabel(_ source: String?) -> String? {
        switch source {
        case "manual": "Inserimento manuale"
        default: nil
        }
    }

    private func fact(_ title: String, _ value: String) -> some View {
        LabeledContent(title) {
            Text(value).multilineTextAlignment(.trailing)
        }
        .mobileChartRole(.value)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text(title))
        .accessibilityValue(Text(value))
    }
}

private struct MobileChangesZoneLabel: LabelStyle {
    let accent: Color

    func makeBody(configuration: Configuration) -> some View {
        HStack(spacing: 8) {
            configuration.title
            configuration.icon.font(.caption).foregroundStyle(accent).accessibilityHidden(true)
        }
    }
}
#endif
