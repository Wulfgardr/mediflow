import CryptoKit
import Foundation
import MediFlowCore

enum MobileSnapshotRetentionWindow: String, Codable, CaseIterable {
    case hours24, days3, days7

    var seconds: TimeInterval {
        switch self {
        case .hours24: return 86_400
        case .days3: return 3 * 86_400
        case .days7: return MobileOfflineSnapshot.maximumRetention
        }
    }
}

@MainActor
final class MobileOfflineSnapshotPreferences {
    struct Values: Codable, Equatable {
        fileprivate(set) var isEnabled = false
        var retentionWindow = MobileSnapshotRetentionWindow.days3
        var autoSyncOnReconnect = true
        fileprivate(set) var lastSyncedAt: Date?
        fileprivate(set) var lastSyncOutcome: String?
        fileprivate(set) var requiresOnlineVerification = false
    }

    private struct Registration: Codable {
        let pairing: Data
        let authority: Data
        var values: Values
    }

    private let defaults: UserDefaults
    private let registrationKey = "mediflow.mobile-offline.registration.v1"
    private let purgeKey = "mediflow.mobile-offline.purge-pending.v1"

    private let removalKey = "mediflow.mobile-offline.authority-removed.v1"

    var authorityRemovalNotice: Bool { defaults.bool(forKey: removalKey) }
    func recordAuthorityRemoval() { defaults.set(true, forKey: removalKey) }
    func acknowledgeAuthorityRemoval() { defaults.removeObject(forKey: removalKey) }

    init(defaults: UserDefaults = .standard) { self.defaults = defaults }

    private var registration: Registration? {
        guard let data = defaults.data(forKey: registrationKey) else { return nil }
        return try? PropertyListDecoder().decode(Registration.self, from: data)
    }

    private func digest(_ fields: [String?]) -> Data {
        var hash = SHA256()
        for field in fields {
            var length = (field.map { UInt64($0.utf8.count) } ?? UInt64.max).bigEndian
            withUnsafeBytes(of: &length) { hash.update(bufferPointer: $0) }
            if let field { hash.update(data: Data(field.utf8)) }
        }
        return Data(hash.finalize())
    }

    private func pairing(_ c: MobileSnapshotContext) -> Data {
        digest([c.pairedClientID, c.serverURL, c.operatorID])
    }

    private func authority(_ c: MobileSnapshotContext) -> Data {
        digest([c.pairedClientID, c.serverURL, c.operatorID, c.tlsPin, c.pairedTokenDigest.base64EncodedString(),
                c.archiveGeneration, c.ambulatoryID])
    }

    var purgePending: Bool {
        defaults.bool(forKey: purgeKey) || (defaults.object(forKey: registrationKey) != nil && registration == nil)
    }

    func changedAuthority(_ context: MobileSnapshotContext) -> Bool {
        registration.map { $0.authority != authority(context) } ?? false
    }

    func values(for context: MobileSnapshotContext) -> Values {
        guard !purgePending, let saved = registration, saved.authority == authority(context) else { return Values() }
        return saved.values
    }

    func activate(for context: MobileSnapshotContext) throws {
        guard context.isValid, !purgePending, !changedAuthority(context) else { throw MobileOfflineSyncError.authorityChanged }
        var values = values(for: context)
        values.isEnabled = true
        try save(.init(pairing: pairing(context), authority: authority(context), values: values))
    }

    func configure(for context: MobileSnapshotContext, retention: MobileSnapshotRetentionWindow, autoSyncOnReconnect: Bool) throws {
        try update(context) {
            $0.retentionWindow = retention
            $0.autoSyncOnReconnect = autoSyncOnReconnect
        }
    }

    func recordSync(for context: MobileSnapshotContext, at time: Date, outcome: String) throws {
        try update(context) {
            $0.lastSyncedAt = time
            $0.lastSyncOutcome = outcome
        }
    }

    func requireOnlineVerification(_ required: Bool, for context: MobileSnapshotContext) throws {
        try update(context) { $0.requiresOnlineVerification = required }
    }

    private func update(_ context: MobileSnapshotContext, _ change: (inout Values) -> Void) throws {
        guard var saved = registration, !purgePending, saved.authority == authority(context) else {
            throw MobileOfflineSyncError.disabled
        }
        change(&saved.values)
        try save(saved)
    }

    private func save(_ registration: Registration) throws {
        defaults.set(try PropertyListEncoder().encode(registration), forKey: registrationKey)
    }

    func clear(for context: MobileSnapshotContext) {
        if registration?.pairing == pairing(context) { beginPurge() }
    }

    func beginPurge() {
        defaults.set(true, forKey: purgeKey)
        defaults.removeObject(forKey: registrationKey)
    }

    func finishPurge() { defaults.removeObject(forKey: purgeKey) }
}

@MainActor
protocol MobileOfflineSnapshotUnlocking: AnyObject {
    func unlock(createIfMissing: Bool) async throws -> SymmetricKey
    func invalidate()
    func revoke() throws
}

extension MobileOfflineSnapshotLocalUnlock: MobileOfflineSnapshotUnlocking {}

@MainActor
final class MobileOfflineSnapshotAccess {
    private let device: any MobileOfflineSnapshotUnlocking
    private var key: SymmetricKey?
    var isUnlocked: Bool { key != nil }

    init(_ device: any MobileOfflineSnapshotUnlocking) { self.device = device }

    func unlock(createIfMissing: Bool) async throws {
        if isUnlocked { return }
        let unlocked = try await device.unlock(createIfMissing: createIfMissing)
        try Task.checkCancellation()
        guard unlocked.bitCount == 256 else { throw MobileOfflineSnapshotStoreError.locked }
        key = unlocked
    }

    func vaultKey(_: Bool) async throws -> SymmetricKey {
        guard let key, !Task.isCancelled else { throw MobileOfflineSnapshotStoreError.locked }
        return key
    }

    func lock() {
        key = nil
        device.invalidate()
    }
}
