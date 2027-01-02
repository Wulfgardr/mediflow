#if DEBUG && os(iOS) && targetEnvironment(simulator)
import CryptoKit
import Foundation
import MediFlowCore
import UIKit
import notify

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
    private var startDayOnUnlock = false
    let source: HomeBasePatientsClient
    let configuration = HomeBaseConnectionConfiguration(serverURLString: "https://127.0.0.1:49293", tlsPin: String(repeating: "a", count: 64))
    let credentials: HomeBasePairedCredentials
    let patient = MobileVisitSyntheticRuntime.summary("visit-synthetic-patient", born: hasPeople ? "1947-03-14T00:00:00Z" : nil)
    var patients: [HomeBasePatientSummary] {
        Self.hasPeople ? [patient, Self.summary("visit-synthetic-homonym", born: "1962-11-02T00:00:00Z")] : [patient]
    }
    nonisolated static var hasPeople: Bool { ProcessInfo.processInfo.environment["MEDIFLOW_APPLE_UITEST_VISIT_PEOPLE"] == "1" }

    private static func summary(_ id: String, born: String?) -> HomeBasePatientSummary {
        HomeBasePatientSummary(id: id, firstName: "Paziente", lastName: "Sintetico", birthDate: born.flatMap(HomeBaseDateCoding.parseISO8601),
                               taxCode: "SYNTHETIC", isAdi: false, isArchived: false, version: 1, updatedAt: nil)
    }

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
        if MobileVisitSyntheticProtocol.hasGate { session.timeoutIntervalForRequest = 900 }
        session.protocolClasses = [MobileVisitSyntheticProtocol.self]
        source = HomeBasePatientsClient(configuration: configuration, session: URLSession(configuration: session))
        try? seedVisit()
    }

    func unlock(createIfMissing: Bool) async throws -> SymmetricKey {
        if ProcessInfo.processInfo.environment["MEDIFLOW_APPLE_UITEST_CANCEL_UNLOCK"] == "1" {
            throw MobileVisitError.locked
        }
        if ProcessInfo.processInfo.environment["MEDIFLOW_APPLE_UITEST_MISSING_VISIT_KEY"] == "1" {
            throw MobileVisitError.missingKey
        }
        if startDayOnUnlock {
            try store.write(syntheticDay(), key: Self.key)
            startDayOnUnlock = false
        }
        return Self.key
    }

    private func seedVisit() throws {
        if let mode = ProcessInfo.processInfo.environment["MEDIFLOW_APPLE_UITEST_SAVED_RECEIPT"], !store.exists {
            if mode == "day" {
                startDayOnUnlock = ProcessInfo.processInfo.environment["MEDIFLOW_APPLE_UITEST_VISIT_EXPIRES"] != nil
                return try store.write(startDayOnUnlock ? [] : syntheticDay(), key: Self.key)
            }
            let date = max(Date().addingTimeInterval(-900), Calendar.current.startOfDay(for: Date()))
            let context = MobileVisitContext(serverURL: configuration.serverURLString, tlsPin: configuration.tlsPin,
                pairedClientID: credentials.clientId, pairedTokenDigest: Data(SHA256.hash(data: Data(credentials.clientToken.utf8))),
                archiveGeneration: "synthetic", operatorID: "synthetic-operator", scopeID: "AMB-1", patientID: patient.id)
            let copy = MobileVisitDossier(id: UUID(), context: context, patientName: "Sintetico Paziente", acquiredAt: date,
                expiresAt: date.addingTimeInterval(86400), sections: [], omissions: [])
            let note = MobileVisitNote(id: UUID(), context: context, text: mode == "doubts" ? "Peso 61,9 kg, pressione 130 su 75" : "Appunto sintetico",
                revision: mode == "edited" ? 2 : 1, updatedAt: date, patientLabel: copy.patientName,
                visitDate: mode == "legacy" ? nil : date, doubts: mode == "doubts" ? ["61,9 kg"] : nil)
            guard let sealedContent = CryptoService.encryptField("Sintetico", masterKey: Self.key) else { throw MobileVisitError.storage }
            let payload = HomeBaseEntryCreatePayload(id: UUID().uuidString, type: "note", date: date, content: sealedContent)
            let receipt = MobileVisitRegistration(entryID: payload.id, noteRevision: 1, phase: .registered,
                payload: MobileVisitEntryPayload(payload), acknowledgedVersion: 1, confirmedAt: date)
            let previous = MobileVisitRegistration(entryID: UUID().uuidString, noteRevision: 0, phase: .registered,
                acknowledgedVersion: 1, confirmedAt: date.addingTimeInterval(-60))
            var records = [MobileVisitRecord(dossier: copy, note: note, preparationLoginDigest: Data(repeating: 1, count: 32),
                lastOpenedAt: date, registrations: mode == "legacy" ? [previous, receipt] : mode == "doubts" ? [] : [receipt])]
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

    private func syntheticDay() -> [MobileVisitRecord] {
        let now = Date()
        func born(_ year: Int, _ month: Int, _ day: Int) -> Date? {
            var calendar = Calendar(identifier: .gregorian)
            calendar.timeZone = TimeZone(secondsFromGMT: 0) ?? .current
            return calendar.date(from: DateComponents(year: year, month: month, day: day))
        }
        func day(_ offset: Double) -> Date { now.addingTimeInterval(offset * 86400) }
        func record(_ id: String, _ name: String, _ person: MobileVisitPerson, copied hours: Double, allergies: String,
                    text: String = "", written minutes: Double = 0, registered: Bool = false, doubts: [String]? = nil) -> MobileVisitRecord {
            let context = MobileVisitContext(serverURL: configuration.serverURLString, tlsPin: configuration.tlsPin,
                pairedClientID: credentials.clientId, pairedTokenDigest: Data(SHA256.hash(data: Data(credentials.clientToken.utf8))),
                archiveGeneration: "synthetic", operatorID: "synthetic-operator", scopeID: "AMB-1", patientID: id)
            let acquired = now.addingTimeInterval(-hours * 3600)
            let written = now.addingTimeInterval(-minutes * 60)
            let therapies = [("Apixaban 5 mg", "1 compressa alle 8 e 1 alle 20", "In corso"), ("Bisoprololo 2,5 mg", "1 compressa al mattino", "In corso"),
                             ("Furosemide 25 mg", "1 compressa alle 8. Una seconda alle 14 se il peso sale di 2 kg in tre giorni", "In corso"),
                             ("Ramipril 2,5 mg", "1 compressa alla sera", "In corso"), ("Spironolattone 25 mg", "Mezza compressa al mattino", "Sospesa")]
            let diary = [(16.0, "Visita domiciliare", "Riferisce meno affanno, dorme con due cuscini. Gambe meno gonfie, resta un segno leggero alle caviglie. Peso 62,4 kg."),
                         (30.0, "Visita domiciliare", "Affanno da tre giorni anche passando dal letto alla poltrona. Peso 63,8 kg."), (55.0, "Telefonata", "Consegnati gli esami del sangue.")]
            let copy = MobileVisitDossier(id: UUID(), context: context, patientName: name, acquiredAt: acquired, expiresAt: acquired.addingTimeInterval(86400),
                sections: [
                    .init(id: "allergies", source: "patient.allergies", rows: [.init(id: id, version: 1, text: allergies)]),
                    .init(id: "therapies", source: "therapies", rows: therapies.enumerated().map { index, item in
                        .init(id: "therapy-\(index)", version: 1, text: "\(item.0) · \(item.1) · \(item.2)", therapyStatus: item.2 == "In corso" ? "active" : "suspended")
                    }),
                    .init(id: "profile", source: "patient", rows: [.init(id: id, version: 1, text: "Scompenso cardiaco cronico\nFibrillazione atriale permanente\nLesione da pressione al tallone destro")]),
                    .init(id: "diary", source: "entries", rows: diary.enumerated().map { index, item in
                        .init(id: "entry-\(index)", version: 1,
                              text: "\(ClinicalDatePresentation.timestamp.string(from: now.addingTimeInterval(-item.0 * 86400))) · \(item.1)\n<p>\(item.2)</p>")
                    }),
                    .init(id: "observations", source: "observations", rows: [
                        .init(id: "weight", version: 1, text: "Peso\n62.4 kg\nPrima 63.8 kg, \(ClinicalDatePresentation.recordDay.string(from: day(-30)))", date: day(-16)),
                        .init(id: "pressure", version: 1, text: "Pressione sistolica\n135 mmHg", date: day(-16)),
                        .init(id: "potassium", version: 1, text: "Potassio\n4.6 mmol/L", date: day(-58)),
                    ]),
                    .init(id: "checkups", source: "checkups", rows: [
                        .init(id: "blood", version: 1, text: "Creatinina e potassio", date: day(-4)),
                        .init(id: "heel", version: 1, text: "Medicazione al tallone\nPortare la garza grassa", date: day(3)),
                    ]),
                ], omissions: ["Documenti e allegati", "Prescrizioni"], person: person)
            let entry = UUID().uuidString
            let note = MobileVisitNote(id: UUID(), context: context, text: text, revision: text.isEmpty ? 0 : 1, updatedAt: written,
                patientLabel: name, visitDate: text.isEmpty ? nil : Date(timeIntervalSince1970: floor(written.timeIntervalSince1970)), doubts: doubts)
            return MobileVisitRecord(dossier: copy, note: note, preparationLoginDigest: Data(repeating: 1, count: 32), lastOpenedAt: acquired,
                registrations: registered ? [.init(entryID: entry, noteRevision: 1, phase: .registered, acknowledgedVersion: 1, confirmedAt: written.addingTimeInterval(600))] : nil)
        }
        let home = MobileVisitPerson(birthDate: born(1947, 3, 14), address: "Via Test Demo 018", phone: "00 0000 0199", caregiver: "Xset Zsample, figlio, 300 000 0102")
        let environment = ProcessInfo.processInfo.environment
        let known = environment["MEDIFLOW_APPLE_UITEST_VISIT_ALLERGIES"] ?? "Penicillina · Orticaria · Grave\nMezzo di contrasto iodato"
        let age = environment["MEDIFLOW_APPLE_UITEST_VISIT_EXPIRES"].flatMap(Double.init).map { 24 - $0 / 3600 }
        return [
            record("synthetic-1", "Casoqap Xinput", .init(birthDate: born(1951, 6, 2)), copied: 3, allergies: MobileVisitAllergies.noneText,
                   text: "Pressione 128 su 74. Prosegue come prima.", written: 95, registered: true),
            record("synthetic-2", "Zrecord Zexampleb Xlog", .init(birthDate: born(1938, 9, 20)), copied: 3, allergies: MobileVisitAllergies.noneText,
                   text: "Respira meglio, dorme con un cuscino solo.\nPressione 130 su 75, saturazione 95 per cento in aria ambiente, peso 61,9 kg.\nMedicazione al tallone rinnovata, bordi puliti, nessun segno di infezione.\nPrelievo per creatinina e potassio giovedì, la rivedo fra due settimane.",
                   written: 40, doubts: ["61,9 kg"]),
            record("synthetic-3", "Zcase Xdema", home, copied: age ?? 2.5, allergies: known),
            record("synthetic-4", "Zcase Xdema", .init(birthDate: born(1962, 11, 2), address: "Via Test Demo 027"), copied: 2.4, allergies: "Lattice · Dermatite da contatto · Lieve"),
            record("synthetic-5", "Case with a longer label Xdemo", .init(birthDate: born(1934, 1, 8)), copied: 24.2, allergies: known),
            record("synthetic-6", "Casoy Xbicoy", .init(birthDatePrecision: "estimated", birthYear: 1951), copied: 60, allergies: known,
                   text: "Medicazione rinnovata.", written: 3000),
        ]
    }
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
    private static let gate: Int32? = ProcessInfo.processInfo.environment["MEDIFLOW_APPLE_UITEST_MAC_GATE"].flatMap { name in
        var token: Int32 = 0
        return notify_register_check(name, &token) == NOTIFY_STATUS_OK ? token : nil
    }
    static var hasGate: Bool { gate != nil }
    private static var holdsVisitReads: Bool {
        var state: UInt64 = 0
        return gate.map { notify_get_state($0, &state) == NOTIFY_STATUS_OK && state == 1 } ?? false
    }

    override func startLoading() {
        let readsVisitDiary = request.url?.path.hasSuffix("/entries") == true && request.value(forHTTPHeaderField: "Cache-Control") == "no-store"
        while readsVisitDiary, Self.holdsVisitReads { Thread.sleep(forTimeInterval: 0.05) }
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
                (["network.replica.readonly-patients", "network.replica.write-clinical-diary"]
                    + (MobileVisitSyntheticRuntime.hasPeople ? ["network.replica.readonly-observations", "network.replica.readonly-checkups"] : [])).map {
                    ["key": $0, "status": "available", "requiresPairing": true, "description": "Fixture sintetica"] as [String: Any]
                }] as [String: Any], nil)
        }
        if path.hasSuffix("/ambulatories") { return (200, [["id": "AMB-1", "name": "Ambulatorio sintetico", "version": 1]], nil) }
        if path.hasSuffix("/revision") { return (200, ["revision": "synthetic", "sourceFingerprint": "synthetic", "fingerprint": "synthetic"], nil) }
        let hasPeople = MobileVisitSyntheticRuntime.hasPeople
        var patient: [String: Any] = ["id": "visit-synthetic-patient", "firstName": "Paziente", "lastName": "Sintetico",
            "allergies": Self.allergies,
            "taxCode": "SYNTHETIC", "version": 1, "ambulatoryId": "AMB-1", "notes": "Solo dati inventati"]
        var homonym = patient
        if hasPeople {
            patient["birthDate"] = "1947-03-14T00:00:00.000Z"
            patient["address"] = Self.sealed("Via Test Demo 018")
            patient["phone"] = Self.sealed("00 0000 0199")
            patient["caregiver"] = Self.sealed("Xset, figlio, 300 000 0102")
            homonym["id"] = "visit-synthetic-homonym"
            homonym["birthDate"] = "1962-11-02T00:00:00.000Z"
            homonym["allergies"] = nil
        }
        if environment["MEDIFLOW_APPLE_UITEST_TRASH_REFUSED"] == "1" {
            if path.hasSuffix("/restore") {
                return (409, ["code": "PATIENT_IDENTIFIER_DUPLICATE",
                    "error": "La scheda di Paziente Sintetico ha già questo identificativo. Aprila per verificare a chi appartiene."], nil)
            }
            if path.hasSuffix("/patients"), request.url!.query?.contains("includeDeleted=true") == true {
                homonym["id"] = "visit-synthetic-deleted"
                homonym["deletedAt"] = "2026-11-02T09:00:00.000Z"
                return (200, [patient, homonym], nil)
            }
        }
        if path.hasSuffix("/patients") { return (200, hasPeople ? [patient, homonym] : [patient], nil) }
        if hasPeople, path.hasSuffix("/patients/visit-synthetic-homonym") { return (200, homonym, nil) }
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
        if hasPeople, path.hasSuffix("/visit-synthetic-patient/observations") {
            return (200, [["id": "observation-1", "patientId": "visit-synthetic-patient", "codeSystem": "http://loinc.org", "code": "29463-7", "display": "Peso",
                           "unitSystem": "http://unitsofmeasure.org", "unitCode": "kg", "value": "62.4",
                           "observedAt": "2026-10-08T09:00:00.000Z", "version": 1] as [String: Any]], nil)
        }
        if hasPeople, path.hasSuffix("/visit-synthetic-patient/checkups") {
            return (200, [["id": "checkup-1", "patientId": "visit-synthetic-patient", "title": "Creatinina e potassio",
                           "date": "2026-10-18T09:00:00.000Z", "status": "pending", "notes": Self.sealed("A digiuno"), "version": 1] as [String: Any]], nil)
        }
        var entries = try loadHost()
        if path.hasSuffix("/entries"), request.httpMethod == "POST" {
            guard var entry = try JSONSerialization.jsonObject(with: body) as? [String: Any], let id = entry["id"] as? String else { return (400, [:], nil) }
            entry["patientId"] = path.contains("visit-synthetic-homonym") ? "visit-synthetic-homonym" : "visit-synthetic-patient"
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
        if path.hasSuffix("/entries") { return (200, entries.filter { path.contains("/\($0["patientId"] ?? "")/") }, nil) }
        return (200, [], nil)
    }

    private static func sealed(_ text: String) -> Any { CryptoService.encryptField(text, masterKey: syntheticKey) ?? NSNull() }
    private static let allergies = sealed(
        #"[{"substance":"Sostanza sintetica","reaction":"Orticaria","severity":"severe","attestation":{"status":"reported","by":"patient"}}]"#)
    private static var syntheticKey: SymmetricKey { SymmetricKey(data: Data(repeating: 71, count: 32)) }
    private func loadHost() throws -> [[String: Any]] {
        guard let file = Self.hostFile, FileManager.default.fileExists(atPath: file.path) else { return [] }
        return try JSONSerialization.jsonObject(with: Data(contentsOf: file)) as? [[String: Any]] ?? []
    }
}
#endif
