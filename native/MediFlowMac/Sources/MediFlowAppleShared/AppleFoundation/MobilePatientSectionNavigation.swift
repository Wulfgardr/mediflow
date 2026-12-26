#if os(iOS)
import SwiftUI

struct MobilePatientSectionNavigation: View {
    @Binding var selection: PatientWorkspaceSection
    @Binding var showsMeasuresFirst: Bool

    enum Item: String, CaseIterable, Identifiable {
        case overview, diary, therapies, documents, measures, clinical, scales, prescriptions

        var id: String { rawValue }

        var section: PatientWorkspaceSection {
            switch self {
            case .overview: .overview
            case .diary: .diary
            case .therapies: .therapies
            case .documents: .documents
            case .measures, .clinical: .clinical
            case .scales: .scales
            case .prescriptions: .prescriptions
            }
        }

        var title: String {
            switch self {
            case .overview: "Riepilogo"
            case .diary: "Diario"
            case .measures: "Parametri"
            case .clinical: "Controlli"
            case .scales: "Scale"
            default: section.title
            }
        }

        var spokenTitle: String { self == .measures ? title : section.title }

        init(section: PatientWorkspaceSection, showsMeasuresFirst: Bool) {
            switch section {
            case .overview: self = .overview
            case .diary: self = .diary
            case .therapies: self = .therapies
            case .documents: self = .documents
            case .clinical: self = showsMeasuresFirst ? .measures : .clinical
            case .scales: self = .scales
            case .prescriptions: self = .prescriptions
            }
        }
    }

    private var current: Item { Item(section: selection, showsMeasuresFirst: showsMeasuresFirst) }

    var body: some View {
        MobileSegmentedNavigation(
            items: Item.allCases,
            current: current,
            title: \.title,
            spokenTitle: \.spokenTitle,
            itemIdentifier: { "patient-section-\($0.rawValue)" },
            accessibilityLabelText: "Sezioni della cartella",
            accessibilityIdentifierText: "patient-section-navigation"
        ) { item in
            selection = item.section
            showsMeasuresFirst = item == .measures
        }
    }
}
#endif
