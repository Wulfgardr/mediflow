import Crypto
import Foundation

public struct MobileSnapshotContext: Codable, Equatable, Sendable {
    public let serverURL: String
    public let tlsPin: String
    public let pairedClientID: String
    public let pairedTokenDigest: Data
    public let archiveGeneration: String
    public let operatorID: String
    public let ambulatoryID: String?

    public init(serverURL: String, tlsPin: String, pairedClientID: String, pairedTokenDigest: Data,
                archiveGeneration: String, operatorID: String, ambulatoryID: String?) {
        self.serverURL = serverURL
        self.tlsPin = HomeBaseConnectionConfiguration(tlsPin: tlsPin).normalizedTLSPin
        self.pairedClientID = pairedClientID
        self.pairedTokenDigest = pairedTokenDigest
        self.archiveGeneration = archiveGeneration
        self.operatorID = operatorID
        self.ambulatoryID = ambulatoryID
    }

    public var isValid: Bool {
        guard let url = URLComponents(string: serverURL), url.scheme?.lowercased() == "https",
              let host = url.host, !host.isEmpty, url.user == nil, url.password == nil,
              url.query == nil, url.fragment == nil, tlsPin.utf8.count == 64,
              tlsPin.utf8.allSatisfy({ (48...57).contains($0) || (97...102).contains($0) }) else { return false }
        return pairedTokenDigest.count == 32 && [pairedClientID, archiveGeneration, operatorID].allSatisfy(validMobileID)
            && ambulatoryID.map(validMobileID) != false
    }
}

func validMobileID(_ value: String) -> Bool {
    !value.isEmpty && value == value.trimmingCharacters(in: .whitespacesAndNewlines)
}

public enum MobileOfflineError: Error, Equatable {
    case invalidSnapshot, invalidInventory, invalidOutbox, duplicateItem, staleReview, unavailableAction, awaitingReceipt
}

public struct MobilePatientSnapshotRecord: Codable, Equatable, Identifiable, Sendable {
    public struct Therapy: Codable, Equatable, Identifiable, Sendable {
        public let id: String
        public var version: Int
        public var updatedAt: Date
        public var drugName: String
        public var dosage: String
        public var note: String?

        public init(id: String, version: Int, updatedAt: Date, drugName: String, dosage: String, note: String? = nil) {
            self.id = id
            self.version = version
            self.updatedAt = updatedAt
            self.drugName = drugName
            self.dosage = dosage
            self.note = note
        }
    }

    public struct Checkup: Codable, Equatable, Identifiable, Sendable {
        public let id: String
        public var version: Int
        public var updatedAt: Date
        public var title: String
        public var date: Date
        public var status: String

        public init(id: String, version: Int, updatedAt: Date, title: String, date: Date, status: String) {
            self.id = id
            self.version = version
            self.updatedAt = updatedAt
            self.title = title
            self.date = date
            self.status = status
        }
    }

    public struct DiaryNote: Codable, Equatable, Identifiable, Sendable {
        public let id: String
        public var version: Int
        public var updatedAt: Date
        public var text: String
        public var isExcerpt: Bool

        public init(id: String, version: Int, updatedAt: Date, text: String, isExcerpt: Bool = false) {
            self.id = id
            self.version = version
            self.updatedAt = updatedAt
            self.text = text
            self.isExcerpt = isExcerpt
        }
    }

    public let id: String
    public var version: Int
    public var updatedAt: Date
    public var isArchived = false
    public var deletedAt: Date?
    public var firstName: String
    public var lastName: String
    public var phone: String?
    public var address: String?
    public var caregiver: String?
    public var allergies: String?
    public var diagnoses: String?
    public var activeTherapies: [Therapy] = []
    public var checkups: [Checkup] = []
    public var recentNotes: [DiaryNote] = []

    public init(id: String, version: Int, updatedAt: Date, firstName: String, lastName: String) {
        self.id = id
        self.version = version
        self.updatedAt = updatedAt
        self.firstName = firstName
        self.lastName = lastName
    }

    public var contentDigest: Data {
        var digest = SnapshotDigest()
        digest.append(["MediFlow.patient-snapshot.v1", id, String(version), updatedAt.snapshotBits, isArchived ? "1" : "0",
                       deletedAt?.snapshotBits, firstName, lastName, phone, address, caregiver, allergies, diagnoses])
        for row in activeTherapies.sorted(by: { $0.id < $1.id }) {
            digest.append(["therapy", row.id, String(row.version), row.updatedAt.snapshotBits, row.drugName, row.dosage, row.note])
        }
        for row in checkups.sorted(by: { $0.id < $1.id }) {
            digest.append(["checkup", row.id, String(row.version), row.updatedAt.snapshotBits, row.title, row.date.snapshotBits, row.status])
        }
        for row in recentNotes.sorted(by: { $0.id < $1.id }) {
            digest.append(["entry", row.id, String(row.version), row.updatedAt.snapshotBits, row.isExcerpt ? "excerpt" : "full", row.text])
        }
        return Data(digest.hash.finalize())
    }

    func hasEarlierRevision(than previous: Self) -> Bool {
        func regressed<T: Identifiable>(_ current: [T], _ old: [T], version: (T) -> Int) -> Bool {
            let versions = Dictionary(old.map { ($0.id, version($0)) }, uniquingKeysWith: max)
            return current.contains { row in versions[row.id].map { version(row) < $0 } == true }
        }
        return version < previous.version || regressed(recentNotes, previous.recentNotes, version: { $0.version })
            || regressed(activeTherapies, previous.activeTherapies, version: { $0.version })
            || regressed(checkups, previous.checkups, version: { $0.version })
    }

    var isValid: Bool {
        validMobileID(id) && version > 0 && updatedAt.isFinite && deletedAt?.isFinite != false
            && Set(activeTherapies.map(\.id)).count == activeTherapies.count
            && activeTherapies.allSatisfy { validMobileID($0.id) && $0.version > 0 && $0.updatedAt.isFinite }
            && Set(checkups.map(\.id)).count == checkups.count
            && checkups.allSatisfy { validMobileID($0.id) && $0.version > 0 && $0.updatedAt.isFinite && $0.date.isFinite }
            && Set(recentNotes.map(\.id)).count == recentNotes.count
            && recentNotes.allSatisfy { validMobileID($0.id) && $0.version > 0 && $0.updatedAt.isFinite }
    }
}

private struct SnapshotDigest {
    var hash = SHA256()

    mutating func append(_ fields: [String?]) {
        for field in fields {
            var length = (field.map { UInt64($0.utf8.count) } ?? UInt64.max).bigEndian
            withUnsafeBytes(of: &length) { hash.update(bufferPointer: $0) }
            if let field { hash.update(data: Data(field.utf8)) }
        }
    }
}

private extension Date {
    var snapshotBits: String { String(timeIntervalSinceReferenceDate.bitPattern, radix: 16) }
    var isFinite: Bool { timeIntervalSinceReferenceDate.isFinite }
}

public struct MobileSnapshotPatientRevision: Equatable, Sendable {
    public let id: String
    public let version: Int
    public let updatedAt: Date
    public let deletedAt: Date?

    public let clinicalRevisionDigest: Data?

    public init(id: String, version: Int, updatedAt: Date, deletedAt: Date? = nil, clinicalRevisionDigest: Data? = nil) {
        self.id = id
        self.version = version
        self.updatedAt = updatedAt
        self.deletedAt = deletedAt
        self.clinicalRevisionDigest = clinicalRevisionDigest
    }

    public struct ClinicalRow: Equatable, Sendable {
        public let id: String
        public let version: Int
        public let updatedAt: Date

        public init(id: String, version: Int, updatedAt: Date) {
            self.id = id
            self.version = version
            self.updatedAt = updatedAt
        }
    }

    public static func clinicalDigest(therapies: [ClinicalRow], checkups: [ClinicalRow], notes: [ClinicalRow]) throws -> Data {
        for rows in [therapies, checkups, notes] {
            guard Set(rows.map(\.id)).count == rows.count,
                  rows.allSatisfy({ validMobileID($0.id) && $0.version > 0 && $0.updatedAt.isFinite }) else { throw MobileOfflineError.invalidInventory }
        }
        return digest(therapies: therapies, checkups: checkups, notes: notes)
    }

    private static func digest(therapies: [ClinicalRow], checkups: [ClinicalRow], notes: [ClinicalRow]) -> Data {
        var digest = SnapshotDigest()
        for (type, rows) in [("therapy", therapies), ("checkup", checkups), ("entry", notes)] {
            for row in rows.sorted(by: { $0.id < $1.id }) {
                digest.append([type, row.id, String(row.version), row.updatedAt.snapshotBits])
            }
        }
        return Data(digest.hash.finalize())
    }

    public init(_ patient: MobilePatientSnapshotRecord) {
        let stamp = Self.digest(therapies: patient.activeTherapies.map { ClinicalRow(id: $0.id, version: $0.version, updatedAt: $0.updatedAt) },
                                checkups: patient.checkups.map { ClinicalRow(id: $0.id, version: $0.version, updatedAt: $0.updatedAt) },
                                notes: patient.recentNotes.map { ClinicalRow(id: $0.id, version: $0.version, updatedAt: $0.updatedAt) })
        self.init(id: patient.id, version: patient.version, updatedAt: patient.updatedAt, deletedAt: patient.deletedAt, clinicalRevisionDigest: stamp)
    }
}

public struct MobileOfflineSnapshot: Codable, Equatable, Sendable {
    public enum Freshness: String, Equatable, Sendable { case fresh, aging, expired, clockMovedBackwards }

    public struct IncrementalFetchPlan: Equatable, Sendable {
        public let toFetch: [String]
        public let toRemove: [String]
        public let unchanged: [String]
    }

    public static let maximumRetention: TimeInterval = 7 * 86_400
    public let schemaVersion: Int
    public let context: MobileSnapshotContext
    public let capturedAt: Date
    public let lastVerifiedAt: Date
    public let retentionSeconds: TimeInterval
    public private(set) var patients: [String: MobilePatientSnapshotRecord]

    public init(context: MobileSnapshotContext, capturedAt: Date, lastVerifiedAt: Date,
                retentionSeconds: TimeInterval = maximumRetention, patients: [MobilePatientSnapshotRecord]) throws {
        schemaVersion = 1
        self.context = context
        self.capturedAt = capturedAt
        self.lastVerifiedAt = lastVerifiedAt
        self.retentionSeconds = retentionSeconds
        self.patients = [:]
        for patient in patients {
            guard self.patients.updateValue(patient, forKey: patient.id) == nil else { throw MobileOfflineError.invalidSnapshot }
        }
        guard isValid else { throw MobileOfflineError.invalidSnapshot }
    }

    public var isValid: Bool {
        schemaVersion == 1 && context.isValid && capturedAt.isFinite && lastVerifiedAt.isFinite && lastVerifiedAt >= capturedAt
            && retentionSeconds > 0 && retentionSeconds <= Self.maximumRetention
            && patients.allSatisfy { $0.key == $0.value.id && $0.value.isValid }
    }

    public func freshness(at now: Date) -> Freshness {
        guard now.isFinite, now >= lastVerifiedAt, now >= capturedAt else { return .clockMovedBackwards }
        let age = now.timeIntervalSince(lastVerifiedAt)
        if age >= retentionSeconds { return .expired }
        return age < 86_400 ? .fresh : .aging
    }

    public func computeIncrementalFetchPlan(completeInventory: [MobileSnapshotPatientRevision]) throws -> IncrementalFetchPlan {
        var seen = Set<String>()
        var fetch = [String]()
        var remove = Set(patients.keys)
        var unchanged = [String]()
        for revision in completeInventory {
            guard validMobileID(revision.id), revision.version > 0, revision.updatedAt.isFinite,
                  revision.deletedAt?.isFinite != false, revision.clinicalRevisionDigest.map({ $0.count == 32 }) != false,
                  seen.insert(revision.id).inserted else { throw MobileOfflineError.invalidInventory }
            guard revision.deletedAt == nil else { continue }
            remove.remove(revision.id)
            if let patient = patients[revision.id], patient.deletedAt == nil, patient.version == revision.version,
               patient.updatedAt == revision.updatedAt,
               revision.clinicalRevisionDigest.map({ $0 == MobileSnapshotPatientRevision(patient).clinicalRevisionDigest }) != false {
                unchanged.append(revision.id)
            } else {
                fetch.append(revision.id)
            }
        }
        return IncrementalFetchPlan(toFetch: fetch.sorted(), toRemove: remove.sorted(), unchanged: unchanged.sorted())
    }

    mutating func refreshPatient(_ id: String, from live: MobilePatientSnapshotRecord?) {
        patients[id] = live?.deletedAt == nil ? live : nil
    }
}
