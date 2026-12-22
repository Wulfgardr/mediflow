import CryptoKit
import Foundation
import MediFlowCore
import XCTest
@testable import MediFlowAppleShared

@MainActor
private final class TestKeys: MobileDictationKeys {
    var indices = [UUID: MobileDictationIndex]()
    var secrets = [UUID: SymmetricKey]()
    var cannotDelete = false
    var full = false
    var duringAuthorization: (() throws -> Void)?

    func lock() {}
    func authorize() async throws { try duringAuthorization?() }
    func inventory() -> [MobileDictationIndex] { Array(indices.values) }
    func create(_ index: MobileDictationIndex) {
        indices[index.recording.id] = index
        secrets[index.recording.id] = SymmetricKey(size: .bits256)
    }
    func key(_ id: UUID) throws -> SymmetricKey {
        guard let key = secrets[id] else { throw MobileDictationError.missingKey }
        return key
    }
    func update(_ index: MobileDictationIndex) throws {
        if full { throw CocoaError(.fileWriteOutOfSpace) }
        indices[index.recording.id] = index
    }
    func remove(_ id: UUID?) throws {
        if cannotDelete { throw MobileDictationError.storage }
        if let id {
            indices[id] = nil
            secrets[id] = nil
        } else {
            indices.removeAll()
            secrets.removeAll()
        }
    }
}

@MainActor
final class MobileDictationTests: XCTestCase {
    private let keys = TestKeys()
    private let stop = UUID()
    private let pcm = Data(repeating: 37, count: 64_000)
    private let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    private let suite = UUID().uuidString
    private var instant = Date(timeIntervalSinceReferenceDate: 10_000)
    private var store: MobileDictationStore!

    private func context(_ generation: String = "archive") -> MobileSnapshotContext {
        .init(serverURL: "https://localhost:3197", tlsPin: String(repeating: "a", count: 64), pairedClientID: "device",
              pairedTokenDigest: Data(repeating: 1, count: 32), archiveGeneration: generation, operatorID: "operator", ambulatoryID: nil)
    }

    private func fresh() -> MobileDictationStore {
        .init(directory: directory, keys: keys, defaults: UserDefaults(suiteName: suite)!, now: { [unowned self] in self.instant })
    }

    override func setUp() async throws {
        store = fresh()
        try await store.unlock(context())
    }

    override func tearDown() async throws {
        keys.cannotDelete = false
        try store.revoke()
        UserDefaults.standard.removePersistentDomain(forName: suite)
    }

    private func file(_ recording: MobileDictation, _ n: Int) -> URL {
        directory.appendingPathComponent(recording.id.uuidString).appendingPathComponent(String(n))
    }

    func testReopenAfterCrashOnlyCountsCommittedBlocks() async throws {
        let recording = try store.begin(stop: stop)
        try store.append(pcm, to: recording, final: false)
        keys.full = true
        XCTAssertThrowsError(try store.append(pcm, to: recording, final: false))
        keys.full = false
        store = fresh()
        try await store.unlock(context())
        XCTAssertEqual(try store.recordings(stop: stop), [recording])
        let index = try store.inspect(recording)
        XCTAssertFalse(index.finished)
        XCTAssertEqual(index.samples, 32_000)
        XCTAssertEqual(try store.block(0, of: recording).pcm, pcm)
        XCTAssertThrowsError(try store.block(1, of: recording))
        XCTAssertThrowsError(try store.append(pcm, to: recording, final: true))
    }

    func testEncryptedProtectedFilesAndExactRangesForSwappedDamagedAndMissingTail() async throws {
        let recording = try store.begin(stop: stop)
        for _ in 0..<3 { try store.append(pcm, to: recording, final: false) }
        try store.append(pcm.prefix(8_000), to: recording, final: true)
        let first = file(recording, 0)
        for url in [directory, first.deletingLastPathComponent(), first] {
            XCTAssertEqual(try url.resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup, true)
            let attrs = try FileManager.default.attributesOfItem(atPath: url.path)
            XCTAssertEqual(attrs[.posixPermissions] as? Int, url == first ? 0o600 : 0o700)
        }
        var bytes = try Data(contentsOf: first)
        XCTAssertNil(bytes.range(of: pcm.prefix(64)))
        try bytes.write(to: file(recording, 1))
        bytes[20] ^= 1
        try bytes.write(to: file(recording, 2))
        try FileManager.default.removeItem(at: file(recording, 3))
        XCTAssertEqual(try store.block(0, of: recording).pcm, pcm)
        for (n, range) in [(1, 32_000..<64_000), (2, 64_000..<96_000), (3, 96_000..<100_000)] {
            XCTAssertEqual(try store.block(n, of: recording), .init(number: n, samples: range, pcm: nil))
        }
    }

    func testDistinctStopsKeysAndMissingSecret() async throws {
        let a = try store.begin(stop: stop)
        try store.append(pcm, to: a, final: true)
        let b = try store.begin(stop: UUID())
        try store.append(pcm, to: b, final: true)
        XCTAssertNotEqual(keys.secrets[a.id], keys.secrets[b.id])
        XCTAssertEqual(try store.recordings(stop: stop), [a])
        let forged = MobileDictation(id: a.id, stop: b.stop, started: a.started)
        XCTAssertThrowsError(try store.block(0, of: forged)) { XCTAssertEqual($0 as? MobileDictationError, .mismatch) }
        try Data(contentsOf: file(b, 0)).write(to: file(a, 0))
        XCTAssertNil(try store.block(0, of: a).pcm)
        keys.secrets[a.id] = nil
        XCTAssertThrowsError(try store.block(0, of: a)) { XCTAssertEqual($0 as? MobileDictationError, .missingKey) }
        XCTAssertNil(keys.secrets[a.id])
        XCTAssertEqual(try store.block(0, of: b).pcm, pcm)
    }

    func testDeadlineFromStartSurvivesRestartAndOnlyDeletesExpiredKey() async throws {
        let a = try store.begin(stop: stop)
        try store.append(pcm, to: a, final: true)
        instant.addTimeInterval(86_399)
        let b = try store.begin(stop: UUID())
        try store.append(pcm, to: b, final: true)
        XCTAssertEqual(try store.block(0, of: a).pcm, pcm)
        instant.addTimeInterval(1)
        store = fresh()
        try await store.unlock(context())
        XCTAssertNil(keys.secrets[a.id])
        XCTAssertFalse(FileManager.default.fileExists(atPath: file(a, 0).path))
        XCTAssertThrowsError(try store.block(0, of: a)) { XCTAssertEqual($0 as? MobileDictationError, .expired) }
        XCTAssertEqual(try store.block(0, of: b).pcm, pcm)
    }

    func testClockRollbackAfterReadBlocksEvenOnReopen() async throws {
        let a = try store.begin(stop: stop)
        try store.append(pcm, to: a, final: true)
        instant.addTimeInterval(500)
        _ = try store.block(0, of: a)
        instant.addTimeInterval(-1)
        store = fresh()
        do { try await store.unlock(context()); XCTFail() }
        catch { XCTAssertEqual(error as? MobileDictationError, .clockRollback) }
        XCTAssertThrowsError(try store.block(0, of: a))
    }

    func testRevocationRetriesBeforeUnlockAndInvalidatesLateAuthorization() async throws {
        let a = try store.begin(stop: stop)
        try store.append(pcm, to: a, final: true)
        keys.cannotDelete = true
        XCTAssertThrowsError(try store.revoke())
        XCTAssertThrowsError(try store.block(0, of: a))
        keys.cannotDelete = false
        store = fresh()
        try await store.unlock(context())
        XCTAssertTrue(keys.secrets.isEmpty)
        XCTAssertFalse(FileManager.default.fileExists(atPath: directory.path))
        keys.duringAuthorization = { [unowned self] in try self.store.revoke() }
        do { try await store.unlock(context()); XCTFail() }
        catch { XCTAssertEqual(error as? MobileDictationError, .locked) }
        XCTAssertThrowsError(try store.begin(stop: stop))
    }

    func testChangedArchiveRevokesEvenAfterRestart() async throws {
        let a = try store.begin(stop: stop)
        try store.append(pcm, to: a, final: true)
        store = fresh()
        try await store.unlock(context("other"))
        XCTAssertTrue(keys.secrets.isEmpty)
        XCTAssertThrowsError(try store.block(0, of: a))
    }
}
