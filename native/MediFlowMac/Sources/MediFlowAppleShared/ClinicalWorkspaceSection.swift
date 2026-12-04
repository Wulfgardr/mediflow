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
    static var toolSections: [ClinicalWorkspaceSection] { [.analytics, .scales] }
    static var referenceSections: [ClinicalWorkspaceSection] { [.repertori] }
    static var settingsSections: [ClinicalWorkspaceSection] { [.settings] }
}

enum MobileWorkspaceTab: String, CaseIterable, Identifiable {
    case patients, agenda, diary, tools, settings

    var id: String { rawValue }

    init(showing section: ClinicalWorkspaceSection) {
        switch section {
        case .patients: self = .patients
        case .agenda: self = .agenda
        case .diary: self = .diary
        case .analytics, .scales, .repertori: self = .tools
        case .settings, .host: self = .settings
        }
    }

    var title: String {
        switch self {
        case .patients: ClinicalWorkspaceSection.patients.title
        case .agenda: ClinicalWorkspaceSection.agenda.title
        case .diary: ClinicalWorkspaceSection.diary.title
        case .tools: "Strumenti"
        case .settings: ClinicalWorkspaceSection.settings.title
        }
    }

    var symbolName: String {
        switch self {
        case .patients: ClinicalWorkspaceSection.patients.symbolName
        case .agenda: ClinicalWorkspaceSection.agenda.symbolName
        case .diary: ClinicalWorkspaceSection.diary.symbolName
        case .tools: "stethoscope"
        case .settings: ClinicalWorkspaceSection.settings.symbolName
        }
    }

    var rootSection: ClinicalWorkspaceSection? {
        switch self {
        case .patients: .patients
        case .agenda: .agenda
        case .diary: .diary
        case .tools: nil
        case .settings: .settings
        }
    }
}
