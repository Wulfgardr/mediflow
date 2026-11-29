import CryptoKit
import Foundation
import XCTest
@testable import MediFlowAppleShared

final class HomeBaseEntryFetchTests: XCTestCase {
    override func tearDown() { EntryFetchURLProtocol.handler = nil; super.tearDown() }
    private func client(_ handler: @escaping (URLRequest) throws -> (Int, String)) -> HomeBasePatientsClient {
        EntryFetchURLProtocol.handler = handler
        let configuration = URLSessionConfiguration.ephemeral; configuration.protocolClasses = [EntryFetchURLProtocol.self]
        return HomeBasePatientsClient(configuration: .init(serverURLString: "https://localhost:3443"), session: URLSession(configuration: configuration))
    }
    private func body(id: String = "synthetic-old-entry", patientId: String = "synthetic-patient") -> String {
        "{\"id\":\"\(id)\",\"patientId\":\"\(patientId)\",\"type\":\"note\",\"title\":\"ENC:synthetic\",\"content\":\"ENC:synthetic\",\"date\":\"2025-01-01T00:00:00Z\",\"version\":7}"
    }
    func testRecordingContractKeepsServerAuthorAndAcceptsHistoricalNullOrMissing() throws {
        let url = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .appendingPathComponent("../../../contracts/entry-recording.v1.json").standardizedFileURL
        let cases = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [[String: Any]])
        let decoder = JSONDecoder(); decoder.dateDecodingStrategy = .iso8601
        for item in cases {
            let bytes = try JSONSerialization.data(withJSONObject: try XCTUnwrap(item["entry"]))
            let entry = try decoder.decode(HomeBaseEntrySummary.self, from: bytes)
            let expected = item["name"] as? String == "operatore" ? "Ada Sintetica" : nil
            XCTAssertEqual(entry.recordedBy, expected)
            XCTAssertEqual(ClinicalFieldCrypto.decryptEntry(entry, masterKey: nil).recordedBy, expected)
            let key = SymmetricKey(size: .bits256)
            var wire = try XCTUnwrap(item["entry"] as? [String: Any])
            let jsonTitle = try XCTUnwrap(CryptoService.jsonEncode(entry.title))
            let protectedTitle = try XCTUnwrap(CryptoService.encryptField(jsonTitle, masterKey: key))
            wire["title"] = protectedTitle
            let encrypted = try decoder.decode(HomeBaseEntrySummary.self, from: JSONSerialization.data(withJSONObject: wire))
            let encoder = JSONEncoder()
            encoder.dateEncodingStrategy = .iso8601
            let reloaded = try decoder.decode(HomeBaseEntrySummary.self, from: encoder.encode(encrypted))
            XCTAssertEqual(reloaded.title, protectedTitle)
            let opened = ClinicalFieldCrypto.decryptEntry(reloaded, masterKey: key)
            XCTAssertEqual(opened.title, entry.title)
            XCTAssertEqual(opened.recordedBy, expected)
            let label = PairedPatientsWorkspaceSupport.diaryRegistration(recordedBy: opened.recordedBy, createdAt: opened.createdAt)
            if let expected {
                XCTAssertTrue(label.contains(" da " + expected))
            } else {
                XCTAssertFalse(label.contains(" da "))
            }
            XCTAssertEqual(entry.createdAt, ISO8601DateFormatter().date(from: "2026-11-07T14:35:00Z"))
        }
    }

    func testDiaryRegistrationOmitsUnreadableAuthorFromDecodedEntry() throws {
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .iso8601
        let cases = [
            ("Ada Sintetica", "Registrata da Ada Sintetica"),
            ("[LOCKED DATA]", "Registrata"),
            (" Contenuto cifrato non leggibile con la chiave di questa sessione. ", "Registrata"),
            ("ENC:synthetic", "Registrata"),
            ("ENC2:synthetic", "Registrata")
        ]
        for (author, expected) in cases {
            var wire = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(body().utf8)) as? [String: Any])
            wire["recordedBy"] = author
            let entry = try decoder.decode(HomeBaseEntrySummary.self, from: JSONSerialization.data(withJSONObject: wire))
            let opened = ClinicalFieldCrypto.decryptEntry(entry, masterKey: nil)
            XCTAssertEqual(PairedPatientsWorkspaceSupport.diaryRegistration(recordedBy: opened.recordedBy, createdAt: opened.createdAt), expected)
        }
    }

    func testRegistrationDateAcrossMidnightWithoutAnAuthor() throws {
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .iso8601
        for (zone, expected) in [("UTC", "31 ottobre 2026 alle 23:30"), ("Europe/Rome", "01 novembre 2026 alle 00:30")] {
            let timeZone = try XCTUnwrap(TimeZone(identifier: zone))
            var wire = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(body().utf8)) as? [String: Any])
            wire["date"] = "2026-10-29T00:00:00Z"
            for timestamp in ["2026-10-31T23:30:00Z", nil] {
                wire["createdAt"] = timestamp
                let entry = try decoder.decode(HomeBaseEntrySummary.self, from: JSONSerialization.data(withJSONObject: wire))
                XCTAssertEqual(entry.date, ISO8601DateFormatter().date(from: "2026-10-29T00:00:00Z"))
                let label = PairedPatientsWorkspaceSupport.diaryRegistration(recordedBy: entry.recordedBy, createdAt: entry.createdAt, timeZone: timeZone)
                XCTAssertEqual(label, timestamp == nil ? "Registrata" : "Registrata il " + expected)
            }
        }
    }

    func testProtocolFetchReadsExactOldEntryFreshWithPairedAndOperatorScope() async throws {
        let source: any HomeBasePatientsDataSource = client { request in
            XCTAssertEqual(request.httpMethod, "GET")
            XCTAssertEqual(request.url?.path, "/api/v1/network/patients/synthetic-patient/entries/synthetic-old-entry")
            XCTAssertNil(request.url?.query)
            XCTAssertEqual(request.value(forHTTPHeaderField: "Cache-Control"), "no-store")
            XCTAssertEqual(request.cachePolicy, .reloadIgnoringLocalAndRemoteCacheData)
            XCTAssertEqual(request.value(forHTTPHeaderField: "x-mediflow-paired-client-id"), "synthetic-client")
            XCTAssertEqual(request.value(forHTTPHeaderField: "x-mediflow-paired-client-token"), "synthetic-token")
            XCTAssertEqual(request.value(forHTTPHeaderField: "Cookie"), "mediflow_session=synthetic; ambulatory_id=synthetic-ambulatory")
            return (200, self.body())
        }
        let entry = try await source.fetchEntry(patientId: "synthetic-patient", entryId: "synthetic-old-entry", credentials: .init(clientId: "synthetic-client", clientToken: "synthetic-token"), sessionCookie: "mediflow_session=synthetic", ambulatoryId: "synthetic-ambulatory")
        XCTAssertEqual(entry.id, "synthetic-old-entry"); XCTAssertEqual(entry.version, 7); XCTAssertEqual(entry.title, "ENC:synthetic")
    }
    func testNotFoundAuthenticationAndWrongRecordNeverBecomeSuccessOrCreate() async throws {
        for status in [401, 403, 404] {
            var requests = 0
            let source = client { request in requests += 1; XCTAssertEqual(request.httpMethod, "GET"); return (status, "{}") }
            do {
                _ = try await source.fetchEntry(patientId: "synthetic-patient", entryId: "synthetic-old-entry", credentials: .init(clientId: "synthetic-client", clientToken: "synthetic-token"), sessionCookie: "mediflow_session=synthetic", ambulatoryId: "synthetic-ambulatory")
                XCTFail("Expected HTTP failure")
            } catch HomeBaseClientError.httpStatus(let code, _) { XCTAssertEqual(code, status) }
            XCTAssertEqual(requests, 1)
        }
        let exact = client { _ in (200, self.body()) }
        let accepted = try await exact.fetchEntry(patientId: "synthetic-patient", entryId: "synthetic-old-entry", credentials: .init(clientId: "synthetic-client", clientToken: "synthetic-token"), sessionCookie: "mediflow_session=synthetic", ambulatoryId: "synthetic-ambulatory")
        XCTAssertEqual(accepted.patientId, "synthetic-patient")
        XCTAssertEqual(accepted.id, "synthetic-old-entry")
        for record in [body(id: "different-entry"), body(patientId: "different-patient"),
                       body(id: "different-entry", patientId: "different-patient")] {
            let source = client { _ in (200, record) }
            do {
                _ = try await source.fetchEntry(patientId: "synthetic-patient", entryId: "synthetic-old-entry", credentials: .init(clientId: "synthetic-client", clientToken: "synthetic-token"), sessionCookie: "mediflow_session=synthetic", ambulatoryId: "synthetic-ambulatory")
                XCTFail("Wrong record must be rejected")
            } catch HomeBaseClientError.contract {}
        }
    }
}
private final class EntryFetchURLProtocol: URLProtocol {
    static var handler: ((URLRequest) throws -> (Int, String))?
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        do {
            let (status, body) = try Self.handler!(request)
            client?.urlProtocol(self, didReceive: HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: nil)!, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: Data(body.utf8)); client?.urlProtocolDidFinishLoading(self)
        } catch { client?.urlProtocol(self, didFailWithError: error) }
    }
    override func stopLoading() {}
}
