import Foundation
import CryptoKit
import MediFlowCore

struct MobileVisitContext: Codable, Equatable, Sendable {
    let serverURL: String
    let tlsPin: String
    let pairedClientID: String
    let pairedTokenDigest: Data
    let archiveGeneration: String
    let operatorID: String
    let scopeID: String
    let patientID: String

    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.tlsPin == rhs.tlsPin && lhs.pairedClientID == rhs.pairedClientID
            && lhs.pairedTokenDigest == rhs.pairedTokenDigest && lhs.archiveGeneration == rhs.archiveGeneration
            && lhs.operatorID == rhs.operatorID && lhs.scopeID == rhs.scopeID && lhs.patientID == rhs.patientID
    }

    var isValid: Bool {
        URL(string: serverURL)?.scheme == "https" && URL(string: serverURL)?.host != nil
            && !tlsPin.isEmpty && !pairedClientID.isEmpty && pairedTokenDigest.count == 32
            && !archiveGeneration.isEmpty && !operatorID.isEmpty && !scopeID.isEmpty && !patientID.isEmpty
    }
}

struct MobileVisitSection: Codable, Equatable, Identifiable, Sendable {
    let id: String
    let source: String
    let rows: [Row]
    var receivedCount: Int? = nil

    static let names = ["allergies": "allergie", "therapies": "terapie", "profile": "diagnosi e note", "diary": "diario",
                        "observations": "valori", "checkups": "controlli"]
    static let optional: Set<String> = ["observations", "checkups"]

    var limitation: String? {
        guard (receivedCount ?? rows.count) >= 100 else { return nil }
        switch id {
        case "therapies": return "Possono mancare altre terapie, anche in corso"
        case "diary": return "Possono mancare voci più vecchie"
        case "observations": return "Possono mancare valori più vecchi"
        case "checkups": return "Possono mancare controlli più vecchi"
        default: return nil
        }
    }

    struct Row: Codable, Equatable, Identifiable, Sendable {
        let id: String
        let version: Int
        let text: String
        var therapyStatus: String? = nil
        var date: Date? = nil

        var isPastTherapy: Bool {
            if let therapyStatus { return therapyStatus == "suspended" || therapyStatus == "completed" }
            return ["suspended", "completed", "Sospese", "Concluse", "Sospesa", "Conclusa"].contains { text.hasSuffix(" · " + $0) }
        }

        var therapyParts: (name: String, dosage: String?, status: String?) {
            let parts = text.components(separatedBy: " · ")
            guard parts.count > 1, let status = parts.last else { return (text, nil, nil) }
            return (parts[0], parts.dropFirst().dropLast().joined(separator: " · ").trimmedOrNil, status == "In corso" ? nil : status)
        }

        var lines: [String] { text.components(separatedBy: "\n") }

        var shown: String { [text, date.map(ClinicalDatePresentation.timestamp.string)].compactMap { $0 }.joined(separator: "\n") }

        func due(at now: Date, calendar: Calendar = .current) -> (text: String, isLate: Bool)? {
            guard let date else { return nil }
            guard !calendar.isDate(date, inSameDayAs: now) else { return ("Entro oggi", false) }
            let year = calendar.isDate(date, equalTo: now, toGranularity: .year) ? "" : " \(calendar.component(.year, from: date))"
            let limit = "Entro il \(ClinicalDatePresentation.dayAndMonth.string(from: date))\(year)"
            guard let late = AgendaPresentation.overdueText(date, now: now, calendar: calendar) else { return (limit, false) }
            return ("\(limit), \(late)", true)
        }

        var titled: (title: String, body: String?) {
            let parts = text.split(separator: "\n", maxSplits: 1).map(String.init)
            return (parts.first ?? "", parts.count > 1 ? parts[1] : nil)
        }
    }
}

struct MobileVisitDossier: Codable, Equatable, Identifiable, Sendable {
    let id: UUID
    let context: MobileVisitContext
    let patientName: String
    let acquiredAt: Date
    let expiresAt: Date
    let sections: [MobileVisitSection]
    let omissions: [String]
    var person: MobileVisitPerson? = nil

    var allergies: MobileVisitSection? { section("allergies") }

    func section(_ id: String) -> MobileVisitSection? { sections.first { $0.id == id } }

    var omissionText: String? {
        omissions.isEmpty ? nil : "Esclusi dalla copia: \(omissions.map(\.localizedLowercase).joined(separator: ", "))."
    }

    func hasSameSources(as other: Self) -> Bool { changedSections(since: other).isEmpty }

    func changedSections(since other: Self) -> [String] {
        let ids = sections.map(\.id) + other.sections.map(\.id).filter { id in !sections.contains { $0.id == id } }
        return ids.filter { id in
            let isOptional = MobileVisitSection.optional.contains(id)
            if isOptional, section(id) == nil || other.section(id) == nil { return false }
            return revisions[id] != other.revisions[id] || (isOptional || id == "allergies") && section(id)?.rows != other.section(id)?.rows
        }
    }

    func changeText(since other: Self) -> String? {
        let changed = changedSections(since: other)
        guard !changed.isEmpty else { return nil }
        let names = changed.filter { id in
            section(id)?.rows.map(\.shown) != other.section(id)?.rows.map(\.shown)
        }.compactMap { MobileVisitSection.names[$0] }
        return names.isEmpty ? "Sul Mac la scheda è stata aggiornata." : "Sul Mac è cambiato: \(names.joined(separator: ", "))."
    }

    var revisions: [String: [String: Int]] {
        Dictionary(uniqueKeysWithValues: sections.map { section in
            (section.id, Dictionary(uniqueKeysWithValues: section.rows.map { ($0.id, $0.version) }))
        })
    }

    func isReadable(at now: Date, lastOpenedAt: Date) -> Bool {
        context.isValid && !patientName.isEmpty
            && Set(sections.map(\.id)).count == sections.count
            && sections.allSatisfy { Set($0.rows.map(\.id)).count == $0.rows.count && $0.rows.allSatisfy { $0.version > 0 } }
            && acquiredAt.timeIntervalSinceReferenceDate.isFinite
            && expiresAt.timeIntervalSinceReferenceDate.isFinite
            && now >= acquiredAt && now >= lastOpenedAt && now < expiresAt
            && expiresAt > acquiredAt && expiresAt.timeIntervalSince(acquiredAt) <= 86_400
    }
}

struct MobileVisitNote: Codable, Equatable, Sendable {
    let id: UUID
    var context: MobileVisitContext
    var text: String
    var revision: Int
    var updatedAt: Date
    var patientLabel: String? = nil
    var visitDate: Date? = nil
    var doubts: [String]? = nil

    var openDoubts: [String] { doubts?.filter(text.contains) ?? [] }

    var preview: String {
        var line = ""
        for word in text.split(maxSplits: Self.previewLimit, whereSeparator: \.isWhitespace) {
            let next = line.isEmpty ? String(word) : "\(line) \(word)"
            guard next.count <= Self.previewLimit else {
                return (line.isEmpty ? String(word.prefix(Self.previewLimit)) : line) + "…"
            }
            line = next
        }
        return line
    }

    private static let previewLimit = 90
}

enum MobileVisitNoteStatus: Equatable, Sendable {
    case awaitingReceipt, registered, editedAfterRegistration, notRegistered, empty

    var title: String {
        switch self {
        case .awaitingReceipt: return "Invio da verificare"
        case .registered: return "Registrata"
        case .editedAfterRegistration: return "Modificata dopo la registrazione"
        case .notRegistered: return "Appunto non registrato"
        case .empty: return "Nessun appunto"
        }
    }

    var needsDecision: Bool {
        switch self {
        case .awaitingReceipt, .editedAfterRegistration, .notRegistered: true
        case .registered, .empty: false
        }
    }
}

struct MobileVisitRecord: Codable, Equatable, Identifiable, Sendable {
    var dossier: MobileVisitDossier
    var note: MobileVisitNote
    let preparationLoginDigest: Data
    var lastOpenedAt: Date
    var registrations: [MobileVisitRegistration]? = nil
    var id: UUID { dossier.id }
    var pending: Bool { registrations?.contains(where: \.awaitingReceipt) == true }
    var sent: Bool { pending || registrations?.contains { $0.phase == .registered } == true }
    var sentDate: Date? { registrations?.last { $0.payload != nil }?.payload?.date }
    var confirmed: Bool { registrations?.contains { $0.noteRevision == note.revision && $0.phase == .registered } == true }
    var status: MobileVisitNoteStatus {
        if pending { return .awaitingReceipt }
        if confirmed { return .registered }
        if sent { return .editedAfterRegistration }
        return note.preview.isEmpty ? .empty : .notRegistered
    }
}

enum MobileVisitError: Error, LocalizedError, Equatable {
    case missingVisitDate, futureVisitDate, openDoubts, unsavedVisit, missingAmbulatory
    case preparingVisit, archiveUnavailable, missingKey
    case denied, invalidContext, expired, corrupt, storage, locked, changed, occupied, tooLarge, pendingRegistration, alreadyRegistered

    var errorDescription: String? {
        switch self {
        case .unsavedVisit: return "C’è un appunto non registrato per questa persona. Riaprilo e rivedilo prima di preparare un’altra visita."
        case .missingAmbulatory: return "Scegli prima l’ambulatorio nell’elenco dei pazienti."
        case .missingVisitDate: return "Conferma o correggi la data della visita."
        case .openDoubts: return "Nell’appunto ci sono parole o numeri da controllare."
        case .futureVisitDate: return "La data della visita non può essere futura."
        case .preparingVisit: return "Visita in preparazione. Riprova quando è pronta."
        case .archiveUnavailable: return "Archivio delle visite non disponibile. Riprova più tardi."
        case .missingKey: return "Chiave delle visite non disponibile sul dispositivo."
        case .denied: return "Accesso negato. Verifica autenticazione e autorizzazioni."
        case .invalidContext: return "Archivio, paziente, operatore o ambulatorio non corrispondenti. Riaccedi online."
        case .expired: return "Dossier scaduto o orologio incoerente. Puoi aprire il tuo appunto con l’autenticazione del dispositivo."
        case .corrupt: return "Archivio locale non leggibile. I file conservati non vengono sostituiti."
        case .storage: return "Salvataggio cifrato non riuscito. La modifica non è stata accettata."
        case .locked: return "Sblocca il dossier con l’autenticazione del dispositivo."
        case .changed: return "L’appunto o le fonti sono cambiati. Rileggi e confronta le versioni prima di procedere."
        case .occupied: return "Il diario contiene già una bozza o una modifica aperta. Conservala prima di continuare con l’appunto."
        case .pendingRegistration: return "Un invio precedente ha esito incerto. Verifica online quella ricevuta prima di importare un’altra revisione."
        case .alreadyRegistered: return "Questa revisione ha già una ricevuta confermata. La copia dell’appunto resta conservata."
        case .tooLarge: return "Appunto troppo lungo (massimo 100.000 caratteri)."
        }
    }
}

struct MobileVisitRegistration: Codable, Equatable, Sendable {
    enum Phase: String, Codable { case draft, uncertain, registered }
    let entryID: String
    let noteRevision: Int
    var phase: Phase
    var payload: MobileVisitEntryPayload?
    var composerDigest: Data?
    var acknowledgedVersion: Int?
    var confirmedAt: Date?
    var awaitingReceipt: Bool { payload != nil && phase != .registered }
}

struct MobileVisitImport: Equatable {
    let recordID: UUID
    let noteID: UUID
    let revision: Int
    let entryID: String
    let context: MobileVisitContext
    let text: String
    let visitDate: Date
}

struct MobileVisitRetainedNote: Identifiable, Equatable {
    let id: UUID
    let label: String
    let preview: String
    let status: MobileVisitNoteStatus
    let context: MobileVisitContext
    let revision: Int
    let updatedAt: Date
    let visitDate: Date?
    let dossierExpired: Bool
    let registrations: [MobileVisitRegistration]
    let acquiredAt: Date
    let expiresAt: Date
    private(set) var person: MobileVisitPerson?
    let allergies: MobileVisitAllergies
    let doubts: [String]

    var submitted: Bool { registrations.contains { $0.noteRevision == revision && ($0.payload != nil || $0.phase == .registered) } }
    var legacySubmission: Bool { submitted && visitDate == nil }
    var dateLine: String {
        visitDate.map { "Visita del \(ClinicalDatePresentation.timestamp.string(from: $0))" }
            ?? "Ultima modifica \(ClinicalDatePresentation.timestamp.string(from: updatedAt))"
    }

    func accessibilityLabel(for action: String) -> String { "\(action), \(label), \(dateLine)" }

    func updated(from live: MobileVisitDossier?) -> Self {
        guard let live, live.context == context else { return self }
        var updated = self
        updated.person = live.person
        return updated
    }
}
