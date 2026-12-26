import Combine
import CryptoKit
import Foundation
import MediFlowCore

@MainActor
final class MobileVisitModel: ObservableObject {
    @Published private(set) var dossiers: [MobileVisitDossier] = []
    @Published private(set) var retainedNoteIDs: [UUID] = []
    @Published private(set) var retainedNotes: [MobileVisitRetainedNote] = []
    @Published private(set) var selectedNote: MobileVisitRetainedNote?
    @Published private(set) var selected: MobileVisitDossier?
    @Published private(set) var noteText = ""
    @Published private(set) var errorMessage: String?
    @Published private(set) var statusMessage: String?
    private enum Activity { case unlocking, preparing, reviewing, importing }
    @Published private var activity: Activity?
    var isBusy: Bool { activity != nil }
    @Published private(set) var isUnlocked = false
    @Published private(set) var onlineReview: MobileVisitDossier?
    let store: MobileVisitStore
    private let unlocker: any MobileVisitUnlocking
    private let now: () -> Date
    private var key: SymmetricKey?
    private var records: [MobileVisitRecord] = []
    private var unavailableDossierIDs: Set<UUID> = []
    private var epoch = UUID()
    private var selectedID: UUID?
    private var openings = 0
    private(set) var reopenedSubmission: String?
    private var reviewID: UUID?
    private var reviewedRevision: Int?

    init(store: MobileVisitStore, unlocker: any MobileVisitUnlocking, now: @escaping () -> Date = Date.init) {
        self.store = store
        self.unlocker = unlocker
        self.now = now
    }

    var hasStoredVisits: Bool { store.exists }

    func lock() {
        epoch = UUID()
        unlocker.invalidate()
        key = nil
        records = []
        unavailableDossierIDs = []
        dossiers = []
        retainedNoteIDs = []
        retainedNotes = []
        selectedNote = nil
        selected = nil
        selectedID = nil
        reopenedSubmission = nil
        noteText = ""
        onlineReview = nil
        reviewID = nil
        reviewedRevision = nil
        isUnlocked = false
        activity = nil
        errorMessage = nil
        statusMessage = nil
    }

    func cancelPendingWork() {
        epoch = UUID()
        onlineReview = nil
        reviewID = nil
        reviewedRevision = nil
        activity = nil
    }

    func authorizeDiary() async throws -> SymmetricKey {
        guard activity != .preparing else { throw MobileVisitError.preparingVisit }
        guard !isBusy, hasStoredVisits else { throw MobileVisitError.archiveUnavailable }
        let ticket = epoch
        let key = try await unlocker.unlock(createIfMissing: false)
        guard ticket == epoch, !Task.isCancelled else { throw MobileVisitError.locked }
        guard (try? store.read(key: key))?.isEmpty == false else { throw MobileVisitError.archiveUnavailable }
        return key
    }

    func unlock() async {
        guard !isBusy else { return }
        let ticket = epoch
        activity = .unlocking
        defer { if ticket == epoch { activity = nil } }
        do {
            let key = try await unlocker.unlock(createIfMissing: false)
            guard ticket == epoch, !Task.isCancelled else { return }
            records = try store.read(key: key)
            self.key = key
            isUnlocked = true
            errorMessage = nil
            refreshPresentation()
        } catch { if ticket == epoch { show(error) } }
    }

    func prepare(patientID: String, online: any MobileVisitOnlineReading, consent: Bool) async {
        guard consent, !isBusy else { return }
        let ticket = epoch
        let opening = openings
        activity = .preparing
        defer { if ticket == epoch { activity = nil } }
        do {
            let dossier = try await online.acquire(patientID: patientID, forImport: false)
            guard ticket == epoch, !Task.isCancelled else { return }
            guard dossier.context.patientID == patientID, dossier.isReadable(at: now(), lastOpenedAt: dossier.acquiredAt) else {
                throw MobileVisitError.invalidContext
            }
            let localKey: SymmetricKey
            if let key { localKey = key }
            else { localKey = try await unlocker.unlock(createIfMissing: !store.exists) }
            guard ticket == epoch, !Task.isCancelled else { return }
            var saved = try store.read(key: localKey)
            let preparedID: UUID
            let visits = saved.indices.filter { saved[$0].dossier.context == dossier.context }
            guard !visits.contains(where: { saved[$0].pending }) else { throw MobileVisitError.pendingRegistration }
            guard !visits.contains(where: { !saved[$0].note.text.isEmpty && !saved[$0].confirmed }) else {
                throw MobileVisitError.unsavedVisit
            }
            if let index = visits.first(where: { saved[$0].note.text.isEmpty && saved[$0].registrations?.contains { $0.phase == .registered } != true }) {
                let old = saved[index]
                let replacement = MobileVisitDossier(id: old.id, context: dossier.context, patientName: dossier.patientName,
                    acquiredAt: dossier.acquiredAt, expiresAt: dossier.expiresAt, sections: dossier.sections,
                    omissions: dossier.omissions, person: dossier.person)
                var note = old.note
                note.context = dossier.context
                note.visitDate = nil
                saved[index] = MobileVisitRecord(dossier: replacement, note: note, preparationLoginDigest: online.loginDigest, lastOpenedAt: now(), registrations: old.registrations)
                preparedID = old.id
            } else {
                let note = MobileVisitNote(id: UUID(), context: dossier.context, text: "", revision: 0, updatedAt: now(), patientLabel: dossier.patientName)
                saved.append(MobileVisitRecord(dossier: dossier, note: note, preparationLoginDigest: online.loginDigest, lastOpenedAt: now()))
                preparedID = dossier.id
            }
            try store.write(saved, key: localKey)
            if opening == openings {
                selectedID = preparedID
                reopenedSubmission = nil
            }
            records = saved
            key = localKey
            isUnlocked = true
            errorMessage = nil
            refreshPresentation()
            statusMessage = "Copia salvata sul dispositivo."
        } catch { if ticket == epoch { show(error) } }
    }

    func closeDossier() {
        openings += 1
        reopenedSubmission = nil
        selectedID = nil
        onlineReview = nil
        reviewID = nil
        statusMessage = nil
        errorMessage = nil
        refreshPresentation()
    }

    func open(_ id: UUID) {
        do {
            guard let key, let index = records.firstIndex(where: { $0.id == id }) else { throw MobileVisitError.locked }
            openings += 1
            selectedID = id
            reopenedSubmission = records[index].registrations?.last(where: { $0.payload != nil || $0.phase == .registered })?.entryID
            onlineReview = nil
            reviewID = nil
            errorMessage = nil
            if records[index].dossier.isReadable(at: now(), lastOpenedAt: records[index].lastOpenedAt) {
                var saved = records
                saved[index].lastOpenedAt = now()
                do {
                    try store.write(saved, key: key)
                    records = saved
                    unavailableDossierIDs.remove(id)
                } catch {
                    unavailableDossierIDs.insert(id)
                    refreshPresentation()
                    throw error
                }
            }
            refreshPresentation()
        } catch { show(error) }
    }

    func text(for id: UUID) -> String {
        records.first { $0.id == id }?.note.text ?? ""
    }

    func canEditNote(_ id: UUID) -> Bool {
        guard let record = records.first(where: { $0.id == id }), key != nil else { return false }
        return (!record.pending && !record.confirmed) || (selectedID == id && reopenedSubmission != nil
            && reopenedSubmission == record.registrations?.last?.entryID)
    }

    private func editableVisit(_ id: UUID) -> MobileVisitRecord? {
        guard canEditNote(id), let record = records.first(where: { $0.id == id }) else {
            errorMessage = "Modifica non salvata. Riapri l’appunto originale."
            return nil
        }
        return record
    }

    func saveNote(_ text: String, for id: UUID) {
        guard let original = editableVisit(id), text != original.note.text else { return }
        do {
            guard text.count <= 100_000 else { throw MobileVisitError.tooLarge }
            let instant = now()
            try updateRecord(id) { record in
                guard record.note.visitDate != nil || record.note.text.isEmpty else { throw MobileVisitError.missingVisitDate }
                let keepsDate = record.sent && record.note.visitDate != nil
                if !keepsDate {
                    if text.isEmpty { record.note.visitDate = nil }
                    else if record.note.text.isEmpty {
                        record.note.visitDate = record.sentDate ?? Date(timeIntervalSince1970: floor(instant.timeIntervalSince1970))
                    }
                }
                record.note.text = text
                record.note.revision += 1
                record.note.updatedAt = instant
            }
            guard selectedID == id else { return }
            noteText = text
            onlineReview = nil
            reviewID = nil
            statusMessage = "Appunto salvato solo sul dispositivo."
            errorMessage = nil
        } catch { show(error) }
    }

    func setVisitDate(_ date: Date, for id: UUID) {
        guard let original = editableVisit(id) else { return }
        guard !original.note.text.isEmpty, !isBusy,
              original.registrations?.contains(where: { $0.noteRevision == original.note.revision && ($0.payload != nil || $0.phase == .registered) }) != true else {
            errorMessage = "Data non salvata. Controlla l’appunto originale."
            return
        }
        do {
            let instant = now()
            guard date <= instant else { throw MobileVisitError.futureVisitDate }
            let value = Date(timeIntervalSince1970: floor(date.timeIntervalSince1970))
            guard value != original.note.visitDate else { return }
            try updateRecord(id) { record in
                record.note.visitDate = value
                record.note.revision += 1
                record.note.updatedAt = instant
            }
            guard selectedID == id else { return }
            if reviewID == id { reviewedRevision = selectedNote?.revision }
            errorMessage = nil
        } catch { show(error) }
    }

    func settleDoubt(_ doubt: String, for id: UUID) {
        guard editableVisit(id) != nil else { return }
        do {
            try updateRecord(id) { record in record.note.doubts?.removeAll { $0 == doubt } }
            errorMessage = nil
        } catch { show(error) }
    }

    func checkExpiry() {
        let instant = now()
        let expired = records.map { !$0.dossier.isReadable(at: instant, lastOpenedAt: $0.lastOpenedAt) }
        let reviewExpired = onlineReview.map { !$0.isReadable(at: instant, lastOpenedAt: $0.acquiredAt) } ?? false
        if reviewExpired || expired != retainedNotes.map(\.dossierExpired) { refreshPresentation() }
    }

    func reviewOnline(id: UUID, freshLogin: (MobileVisitContext) async throws -> any MobileVisitOnlineReading) async {
        guard !isBusy, key != nil, let record = records.first(where: { $0.id == id }) else { return }
        let ticket = epoch
        let opening = openings
        onlineReview = nil
        reviewID = nil
        activity = .reviewing
        defer { if ticket == epoch { activity = nil } }
        do {
            let online = try await freshLogin(record.dossier.context)
            guard ticket == epoch, !Task.isCancelled else { return }
            guard online.loginDigest != record.preparationLoginDigest else { throw MobileVisitError.denied }
            let latest = try await online.acquire(patientID: record.dossier.context.patientID, forImport: true)
            guard ticket == epoch, !Task.isCancelled else { return }
            guard latest.context == record.dossier.context,
                  latest.isReadable(at: now(), lastOpenedAt: latest.acquiredAt) else { throw MobileVisitError.invalidContext }
            guard opening == openings else { return }
            selectedID = id
            reopenedSubmission = nil
            refreshPresentation()
            onlineReview = latest
            errorMessage = nil
            reviewID = id
            reviewedRevision = record.note.revision
            noteText = record.note.text
            statusMessage = latest.changeText(since: record.dossier) ?? "Sul Mac niente è cambiato."
        } catch { if ticket == epoch { show(error) } }
    }

    func importReviewedNote(confirmed: Bool, freshLogin: (MobileVisitContext) async throws -> any MobileVisitOnlineReading,
                            insertIntoOrdinaryComposer: (MobileVisitImport) throws -> Void) async {
        guard confirmed, !isBusy, let reviewed = onlineReview, let reviewID,
              let record = records.first(where: { $0.id == reviewID }), record.note.revision == reviewedRevision else { return }
        let ticket = epoch
        activity = .importing
        defer { if ticket == epoch { activity = nil } }
        do {
            let online = try await freshLogin(record.dossier.context)
            guard ticket == epoch, !Task.isCancelled else { return }
            guard online.loginDigest != record.preparationLoginDigest else { throw MobileVisitError.denied }
            let latest = try await online.acquire(patientID: record.dossier.context.patientID, forImport: true)
            guard ticket == epoch, !Task.isCancelled else { return }
            guard latest.context == record.dossier.context else { throw MobileVisitError.invalidContext }
            guard latest.isReadable(at: now(), lastOpenedAt: latest.acquiredAt), latest.hasSameSources(as: reviewed) else {
                onlineReview = nil
                self.reviewID = nil
                throw MobileVisitError.changed
            }
            guard self.reviewID == reviewID, selectedNote?.revision == reviewedRevision else { throw MobileVisitError.changed }
            let request = try prepareImport(recordID: reviewID)
            try insertIntoOrdinaryComposer(request)
            errorMessage = nil
            statusMessage = "Bozza pronta nel diario. Rivedila prima di registrarla."
            onlineReview = nil
            self.reviewID = nil
            noteText = ""
            selectedID = nil
            selected = nil
            selectedNote = nil
        } catch { if ticket == epoch { show(error) } }
    }

    func preparationDigest(for id: UUID) throws -> Data {
        guard key != nil, let record = records.first(where: { $0.id == id }) else { throw MobileVisitError.locked }
        return record.preparationLoginDigest
    }

    func context(for id: UUID) throws -> MobileVisitContext {
        guard key != nil, let record = records.first(where: { $0.id == id }) else { throw MobileVisitError.locked }
        return record.note.context
    }

    func prepareImport(recordID: UUID) throws -> MobileVisitImport {
        guard let record = records.first(where: { $0.id == recordID }), !record.note.text.isEmpty else { throw MobileVisitError.locked }
        let registrations = record.registrations ?? []
        guard !record.pending else { throw MobileVisitError.pendingRegistration }
        guard !registrations.contains(where: { $0.noteRevision == record.note.revision && $0.phase == .registered }) else {
            throw MobileVisitError.alreadyRegistered
        }
        guard record.note.openDoubts.isEmpty else { throw MobileVisitError.openDoubts }
        guard let date = record.note.visitDate else { throw MobileVisitError.missingVisitDate }
        guard date <= now() else { throw MobileVisitError.futureVisitDate }
        let registration = registrations.first(where: { $0.noteRevision == record.note.revision })
            ?? MobileVisitRegistration(entryID: UUID().uuidString, noteRevision: record.note.revision, phase: .draft)
        if !registrations.contains(where: { $0.entryID == registration.entryID }) {
            try updateRecord(recordID) { $0.registrations = registrations + [registration] }
        }
        return MobileVisitImport(recordID: recordID, noteID: record.note.id, revision: record.note.revision,
            entryID: registration.entryID, context: record.note.context, text: record.note.text, visitDate: date)
    }

    func registration(for binding: MobileVisitImport) throws -> MobileVisitRegistration {
        guard key != nil, let record = records.first(where: { $0.id == binding.recordID }), record.note.id == binding.noteID,
              record.note.context == binding.context,
              let registration = record.registrations?.first(where: { $0.entryID == binding.entryID && $0.noteRevision == binding.revision }) else {
            throw MobileVisitError.invalidContext
        }
        return registration
    }

    func beginSubmission(_ binding: MobileVisitImport, candidate: HomeBaseEntryCreatePayload, composerDigest: Data) throws -> HomeBaseEntryCreatePayload {
        let registration = try registration(for: binding)
        guard registration.phase == .draft, candidate.id == binding.entryID,
              (registration.payload != nil || records.first(where: { $0.id == binding.recordID })?.note.revision == binding.revision) else { throw MobileVisitError.changed }
        guard registration.composerDigest == nil || registration.composerDigest == composerDigest else { throw MobileVisitError.changed }
        let frozen = registration.payload ?? MobileVisitEntryPayload(candidate)
        guard frozen.date <= now() else { throw MobileVisitError.futureVisitDate }
        guard frozen.date == binding.visitDate else { throw MobileVisitError.changed }
        try updateRegistration(binding) {
            $0.payload = frozen
            $0.composerDigest = composerDigest
            $0.phase = .uncertain
        }
        return frozen.payload
    }

    func acknowledge(_ binding: MobileVisitImport, id: String, version: Int?) throws {
        guard id == binding.entryID, let version, version > 0 else { throw MobileVisitError.corrupt }
        try updateRegistration(binding) { $0.acknowledgedVersion = version }
    }

    func confirm(_ binding: MobileVisitImport, entry: HomeBaseEntrySummary) throws {
        let registration = try registration(for: binding)
        guard let payload = registration.payload, payload.matches(entry, patientID: binding.context.patientID),
              registration.acknowledgedVersion == nil || entry.version == registration.acknowledgedVersion else {
            throw MobileVisitError.changed
        }
        try updateRegistration(binding) {
            $0.phase = .registered
            $0.acknowledgedVersion = entry.version
            $0.confirmedAt = now()
        }
        statusMessage = records.first(where: { $0.id == binding.recordID })?.confirmed == true
            ? "Registrazione confermata sul Mac. L’appunto resta sul dispositivo."
            : "Ricevuta della versione precedente. Le modifiche successive non sono registrate."
    }

    func allowExplicitRetry(_ binding: MobileVisitImport) throws {
        let registration = try registration(for: binding)
        guard registration.phase != .registered, registration.payload != nil else { throw MobileVisitError.changed }
        if registration.phase != .draft {
            try updateRegistration(binding) { $0.phase = .draft }
        }
        statusMessage = "La voce non risulta sul Mac. Puoi riprovare: parte lo stesso testo."
    }

    func unresolvedImport(recordID: UUID) throws -> MobileVisitImport {
        guard let record = records.first(where: { $0.id == recordID }),
              let registration = record.registrations?.first(where: { $0.phase == .uncertain || ($0.phase == .draft && $0.payload != nil) }),
              let date = registration.payload?.date else {
            throw MobileVisitError.changed
        }
        return MobileVisitImport(recordID: recordID, noteID: record.note.id, revision: registration.noteRevision,
            entryID: registration.entryID, context: record.note.context, text: record.note.text, visitDate: date)
    }

    private func updateRegistration(_ binding: MobileVisitImport, _ change: (inout MobileVisitRegistration) throws -> Void) throws {
        _ = try registration(for: binding)
        try updateRecord(binding.recordID) { record in
            guard let index = record.registrations?.firstIndex(where: { $0.entryID == binding.entryID }) else { throw MobileVisitError.corrupt }
            try change(&record.registrations![index])
        }
    }

    private func updateRecord(_ id: UUID, _ change: (inout MobileVisitRecord) throws -> Void) throws {
        guard let key, let index = records.firstIndex(where: { $0.id == id }) else { throw MobileVisitError.locked }
        var saved = records
        try change(&saved[index])
        try store.write(saved, key: key)
        records = saved
        refreshPresentation()
    }

    private func refreshPresentation() {
        let instant = now()
        dossiers = records.filter { !unavailableDossierIDs.contains($0.id) && $0.dossier.isReadable(at: instant, lastOpenedAt: $0.lastOpenedAt) }.map(\.dossier)
        retainedNoteIDs = records.filter { !$0.note.text.isEmpty || $0.pending }.map(\.id)
        retainedNotes = records.map { record in
            let expired = !record.dossier.isReadable(at: instant, lastOpenedAt: record.lastOpenedAt)
            let person = expired ? record.dossier.person?.identity : record.dossier.person
            let allergies: MobileVisitAllergies = expired ? .unknown(MobileVisitAllergies.expiredText) : .init(record.dossier.allergies)
            return MobileVisitRetainedNote(id: record.id, label: record.note.patientLabel ?? record.note.context.patientID,
                preview: record.note.preview, status: record.status, context: record.note.context, revision: record.note.revision, updatedAt: record.note.updatedAt, visitDate: record.note.visitDate,
                dossierExpired: expired,
                registrations: record.registrations ?? [], acquiredAt: record.dossier.acquiredAt, expiresAt: record.dossier.expiresAt,
                person: person, allergies: allergies, doubts: record.note.openDoubts)
        }
        selectedNote = retainedNotes.first(where: { $0.id == selectedID })
        if let selectedID, let record = records.first(where: { $0.id == selectedID }) {
            selected = !unavailableDossierIDs.contains(record.id) && record.dossier.isReadable(at: instant, lastOpenedAt: record.lastOpenedAt) ? record.dossier : nil
            if onlineReview == nil { noteText = record.note.text }
        } else { selected = nil; if onlineReview == nil { noteText = "" } }
        if let onlineReview, !onlineReview.isReadable(at: instant, lastOpenedAt: onlineReview.acquiredAt) {
            self.onlineReview = nil
            reviewID = nil
            if selectedNote == nil { noteText = "" }
        }
    }

    private func show(_ error: Error) {
        errorMessage = (error as? MobileVisitError ?? .denied).localizedDescription
    }
}
