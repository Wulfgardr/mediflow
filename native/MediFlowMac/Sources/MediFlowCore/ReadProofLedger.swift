import Foundation
import Crypto

public enum ReadProofLedger {
    public static let header = "x-mediflow-read-proofs"
    private static let lock = NSLock()
    private static var digests: [String: Set<String>] = [:]

    public static func note(_ id: String, _ envelopes: [String?], masterKey: SymmetricKey?) {
        guard let masterKey else { return }
        let read = envelopes.compactMap { $0 }.filter {
            CryptoService.isCiphertext($0) && CryptoService.decryptField($0, masterKey: masterKey) != nil
        }.map { SHA256.hash(data: Data($0.utf8)).map { String(format: "%02x", $0) }.joined() }
        lock.lock(); defer { lock.unlock() }
        digests[id, default: []].formUnion(read)
    }

    public static func proofs(for url: URL) -> String {
        lock.lock(); defer { lock.unlock() }
        return Set(url.pathComponents.flatMap { digests[$0] ?? [] }).sorted().joined(separator: " ")
    }
}
