/// Patient-local navigation only. These values are not API routes or capability keys.
enum PatientWorkspaceSection: String, CaseIterable, Identifiable {
    case overview, diary, scales, therapies, clinical, prescriptions, documents

    var id: String { rawValue }

    var title: String {
        switch self {
        case .overview: "Scheda"
        case .diary: "Diario clinico"
        case .scales: "Scale cliniche"
        case .therapies: "Terapie"
        case .clinical: "Controlli e osservazioni"
        case .prescriptions: "Prescrizioni"
        case .documents: "Documenti"
        }
    }

    var symbolName: String {
        switch self {
        case .overview: "person.text.rectangle"
        case .diary: "list.bullet.clipboard"
        case .scales: "list.clipboard"
        case .therapies: "pills"
        case .clinical: "heart.text.square"
        case .prescriptions: "doc.text"
        case .documents: "paperclip"
        }
    }
}

enum PatientWorkspaceColumn {
    case sidebar, detail
}
