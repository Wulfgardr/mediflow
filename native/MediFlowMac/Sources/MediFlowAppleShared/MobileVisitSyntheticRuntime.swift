#if DEBUG && os(iOS) && targetEnvironment(simulator)
import CryptoKit
import Foundation
import MediFlowCore
import UIKit

@MainActor
final class MobileVisitSyntheticRuntime: MobileVisitUnlocking {
    static let shared: MobileVisitSyntheticRuntime? = {
        let environment = ProcessInfo.processInfo.environment
        guard environment["MEDIFLOW_APPLE_UITEST_PATIENTS"] == "1"
                || environment["MEDIFLOW_APPLE_UITEST_SCALE_401"] == "1",
              let run = environment["MEDIFLOW_APPLE_UITEST_VISIT"],
              run.range(of: "^[A-Za-z0-9-]{1,64}$", options: .regularExpression) != nil else { return nil }
        return MobileVisitSyntheticRuntime(run: run)
    }()
    static let key = SymmetricKey(data: Data(repeating: 71, count: 32))
    let store: MobileVisitStore
    let source: HomeBasePatientsClient
    let configuration = HomeBaseConnectionConfiguration(serverURLString: "https://127.0.0.1:49293", tlsPin: String(repeating: "a", count: 64))
    let credentials: HomeBasePairedCredentials
    let patient = HomeBasePatientSummary(id: "visit-synthetic-patient", firstName: "Paziente", lastName: "Sintetico",
        birthDate: nil, taxCode: "SYNTHETIC", isAdi: false, isArchived: false, version: 1, updatedAt: nil)

    private init(run: String) {
        credentials = HomeBasePairedCredentials(clientId: "synthetic-device", clientToken: SHA256.hash(data: Data(run.utf8)).map { String(format: "%02x", $0) }.joined())
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("MobileVisitSynthetic/\(run)")
        store = MobileVisitStore(directory: directory.appendingPathComponent("vault"), afterSave: { url in
            try MobileVisitStore.protect(url)
            if ProcessInfo.processInfo.environment["MEDIFLOW_APPLE_UITEST_DRAFT_STORAGE_FAILURE"] == "1",
               url.lastPathComponent != "visit-vault.v1" { throw MobileVisitError.storage }
        })
        MobileVisitSyntheticProtocol.hostFile = directory.appendingPathComponent("synthetic-host.json")
        if ProcessInfo.processInfo.environment["MEDIFLOW_APPLE_UITEST_SILENT_MAC"] == "1" {
            NotificationCenter.default.addObserver(forName: UIApplication.didEnterBackgroundNotification,
                object: nil, queue: .main) { _ in MobileVisitSyntheticProtocol.silence() }
        }
        let session = URLSessionConfiguration.ephemeral
        session.httpShouldSetCookies = false
        session.urlCache = nil
        session.protocolClasses = [MobileVisitSyntheticProtocol.self]
        source = HomeBasePatientsClient(configuration: configuration, session: URLSession(configuration: session))
        if ProcessInfo.processInfo.environment["MEDIFLOW_APPLE_UITEST_DIARY"] == "1" { try? seedVisit() }
    }

    func unlock(createIfMissing: Bool) async throws -> SymmetricKey {
        if ProcessInfo.processInfo.environment["MEDIFLOW_APPLE_UITEST_CANCEL_UNLOCK"] == "1" {
            throw MobileVisitError.locked
        }
        if ProcessInfo.processInfo.environment["MEDIFLOW_APPLE_UITEST_MISSING_VISIT_KEY"] == "1" {
            throw MobileVisitError.missingKey
        }
        try seedVisit()
        return Self.key
    }

    private func seedVisit() throws {
        if let mode = ProcessInfo.processInfo.environment["MEDIFLOW_APPLE_UITEST_SAVED_RECEIPT"], !store.exists {
            let date = Date().addingTimeInterval(-900)
            let context = MobileVisitContext(serverURL: configuration.serverURLString, tlsPin: configuration.tlsPin,
                pairedClientID: credentials.clientId, pairedTokenDigest: Data(SHA256.hash(data: Data(credentials.clientToken.utf8))),
                archiveGeneration: "synthetic", operatorID: "synthetic-operator", scopeID: "AMB-1", patientID: patient.id)
            let copy = MobileVisitDossier(id: UUID(), context: context, patientName: "Sintetico Paziente", acquiredAt: date,
                expiresAt: date.addingTimeInterval(86400), sections: [], omissions: [])
            let note = MobileVisitNote(id: UUID(), context: context, text: "Appunto sintetico", revision: mode == "edited" ? 2 : 1,
                updatedAt: date, patientLabel: copy.patientName, visitDate: mode == "legacy" ? nil : date)
            guard let sealedContent = CryptoService.encryptField("Sintetico", masterKey: Self.key) else { throw MobileVisitError.storage }
            let payload = HomeBaseEntryCreatePayload(id: UUID().uuidString, type: "note", date: date, content: sealedContent)
            let receipt = MobileVisitRegistration(entryID: payload.id, noteRevision: 1, phase: .registered,
                payload: MobileVisitEntryPayload(payload), acknowledgedVersion: 1, confirmedAt: date)
            let previous = MobileVisitRegistration(entryID: UUID().uuidString, noteRevision: 0, phase: .registered,
                acknowledgedVersion: 1, confirmedAt: date.addingTimeInterval(-60))
            var records = [MobileVisitRecord(dossier: copy, note: note, preparationLoginDigest: Data(repeating: 1, count: 32),
                lastOpenedAt: date, registrations: mode == "legacy" ? [previous, receipt] : [receipt])]
            if mode == "two" {
                let next = MobileVisitDossier(id: UUID(), context: context, patientName: copy.patientName,
                    acquiredAt: date, expiresAt: copy.expiresAt, sections: [], omissions: [])
                let second = MobileVisitNote(id: UUID(), context: context, text: "Controllo successivo", revision: 1,
                    updatedAt: date, patientLabel: copy.patientName, visitDate: date.addingTimeInterval(600))
                records.append(MobileVisitRecord(dossier: next, note: second, preparationLoginDigest: Data(repeating: 1, count: 32),
                    lastOpenedAt: date))
            }
            try store.write(records, key: Self.key)
        }
    }
    func invalidate() {}
}

private final class MobileVisitSyntheticProtocol: URLProtocol {
    static var hostFile: URL?
    private static var detailReads = 0
    private static let lock = NSLock()
    override class func canInit(with request: URLRequest) -> Bool { request.url?.host == "127.0.0.1" && request.url?.port == 49293 }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}
    private static var silent = false
    static func silence() { lock.withLock { silent = true } }

    override func startLoading() {
        if Self.lock.withLock({ Self.silent }), ProcessInfo.processInfo.environment["MEDIFLOW_APPLE_UITEST_REVOKE"] != "1" {
            NSLog("Synthetic Mac accepted without replying: %@", request.url?.path ?? "")
            return
        }
        do {
            let (status, object, cookie) = try Self.lock.withLock {
                let result = try response()
                if ProcessInfo.processInfo.environment["MEDIFLOW_APPLE_UITEST_SCALE_401"] == "1",
                   let file = Self.hostFile?.deletingLastPathComponent().appendingPathComponent("events.log") {
                    let before = (try? String(contentsOf: file, encoding: .utf8)) ?? ""
                    let row = "\(request.httpMethod ?? "-") \(request.url!.path) \(result.0)\n"
                    try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
                    try (before + row).write(to: file, atomically: true, encoding: .utf8)
                }
                return result
            }
            let data = try JSONSerialization.data(withJSONObject: object)
            let headers = ["Content-Type": "application/json", "Cache-Control": "no-store"]
                .merging(cookie.map { ["Set-Cookie": $0] } ?? [:]) { _, new in new }
            client?.urlProtocol(self, didReceive: HTTPURLResponse(url: request.url!, statusCode: status,
                httpVersion: nil, headerFields: headers)!, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: data)
            client?.urlProtocolDidFinishLoading(self)
        } catch { client?.urlProtocol(self, didFailWithError: error) }
    }

    private func response() throws -> (Int, Any, String?) {
        let environment = ProcessInfo.processInfo.environment
        if Self.silent, environment["MEDIFLOW_APPLE_UITEST_REVOKE"] == "1" { return (401, [:], nil) }
        if environment["MEDIFLOW_APPLE_UITEST_VISIT_OFFLINE"] == "1" { throw URLError(.notConnectedToInternet) }
        let path = request.url!.path
        var body = request.httpBody ?? Data()
        if let stream = request.httpBodyStream {
            stream.open(); defer { stream.close() }
            var bytes = [UInt8](repeating: 0, count: 4096)
            while true {
                let count = stream.read(&bytes, maxLength: bytes.count)
                if count <= 0 { break }
                body.append(contentsOf: bytes.prefix(count))
            }
        }
        if path == "/api/auth/check" {
            return (200, ["status": "ok", "isSetup": true, "unlock": ["credential": "pin"]], nil)
        }
        if path == "/api/auth/native/login" {
            let input = try JSONSerialization.jsonObject(with: body) as? [String: Any]
            guard let credential = input?["password"] as? String, !credential.isEmpty else { return (401, [:], nil) }
            let salt = Data(repeating: 4, count: 16)
            guard let wrapped = CryptoService.wrapMasterKeyVersioned(Self.syntheticKey, pin: credential, salt: salt, version: 2) else {
                return (400, [:], nil)
            }
            return (200, ["success": true, "id": "synthetic-operator", "username": "synthetic", "encryptedMasterKey": wrapped,
                          "salt": salt.base64EncodedString()], "mediflow_session=synthetic-\(UUID().uuidString); Path=/; Secure; HttpOnly")
        }
        if path == "/api/auth/profile" {
            return (200, ["operation": "account-profile.read.v1", "contractVersion": 1, "userId": "synthetic-operator", "username": "synthetic",
                "displayName": NSNull(), "ambulatoryName": NSNull(), "profileVersion": "1", "archiveGeneration": "synthetic-archive"] as [String: Any], nil)
        }
        if path.hasSuffix("/identity") {
            return (200, ["identityModel": "paired", "pairingBoundary": "separate", "credentialState": "session-bound", "loginMode": "explicit",
                "operator": ["userId": "synthetic-operator", "role": "admin", "authChannel": "paired-native"],
                "scope": ["policy": "session-context", "effectiveAmbulatoryId": "AMB-1", "source": "session-context"],
                "audit": ["actorType": "user", "actorBinding": "session-user"], "limitations": ["Solo dati sintetici"]] as [String: Any], nil)
        }
        if path.hasSuffix("/capabilities") {
            return (200, ["nodeId": "synthetic-node", "operatingMode": "network-home-base", "protocolVersion": "1", "capabilities":
                ["network.replica.readonly-patients", "network.replica.write-clinical-diary"].map {
                    ["key": $0, "status": "available", "requiresPairing": true, "description": "Fixture sintetica"] as [String: Any]
                }] as [String: Any], nil)
        }
        if path.hasSuffix("/ambulatories") { return (200, [["id": "AMB-1", "name": "Ambulatorio sintetico", "version": 1]], nil) }
        if path.hasSuffix("/revision") { return (200, ["revision": "synthetic", "sourceFingerprint": "synthetic", "fingerprint": "synthetic"], nil) }
        let patient: [String: Any] = ["id": "visit-synthetic-patient", "firstName": "Paziente", "lastName": "Sintetico",
            "allergies": Self.allergies as Any,
            "taxCode": "SYNTHETIC", "version": 1, "ambulatoryId": "AMB-1", "notes": "Solo dati inventati"]
        if path.hasSuffix("/patients") { return (200, [patient], nil) }
        if path.hasSuffix("/patients/visit-synthetic-patient") {
            Self.detailReads += 1
            if ProcessInfo.processInfo.environment["MEDIFLOW_APPLE_UITEST_SCALE_401"] == "1",
               Self.detailReads == 2 { return (401, ["error": "Synthetic session expired"], nil) }
            return (200, patient, nil)
        }
        if environment["MEDIFLOW_APPLE_UITEST_SHARE"] == "1", path.hasSuffix("/therapies") {
            return (200, [["id": "test", "patientId": "visit-synthetic-patient", "version": 1,
                           "drugName": "Farmaco sintetico", "dosage": "Una compressa", "status": "active",
                           "startDate": "2026-10-25T09:00:00.000Z"] as [String: Any]], nil)
        }
        if environment["MEDIFLOW_APPLE_UITEST_VISIT_LONG"] != nil, request.value(forHTTPHeaderField: "Cache-Control") == "no-store" {
            if path.hasSuffix("/entries") {
                let rows = (1...100).map { number -> [String: Any] in
                    var entry: [String: Any] = ["id": "entry-\(number)", "patientId": "visit-synthetic-patient", "version": 1, "type": "note",
                     "title": "Visita \(number)", "date": "2026-10-25T09:00:00.000Z",
                     "content": "<p>Paragrafo \(number)</p><ul><li>Prima voce</li><li>Seconda voce</li></ul>"]
                    if number == 100 { entry["deletedAt"] = "2026-10-26T09:00:00.000Z" }
                    return entry
                }
                return (200, rows, nil)
            }
            if path.hasSuffix("/therapies") {
                let capped = environment["MEDIFLOW_APPLE_UITEST_VISIT_LONG"] == "limit"
                let rows = (1...(capped ? 100 : 20)).map { number -> [String: Any] in
                    var row: [String: Any] = ["id": "therapy-\(number)", "patientId": "visit-synthetic-patient", "version": 1,
                     "drugName": "Farmaco \(number)", "dosage": "Una compressa", "status": number <= 2 ? "suspended" : "active",
                     "startDate": number <= 2 ? "2026-11-25T09:00:00.000Z" : "2026-10-25T09:00:00.000Z"]
                    if capped {
                        if number == 3 { row["status"] = "sperimentale" }
                        if number == 4 { row["status"] = "completed" }
                        if number == 100 { row["deletedAt"] = "2026-11-26T09:00:00.000Z" }
                    }
                    return row
                }
                return (200, rows, nil)
            }
        }
        var entries = try loadHost()
        if path.hasSuffix("/entries"), request.httpMethod == "POST" {
            guard var entry = try JSONSerialization.jsonObject(with: body) as? [String: Any], let id = entry["id"] as? String else { return (400, [:], nil) }
            entry["patientId"] = "visit-synthetic-patient"
            entry["version"] = 1
            if let existing = entries.first(where: { $0["id"] as? String == id }) {
                guard NSDictionary(dictionary: existing).isEqual(to: entry) else { return (409, [:], nil) }
                return (200, ["id": id, "version": 1], nil)
            }
            entries.append(entry)
            guard let file = Self.hostFile else { throw MobileVisitError.storage }
            try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
            try JSONSerialization.data(withJSONObject: entries).write(to: file, options: .atomic)
            if environment["MEDIFLOW_APPLE_UITEST_VISIT_LOST_ACK"] == "1" { throw URLError(.networkConnectionLost) }
            return (201, ["id": id, "version": 1], nil)
        }
        if path.contains("/entries/") {
            guard let entry = entries.first(where: { $0["id"] as? String == request.url!.lastPathComponent }) else { return (404, [:], nil) }
            if environment["MEDIFLOW_APPLE_UITEST_VISIT_LOST_ACK"] == "1" {
                guard entries.count == 1, let raw = entry["date"] as? String, let visit = HomeBaseDateCoding.parseISO8601(raw),
                      let start = Double(environment["MEDIFLOW_APPLE_UITEST_VISIT_STARTED"] ?? ""),
                      let end = Double(environment["MEDIFLOW_APPLE_UITEST_VISIT_ENDED"] ?? ""),
                      visit.timeIntervalSince1970 >= start, visit.timeIntervalSince1970 <= end else { return (409, [:], nil) }
            }
            return (200, entry, nil)
        }
        if path.hasSuffix("/entries") { return (200, entries, nil) }
        return (200, [], nil)
    }

    private static let allergies = CryptoService.encryptField(
        #"[{"substance":"Sostanza sintetica","reaction":"Orticaria","severity":"severe","attestation":{"status":"reported","by":"patient"}}]"#, masterKey: syntheticKey)
    private static var syntheticKey: SymmetricKey { SymmetricKey(data: Data(repeating: 71, count: 32)) }
    private func loadHost() throws -> [[String: Any]] {
        guard let file = Self.hostFile, FileManager.default.fileExists(atPath: file.path) else { return [] }
        return try JSONSerialization.jsonObject(with: Data(contentsOf: file)) as? [[String: Any]] ?? []
    }
}
#endif
