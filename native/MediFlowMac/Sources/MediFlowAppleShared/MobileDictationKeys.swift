import CryptoKit
import Foundation
import LocalAuthentication
import Security

enum MobileDictationError: Error, Equatable {
    case locked, missingKey, discarded, invalidIndex, expired, busy, mismatch, storage, invalidBlock
}

struct MobileDictation: Codable, Equatable {
    let id: UUID
    let stop: UUID
    let started: Date
}

struct MobileDictationIndex: Codable {
    let recording: MobileDictation
    let authority: Data
    let deadline: Date
    var reachedLimit = false
    var samples = 0
    var finished = false
    var lost: Int?
}

enum MobileDictationKeyStatus {
    case present, absent, inaccessible

    init(_ code: OSStatus) {
        switch code {
        case errSecSuccess: self = .present
        case errSecItemNotFound: self = .absent
        default: self = .inaccessible
        }
    }
}

@MainActor
protocol MobileDictationKeys {
    func authorize() async throws
    func lock()
    func inventory() throws -> Set<UUID>
    func index(_ id: UUID) throws -> MobileDictationIndex?
    func create(_ index: MobileDictationIndex) throws
    func key(_ id: UUID) throws -> SymmetricKey
    func update(_ index: MobileDictationIndex) throws
    func remove(_ id: UUID?) throws
}

@MainActor
final class MobileDictationKeychain: MobileDictationKeys {
    typealias Search = (CFDictionary, UnsafeMutablePointer<CFTypeRef?>?) -> OSStatus
    private var context: LAContext?
    private let invalidate: (LAContext) -> Void
    private let search: Search
    private let erase: (CFDictionary) -> OSStatus

    init(context: LAContext? = nil, invalidate: @escaping (LAContext) -> Void = { $0.invalidate() },
         search: @escaping Search = SecItemCopyMatching, erase: @escaping (CFDictionary) -> OSStatus = SecItemDelete) {
        self.context = context
        self.invalidate = invalidate
        self.search = search
        self.erase = erase
    }
    private let service = "com.mediflow.mobile-dictation.v1"

    private func query(_ id: UUID?) -> [String: Any] {
        var values: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrSynchronizable as String: false,
            kSecUseDataProtectionKeychain as String: true
        ]
        if let id { values[kSecAttrAccount as String] = id.uuidString }
        return values
    }

    private func find(_ request: [String: Any]) throws -> CFTypeRef? {
        var result: CFTypeRef?
        switch MobileDictationKeyStatus(search(request as CFDictionary, &result)) {
        case .present:
            guard let result else { throw MobileDictationError.locked }
            return result
        case .absent: return nil
        case .inaccessible: throw MobileDictationError.locked
        }
    }

    func lock() {
        if let context { invalidate(context) }
        context = nil
    }

    func authorize() async throws {
        lock()
        let candidate = LAContext()
        context = candidate
        let reason = "Sblocca i dettati salvati su questo dispositivo."
        guard try await candidate.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason),
              context === candidate, !Task.isCancelled else { throw MobileDictationError.locked }
        candidate.interactionNotAllowed = true
    }

    func inventory() throws -> Set<UUID> {
        var request = query(nil)
        request[kSecReturnAttributes as String] = true
        request[kSecMatchLimit as String] = kSecMatchLimitAll
        guard let found = try find(request) else { return [] }
        guard let items = found as? [[String: Any]] else { throw MobileDictationError.locked }
        return Set(items.compactMap { ($0[kSecAttrAccount as String] as? String).flatMap(UUID.init(uuidString:)) })
    }

    func index(_ id: UUID) throws -> MobileDictationIndex? {
        var request = query(id)
        request[kSecReturnAttributes as String] = true
        guard let found = try find(request) else { return nil }
        guard let item = found as? [String: Any] else { throw MobileDictationError.locked }
        guard let bytes = item[kSecAttrGeneric as String] as? Data else { throw MobileDictationError.invalidIndex }
        return try Self.decode(bytes, for: id)
    }

    static func decode(_ bytes: Data, for id: UUID) throws -> MobileDictationIndex {
        guard let index = try? JSONDecoder().decode(MobileDictationIndex.self, from: bytes),
              index.recording.id == id, index.authority.count == 32,
              (0...MobileDictationStore.limit).contains(index.samples),
              (0...(MobileDictationStore.limit - index.samples)).contains(index.lost ?? 0) else { throw MobileDictationError.invalidIndex }
        return index
    }

    func attributes(_ index: MobileDictationIndex, makeAccess: (CFString, SecAccessControlCreateFlags) -> SecAccessControl? = {
        SecAccessControlCreateWithFlags(nil, $0, $1, nil)
    }) throws -> [String: Any] {
        guard let context, let access = makeAccess(kSecAttrAccessibleWhenPasscodeSetThisDeviceOnly, .userPresence) else {
            throw MobileDictationError.locked
        }
        var item = query(index.recording.id)
        item[kSecUseAuthenticationContext as String] = context
        item[kSecAttrAccessControl as String] = access
        item[kSecAttrGeneric as String] = try JSONEncoder().encode(index)
        item[kSecValueData as String] = SymmetricKey(size: .bits256).withUnsafeBytes { Data($0) }
        return item
    }

    func create(_ index: MobileDictationIndex) throws {
        let item = try attributes(index)
        guard SecItemAdd(item as CFDictionary, nil) == errSecSuccess else { throw MobileDictationError.storage }
    }

    func key(_ id: UUID) throws -> SymmetricKey {
        guard let context else { throw MobileDictationError.locked }
        var request = query(id)
        request[kSecUseAuthenticationContext as String] = context
        request[kSecReturnData as String] = true
        guard let found = try find(request) else { throw MobileDictationError.missingKey }
        guard let data = found as? Data, data.count == 32 else { throw MobileDictationError.locked }
        return SymmetricKey(data: data)
    }

    func update(_ index: MobileDictationIndex) throws {
        guard let context else { throw MobileDictationError.locked }
        var request = query(index.recording.id)
        request[kSecUseAuthenticationContext as String] = context
        let changes = [kSecAttrGeneric as String: try JSONEncoder().encode(index)]
        guard SecItemUpdate(request as CFDictionary, changes as CFDictionary) == errSecSuccess else {
            throw MobileDictationError.storage
        }
    }

    func remove(_ id: UUID?) throws {
        guard MobileDictationKeyStatus(erase(query(id) as CFDictionary)) != .inaccessible else {
            throw MobileDictationError.storage
        }
    }
}
