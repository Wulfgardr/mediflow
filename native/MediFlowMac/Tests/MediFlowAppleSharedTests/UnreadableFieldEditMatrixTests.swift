import CryptoKit
import Foundation
import XCTest
@testable import MediFlowCore
@testable import MediFlowAppleShared

final class UnreadableFieldEditMatrixTests: XCTestCase {
    private struct Row {
        let label: String
        let readable: Bool
        let gesture: @MainActor (PairedPatientsWorkspaceModel) async -> Void
        let request: String
        let fields: [String]
    }

    private enum Expectation { case absent, clearedOnPurpose }

    @MainActor
    func testEveryEditOfAnUnreadableFieldLeavesItOutAndAReadableFieldClearedByHandIsSaved() async throws {
        var gaps: [String] = []
        for (row, expectation) in Self.rows {
            let (model, transport) = try harness(readable: row.readable)
            await model.loadPatient(MatrixFixture.summary)
            guard model.selectedPatient?.id == MatrixFixture.patientID else {
                gaps.append("\(row.label): la scheda sintetica non si apre (\(model.errorMessage ?? "nessun errore"))"); continue
            }
            await row.gesture(model)
            let writes = transport.writes.filter { $0.path.hasSuffix(row.request) }
            guard let body = writes.last?.json else {
                gaps.append("\(row.label): la modifica non parte (\(model.errorMessage ?? "nessun errore"))"); continue
            }
            for field in row.fields {
                switch expectation {
                case .absent:
                    if let sent = body[field] {
                        gaps.append("\(row.label): invia \(field) \(MatrixFixture.describe(sent)) al posto del cifrato originale")
                    }
                case .clearedOnPurpose:
                    if !MatrixFixture.isClear(body[field]) {
                        gaps.append("\(row.label): lo svuotamento di \(field) non arriva all'archivio")
                    }
                }
            }
        }
        if let out = ProcessInfo.processInfo.environment["UNREADABLE_FIELD_MATRIX_OUT"] {
            try gaps.joined(separator: "\n").write(toFile: out, atomically: true, encoding: .utf8)
        }
        XCTAssertEqual(gaps, [])
    }

    @MainActor
    func testADoseChangeLeavesTheUnreadableMotivationOutOfTheRequest() async throws {
        let (model, transport) = try harness(readable: false)
        await model.loadPatient(MatrixFixture.summary)
        let therapy = try XCTUnwrap(model.therapies.first)
        model.startEditingTherapy(therapy)
        model.editTherapyDosage = "2 compresse"
        await model.updateEditingTherapy()
        let put = try XCTUnwrap(transport.writes.last { $0.path.hasSuffix("/therapies/therapy-m") })
        let stored = try XCTUnwrap(transport.therapyRows.first?.motivation)
        print("WUL-1007-CAPTURE \(stored) \(put.body.base64EncodedString())")
        let body = try XCTUnwrap(put.json)
        XCTAssertEqual(body["dosage"] as? String, "2 compresse")
        XCTAssertNil(body["motivation"], "La sola modifica della dose deve lasciare fuori la motivazione illeggibile")
    }

    private static let rows: [(Row, Expectation)] = [
        (Row(label: "terapie.motivation illeggibile, cambio della dose", readable: false, gesture: { model in
            model.startEditingTherapy(model.therapies[0]); model.editTherapyDosage = "2 compresse"
            await model.updateEditingTherapy()
        }, request: "/therapies/therapy-m", fields: ["motivation"]), .absent),
        (Row(label: "terapie.motivation illeggibile, testo scritto nel campo", readable: false, gesture: { model in
            model.startEditingTherapy(model.therapies[0]); model.editTherapyMotivation = "Motivo sostitutivo"
            await model.updateEditingTherapy()
        }, request: "/therapies/therapy-m", fields: ["motivation"]), .absent),
        (Row(label: "terapie.motivation leggibile svuotata a mano", readable: true, gesture: { model in
            model.startEditingTherapy(model.therapies[0]); model.editTherapyMotivation = ""
            await model.updateEditingTherapy()
        }, request: "/therapies/therapy-m", fields: ["motivation"]), .clearedOnPurpose),
        (Row(label: "terapie nel cestino con campi illeggibili", readable: false, gesture: { model in
            await model.softDeleteTherapy(id: "therapy-m")
        }, request: "/therapies/therapy-m", fields: ["motivation"]), .absent),

        (Row(label: "controlli.notes illeggibile, cambio del titolo", readable: false, gesture: { model in
            model.startEditingCheckup(model.checkups[0]); model.editCheckupTitle = "Controllo spostato"
            await model.updateEditingCheckup()
        }, request: "/checkups/checkup-m", fields: ["notes"]), .absent),
        (Row(label: "controlli.notes illeggibile, testo scritto nel campo", readable: false, gesture: { model in
            model.startEditingCheckup(model.checkups[0]); model.editCheckupNotes = "Nota sostitutiva"
            await model.updateEditingCheckup()
        }, request: "/checkups/checkup-m", fields: ["notes"]), .absent),
        (Row(label: "controlli.notes leggibile svuotata a mano", readable: true, gesture: { model in
            model.startEditingCheckup(model.checkups[0]); model.editCheckupNotes = ""
            await model.updateEditingCheckup()
        }, request: "/checkups/checkup-m", fields: ["notes"]), .clearedOnPurpose),
        (Row(label: "controlli nel cestino con campi illeggibili", readable: false, gesture: { model in
            await model.softDeleteCheckup(id: "checkup-m")
        }, request: "/checkups/checkup-m", fields: ["notes"]), .absent),

        (Row(label: "misure.notes illeggibile, cambio del valore", readable: false, gesture: { model in
            model.startEditingObservation(model.observations[0]); model.editObservationValue = "130"
            await model.updateEditingObservation()
        }, request: "/observations/observation-m", fields: ["notes"]), .absent),
        (Row(label: "misure.notes illeggibile, testo scritto nel campo", readable: false, gesture: { model in
            model.startEditingObservation(model.observations[0]); model.editObservationNotes = "Nota sostitutiva"
            await model.updateEditingObservation()
        }, request: "/observations/observation-m", fields: ["notes"]), .absent),
        (Row(label: "misure.notes leggibile svuotata a mano", readable: true, gesture: { model in
            model.startEditingObservation(model.observations[0]); model.editObservationNotes = ""
            await model.updateEditingObservation()
        }, request: "/observations/observation-m", fields: ["notes"]), .clearedOnPurpose),
        (Row(label: "misure nel cestino con campi illeggibili", readable: false, gesture: { model in
            await model.softDeleteObservation(id: "observation-m")
        }, request: "/observations/observation-m", fields: ["notes"]), .absent),

        (Row(label: "diario.title illeggibile, cambio del testo", readable: false, gesture: { model in
            model.startEditingEntry(MatrixFixture.lockedTitleEntry(model))
            model.editEntryEditorDocument = .load(html: "<p>Testo sintetico aggiornato</p>")
            await model.updateEditingEntry()
        }, request: "/entries/entry-title", fields: ["title"]), .absent),
        (Row(label: "diario.title illeggibile, titolo scritto nel campo", readable: false, gesture: { model in
            model.startEditingEntry(MatrixFixture.lockedTitleEntry(model))
            model.editEntryTitle = "Titolo sostitutivo"
            await model.updateEditingEntry()
        }, request: "/entries/entry-title", fields: ["title"]), .absent),
        (Row(label: "diario.content illeggibile, cambio del titolo", readable: false, gesture: { model in
            model.startEditingEntry(MatrixFixture.lockedContentEntry(model))
            model.editEntryTitle = "Titolo aggiornato"
            await model.updateEditingEntry()
        }, request: "/entries/entry-content", fields: ["content"]), .absent),
        (Row(label: "diario.content illeggibile, testo scritto nell'editor", readable: false, gesture: { model in
            model.startEditingEntry(MatrixFixture.lockedContentEntry(model))
            model.editEntryEditorDocument = .load(html: "<p>Testo sostitutivo</p>")
            await model.updateEditingEntry()
        }, request: "/entries/entry-content", fields: ["content"]), .absent),
        (Row(label: "diario nel cestino con campi illeggibili", readable: false, gesture: { model in
            await model.softDeleteEntry(id: "entry-title", reason: "Motivo sintetico")
        }, request: "/entries/entry-title", fields: ["title", "content", "metadata", "attachments"]), .absent),

        (Row(label: "scheda con campi illeggibili, cambio del nome", readable: false, gesture: { model in
            model.startEditingPatient(); model.editPatientFirstName = "Nome aggiornato"
            await model.savePatient()
        }, request: "/patients/\(MatrixFixture.patientID)", fields: MatrixFixture.patientFields), .absent),
        (Row(label: "scheda con campi illeggibili, testo scritto nei campi", readable: false, gesture: { model in
            model.startEditingPatient()
            model.editPatientAddress = "Via sostitutiva 1"; model.editPatientPhone = "000"
            model.editPatientCaregiver = "Persona sostitutiva"; model.editPatientNotes = "Nota sostitutiva"
            await model.savePatient()
        }, request: "/patients/\(MatrixFixture.patientID)", fields: MatrixFixture.patientFields), .absent),
        (Row(label: "scheda con campi leggibili svuotati a mano", readable: true, gesture: { model in
            model.startEditingPatient()
            model.editPatientAddress = ""; model.editPatientPhone = ""; model.editPatientCaregiver = ""; model.editPatientNotes = ""
            await model.savePatient()
        }, request: "/patients/\(MatrixFixture.patientID)", fields: ["address", "phone", "caregiver", "notes"]), .clearedOnPurpose),

        (Row(label: "prescrizioni di prestazioni con voci illeggibili, cambio di stato", readable: false, gesture: { model in
            await model.performServicePrescription(model.servicePrescriptions[0])
        }, request: "/service-prescriptions/service-m", fields: MatrixFixture.serviceFields + MatrixFixture.itemFields), .absent),
        (Row(label: "prescrizioni protesiche illeggibili, collaudo", readable: false, gesture: { model in
            await model.markProstheticPrescriptionTested(model.prostheticPrescriptions[0])
        }, request: "/prosthetic-prescriptions/prosthetic-m", fields: MatrixFixture.prostheticFields), .absent),
    ]

    @MainActor
    private func harness(readable: Bool) throws -> (PairedPatientsWorkspaceModel, MatrixTransport) {
        let id = UUID().uuidString.lowercased()
        let transport = MatrixTransport(readable: readable)
        let endpoint = MatrixURLProtocol.register(transport)
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpShouldSetCookies = false
        configuration.protocolClasses = [MatrixURLProtocol.self]
        let session = URLSession(configuration: configuration)
        let source = HomeBasePatientsClient(configuration: .init(serverURLString: endpoint.absoluteString), session: session)
        let defaults = try XCTUnwrap(UserDefaults(suiteName: "UnreadableFieldEditMatrix.\(id)"))
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("UnreadableFieldEditMatrix-\(id)")
        let store = HomeBasePairedStore(userDefaults: defaults,
            keychainReader: { _, _ in .success(nil) }, keychainWriter: { _, _, _ in .success(()) },
            keychainDeleter: { _, _ in .success(()) })
        let cache = HomeBasePatientCacheStore(cacheDirectory: directory, keyProvider: { MatrixFixture.sessionKey })
        let model = PairedPatientsWorkspaceModel(pairedStore: store, cacheStore: cache, dataSourceFactory: { _ in source })
        model.serverURL = endpoint.absoluteString
        model.ambulatoryId = "scope-m"
        model.configurePairedOnlineForTests(
            credentials: .init(clientId: "matrix-synthetic", clientToken: "matrix-synthetic-token"),
            sessionCookie: "mediflow_session=matrix-synthetic", operatorId: "operator-synthetic",
            masterKey: MatrixFixture.sessionKey)
        model.updateAvailableCapabilities(MatrixFixture.capabilities)
        addTeardownBlock {
            session.invalidateAndCancel()
            MatrixURLProtocol.remove(endpoint: endpoint)
            defaults.removePersistentDomain(forName: "UnreadableFieldEditMatrix.\(id)")
            if FileManager.default.fileExists(atPath: directory.path) { try? FileManager.default.removeItem(at: directory) }
        }
        return (model, transport)
    }
}

enum MatrixFixture {
    static let sessionKey = SymmetricKey(data: Data(repeating: 23, count: 32))
    static let otherKey = SymmetricKey(data: Data(repeating: 41, count: 32))
    static let patientID = "patient-m"
    static let capabilities: Set<String> = [
        "network.replica.write-clinical-diary", "network.replica.write-service-prescriptions",
        "network.replica.write-prosthetic-prescriptions",
    ]
    static let patientFields = ["address", "phone", "caregiver", "notes", "diagnoses", "exemptions", "archiveReason", "archiveNote"]
    static let serviceFields = ["serviceName", "clinicalQuestion", "provider", "outcomeNote", "requestReference", "documentRefs", "notes"]
    static let itemFields = ["catalogDisplayName", "evidence"]
    static let prostheticFields = ["description", "measures", "clinicalReason", "regionalPrescriptionId", "supplier",
                                   "collaudoOutcome", "documentRefs", "notes"]
    static let summary = HomeBasePatientSummary(id: patientID, firstName: "Paziente", lastName: "Matrice", birthDate: nil,
        taxCode: "SYNTHETIC-M", isAdi: false, isArchived: false, version: 1, updatedAt: nil)

    static func sealed(_ text: String, readable: Bool) -> String {
        CryptoService.encryptField(CryptoService.jsonEncode(text)!, masterKey: readable ? sessionKey : otherKey)!
    }
    static func sealedStructured(_ json: String, readable: Bool) -> String {
        CryptoService.encryptField(json, masterKey: readable ? sessionKey : otherKey)!
    }

    @MainActor static func lockedTitleEntry(_ model: PairedPatientsWorkspaceModel) -> HomeBaseEntrySummary {
        model.entries.first { $0.id == "entry-title" }!
    }
    @MainActor static func lockedContentEntry(_ model: PairedPatientsWorkspaceModel) -> HomeBaseEntrySummary {
        model.entries.first { $0.id == "entry-content" }!
    }

    static func isClear(_ value: Any?) -> Bool {
        guard let value else { return false }
        if value is NSNull { return true }
        guard let text = value as? String, let opened = CryptoService.decryptField(text, masterKey: sessionKey) else { return false }
        return (CryptoService.jsonDecodeString(opened) ?? opened).isEmpty
    }

    static func describe(_ value: Any) -> String {
        if value is NSNull { return "null" }
        guard let text = value as? String else { return "\(value)" }
        guard text.hasPrefix("ENC:") else { return "in chiaro" }
        guard let opened = CryptoService.decryptField(text, masterKey: sessionKey) else { return "cifrato con un'altra chiave" }
        let plain = CryptoService.jsonDecodeString(opened) ?? opened
        return plain.isEmpty ? "come stringa vuota cifrata" : "come testo nuovo cifrato"
    }

    static func detail(readable: Bool) -> HomeBasePatientDetail {
        HomeBasePatientDetail(
            id: patientID, firstName: "Paziente", lastName: "Matrice", birthDate: nil, taxCode: "SYNTHETIC-M",
            address: sealed("Via sintetica 1", readable: readable), phone: sealed("0000", readable: readable),
            caregiver: sealed("Familiare sintetico", readable: readable),
            exemptions: sealedStructured(#"["048"]"#, readable: readable),
            diagnoses: sealedStructured(#"[{"code":"I10","description":"Ipertensione sintetica"}]"#, readable: readable),
            monitoringProfile: nil, statusReason: nil, notes: sealed("Nota sintetica", readable: readable),
            aiSummary: nil, documentInsights: nil, isAdi: false, isArchived: false,
            version: 1, ambulatoryId: "scope-m", createdAt: nil, updatedAt: nil)
    }

    static func entries(readable: Bool) -> [HomeBaseEntrySummary] {
        [
            HomeBaseEntrySummary(id: "entry-title", patientId: patientID, type: "note",
                title: sealed("Titolo sintetico", readable: readable), date: Date(timeIntervalSince1970: 1_700_000_000),
                content: sealed("<p>Testo sintetico leggibile</p>", readable: true), setting: nil,
                metadata: nil, attachments: nil, deletedAt: nil, deletionReason: nil, version: 1, createdAt: nil, updatedAt: nil),
            HomeBaseEntrySummary(id: "entry-content", patientId: patientID, type: "note",
                title: sealed("Titolo leggibile", readable: true), date: Date(timeIntervalSince1970: 1_700_000_100),
                content: sealed("<p>Testo sintetico</p>", readable: readable), setting: nil,
                metadata: nil, attachments: nil, deletedAt: nil, deletionReason: nil, version: 1, createdAt: nil, updatedAt: nil),
        ]
    }

    static func therapies(readable: Bool) -> [HomeBaseTherapySummary] {
        [HomeBaseTherapySummary(id: "therapy-m", patientId: patientID, drugName: "Farmaco sintetico", aic: nil, atc: nil,
            activePrinciple: nil, dosage: "1 compressa", motivation: sealed("Motivo sintetico", readable: readable),
            diagnosisCode: nil, diagnosisName: nil, status: "active", startDate: Date(timeIntervalSince1970: 1_700_000_000),
            endDate: nil, version: 1, createdAt: nil, updatedAt: nil, deletedAt: nil, deletionReason: nil)]
    }

    static func checkups(readable: Bool) -> [HomeBaseCheckupSummary] {
        [HomeBaseCheckupSummary(id: "checkup-m", patientId: patientID, date: Date(timeIntervalSince1970: 1_900_000_000),
            title: "Controllo sintetico", notes: sealed("Nota sintetica", readable: readable), status: "pending", source: nil,
            version: 1, createdAt: nil, updatedAt: nil, deletedAt: nil, deletionReason: nil)]
    }

    static func observations(readable: Bool) -> [HomeBaseObservationSummary] {
        [HomeBaseObservationSummary(id: "observation-m", patientId: patientID, codeSystem: "http://loinc.org", code: "8480-6",
            display: "Pressione sistolica", unitSystem: "http://unitsofmeasure.org", unitCode: "mm[Hg]", value: "120",
            notes: sealed("Nota sintetica", readable: readable), observedAt: Date(timeIntervalSince1970: 1_700_000_000),
            source: nil, version: 1, createdAt: nil, updatedAt: nil, deletedAt: nil, deletionReason: nil)]
    }

    static func services(readable: Bool) -> [HomeBaseServicePrescriptionSummary] {
        [HomeBaseServicePrescriptionSummary(id: "service-m", patientId: patientID, prescribedAt: Date(timeIntervalSince1970: 1_700_000_000),
            status: "booked", category: "laboratory", priority: nil, codeSystem: nil, serviceCode: nil,
            serviceName: sealed("Prestazione sintetica", readable: readable), clinicalQuestion: sealed("Quesito sintetico", readable: readable),
            provider: sealed("Erogatore sintetico", readable: readable), scheduledAt: nil, performedAt: nil, reportReceivedAt: nil,
            outcomeNote: sealed("Esito sintetico", readable: readable), requestReference: sealed("Riferimento sintetico", readable: readable),
            source: "manual", documentRefs: nil, notes: sealed("Nota sintetica", readable: readable),
            version: 1, createdAt: nil, updatedAt: nil)]
    }

    static func serviceItems(readable: Bool) -> [HomeBaseServicePrescriptionItemSummary] {
        [HomeBaseServicePrescriptionItemSummary(id: "item-m", patientId: patientID, prescriptionId: "service-m", ordinal: 1,
            status: "booked", category: "laboratory", codeSystem: nil, serviceCode: nil,
            serviceName: sealed("Voce sintetica", readable: readable), catalogEntryId: nil,
            catalogDisplayName: sealed("Voce di catalogo sintetica", readable: readable), matchStatus: "matched", confidence: nil,
            evidence: sealed("Evidenza sintetica", readable: readable), notes: sealed("Nota sintetica", readable: readable),
            scheduledAt: nil, performedAt: nil, reportReceivedAt: nil,
            outcomeNote: sealed("Esito sintetico", readable: readable), version: 1, createdAt: nil, updatedAt: nil)]
    }

    static func prosthetics(readable: Bool) -> [HomeBaseProstheticPrescriptionSummary] {
        [HomeBaseProstheticPrescriptionSummary(id: "prosthetic-m", patientId: patientID, prescribedAt: Date(timeIntervalSince1970: 1_700_000_000),
            status: "delivered", category: "mobility", isoCode: "12.22.03",
            description: sealed("Ausilio sintetico", readable: readable), measures: sealed("Misure sintetiche", readable: readable),
            clinicalReason: sealed("Motivo sintetico", readable: readable), regionalPrescriptionId: sealed("RX-SINTETICA", readable: readable),
            supplier: sealed("Fornitore sintetico", readable: readable), collaudoAt: nil,
            collaudoOutcome: sealed("Collaudo sintetico", readable: readable), source: "manual", documentRefs: nil,
            notes: sealed("Nota sintetica", readable: readable), version: 1, createdAt: nil, updatedAt: nil)]
    }
}

struct MatrixCapturedRequest {
    let method: String
    let path: String
    let body: Data
    var json: [String: Any]? { (try? JSONSerialization.jsonObject(with: body)) as? [String: Any] }
}

final class MatrixTransport: @unchecked Sendable {
    private let lock = NSLock()
    private let readable: Bool
    private var captured: [MatrixCapturedRequest] = []
    let therapyRows: [HomeBaseTherapySummary]
    init(readable: Bool) {
        self.readable = readable
        therapyRows = MatrixFixture.therapies(readable: readable)
    }
    var writes: [MatrixCapturedRequest] { lock.withLock { captured.filter { $0.method != "GET" } } }

    func respond(_ request: MatrixURLProtocol) {
        let method = request.request.httpMethod ?? "GET"
        let path = request.request.url?.path ?? ""
        lock.withLock { captured.append(.init(method: method, path: path, body: request.body)) }
        do {
            let encoder = JSONEncoder()
            encoder.dateEncodingStrategy = .custom { date, encoder in
                var box = encoder.singleValueContainer()
                let formatter = ISO8601DateFormatter(); formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
                try box.encode(formatter.string(from: date))
            }
            let patient = "/api/v1/network/patients/\(MatrixFixture.patientID)"
            let data: Data
            if method != "GET" {
                data = Data(#"{"success":true,"id":"written","version":2}"#.utf8)
            } else if path == patient {
                data = try encoder.encode(MatrixFixture.detail(readable: readable))
            } else if path == "\(patient)/entries" {
                data = try encoder.encode(MatrixFixture.entries(readable: readable))
            } else if path == "\(patient)/therapies" {
                data = try encoder.encode(therapyRows)
            } else if path == "\(patient)/checkups" {
                data = try encoder.encode(MatrixFixture.checkups(readable: readable))
            } else if path == "\(patient)/observations" {
                data = try encoder.encode(MatrixFixture.observations(readable: readable))
            } else if path.hasSuffix("/service-prescriptions") {
                data = try encoder.encode(MatrixFixture.services(readable: readable))
            } else if path.hasSuffix("/service-prescription-items") {
                data = try encoder.encode(MatrixFixture.serviceItems(readable: readable))
            } else if path.hasSuffix("/prosthetic-prescriptions") {
                data = try encoder.encode(MatrixFixture.prosthetics(readable: readable))
            } else {
                data = Data("[]".utf8)
            }
            request.complete(status: 200, data: data)
        } catch { request.client?.urlProtocol(request, didFailWithError: error) }
    }
}

final class MatrixURLProtocol: URLProtocol, @unchecked Sendable {
    private static let lock = NSLock()
    private static var transports: [Int: MatrixTransport] = [:]
    private static var nextPort = 48000
    private(set) var body = Data()
    static func register(_ transport: MatrixTransport) -> URL {
        lock.withLock {
            let port = nextPort
            nextPort += 1
            transports[port] = transport
            var endpoint = URLComponents()
            endpoint.scheme = "https"
            endpoint.host = "127.0.0.1"
            endpoint.port = port
            return endpoint.url!
        }
    }
    static func remove(endpoint: URL) { _ = lock.withLock { transports.removeValue(forKey: endpoint.port!) } }
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        let transport = Self.lock.withLock {
            guard request.url?.scheme == "https", request.url?.host == "127.0.0.1",
                  let port = request.url?.port else { return nil as MatrixTransport? }
            return Self.transports[port]
        }
        guard let transport else { client?.urlProtocol(self, didFailWithError: URLError(.unsupportedURL)); return }
        if let data = request.httpBody { body = data }
        else if let stream = request.httpBodyStream {
            stream.open()
            defer { stream.close() }
            var buffer = [UInt8](repeating: 0, count: 4096)
            while true {
                let count = stream.read(&buffer, maxLength: buffer.count)
                guard count > 0 else { break }
                body.append(contentsOf: buffer.prefix(count))
            }
        }
        transport.respond(self)
    }
    override func stopLoading() {}
    func complete(status: Int, data: Data) {
        let response = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil,
                                       headerFields: ["Content-Type": "application/json"])!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: data)
        client?.urlProtocolDidFinishLoading(self)
    }
}
