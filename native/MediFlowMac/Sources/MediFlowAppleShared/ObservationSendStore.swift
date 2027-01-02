import CryptoKit
import Foundation
import MediFlowCore

struct ObservationCreateIntent: Codable, Equatable {
    let patientId: String
    let ambulatoryId: String?
    let code: String
    let display: String
    let unitCode: String
    let value: String
    let observedAt: Date
    let notes: String?

    private var observedMinute: Double { (observedAt.timeIntervalSince1970 / 60).rounded(.down) }

    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.patientId == rhs.patientId && lhs.ambulatoryId == rhs.ambulatoryId && lhs.code == rhs.code
            && lhs.display == rhs.display && lhs.unitCode == rhs.unitCode && lhs.value == rhs.value
            && lhs.observedMinute == rhs.observedMinute && lhs.notes == rhs.notes
    }
}

struct ObservationSend: Codable {
    enum Outcome: String, Codable { case notRegistered, uncertain, conflict, confirmed }
    let intent: ObservationCreateIntent
    let id: String
    let sealedNotes: String?
    var outcome = Outcome.notRegistered
    var precedesThisForm = false

    var isUnresolved: Bool { outcome == .uncertain || outcome == .conflict }
    var canBeResent: Bool { outcome == .notRegistered || outcome == .uncertain }
    var payload: HomeBaseObservationCreatePayload {
        HomeBaseObservationCreatePayload(id: id, code: intent.code, display: intent.display, unitCode: intent.unitCode,
            value: intent.value, observedAt: intent.observedAt, notes: sealedNotes)
    }
    var fromEarlierForm: Self {
        var send = self
        send.precedesThisForm = true
        return send
    }
}

struct ObservationSendContext {
    let serverURL: String
    let tlsPin: String
    let pairedClientID: String
    let pairedTokenDigest: Data
    let archiveGeneration: String
    let operatorID: String
    let ambulatoryID: String?
    let patientID: String

    init?(configuration: HomeBaseConnectionConfiguration, credentials: HomeBasePairedCredentials,
          archiveGeneration: String?, operatorID: String?, ambulatoryID: String?, patientID: String?) {
        guard let server = try? configuration.serverURL(), var parts = URLComponents(url: server, resolvingAgainstBaseURL: false),
              let archiveGeneration, !archiveGeneration.isEmpty, let operatorID, !operatorID.isEmpty,
              let patientID, !patientID.isEmpty else { return nil }
        parts.scheme = parts.scheme?.lowercased()
        parts.host = parts.host?.lowercased()
        guard let serverURL = parts.string else { return nil }
        self.serverURL = serverURL
        tlsPin = configuration.normalizedTLSPin
        pairedClientID = credentials.clientId
        pairedTokenDigest = Data(SHA256.hash(data: Data(credentials.clientToken.utf8)))
        self.archiveGeneration = archiveGeneration
        self.operatorID = operatorID
        self.ambulatoryID = ambulatoryID
        self.patientID = patientID
    }
}

struct ObservationSendRecord: Codable {
    var sends: [ObservationSend] = []
    var hasUnreadableSends = false
    var isEmpty: Bool { sends.isEmpty && !hasUnreadableSends }
}

struct ObservationSendStore {
    private let files: MobileVisitStore

    init(directory: URL) {
        files = MobileVisitStore(directory: directory.appendingPathComponent("ObservationSends", isDirectory: true))
    }

    func fileURL(for context: ObservationSendContext, masterKey: SymmetricKey) throws -> URL {
        try files.sealedURL(prefix: "observation", fields: [
            "MediFlow.observation-sends.v1", context.serverURL, context.tlsPin, context.pairedClientID,
            context.pairedTokenDigest.base64EncodedString(), context.archiveGeneration, context.operatorID,
            context.ambulatoryID, context.patientID], masterKey: masterKey)
    }

    func read(at url: URL, key: SymmetricKey) -> ObservationSendRecord {
        do {
            return try files.readSealed(ObservationSendRecord.self, at: url, key: key)
        } catch CocoaError.fileReadNoSuchFile {
            return ObservationSendRecord()
        } catch {
            return ObservationSendRecord(hasUnreadableSends: true)
        }
    }

    func replace(_ previous: ObservationSendRecord, with next: ObservationSendRecord, at url: URL, key: SymmetricKey) throws {
        let stored = read(at: url, key: key)
        let owned = Set((previous.sends + next.sends).map(\.id))
        let record = ObservationSendRecord(
            sends: stored.sends.filter { !owned.contains($0.id) } + next.sends,
            hasUnreadableSends: next.hasUnreadableSends || (stored.hasUnreadableSends && !previous.hasUnreadableSends))
        if record.isEmpty { try files.removeSealed(at: url) } else { try files.replaceSealed(record, at: url, key: key) }
    }
}
