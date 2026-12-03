import Foundation

public enum MobilePatientContactField: String, Codable, CaseIterable, Sendable {
    case phone, address, caregiver

    var label: String {
        switch self {
        case .phone: return "Telefono"
        case .address: return "Indirizzo"
        case .caregiver: return "Persona di riferimento"
        }
    }

    func value(in patient: MobilePatientSnapshotRecord?) -> String? {
        switch self {
        case .phone: return patient?.phone
        case .address: return patient?.address
        case .caregiver: return patient?.caregiver
        }
    }
}

public enum MobileOfflineChange: Codable, Equatable, Sendable {
    case newDiaryNote(text: String)
    case updateDiaryNote(id: String, text: String)
    case updatePatientContacts([MobilePatientContactField: String])
    case updateTherapyNote(id: String, note: String)
    case updateCheckupStatus(id: String, status: String)

    public enum EntityType: String, Codable, Sendable { case patient, entry, therapy, checkup }

    public var entityType: EntityType {
        switch self {
        case .newDiaryNote, .updateDiaryNote: return .entry
        case .updatePatientContacts: return .patient
        case .updateTherapyNote: return .therapy
        case .updateCheckupStatus: return .checkup
        }
    }

    func entityID(patientID: String, itemID: UUID) -> String {
        switch self {
        case .newDiaryNote: return itemID.uuidString.lowercased()
        case .updatePatientContacts: return patientID
        case .updateDiaryNote(let id, _), .updateCheckupStatus(let id, _), .updateTherapyNote(let id, _): return id
        }
    }

    func version(in patient: MobilePatientSnapshotRecord) -> Int? {
        switch self {
        case .newDiaryNote, .updatePatientContacts: return patient.version
        case .updateDiaryNote(let id, _): return patient.recentNotes.first { $0.id == id && !$0.isExcerpt }?.version
        case .updateTherapyNote(let id, _): return patient.activeTherapies.first { $0.id == id }?.version
        case .updateCheckupStatus(let id, _): return patient.checkups.first { $0.id == id }?.version
        }
    }

    var diaryText: String? {
        switch self {
        case .newDiaryNote(let text), .updateDiaryNote(_, let text): return text
        default: return nil
        }
    }

    var isValid: Bool {
        switch self {
        case .updatePatientContacts(let fields): return !fields.isEmpty && fields.values.allSatisfy { $0.count <= 100_000 }
        case .newDiaryNote(let text), .updateDiaryNote(_, let text):
            return !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && text.count <= 100_000
        case .updateTherapyNote(_, let note): return note.count <= 100_000
        case .updateCheckupStatus(_, let status): return validMobileID(status)
        }
    }
}

public struct MobileOfflineOutboxItem: Codable, Equatable, Identifiable, Sendable {
    public enum State: String, Codable, Sendable {
        case pending, needsResolution, applied, discarded

        public var isOpen: Bool { self == .pending || self == .needsResolution }
    }

    public let id: UUID
    public let context: MobileSnapshotContext
    public let patientID: String
    public let patientLabel: String
    public let baseVersion: Int
    public let baseSnapshotDigest: Data
    public let change: MobileOfflineChange
    public let capturedAt: Date
    public internal(set) var state: State
    public internal(set) var submission: MobileOfflineMacWrite?
    public internal(set) var attempt = 0

    public var entityType: MobileOfflineChange.EntityType { change.entityType }
    public var entityID: String { change.entityID(patientID: patientID, itemID: id) }

    public init(id: UUID = UUID(), patientID: String, change: MobileOfflineChange, capturedAt: Date,
                snapshot: MobileOfflineSnapshot) throws {
        guard snapshot.isValid, let patient = snapshot.patients[patientID], !patient.isArchived, patient.deletedAt == nil,
              [.fresh, .aging].contains(snapshot.freshness(at: capturedAt)), let version = change.version(in: patient) else {
            throw MobileOfflineError.invalidOutbox
        }
        self.id = id
        context = snapshot.context
        self.patientID = patientID
        patientLabel = [patient.firstName, patient.lastName].filter { !$0.isEmpty }.joined(separator: " ")
        baseVersion = version
        baseSnapshotDigest = patient.contentDigest
        self.change = change
        self.capturedAt = capturedAt
        state = .pending
        guard isValid else { throw MobileOfflineError.invalidOutbox }
    }

    var isValid: Bool {
        guard context.isValid, validMobileID(patientID), validMobileID(entityID), baseVersion > 0,
              attempt >= 0, baseSnapshotDigest.count == 32, change.isValid, capturedAt.timeIntervalSinceReferenceDate.isFinite else { return false }
        if let submission {
            return (state == .pending || state == .applied) && submission.matches(draft: self)
        }
        return state != .applied
    }

    func hasSameDraft(as other: Self) -> Bool {
        var copy = self
        copy.attempt = other.attempt
        copy.state = other.state
        copy.submission = other.submission
        return copy == other
    }
}

public struct MobileOfflineMacWrite: Codable, Equatable, Sendable {
    public let idempotencyKey: UUID
    public let attempt: Int
    public let context: MobileSnapshotContext
    public let patientID: String
    public let change: MobileOfflineChange
    public let expectedVersion: Int
    public let expectedPatientVersion: Int
    public let reviewedPatientDigest: Data
    public var entityID: String { change.entityID(patientID: patientID, itemID: idempotencyKey) }

    fileprivate func matches(draft: MobileOfflineOutboxItem) -> Bool {
        let separateNote = draft.change.diaryText.map { MobileOfflineChange.newDiaryNote(text: $0) }
        return idempotencyKey == draft.id && attempt == draft.attempt && attempt > 0 && context == draft.context && patientID == draft.patientID
            && (change == draft.change || change == separateNote) && expectedVersion > 0
            && expectedPatientVersion > 0 && reviewedPatientDigest.count == 32
    }
}

public struct MobileOfflineVaultState: Codable, Equatable, Sendable {
    public internal(set) var snapshot: MobileOfflineSnapshot
    public private(set) var outbox: [MobileOfflineOutboxItem]

    public init(snapshot: MobileOfflineSnapshot, outbox: [MobileOfflineOutboxItem] = []) throws {
        guard snapshot.isValid else { throw MobileOfflineError.invalidSnapshot }
        self.snapshot = snapshot
        self.outbox = []
        let items = Dictionary(grouping: outbox, by: \.id)
        guard items.values.allSatisfy({ group in group.allSatisfy { $0 == group.first } }) else { throw MobileOfflineError.duplicateItem }
        var seen = Set<UUID>()
        self.outbox = outbox.filter { seen.insert($0.id).inserted }
        guard isValid else { throw MobileOfflineError.invalidOutbox }
    }

    public var isValid: Bool {
        snapshot.isValid && Set(outbox.map(\.id)).count == outbox.count
            && outbox.allSatisfy { $0.isValid && $0.context == snapshot.context }
    }

    public mutating func enqueue(_ item: MobileOfflineOutboxItem) throws {
        guard item.isValid, item.context == snapshot.context else { throw MobileOfflineError.invalidOutbox }
        if let existing = outbox.first(where: { $0.id == item.id }) {
            guard existing.hasSameDraft(as: item) else { throw MobileOfflineError.duplicateItem }
            return
        }
        guard item.state == .pending, item.attempt == 0, item.submission == nil, let base = snapshot.patients[item.patientID],
              base.contentDigest == item.baseSnapshotDigest, item.change.version(in: base) == item.baseVersion else {
            throw MobileOfflineError.invalidOutbox
        }
        outbox.append(item)
    }

    mutating func replace(_ item: MobileOfflineOutboxItem) throws {
        guard let index = outbox.firstIndex(where: { $0.id == item.id }), outbox[index].hasSameDraft(as: item),
              item.isValid else { throw MobileOfflineError.invalidOutbox }
        outbox[index] = item
    }

    public func preservesOutbox(of previous: Self) -> Bool {
        let next = Dictionary(grouping: outbox, by: \.id)
        return previous.outbox.allSatisfy { old in
            guard let item = next[old.id]?.first, old.hasSameDraft(as: item) else { return false }
            if !old.state.isOpen { return item == old }
            if item.state.isOpen, previous.snapshot.patients[old.patientID]?.contentDigest != snapshot.patients[old.patientID]?.contentDigest {
                return false
            }
            if let submitted = old.submission {
                return item.attempt == old.attempt && ((item.submission == submitted && (item.state == .pending || item.state == .applied))
                    || (item.submission == nil && item.state == .needsResolution))
            }
            if item.submission != nil {
                return old.attempt < Int.max && item.attempt == old.attempt + 1 && item.state == .pending
            }
            return item.attempt == old.attempt && item.state != .applied
        }
    }
}
