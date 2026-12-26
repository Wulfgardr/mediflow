import Foundation

public enum ClinicalWorkspaceSection: String, CaseIterable, Identifiable, Sendable {
    case patients, agenda, diary, analytics, scales, settings
    /// Administration of the machine that holds the archive. Offered only where
    /// that machine is the one running the app, which today means macOS.
    case host
    /// Consultazione dei repertori clinici: farmaci, esenzioni, terminologia.
    case repertori

    public var id: String { rawValue }

    public var title: String {
        switch self {
        case .patients: "Pazienti"
        case .agenda: "Agenda"
        case .diary: "Diario"
        case .analytics: "Analisi"
        case .scales: "Scale"
        case .settings: "Impostazioni"
        case .host: "Amministrazione"
        case .repertori: "Repertori"
        }
    }

    public var symbolName: String {
        switch self {
        case .patients: "person.text.rectangle"
        case .agenda: "calendar"
        case .diary: "book.closed"
        case .analytics: "chart.bar"
        case .scales: "checklist"
        case .settings: "gearshape"
        case .host: "externaldrive.badge.checkmark"
        case .repertori: "books.vertical"
        }
    }

    static var clinicalSections: [ClinicalWorkspaceSection] { [.patients, .agenda, .diary, .analytics, .scales] }
    static var referenceSections: [ClinicalWorkspaceSection] { [.repertori] }
    static var settingsSections: [ClinicalWorkspaceSection] { [.settings] }
}

enum MobileWorkspaceTab: String, CaseIterable, Identifiable {
    case today, patients, decisions, settings

    var id: String { rawValue }

    var title: String {
        switch self {
        case .today: "Oggi"
        case .patients: ClinicalWorkspaceSection.patients.title
        case .decisions: "Da decidere"
        case .settings: ClinicalWorkspaceSection.settings.title
        }
    }

    var symbolName: String {
        switch self {
        case .today: "calendar.day.timeline.left"
        case .patients: "person.2"
        case .decisions: "tray.full"
        case .settings: ClinicalWorkspaceSection.settings.symbolName
        }
    }
}

struct MobileWorkspaceRoute: Equatable {
    var tab = MobileWorkspaceTab.patients
    var today: [ClinicalWorkspaceSection] = []
    var settings: [ClinicalWorkspaceSection] = []

    init(showing section: ClinicalWorkspaceSection) { show(section) }

    mutating func show(_ section: ClinicalWorkspaceSection) {
        switch section {
        case .patients, .scales:
            tab = .patients
        case .agenda, .diary:
            tab = .today
            today = section == .diary ? [.diary] : []
        case .settings, .analytics, .host, .repertori:
            tab = .settings
            settings = section == .analytics ? [.analytics] : []
        }
    }
}
