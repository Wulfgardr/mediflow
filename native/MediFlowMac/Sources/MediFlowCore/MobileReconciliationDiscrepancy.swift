import Foundation

public struct MobileReconciliationResolutionOption: Equatable, Sendable {
    public enum Action: String, Sendable {
        case keepMacVersion, applyIPhoneChange, keepBothAsSeparateDiaryNote, reviewPatientOnMacFirst, discardIPhoneDraft
    }

    public let action: Action
    public let isRecommended: Bool

    public var label: String {
        switch action {
        case .keepMacVersion: return "Tieni la versione del Mac"
        case .applyIPhoneChange: return "Invia la modifica dell’iPhone"
        case .keepBothAsSeparateDiaryNote: return "Aggiungi una nota separata"
        case .reviewPatientOnMacFirst: return "Rileggi la scheda sul Mac"
        case .discardIPhoneDraft: return "Scarta la bozza dell’iPhone"
        }
    }

    public var plainExplanation: String {
        switch action {
        case .keepMacVersion: return "Chiudi la proposta. La scheda sull’iPhone si aggiorna dal Mac quando hai deciso sulle altre bozze del paziente."
        case .applyIPhoneChange: return "Invii al Mac i valori che hai appena confrontato. Se la scheda cambia ancora, dovrai rileggerla."
        case .keepBothAsSeparateDiaryNote: return "Il diario riceve una nuova voce con il testo dell’iPhone. Le note precedenti conservano la loro storia."
        case .reviewPatientOnMacFirst: return "La bozza resta sull’iPhone. Puoi decidere dopo aver consultato il Mac."
        case .discardIPhoneDraft: return "La bozza esce dalla coda di invio. Puoi ancora leggerne il contenuto sull’iPhone."
        }
    }
}

public struct MobileReconciliationDiscrepancy: Equatable, Sendable {
    public enum Severity: String, Sendable { case info, warning, clinicalAttention }
    public enum Reason: String, Sendable {
        case concurrentContacts, concurrentTherapy, concurrentCheckup, concurrentDiaryNote, clinicalContextChanged
        case patientArchived, patientRemoved, patientChanged, entityUnavailable, unverifiedBase, olderEntityVersion
        case noteIDInUse, reviewRequested, awaitingReceipt
    }
    public struct FieldComparison: Equatable, Sendable {
        public let fieldLabel: String
        public let baseValue: String?
        public let macValue: String?
        public let iphoneValue: String?
    }

    public let candidate: MobileReconciliationCandidate
    public let reasons: [Reason]

    private var primary: Reason {
        let priority: [Reason] = [.awaitingReceipt, .patientRemoved, .patientArchived, .unverifiedBase, .olderEntityVersion,
            .noteIDInUse, .clinicalContextChanged, .concurrentDiaryNote, .concurrentTherapy, .concurrentCheckup,
            .concurrentContacts, .entityUnavailable, .patientChanged, .reviewRequested]
        return priority.first(where: reasons.contains) ?? .reviewRequested
    }

    public var severity: Severity {
        if reasons.contains(where: { [.patientRemoved, .patientArchived, .clinicalContextChanged, .concurrentTherapy, .concurrentDiaryNote].contains($0) }) {
            return .clinicalAttention
        }
        return primary == .reviewRequested ? .info : .warning
    }

    public var title: String {
        switch primary {
        case .concurrentContacts: return "Contatti da confrontare"
        case .concurrentTherapy: return "Terapia modificata"
        case .concurrentCheckup: return "Controllo modificato"
        case .concurrentDiaryNote: return "Due versioni della nota di diario"
        case .clinicalContextChanged: return "Rileggi i dati clinici aggiornati"
        case .patientArchived: return "Paziente archiviato sul Mac"
        case .patientRemoved: return "Scheda assente sul Mac"
        case .patientChanged: return "Scheda aggiornata dopo la copia"
        case .entityUnavailable: return "Voce da verificare sul Mac"
        case .unverifiedBase, .olderEntityVersion: return "Versione di partenza da verificare"
        case .noteIDInUse: return "Nota già presente sul Mac"
        case .reviewRequested: return "Bozza in attesa di rilettura"
        case .awaitingReceipt: return "Esito dell’invio da verificare"
        }
    }

    public var whatChangedOnMac: String {
        switch primary {
        case .clinicalContextChanged:
            let fields = clinicalComparisons.map(\.fieldLabel).joined(separator: ", ")
            let alsoEdited: String
            if reasons.contains(.concurrentDiaryNote) { alsoEdited = " È cambiata anche la nota di diario." }
            else if reasons.contains(.concurrentCheckup) { alsoEdited = " È cambiato anche il controllo." }
            else { alsoEdited = "" }
            return "Il Mac ha aggiornato questi dati: \(fields)." + alsoEdited
        case .concurrentContacts: return "La versione dell’anagrafica sul Mac è cambiata."
        case .concurrentTherapy: return "La terapia sul Mac è stata aggiornata."
        case .concurrentCheckup: return "Il controllo sul Mac è stato aggiornato."
        case .concurrentDiaryNote: return "Il Mac contiene una versione successiva o diversa della stessa nota."
        case .patientArchived: return "Sul Mac la scheda del paziente è archiviata."
        case .patientRemoved: return "La scheda è stata eliminata o è uscita dall’elenco completo del Mac."
        case .patientChanged: return "Il Mac ha aggiornato la scheda dopo la preparazione della copia."
        case .entityUnavailable: return "La scheda aggiornata non contiene la versione completa della voce su cui hai lavorato."
        case .unverifiedBase: return "La copia disponibile non permette di ricostruire la scheda su cui hai lavorato."
        case .olderEntityVersion: return "Il Mac ha restituito una versione precedente a quella della bozza."
        case .noteIDInUse: return "Il diario del Mac contiene già una nota con lo stesso identificativo."
        case .reviewRequested: return "La scheda è disponibile per la rilettura che hai richiesto."
        case .awaitingReceipt: return "Manca la conferma del Mac sull’esito del precedente invio."
        }
    }

    public var whatChangedOnIPhone: String {
        switch candidate.item.change {
        case .newDiaryNote: return "Hai scritto una nuova nota di diario sull’iPhone."
        case .updateDiaryNote: return "Hai modificato il testo della nota sull’iPhone."
        case .updatePatientContacts(let fields):
            let labels = MobilePatientContactField.allCases.filter { fields[$0] != nil }.map(\.label)
            return "Hai modificato i contatti sull’iPhone: \(labels.joined(separator: ", "))."
        case .updateTherapyNote: return "Hai modificato l’annotazione sulla terapia sull’iPhone."
        case .updateCheckupStatus: return "Hai cambiato lo stato del controllo sull’iPhone."
        }
    }

    public var whyItMatters: String {
        switch primary {
        case .clinicalContextChanged: return "I dati clinici aggiornati possono cambiare il significato della tua annotazione. Rileggili prima di inviarla."
        case .patientArchived, .patientRemoved: return "La bozza riguarda una scheda che il Mac non presenta più come attiva. Verifica dove registrarla."
        case .concurrentDiaryNote: return "Entrambi i testi possono contenere osservazioni utili alla cura. Puoi conservarli in due note distinte."
        case .entityUnavailable, .unverifiedBase, .olderEntityVersion, .noteIDInUse: return "Verifica la voce sul Mac prima di decidere come conservare la bozza."
        case .awaitingReceipt: return "La modifica potrebbe essere già registrata. Controlla la ricevuta prima di decidere sulla bozza."
        case .reviewRequested: return "La bozza attende la tua conferma prima dell’invio."
        default: return "Confronta i valori per scegliere quali registrare nella scheda del paziente."
        }
    }

    public var fieldComparisons: [FieldComparison] {
        let item = candidate.item
        let base = candidate.base?.contentDigest == item.baseSnapshotDigest ? candidate.base : nil
        let mac = candidate.mac
        var fields: [FieldComparison] = []
        switch item.change {
        case .updatePatientContacts(let changes):
            for field in MobilePatientContactField.allCases {
                if let text = changes[field] {
                    fields.append(.init(fieldLabel: field.label, baseValue: field.value(in: base), macValue: field.value(in: mac), iphoneValue: text))
                }
            }
        case .newDiaryNote(let text), .updateDiaryNote(_, let text):
            fields.append(.init(fieldLabel: "Nota di diario", baseValue: base?.recentNotes.first { $0.id == item.entityID }?.text,
                                macValue: mac?.recentNotes.first { $0.id == item.entityID }?.text, iphoneValue: text))
        case .updateTherapyNote(let id, let note):
            fields.append(.init(fieldLabel: "Annotazione sulla terapia", baseValue: base?.activeTherapies.first { $0.id == id }?.note,
                                macValue: mac?.activeTherapies.first { $0.id == id }?.note, iphoneValue: note))
        case .updateCheckupStatus(let id, let status):
            fields.append(.init(fieldLabel: "Stato del controllo", baseValue: base?.checkups.first { $0.id == id }?.status,
                                macValue: mac?.checkups.first { $0.id == id }?.status, iphoneValue: status))
        }
        if reasons.contains(.patientArchived) || reasons.contains(.patientRemoved) {
            let current = mac == nil ? "Assente dall’elenco" : (mac?.deletedAt == nil ? "Archiviata" : "Eliminata")
            fields.append(.init(fieldLabel: "Stato della scheda", baseValue: base == nil ? nil : "Attiva", macValue: current, iphoneValue: nil))
        }
        if reasons.contains(.clinicalContextChanged) { fields += clinicalComparisons }
        return fields
    }

    private var clinicalComparisons: [FieldComparison] {
        guard let base = candidate.base, base.contentDigest == candidate.item.baseSnapshotDigest, let mac = candidate.mac else { return [] }
        var fields: [FieldComparison] = []
        func compare(_ label: String, _ previous: String?, _ current: String?) {
            if previous != current { fields.append(.init(fieldLabel: label, baseValue: previous, macValue: current, iphoneValue: previous)) }
        }
        compare("Allergie", base.allergies, mac.allergies)
        compare("Diagnosi", base.diagnoses, mac.diagnoses)
        let original = Dictionary(grouping: base.activeTherapies, by: \.id)
        let current = Dictionary(grouping: mac.activeTherapies, by: \.id)
        for id in Set(original.keys).union(current.keys).sorted() {
            let old = original[id]?.first
            let new = current[id]?.first
            guard old != new else { continue }
            func description(_ therapy: MobilePatientSnapshotRecord.Therapy?) -> String? {
                therapy.map { [$0.drugName, $0.dosage, $0.note, "Revisione \($0.version)"].compactMap { $0 }.joined(separator: " · ") }
            }
            var iphone = old
            if case .updateTherapyNote(let editedID, let note) = candidate.item.change, editedID == id { iphone?.note = note }
            fields.append(.init(fieldLabel: "Terapia · \(new?.drugName ?? old?.drugName ?? id)", baseValue: description(old),
                                macValue: description(new), iphoneValue: description(iphone)))
        }
        return fields
    }

    public var options: [MobileReconciliationResolutionOption] {
        typealias Action = MobileReconciliationResolutionOption.Action
        if reasons.contains(.awaitingReceipt) { return [.init(action: .reviewPatientOnMacFirst, isRecommended: true)] }
        let cannotWrite = reasons.contains { [.patientArchived, .patientRemoved, .unverifiedBase, .olderEntityVersion, .noteIDInUse].contains($0) }
        var actions: [Action] = [.reviewPatientOnMacFirst]
        if !reasons.contains(.olderEntityVersion) { actions.append(.keepMacVersion) }
        if !cannotWrite {
            if !reasons.contains(.entityUnavailable) { actions.append(.applyIPhoneChange) }
            let newID = candidate.item.id.uuidString.lowercased()
            if case .updateDiaryNote = candidate.item.change, candidate.mac?.recentNotes.contains(where: { $0.id == newID }) == false {
                actions.append(.keepBothAsSeparateDiaryNote)
            }
        }
        actions.append(.discardIPhoneDraft)
        let recommendBoth = actions.contains(.keepBothAsSeparateDiaryNote) && !reasons.contains(.clinicalContextChanged)
        let recommended: Action = recommendBoth ? .keepBothAsSeparateDiaryNote : .reviewPatientOnMacFirst
        return actions.map { .init(action: $0, isRecommended: $0 == recommended) }
    }
}
