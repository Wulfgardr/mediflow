import CryptoKit
import Foundation
import LocalAuthentication
import Security

@MainActor
final class MobileOfflineSnapshotLocalUnlock {
    private var activeContext: LAContext?

    private var keyIdentifier: [String: Any] {
        [kSecClass as String: kSecClassGenericPassword,
         kSecAttrService as String: "com.mediflow.mobile-offline-snapshot",
         kSecAttrAccount as String: "device-key-v1",
         kSecAttrSynchronizable as String: false,
         kSecUseDataProtectionKeychain as String: true]
    }

    func invalidate() {
        activeContext?.invalidate()
        activeContext = nil
    }

    func unlock(createIfMissing: Bool) async throws -> SymmetricKey {
        invalidate()
        let context = LAContext()
        activeContext = context
        defer {
            context.invalidate()
            if activeContext === context { activeContext = nil }
        }
        let reason = "Apri la copia locale dei pazienti e le bozze MediFlow"
        guard (try? await context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason)) == true,
              activeContext === context, !Task.isCancelled else { throw MobileOfflineSnapshotStoreError.locked }
        var query = keyIdentifier
        query[kSecUseAuthenticationContext as String] = context
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        if status == errSecItemNotFound && createIfMissing {
            guard let access = SecAccessControlCreateWithFlags(nil, kSecAttrAccessibleWhenPasscodeSetThisDeviceOnly,
                                                               .userPresence, nil) else { throw MobileOfflineSnapshotStoreError.locked }
            var add = keyIdentifier
            add[kSecAttrAccessControl as String] = access
            add[kSecUseAuthenticationContext as String] = context
            add[kSecValueData as String] = SymmetricKey(size: .bits256).withUnsafeBytes { Data($0) }
            let added = SecItemAdd(add as CFDictionary, nil)
            guard added == errSecSuccess || added == errSecDuplicateItem,
                  SecItemCopyMatching(query as CFDictionary, &result) == errSecSuccess else { throw MobileOfflineSnapshotStoreError.locked }
        } else if status != errSecSuccess { throw MobileOfflineSnapshotStoreError.locked }
        guard let data = result as? Data, data.count == 32 else { throw MobileOfflineSnapshotStoreError.locked }
        return SymmetricKey(data: data)
    }

    func revoke() throws {
        invalidate()
        let result = SecItemDelete(keyIdentifier as CFDictionary)
        guard result == errSecSuccess || result == errSecItemNotFound else { throw MobileOfflineSnapshotStoreError.storage }
    }
}
