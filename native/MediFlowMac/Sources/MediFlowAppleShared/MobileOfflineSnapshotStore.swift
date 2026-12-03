import CryptoKit
import Darwin
import Foundation
import MediFlowCore

enum MobileOfflineSnapshotStoreError: Error, Equatable {
    case corrupt, contextMismatch, locked, storage, changed, wouldLoseDraft
}

@MainActor
final class MobileOfflineSnapshotStore {
    struct OpenedVault: Codable, Equatable {
        let revision: UUID
        let state: MobileOfflineVaultState
        let lastOpenedAt: Date?
    }

    struct Consultation {
        let freshness: MobileOfflineSnapshot.Freshness
        let lastVerifiedAt: Date
        let patients: [String: MobilePatientSnapshotRecord]
    }

    private static let aad = Data("MediFlow.mobile-offline-snapshot.v1".utf8)
    private static var production: MobileOfflineSnapshotStore?
    private let directory: URL
    private let keyProvider: (Bool) async throws -> SymmetricKey
    private let revokeKey: () throws -> Void
    private let protectFile: (URL) throws -> Void
    private var generation = UUID()
    private var purgeIncomplete = false
    var fileURL: URL { directory.appendingPathComponent("offline-vault.v1") }

    static func applicationStore() throws -> MobileOfflineSnapshotStore {
        if let production { return production }
        guard let support = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first else {
            throw MobileOfflineSnapshotStoreError.storage
        }
        let unlock = MobileOfflineSnapshotLocalUnlock()
        let store = MobileOfflineSnapshotStore(directory: support.appendingPathComponent("MediFlow/MobileOffline", isDirectory: true),
                                               keyProvider: unlock.unlock, revokeKey: unlock.revoke)
        production = store
        return store
    }

    init(directory: URL, keyProvider: @escaping (Bool) async throws -> SymmetricKey, revokeKey: @escaping () throws -> Void,
         protectFile: @escaping (URL) throws -> Void = MobileVisitStore.protect) {
        self.directory = directory
        self.keyProvider = keyProvider
        self.revokeKey = revokeKey
        self.protectFile = protectFile
    }

    private func validate(_ key: SymmetricKey, ticket: UUID) throws {
        guard ticket == generation, !Task.isCancelled, key.bitCount == 256 else { throw MobileOfflineSnapshotStoreError.locked }
    }

    private func exists() throws -> Bool {
        do { _ = try FileManager.default.attributesOfItem(atPath: fileURL.path); return true }
        catch let error as CocoaError where error.code == .fileReadNoSuchFile || error.code == .fileNoSuchFile { return false }
        catch { throw MobileOfflineSnapshotStoreError.storage }
    }

    private func ciphertext() throws -> Data? {
        do { return try Data(contentsOf: fileURL) }
        catch let error as CocoaError where error.code == .fileReadNoSuchFile { return nil }
        catch { throw MobileOfflineSnapshotStoreError.storage }
    }

    private func decode(_ data: Data, key: SymmetricKey, context: MobileSnapshotContext) throws -> OpenedVault {
        let opened: OpenedVault
        do {
            let box = try AES.GCM.SealedBox(combined: data)
            let clear = try AES.GCM.open(box, using: key, authenticating: Self.aad)
            opened = try JSONDecoder().decode(OpenedVault.self, from: clear)
            guard opened.state.isValid, opened.lastOpenedAt.map({ $0 >= opened.state.snapshot.capturedAt }) != false else {
                throw MobileOfflineSnapshotStoreError.corrupt
            }
        } catch { throw MobileOfflineSnapshotStoreError.corrupt }
        guard opened.state.snapshot.context == context else { throw MobileOfflineSnapshotStoreError.contextMismatch }
        return opened
    }

    private func withOpenedVault<T>(context: MobileSnapshotContext, _ use: (OpenedVault, SymmetricKey) throws -> T) async throws -> T? {
        guard !purgeIncomplete else { throw MobileOfflineSnapshotStoreError.locked }
        guard context.isValid else { throw MobileOfflineSnapshotStoreError.contextMismatch }
        guard try exists() else { return nil }
        let ticket = generation
        let key = try await keyProvider(false)
        try validate(key, ticket: ticket)
        guard let bytes = try ciphertext() else { return nil }
        return try use(decode(bytes, key: key, context: context), key)
    }

    func readForReconciliation(context: MobileSnapshotContext) async throws -> OpenedVault? {
        try await withOpenedVault(context: context) { opened, _ in opened }
    }

    func consult(context: MobileSnapshotContext, at now: Date) async throws -> Consultation? {
        try await withOpenedVault(context: context) { opened, key in
            let snapshot = opened.state.snapshot
            let freshness = opened.lastOpenedAt.map { now < $0 } == true ? .clockMovedBackwards : snapshot.freshness(at: now)
            let readable = freshness == .fresh || freshness == .aging
            if now.timeIntervalSinceReferenceDate.isFinite, now >= snapshot.lastVerifiedAt, now > (opened.lastOpenedAt ?? .distantPast) {
                try persist(.init(revision: UUID(), state: opened.state, lastOpenedAt: now), key: key)
            }
            return Consultation(freshness: freshness, lastVerifiedAt: snapshot.lastVerifiedAt, patients: readable ? snapshot.patients : [:])
        }
    }

    @discardableResult
    func save(_ state: MobileOfflineVaultState, replacing revision: UUID?) async throws -> OpenedVault {
        guard !purgeIncomplete else { throw MobileOfflineSnapshotStoreError.locked }
        guard state.isValid else { throw MobileOfflineSnapshotStoreError.corrupt }
        let missing = try !exists()
        if missing && revision != nil { throw MobileOfflineSnapshotStoreError.changed }
        let ticket = generation
        let unlocked = try await keyProvider(missing)
        try validate(unlocked, ticket: ticket)
        let previous = try ciphertext().map { try decode($0, key: unlocked, context: state.snapshot.context) }
        guard previous?.revision == revision else { throw MobileOfflineSnapshotStoreError.changed }
        if let previous {
            guard state.preservesOutbox(of: previous.state) else { throw MobileOfflineSnapshotStoreError.wouldLoseDraft }
            guard state.snapshot.lastVerifiedAt >= previous.state.snapshot.lastVerifiedAt else { throw MobileOfflineSnapshotStoreError.changed }
        }
        let lastOpened = previous?.lastOpenedAt.map { max($0, state.snapshot.capturedAt) }
        let opened = OpenedVault(revision: UUID(), state: state, lastOpenedAt: lastOpened)
        try persist(opened, key: unlocked)
        return opened
    }

    private func persist(_ vault: OpenedVault, key: SymmetricKey) throws {
        let files = FileManager.default
        let staging = directory.appendingPathComponent(UUID().uuidString)
        do {
            try files.createDirectory(at: directory, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
            try Self.setPermissions(0o700, at: directory)
            try MobileVisitStore.protect(directory)
            let clear = try JSONEncoder().encode(vault)
            guard let bytes = try AES.GCM.seal(clear, using: key, authenticating: Self.aad).combined else {
                throw MobileOfflineSnapshotStoreError.storage
            }
            defer { try? files.removeItem(at: staging) }
            #if os(iOS)
            try bytes.write(to: staging, options: [.atomic, .completeFileProtection])
            #else
            try bytes.write(to: staging, options: .atomic)
            #endif
            try Self.setPermissions(0o600, at: staging)
            try protectFile(staging)
            guard rename(staging.path, fileURL.path) == 0 else { throw MobileOfflineSnapshotStoreError.storage }
        } catch { throw MobileOfflineSnapshotStoreError.storage }
    }

    private static func setPermissions(_ mode: Int, at url: URL) throws {
        let files = FileManager.default
        try files.setAttributes([.posixPermissions: mode], ofItemAtPath: url.path)
        guard (try files.attributesOfItem(atPath: url.path)[.posixPermissions] as? NSNumber)?.intValue == mode else {
            throw MobileOfflineSnapshotStoreError.storage
        }
    }

    func purge() throws {
        generation = UUID()
        purgeIncomplete = true
        var deletionFailed = false
        do { try FileManager.default.removeItem(at: directory) }
        catch let error as CocoaError where error.code == .fileNoSuchFile { }
        catch { deletionFailed = true }
        try revokeKey()
        if deletionFailed { throw MobileOfflineSnapshotStoreError.storage }
        purgeIncomplete = false
    }
}
