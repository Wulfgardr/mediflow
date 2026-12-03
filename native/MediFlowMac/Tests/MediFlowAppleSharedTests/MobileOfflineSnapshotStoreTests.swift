import CryptoKit
import Foundation
import MediFlowCore
import XCTest
@testable import MediFlowAppleShared

@MainActor
final class MobileOfflineSnapshotStoreTests: XCTestCase {
    typealias Store = MobileOfflineSnapshotStore
    typealias Failure = MobileOfflineSnapshotStoreError
    private var directory: URL!
    private let key = SymmetricKey(data: Data(repeating: 19, count: 32))
    private let time = Date(timeIntervalSinceReferenceDate: 1000)

    override func setUp() async throws {
        directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
    }

    override func tearDown() async throws {
        if FileManager.default.fileExists(atPath: directory.path) { try FileManager.default.removeItem(at: directory) }
    }

    private func context(server: String = "https://localhost:3443", fingerprint: String = String(repeating: "a", count: 64),
                         device: String = "device-example", token: UInt8 = 2, generation: String = "archive-example",
                         user: String = "operator-example", scope: String? = "scope-example") -> MobileSnapshotContext {
        .init(serverURL: server, tlsPin: fingerprint, pairedClientID: device, pairedTokenDigest: Data(repeating: token, count: 32),
              archiveGeneration: generation, operatorID: user, ambulatoryID: scope)
    }

    private func vault(context: MobileSnapshotContext? = nil) throws -> MobileOfflineVaultState {
        let patients = ["Uno", "Due"].map { MobilePatientSnapshotRecord(id: "synthetic-" + $0, version: 1, updatedAt: time,
                                                                        firstName: "Paziente Esempio", lastName: $0) }
        let snapshot = try MobileOfflineSnapshot(context: context ?? self.context(), capturedAt: time, lastVerifiedAt: time, patients: patients)
        var state = try MobileOfflineVaultState(snapshot: snapshot)
        try state.enqueue(.init(patientID: patients[0].id, change: .newDiaryNote(text: "Annotazione sintetica sul telefono"),
                                capturedAt: time, snapshot: snapshot))
        return state
    }

    private func store() -> Store { Store(directory: directory, keyProvider: { _ in self.key }, revokeKey: {}) }

    private func assertFailure(_ expected: Failure, file: StaticString = #filePath, line: UInt = #line,
                               operation: () async throws -> Void) async {
        do {
            try await operation()
            XCTFail("Operazione accettata", file: file, line: line)
        } catch { XCTAssertEqual(error as? Failure, expected, file: file, line: line) }
    }

    func testEncryptedRoundTripWithTwoPatientsAndOutboxOnFreshStore() async throws {
        var requestedKeys: [Bool] = []
        let store = Store(directory: directory, keyProvider: { requestedKeys.append($0); return self.key }, revokeKey: {})
        let state = try vault()
        let saved = try await store.save(state, replacing: nil)
        let read = try await store.readForReconciliation(context: context())
        XCTAssertEqual(read, saved)
        XCTAssertEqual(read?.state, state)
        XCTAssertEqual(requestedKeys, [true, false])
        let reopened = try await self.store().readForReconciliation(context: context())
        XCTAssertEqual(reopened, saved)
        let first = try Data(contentsOf: store.fileURL)
        for value in ["Paziente Esempio", "Annotazione sintetica", "synthetic-Uno", "operator-example", "archive-example", "scope-example"] {
            XCTAssertNil(first.range(of: Data(value.utf8)))
        }
        _ = try await store.save(state, replacing: saved.revision)
        XCTAssertNotEqual(first, try Data(contentsOf: store.fileURL))
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: directory.path), [store.fileURL.lastPathComponent])
    }

    func testFileAndDirectoryHaveExactPermissionsAndBackupExclusionAfterReplacement() async throws {
        let store = store()
        let state = try vault()
        let saved = try await store.save(state, replacing: nil)
        _ = try await store.save(state, replacing: saved.revision)
        for (url, mode) in [(directory!, 0o700), (store.fileURL, 0o600)] {
            XCTAssertEqual(try url.resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup, true)
            let attributes = try FileManager.default.attributesOfItem(atPath: url.path)
            XCTAssertEqual((attributes[.posixPermissions] as? NSNumber)?.intValue, mode)
            #if os(iOS) && !targetEnvironment(simulator)
            XCTAssertEqual(attributes[.protectionKey] as? FileProtectionType, .complete)
            #endif
        }
    }

    func testCiphertextAADAndAuthenticatedInvalidJSONRefuseReadAndOverwrite() async throws {
        let store = store()
        let state = try vault()
        let saved = try await store.save(state, replacing: nil)
        let original = try Data(contentsOf: store.fileURL)
        var flipped = original
        flipped[flipped.count / 2] ^= 1
        let correctAAD = Data("MediFlow.mobile-offline-snapshot.v1".utf8)
        let clear = try JSONEncoder().encode(saved)
        var malformed = try XCTUnwrap(JSONSerialization.jsonObject(with: clear) as? [String: Any])
        var payload = try XCTUnwrap(malformed["state"] as? [String: Any])
        var snapshot = try XCTUnwrap(payload["snapshot"] as? [String: Any])
        snapshot["schemaVersion"] = 2
        payload["snapshot"] = snapshot
        malformed["state"] = payload
        func seal(_ data: Data, aad: Data) throws -> Data {
            try XCTUnwrap(AES.GCM.seal(data, using: key, authenticating: aad).combined)
        }
        let samples = try [flipped, Data(original.dropLast(10)), seal(clear, aad: Data("MediFlow.mobile-visit.v1".utf8)),
                           seal(Data("{]".utf8), aad: correctAAD), seal(JSONSerialization.data(withJSONObject: malformed), aad: correctAAD)]
        for damaged in samples {
            try damaged.write(to: store.fileURL)
            await assertFailure(.corrupt) { _ = try await store.readForReconciliation(context: self.context()) }
            await assertFailure(.corrupt) { _ = try await store.save(state, replacing: saved.revision) }
            await assertFailure(.corrupt) { _ = try await store.save(state, replacing: nil) }
            XCTAssertEqual(try Data(contentsOf: store.fileURL), damaged)
        }
    }

    func testEveryContextComponentBindsReadsConsultationsAndWrites() async throws {
        let store = store()
        let saved = try await store.save(vault(), replacing: nil)
        let original = try Data(contentsOf: store.fileURL)
        let otherContexts = [context(server: "https://localhost:3543"), context(fingerprint: String(repeating: "b", count: 64)),
                             context(device: "device-other"), context(token: 3), context(generation: "archive-other"),
                             context(user: "operator-other"), context(scope: nil), context(scope: "scope-other")]
        for other in otherContexts {
            await assertFailure(.contextMismatch) { _ = try await store.readForReconciliation(context: other) }
            await assertFailure(.contextMismatch) { _ = try await store.consult(context: other, at: self.time) }
            await assertFailure(.contextMismatch) { _ = try await store.save(self.vault(context: other), replacing: saved.revision) }
        }
        XCTAssertEqual(try Data(contentsOf: store.fileURL), original)
        for bad in [context(server: "http://localhost:3443"), context(server: "https://user@localhost:3443"),
                    context(server: "https://localhost:3443?token=example"), context(fingerprint: "aa"), context(scope: " ")] {
            XCTAssertFalse(bad.isValid)
            await assertFailure(.contextMismatch) { _ = try await store.readForReconciliation(context: bad) }
        }
    }

    func testWrongAndUnavailableKeysPreserveOriginalCiphertext() async throws {
        let store = store()
        let state = try vault()
        let saved = try await store.save(state, replacing: nil)
        let original = try Data(contentsOf: store.fileURL)
        let wrong = Store(directory: directory, keyProvider: { _ in SymmetricKey(size: .bits256) }, revokeKey: {})
        await assertFailure(.corrupt) { _ = try await wrong.readForReconciliation(context: self.context()) }
        await assertFailure(.corrupt) { _ = try await wrong.save(state, replacing: saved.revision) }
        let weak = Store(directory: directory, keyProvider: { _ in SymmetricKey(size: .bits128) }, revokeKey: {})
        await assertFailure(.locked) { _ = try await weak.save(state, replacing: saved.revision) }
        let locked = Store(directory: directory, keyProvider: { _ in throw Failure.locked }, revokeKey: {})
        await assertFailure(.locked) { _ = try await locked.save(state, replacing: saved.revision) }
        XCTAssertEqual(try Data(contentsOf: store.fileURL), original)
    }

    func testExpiryAndPersistedClockRollbackHidePatientsButRetainDrafts() async throws {
        let store = store()
        let state = try vault()
        try await store.save(state, replacing: nil)
        let aging = try await store.consult(context: context(), at: time.addingTimeInterval(86_400))
        XCTAssertEqual(aging?.freshness, .aging)
        XCTAssertEqual(aging?.patients.count, 2)
        let restarted = self.store()
        let rollback = try await restarted.consult(context: context(), at: time.addingTimeInterval(60))
        XCTAssertEqual(rollback?.freshness, .clockMovedBackwards)
        XCTAssertEqual(rollback?.patients.count, 0)
        let expired = try await restarted.consult(context: context(), at: time.addingTimeInterval(MobileOfflineSnapshot.maximumRetention))
        XCTAssertEqual(expired?.freshness, .expired)
        XCTAssertEqual(expired?.patients.count, 0)
        let rollbackAfterExpiry = try await restarted.consult(context: context(), at: time.addingTimeInterval(2 * 86_400))
        XCTAssertEqual(rollbackAfterExpiry?.freshness, .clockMovedBackwards)
        let retained = try await restarted.readForReconciliation(context: context())
        XCTAssertEqual(retained?.state.outbox, state.outbox)
    }

    func testLostUpdateLostDraftAndProtectionFailureLeaveLastCommitReadable() async throws {
        let store = store()
        var state = try vault()
        let first = try await store.save(state, replacing: nil)
        try state.enqueue(.init(patientID: "synthetic-Due", change: .newDiaryNote(text: "Seconda bozza"), capturedAt: time, snapshot: state.snapshot))
        let second = try await store.save(state, replacing: first.revision)
        await assertFailure(.changed) { _ = try await store.save(first.state, replacing: first.revision) }
        await assertFailure(.wouldLoseDraft) { _ = try await store.save(first.state, replacing: second.revision) }
        let failing = Store(directory: directory, keyProvider: { _ in self.key }, revokeKey: {}, protectFile: { _ in throw Failure.storage })
        await assertFailure(.storage) { _ = try await failing.save(state, replacing: second.revision) }
        let result = try await store.readForReconciliation(context: context())
        XCTAssertEqual(result, second)
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: directory.path), [store.fileURL.lastPathComponent])
    }

    func testPurgeDeletesVaultAndRevokesKeyEvenWhenRepeated() async throws {
        var revocations = 0
        let store = Store(directory: directory, keyProvider: { _ in self.key }, revokeKey: { revocations += 1 })
        let saved = try await store.save(vault(), replacing: nil)
        try store.purge()
        XCTAssertFalse(FileManager.default.fileExists(atPath: directory.path))
        XCTAssertFalse(FileManager.default.fileExists(atPath: store.fileURL.path))
        let after = try await store.readForReconciliation(context: context())
        XCTAssertNil(after)
        await assertFailure(.changed) { _ = try await store.save(saved.state, replacing: saved.revision) }
        try store.purge()
        XCTAssertEqual(revocations, 2)
    }

    func testIncompleteRevocationBlocksRecreationUntilKeyRemovalSucceeds() async throws {
        var keyRemovalBlocked = true
        let store = Store(directory: directory, keyProvider: { _ in self.key }, revokeKey: {
            if keyRemovalBlocked { throw Failure.storage }
        })
        let state = try vault()
        try await store.save(state, replacing: nil)
        XCTAssertThrowsError(try store.purge()) { XCTAssertEqual($0 as? Failure, .storage) }
        await assertFailure(.locked) { _ = try await store.readForReconciliation(context: self.context()) }
        await assertFailure(.locked) { _ = try await store.save(state, replacing: nil) }
        keyRemovalBlocked = false
        try store.purge()
        try await store.save(state, replacing: nil)
        XCTAssertTrue(FileManager.default.fileExists(atPath: store.fileURL.path))
    }

    func testPurgeDuringFirstUnlockCannotRecreateVault() async throws {
        let requested = expectation(description: "Richiesta chiave")
        var resume: CheckedContinuation<SymmetricKey, Never>?
        let store = Store(directory: directory, keyProvider: { _ in
            await withCheckedContinuation { resume = $0; requested.fulfill() }
        }, revokeKey: {})
        let state = try vault()
        let saving = Task { try await store.save(state, replacing: nil) }
        await fulfillment(of: [requested], timeout: 5)
        try store.purge()
        try XCTUnwrap(resume).resume(returning: key)
        await assertFailure(.locked) { _ = try await saving.value }
        XCTAssertFalse(FileManager.default.fileExists(atPath: store.fileURL.path))
    }
}
