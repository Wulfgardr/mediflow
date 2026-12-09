import Foundation
import Crypto

public enum ReadProofLedger {
    public static let header = "x-mediflow-read-proofs"
    private static let lock = NSLock()
    private static var digests: [String: [String: String]] = [:]

    public static func note(_ id: String, _ envelopes: [String: String?], masterKey: SymmetricKey?) {
        guard let masterKey else { return }
        let read = envelopes.compactMapValues { $0 }.filter {
            CryptoService.isCiphertext($0.value) && CryptoService.decryptField($0.value, masterKey: masterKey) != nil
        }.mapValues { SHA256.hash(data: Data($0.utf8)).map { String(format: "%02x", $0) }.joined() }
        lock.lock(); defer { lock.unlock() }
        digests[id, default: [:]].merge(read) { $1 }
    }

    public static func proofs(for url: URL) -> String {
        lock.lock(); defer { lock.unlock() }
        return Set(url.pathComponents.flatMap { digests[$0]?.values.map { $0 } ?? [] }).sorted().joined(separator: " ")
    }

    public static func clear() {
        lock.lock(); defer { lock.unlock() }
        digests.removeAll()
    }
}
