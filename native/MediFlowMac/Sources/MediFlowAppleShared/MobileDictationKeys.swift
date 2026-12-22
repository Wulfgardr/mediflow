import CryptoKit
import Foundation
import LocalAuthentication
import Security

enum MobileDictationError: Error, Equatable {
    case locked, missingKey, expired, busy, mismatch, storage, invalidBlock
}

struct MobileDictation: Codable, Equatable {
    let id: UUID
    let stop: UUID
    let started: Date
}

struct MobileDictationIndex: Codable {
    let recording: MobileDictation
    let authority: Data
    var deadline: Date?
    var reachedLimit: Bool?
    var samples = 0
    var finished = false
}

@MainActor
protocol MobileDictationKeys {
    func authorize() async throws
    func lock()
    func inventory() throws -> [MobileDictationIndex]
    func create(_ index: MobileDictationIndex) throws
    func key(_ id: UUID) throws -> SymmetricKey
    func update(_ index: MobileDictationIndex) throws
    func remove(_ id: UUID?) throws
}

@MainActor
final class MobileDictationKeychain: MobileDictationKeys {
    private var context: LAContext?
    private let invalidate: (LAContext) -> Void

    init(context: LAContext? = nil, invalidate: @escaping (LAContext) -> Void = { $0.invalidate() }) {
        self.context = context
        self.invalidate = invalidate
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

    func inventory() throws -> [MobileDictationIndex] {
        var request = query(nil)
        request[kSecReturnAttributes as String] = true
        request[kSecMatchLimit as String] = kSecMatchLimitAll
        var result: CFTypeRef?
        let code = SecItemCopyMatching(request as CFDictionary, &result)
        if code == errSecItemNotFound { return [] }
        guard code == errSecSuccess, let items = result as? [[String: Any]] else { throw MobileDictationError.locked }
        return try items.map { item in
            guard let data = item[kSecAttrGeneric as String] as? Data else { throw MobileDictationError.storage }
            let index = try JSONDecoder().decode(MobileDictationIndex.self, from: data)
            guard item[kSecAttrAccount as String] as? String == index.recording.id.uuidString else {
                throw MobileDictationError.mismatch
            }
            return index
        }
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
        var result: CFTypeRef?
        let code = SecItemCopyMatching(request as CFDictionary, &result)
        if code == errSecItemNotFound { throw MobileDictationError.missingKey }
        guard code == errSecSuccess, let data = result as? Data, data.count == 32 else { throw MobileDictationError.locked }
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
        let code = SecItemDelete(query(id) as CFDictionary)
        guard code == errSecSuccess || code == errSecItemNotFound else { throw MobileDictationError.storage }
    }
}
