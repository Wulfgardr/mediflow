import SwiftUI

enum PatientChartFieldValue: Equatable {
    case recorded(String)
    case missing
    case protected

    static func make(_ value: String?, isProtected: Bool = false) -> Self {
        if isProtected { return .protected }
        guard let value = value?.trimmingCharacters(in: .whitespacesAndNewlines), !value.isEmpty else {
            return .missing
        }
        return .recorded(value)
    }
}

enum PatientStructuredFields {
    static func diagnoses(_ raw: String?) -> StructuredFieldRead<[ClinicalDiagnosis]> {
        DiagnosesCodec.decodeResult(raw)
    }

    static func exemptions(_ raw: String?) -> StructuredFieldRead<[String]> {
        ExemptionCodesCodec.decodeResult(raw)
    }

    static func unreadableMessage(_ field: String) -> String {
        "\(field) presenti ma non leggibili su questo dispositivo."
    }
}

enum PatientWorkspaceStatusPresentation {
    static func isAnnouncementOnly(_ status: String) -> Bool {
        status.hasPrefix("Dettaglio ")
            || status.hasSuffix(" pazienti caricati in lettura.")
            || status == "Nuovo paziente pronto."
            || status == "Modifica anagrafica pronta."
    }
}

enum PatientChartSummaryCategory: String, CaseIterable, Identifiable {
    case therapies, measures, diary, scales

    var id: String { rawValue }

    var title: String {
        switch self {
        case .therapies: "Terapie attive"
        case .measures: "Parametri"
        case .diary: "Diario"
        case .scales: "Scale"
        }
    }

    var destination: PatientWorkspaceSection {
        switch self {
        case .therapies: .therapies
        case .measures: .clinical
        case .diary: .diary
        case .scales: .scales
        }
    }

    func accessibilityLabel(count: ClinicalSignalCount) -> String {
        "Apri \(title), \(count.displayText)"
    }
}

struct PatientChartSummaryReturn: Hashable {
    let patientID: String
    let category: PatientChartSummaryCategory
}

struct PatientChartReadingAnchor: Equatable {
    let id: String
    let windowY: CGFloat

    func restoredOffset(currentOffset: CGFloat, currentWindowY: CGFloat) -> CGFloat {
        currentOffset + currentWindowY - windowY
    }
}

enum PatientChartDisclosure: String, CaseIterable {
    case aiTools, contents, patientInsightDetails, smartImportDetails
}

struct PatientChartReturnState {
    private var pending: [String: (category: PatientChartSummaryCategory, anchor: PatientChartReadingAnchor)] = [:]
    private var disclosures: [String: Set<PatientChartDisclosure>] = [:]

    func position(patientID: String) -> PatientChartReadingAnchor? { pending[patientID]?.anchor }

    func isExpanded(_ disclosure: PatientChartDisclosure, patientID: String) -> Bool {
        disclosures[patientID, default: []].contains(disclosure)
    }
    mutating func setExpanded(_ expanded: Bool, disclosure: PatientChartDisclosure, patientID: String) {
        if expanded { disclosures[patientID, default: []].insert(disclosure) }
        else { disclosures[patientID, default: []].remove(disclosure) }
    }
    mutating func leave(patientID: String, category: PatientChartSummaryCategory, anchor: PatientChartReadingAnchor) {
        pending[patientID] = (category, anchor)
    }
    mutating func discardReturns(endingSession: Bool = false) {
        pending.removeAll()
        if endingSession { disclosures.removeAll() }
    }
    mutating func returnToChart(patientID: String) -> PatientChartSummaryReturn? {
        pending.removeValue(forKey: patientID).map { PatientChartSummaryReturn(patientID: patientID, category: $0.category) }
    }
}

struct ProtectedFormField: View {
    let label: String
    let identifier: String

    var body: some View {
        LabeledContent(label) {
            Label("Dato protetto", systemImage: "lock.fill")
                .font(.footnote).foregroundStyle(.secondary)
        }
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier(identifier)
    }
}

#if os(iOS)
/// Keeps the disclosure's hit region on its label, outside the section links.
struct PatientChartContentsDisclosureStyle: DisclosureGroupStyle {
    func makeBody(configuration: Configuration) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            Button { configuration.isExpanded.toggle() } label: {
                HStack {
                    configuration.label
                    Spacer(minLength: 8)
                    Image(systemName: configuration.isExpanded ? "chevron.down" : "chevron.right")
                        .font(.caption)
                }
                .frame(maxWidth: .infinity, minHeight: LumeGeometry.rowHeight, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityValue(configuration.isExpanded ? "Espanso" : "Compresso")
            .accessibilityIdentifier("patient-chart-contents-disclosure")
            if configuration.isExpanded {
                configuration.content
                    .accessibilityElement(children: .contain)
                    .accessibilityIdentifier("patient-chart-contents-disclosure")
            }
        }
        .accessibilityElement(children: .contain)
    }
}

struct PatientChartGroup<Content: View>: View {
    @Environment(\.patientChartScrollMemory) private var scrollMemory
    @Environment(\.patientChartPatientID) private var patientID
    let title: String
    let anchorID: String
    private let content: Content

    init(_ title: String, anchorID: String? = nil, @ViewBuilder content: () -> Content) {
        self.title = title
        self.anchorID = anchorID ?? "patient-group-\(title)"
        self.content = content()
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(title)
                .font(.headline)
                .foregroundStyle(.primary)
                .padding(.horizontal, 4)
                .accessibilityAddTraits(.isHeader)
            VStack(alignment: .leading, spacing: 12) { content }
                .padding(14)
                .frame(maxWidth: .infinity, alignment: .leading)
                .mobileChartIsland()
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.top, 20)
        .background {
            if let scrollMemory, let patientID {
                PatientChartScrollAnchor(patientID: patientID, id: anchorID, memory: scrollMemory)
            }
        }
    }
}

struct PatientChartField: View {
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    let label: String
    let value: PatientChartFieldValue
    var isCode = false
    var labelIsCode = false

    var body: some View {
        let columns = horizontalSizeClass == .regular && !dynamicTypeSize.isAccessibilitySize
        let layout = columns
            ? AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: 16))
            : AnyLayout(VStackLayout(alignment: .leading, spacing: 4))
        layout {
            Text(label)
                .font(labelIsCode ? .system(.subheadline, design: .monospaced) : .subheadline)
                .foregroundStyle(.secondary)
                .frame(width: columns ? 132 : nil, alignment: .leading)
            Group {
                switch value {
                case .recorded(let text):
                    Text(text)
                        .font(isCode ? .system(.body, design: .monospaced) : .body)
                        .foregroundStyle(.primary)
                        .monospacedDigit()
                case .missing:
                    Text("Non registrato").font(.footnote).foregroundStyle(.secondary)
                case .protected:
                    Label("Dato protetto", systemImage: "lock.fill")
                        .font(.footnote).foregroundStyle(.secondary)
                }
            }
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .accessibilityElement(children: .combine)
    }
}

struct PatientChartProse: View {
    let text: String
    var body: some View {
        Text(text)
            .font(.body)
            .lineSpacing(3)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
    }
}
#endif
