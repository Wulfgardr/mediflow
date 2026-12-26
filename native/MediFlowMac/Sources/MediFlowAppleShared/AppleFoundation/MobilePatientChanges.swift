#if os(iOS)
import SwiftUI

struct MobilePatientChanges: View {
    @Environment(\.colorScheme) private var scheme
    @State private var expandedReading: String?
    let patientID: String
    let entries: [HomeBaseEntrySummary]
    let observations: [HomeBaseObservationSummary]
    let therapies: [HomeBaseTherapySummary]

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

    static func hasChanges(
        patientID: String,
        entries: [HomeBaseEntrySummary],
        observations: [HomeBaseObservationSummary],
        therapies: [HomeBaseTherapySummary]
    ) -> Bool {
        let view = MobilePatientChanges(patientID: patientID, entries: entries, observations: observations, therapies: therapies)
        guard let lastVisit = view.lastVisit else { return false }
        return !view.comparisons(since: lastVisit).isEmpty || !view.suspendedTherapies(since: lastVisit).isEmpty
    }

    var body: some View {
        let palette = MobileChartV2Palette(scheme: scheme)
        VStack(alignment: .leading, spacing: 8) {
            MobileChartV2IslandTitle(
                title: "Dall’ultima visita",
                metadata: lastVisit.map { "\(ClinicalDatePresentation.recordDay.string(from: $0)) → oggi" }
            )
            VStack(alignment: .leading, spacing: 12) {
                if let lastVisit {
                    let readings = comparisons(since: lastVisit)
                    let updated = suspendedTherapies(since: lastVisit)
                    if readings.isEmpty && updated.isEmpty {
                        Text("Nessun confronto disponibile.").lumeRole(.recordData)
                    }
                    ForEach(updated) { therapy in
                        HStack(alignment: .top, spacing: 8) {
                            VStack(alignment: .leading, spacing: 4) {
                                Text(therapy.drugName).lumeRole(.recordRow)
                                if !therapy.dosage.isEmpty {
                                    Text(therapy.dosage).lumeRole(.recordData)
                                }
                                if let updatedAt = therapy.updatedAt {
                                    Text("Aggiornata il \(ClinicalDatePresentation.recordDay.string(from: updatedAt))")
                                        .lumeRole(.recordMeta).foregroundStyle(palette.secondary)
                                }
                            }
                            .frame(maxWidth: .infinity, alignment: .leading)
                            MobileChartV2Badge(text: "Sospesa", ink: palette.warning, fill: palette.warningFill)
                        }
                    }
                    ForEach(readings) { comparison in
                        let expansion = Binding(
                            get: { expandedReading == comparison.id },
                            set: { expandedReading = $0 ? comparison.id : nil }
                        )
                        DisclosureGroup(isExpanded: expansion) {
                            VStack(alignment: .leading, spacing: 6) {
                                fact("Prima", reading(comparison.before))
                                fact("Dopo", reading(comparison.after))
                                if let source = sourceLabel(comparison.after.source) {
                                    fact("Fonte", source)
                                }
                            }
                            .padding(.top, 6)
                        } label: {
                            HStack(alignment: .firstTextBaseline, spacing: 8) {
                                Text(comparison.after.display).lumeRole(.recordRow)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                if !expansion.wrappedValue {
                                    Text(value(comparison.after)).lumeRole(.recordData)
                                        .foregroundStyle(palette.secondary)
                                }
                            }
                        }
                        .tint(palette.accent)
                    }
                } else {
                    Text("Ultima visita non disponibile.").lumeRole(.recordData)
                }
            }
            .padding(14)
            .frame(maxWidth: .infinity, alignment: .leading)
            .mobileChartIsland(changed: true)
        }
        .foregroundStyle(palette.ink)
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
        "\(value(observation)) · \(ClinicalDatePresentation.recordDay.string(from: observation.observedAt))"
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
#endif
