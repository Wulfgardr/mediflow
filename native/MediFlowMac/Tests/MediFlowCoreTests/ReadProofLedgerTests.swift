import XCTest
import Crypto
@testable import MediFlowCore

final class ReadProofLedgerTests: XCTestCase {
    private let key = SymmetricKey(size: .bits256)
    private let otherKey = SymmetricKey(size: .bits256)

    private func digest(_ value: String) -> String {
        SHA256.hash(data: Data(value.utf8)).map { String(format: "%02x", $0) }.joined()
    }

    func testProvesOnlyEnvelopesThisSessionDecrypted() throws {
        let id = "ledger-" + UUID().uuidString
        let readable = try XCTUnwrap(CryptoService.encryptField("\"Motivazione sintetica\"", masterKey: key))
        let unreadable = try XCTUnwrap(CryptoService.encryptField("\"Altra chiave\"", masterKey: otherKey))
        ReadProofLedger.note(id, ["motivation": readable, "deletionReason": unreadable, "notes": "testo in chiaro", "evidence": nil], masterKey: key)
        ReadProofLedger.note(id, ["deletionReason": unreadable], masterKey: nil)
        let url = URL(fileURLWithPath: "/api/v1/network/patients/p/therapies/\(id)")
        XCTAssertEqual(ReadProofLedger.proofs(for: url), digest(readable))
        XCTAssertEqual(ReadProofLedger.proofs(for: URL(fileURLWithPath: "/api/v1/network/patients/altro")), "")
    }

    func testKeepsOnlyTheLatestEnvelopePerFieldAndEmptiesOnClear() throws {
        let id = "ledger-" + UUID().uuidString
        let url = URL(fileURLWithPath: "/api/v1/network/patients/\(id)")
        var latest: [String] = []
        for cycle in 0..<300 {
            latest = try ["notes", "diagnoses"].map { _ in try XCTUnwrap(CryptoService.encryptField("\"Ciclo \(cycle)\"", masterKey: key)) }
            ReadProofLedger.note(id, ["notes": latest[0], "diagnoses": latest[1]], masterKey: key)
        }
        let header = ReadProofLedger.proofs(for: url)
        XCTAssertEqual(header, latest.map(digest).sorted().joined(separator: " "))
        XCTAssertLessThan(header.utf8.count, 4096)
        ReadProofLedger.clear()
        XCTAssertEqual(ReadProofLedger.proofs(for: url), "")
    }
}
