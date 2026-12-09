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
        ReadProofLedger.note(id, [readable, unreadable, "testo in chiaro", nil], masterKey: key)
        ReadProofLedger.note(id, [unreadable], masterKey: nil)
        let url = URL(fileURLWithPath: "/api/v1/network/patients/p/therapies/\(id)")
        XCTAssertEqual(ReadProofLedger.proofs(for: url), digest(readable))
        XCTAssertEqual(ReadProofLedger.proofs(for: URL(fileURLWithPath: "/api/v1/network/patients/altro")), "")
    }
}
