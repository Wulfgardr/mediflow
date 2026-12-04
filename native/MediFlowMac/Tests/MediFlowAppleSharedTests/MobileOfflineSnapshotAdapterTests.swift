import CryptoKit
import XCTest
@testable import MediFlowAppleShared

@MainActor
final class MobileOfflineSnapshotAdapterTests: XCTestCase {
    private let key = SymmetricKey(data: Data(repeating: 21, count: 32))
    private let credentials = HomeBasePairedCredentials(clientId: "device-synthetic", clientToken: "pairing-synthetic")
    private let time = Date(timeIntervalSince1970: 1_800_000_000)

    private func gateway(_ mode: String = "clinical", writer: (any MobileOfflineAtomicWriting)? = nil) throws -> LiveMobileOfflineHomeBaseGateway {
        let config = HomeBaseConnectionConfiguration(serverURLString: "https://127.0.0.1:3443/\(mode)", tlsPin: String(repeating: "a", count: 64))
        let context = MobileSnapshotContext(serverURL: try config.apiBaseURL().absoluteString, tlsPin: config.tlsPin,
            pairedClientID: credentials.clientId, pairedTokenDigest: Data(SHA256.hash(data: Data(credentials.clientToken.utf8))),
            archiveGeneration: "archive-synthetic", operatorID: "operator-synthetic", ambulatoryID: "scope-synthetic")
        let options = URLSessionConfiguration.ephemeral
        options.protocolClasses = [SnapshotWireProtocol.self]
        return try LiveMobileOfflineHomeBaseGateway(context: context, configuration: config, credentials: credentials,
            sessionCookie: "sid=synthetic", masterKey: key, isCurrent: { true }, session: URLSession(configuration: options), writer: writer)
    }

    private func plan(for gateway: LiveMobileOfflineHomeBaseGateway, text: String = "Annotazione sintetica") async throws -> MobileReconciliationMutationPlan {
        let record = try await gateway.fetchPatientSnapshotRecord(patientID: "p")
        let snapshot = try MobileOfflineSnapshot(context: gateway.context, capturedAt: time, lastVerifiedAt: time, patients: [record])
        let item = try MobileOfflineOutboxItem(patientID: record.id, change: .updateDiaryNote(id: "e", text: text), capturedAt: time, snapshot: snapshot)
        let report = MobileReconciliationEngine.reconcile(snapshot: snapshot, outbox: [item], livePatients: [record])
        return try MobileReconciliationEngine.confirmSend(XCTUnwrap(report.readyToSendToMac.first), snapshot: snapshot, outbox: [item])
    }

    func testAuthenticatedHTTPProjectionIncludesOnlyCompactReadableClinicalDataAndTheIndependentStampsMatch() async throws {
        let live = try gateway()
        try await live.verifyAuthority()
        let index = try await live.fetchPatientIndex()
        XCTAssertEqual(index.map(\.id), ["p"])
        XCTAssertNil(index.first?.clinicalRevisionDigest)
        let record = try await live.fetchPatientSnapshotRecord(patientID: "p")
        XCTAssertEqual(record.phone, "Recapito sintetico")
        XCTAssertEqual(record.diagnoses, #"["Diagnosi sintetica"]"#)
        XCTAssertEqual(record.allergies, #"["Allergia sintetica"]"#)
        XCTAssertEqual(record.activeTherapies.map(\.drugName), ["Terapia sintetica"])
        XCTAssertEqual(record.checkups.map(\.title), ["Controllo sintetico"])
        XCTAssertEqual(record.recentNotes.map(\.text), ["Testo intero del diario sintetico"])
        XCTAssertEqual(record.recentNotes.map(\.isExcerpt), [false])
        let stamp = try await live.fetchClinicalRevision(patientID: "p")
        XCTAssertEqual(stamp, MobilePatientIndexEntry(record).clinicalRevisionDigest)
        let compact = try JSONEncoder().encode(record)
        for excluded in ["artefatto escluso", "allegato escluso", "ENC:", "terapia sospesa", "controllo concluso"] {
            XCTAssertNil(compact.range(of: Data(excluded.utf8)))
        }
    }

    func testUnreadableAllergyAndPossiblyTruncatedTherapiesDoNotBecomeEmptyClinicalFields() async throws {
        for (mode, expected) in [("locked", MobileOfflineSyncError.unreadableField("Allergie")),
                                 ("missing", .missingField("Allergie")), ("partial", .incompleteCollection("le terapie")),
                                 ("mixed", .incompleteInventory)] {
            let live = try gateway(mode)
            do { _ = try await live.fetchPatientSnapshotRecord(patientID: "p"); XCTFail("Dati incompleti accettati") }
            catch { XCTAssertEqual(error as? MobileOfflineSyncError, expected) }
        }
        for mode in ["scope", "revoked"] {
            let wrong = try gateway(mode)
            do { try await wrong.verifyAuthority(); XCTFail("Autorità non corrispondente") }
            catch { XCTAssertEqual(error as? MobileOfflineSyncError, .authorityChanged) }
        }
    }

    func testPartialHTTPIndexAndPaginatedClinicalListsNeverAuthorizeRemoval() async throws {
        let partial = try gateway("range")
        do { _ = try await partial.fetchPatientIndex(); XCTFail("Indice HTTP 206 accettato") }
        catch { XCTAssertEqual(error as? MobileOfflineSyncError, .incompleteInventory) }
        let paged = try gateway("paged")
        do { _ = try await paged.fetchClinicalRevision(patientID: "p"); XCTFail("Prima pagina accettata come completa") }
        catch { XCTAssertEqual(error as? MobileOfflineSyncError, .incompleteInventory) }
    }

    func testCurrentMacRoutesCannotAcceptAnUnfencedWrite() async throws {
        let live = try gateway()
        let command = try await plan(for: live)
        XCTAssertFalse(live.supportsAtomicOutbox)
        do { _ = try await live.applyOutboxMutation(command); XCTFail("Scrittura priva di precondizioni") }
        catch { XCTAssertEqual(error as? MobileOfflineSyncError, .unavailableWrite) }
    }

    func testAtomicTransportGetsOnlyTheReviewedCommandAndRequiresAnExactReceipt() async throws {
        let transport = SnapshotReceiptTransport()
        let live = try gateway(writer: transport)
        let first = try await plan(for: live)
        let second = try await plan(for: live, text: "Seconda bozza sintetica")
        let write = try XCTUnwrap(first.sendToMac)
        transport.response = .init(command: write, decision: .applied(newVersion: 8))
        let applied = try await live.applyOutboxMutation(first)
        XCTAssertEqual(applied, .applied(newVersion: 8))
        XCTAssertEqual(transport.received, write)
        XCTAssertEqual(write.expectedVersion, 7)
        XCTAssertEqual(write.expectedPatientVersion, 3)
        transport.response = .init(command: try XCTUnwrap(second.sendToMac), decision: .applied(newVersion: 8))
        do { _ = try await live.receipt(for: write); XCTFail("Ricevuta di un’altra bozza accettata") }
        catch { XCTAssertEqual(error as? MobileOfflineSyncError, .unconfirmedReceipt) }
        transport.response = .init(command: write, decision: .versionConflict)
        let rejected = try await live.receipt(for: write)
        XCTAssertEqual(rejected, .versionConflict(liveRecord: nil))
        transport.failure = HomeBaseClientError.versionConflict(.init(error: "Conflitto sintetico", code: "VERSION_CONFLICT",
            entity: "entry", recordId: write.entityID, expectedVersion: 7, currentVersion: 8, currentUpdatedAt: nil,
            currentState: "active", currentSnapshot: nil))
        let conflict = try await live.applyOutboxMutation(first)
        XCTAssertEqual(conflict, .versionConflict(liveRecord: nil))
    }
}

@MainActor
private final class SnapshotReceiptTransport: MobileOfflineAtomicWriting {
    var received: MobileOfflineMacWrite?
    var response: MobileOfflineCommitReceipt?
    var failure: Error?

    func commit(_ write: MobileOfflineMacWrite, credentials: HomeBasePairedCredentials, sessionCookie: String) async throws -> MobileOfflineCommitReceipt {
        XCTAssertEqual(credentials.clientId, "device-synthetic")
        XCTAssertEqual(sessionCookie, "sid=synthetic")
        received = write
        if let failure { throw failure }
        return try XCTUnwrap(response)
    }

    func receipt(for write: MobileOfflineMacWrite, credentials: HomeBasePairedCredentials,
                 sessionCookie: String) async throws -> MobileOfflineCommitReceipt? { response }
}

private final class SnapshotWireProtocol: URLProtocol {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}

    override func startLoading() {
        do {
            guard let url = request.url, request.httpMethod == "GET",
                  request.value(forHTTPHeaderField: "x-mediflow-paired-client-id") == "device-synthetic",
                  request.value(forHTTPHeaderField: "x-mediflow-paired-client-token") == "pairing-synthetic",
                  request.value(forHTTPHeaderField: "Cookie") == (url.path.hasSuffix("/api/auth/profile") ? "sid=synthetic" : "sid=synthetic; ambulatory_id=scope-synthetic")
            else { throw HomeBaseClientError.contract }
            let data = try JSONSerialization.data(withJSONObject: object(for: url))
            let mode = url.pathComponents[1]
            let headers = mode == "paged" ? ["Link": #"</next>; rel="next""#] : [:]
            let response = HTTPURLResponse(url: url, statusCode: mode == "range" ? 206 : 200, httpVersion: nil, headerFields: headers)!
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: data)
            client?.urlProtocolDidFinishLoading(self)
        } catch { client?.urlProtocol(self, didFailWithError: error) }
    }

    private func object(for url: URL) throws -> Any {
        let stamp = "2026-01-02T03:04:05.000Z"
        let mode = url.pathComponents[1]
        switch "/" + url.pathComponents.dropFirst(2).joined(separator: "/") {
        case "/api/auth/profile":
            return ["operation": "account-profile.read.v1", "contractVersion": 1, "userId": "operator-synthetic",
                    "username": "synthetic", "displayName": NSNull(), "ambulatoryName": NSNull(),
                    "profileVersion": "opaque-v1", "archiveGeneration": "archive-synthetic"] as [String: Any]
        case "/api/v1/network/identity":
            return ["identityModel": "paired", "pairingBoundary": "separate", "credentialState": "session-bound", "loginMode": "explicit",
                    "operator": ["userId": "operator-synthetic", "authChannel": "paired-native"],
                    "scope": ["policy": "session-context", "source": "session-context",
                              "effectiveAmbulatoryId": mode == "scope" ? "altro" : "scope-synthetic"],
                    "audit": ["actorType": "user", "actorBinding": "session-user"], "limitations": []] as [String: Any]
        case "/api/v1/network/capabilities":
            let keys = ["network.replica.readonly-patients", "network.replica.readonly-clinical-diary",
                        "network.replica.readonly-therapies", "network.replica.readonly-checkups"]
            return ["nodeId": "mac-synthetic", "operatingMode": "home-base", "protocolVersion": "1",
                    "capabilities": keys.map { ["key": $0, "status": mode == "revoked" ? "unavailable" : "available",
                                                "requiresPairing": true, "description": "Lettura sintetica"] as [String: Any] }] as [String: Any]
        case "/api/v1/network/patients", "/api/v1/network/patients/p":
            var patient: [String: Any] = ["id": "p", "version": 3, "updatedAt": stamp, "firstName": "Paziente",
                                          "lastName": "Sintetico", "taxCode": "SYNTHETIC"]
            if url.lastPathComponent == "patients" { return [patient] }
            patient["ambulatoryId"] = "scope-synthetic"
            patient["aiSummary"] = "artefatto escluso"
            patient["isArchived"] = false
            patient["address"] = NSNull()
            patient["caregiver"] = NSNull()
            patient["phone"] = "Recapito sintetico"
            patient["diagnoses"] = #"["Diagnosi sintetica"]"#
            patient["allergies"] = mode == "locked" ? "ENC:invalido:invalido" : #"["Allergia sintetica"]"#
            if mode == "missing" { patient.removeValue(forKey: "allergies") }
            return patient
        case "/api/v1/network/patients/p/therapies":
            let row: [String: Any] = ["id": "t", "patientId": "p", "drugName": "Terapia sintetica", "dosage": "Dose sintetica",
                                      "version": 2, "startDate": stamp, "updatedAt": stamp, "status": "active"]
            if mode == "partial" { return Array(repeating: row, count: 100) }
            return [row, row.merging(["id": "t2", "drugName": "terapia sospesa", "status": "suspended"]) { _, new in new }]
        case "/api/v1/network/patients/p/checkups":
            let row: [String: Any] = ["id": "c", "patientId": "p", "title": "Controllo sintetico", "date": stamp,
                                      "version": 3, "updatedAt": stamp, "status": "pending"]
            return [row, row.merging(["id": "c2", "title": "controllo concluso", "status": "completed"]) { _, new in new }]
        case "/api/v1/network/patients/p/entries":
            let sealed = try XCTUnwrap(CryptoService.encryptField(#""Testo intero del diario sintetico""#,
                                                                      masterKey: SymmetricKey(data: Data(repeating: 21, count: 32))))
            return [["id": "e", "patientId": mode == "mixed" ? "altro" : "p", "title": "Diario",
                     "type": "note", "version": 7, "updatedAt": stamp, "date": stamp, "content": sealed,
                     "attachments": "allegato escluso"]] as [[String: Any]]
        default: throw HomeBaseClientError.contract
        }
    }
}
