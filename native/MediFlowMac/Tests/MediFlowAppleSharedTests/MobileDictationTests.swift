import AVFoundation
import LocalAuthentication
import Security
import CryptoKit
import Foundation
import MediFlowCore
import XCTest
@testable import MediFlowAppleShared

@MainActor
private final class TestKeys: MobileDictationKeys {
    var indices = [UUID: MobileDictationIndex]()
    var secrets = [UUID: SymmetricKey]()
    var blocked: UUID?
    var cannotDelete = false
    var damaged: UUID?
    var hidden = false
    var unavailable = false
    var full = false
    var keyDenied = false
    var unreadable: UUID?
    var failingUpdates = 0
    var fault: () -> Bool = { false }
    var locks = 0
    var duringAuthorization: (() throws -> Void)?

    private func check(_ error: MobileDictationError) throws { if fault() { throw error } }
    func lock() { locks += 1 }
    func authorize() async throws { try duringAuthorization?() }
    func inventory() throws -> Set<UUID> {
        try check(.locked)
        return hidden ? [] : Set(indices.keys)
    }
    func index(_ id: UUID) throws -> MobileDictationIndex? {
        try check(.locked)
        if unavailable || unreadable == id { throw MobileDictationError.locked }
        if damaged == id { return try MobileDictationKeychain.decode(Data([0]), for: id) }
        return indices[id]
    }
    func create(_ index: MobileDictationIndex) throws {
        try check(.storage)
        indices[index.recording.id] = index
        secrets[index.recording.id] = SymmetricKey(size: .bits256)
    }
    func key(_ id: UUID) throws -> SymmetricKey {
        if keyDenied { throw MobileDictationError.locked }
        guard let key = secrets[id] else { throw MobileDictationError.missingKey }
        return key
    }
    func update(_ index: MobileDictationIndex) throws {
        failingUpdates -= 1
        if full || failingUpdates >= 0 { throw CocoaError(.fileWriteOutOfSpace) }
        indices[index.recording.id] = index
    }
    func remove(_ id: UUID?) throws {
        try check(.storage)
        if cannotDelete || (blocked != nil && id == blocked) { throw MobileDictationError.storage }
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
private final class TestSource: MobileDictationSource {
    var failure: MobileDictationInterruption?
    var allowed = true
    var duringPermission: (() async throws -> Void)?
    var receive: (@MainActor (Result<Data, MobileDictationInterruption>) -> Void)?
    var remaining = Data()
    var drainFailure: MobileDictationInterruption?
    var queued = Data()
    var activation: TimeInterval = 0
    var running = false

    func requestPermission() async -> Bool {
        do { try await duringPermission?() } catch { XCTFail() }
        return allowed
    }
    func start(_ receive: @escaping @MainActor (Result<Data, MobileDictationInterruption>) -> Void) throws {
        if let failure { throw failure }
        if activation > 0 { Thread.sleep(forTimeInterval: activation) }
        self.receive = receive
        running = true
    }
    func deliverPending() {
        if !queued.isEmpty {
            receive?(.success(queued))
            queued.removeAll()
        }
    }
    func drain() {
        if !remaining.isEmpty { receive?(.success(remaining)) }
        if let drainFailure { receive?(.failure(drainFailure)) }
    }
    func stop() { running = false }
}

@MainActor
final class MobileDictationTests: XCTestCase {
    private let keys = TestKeys()
    private let stop = UUID()
    private let pcm = Data(repeating: 37, count: 64_000)
    private let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    private let suite = "MobileDictationTests." + UUID().uuidString
    private lazy var preferences = UserDefaults(suiteName: suite)!
    private var ticks: Double = 100_000
    private var instant = Date(timeIntervalSinceReferenceDate: 10_000)
    private var store: MobileDictationStore!

    private func context(_ generation: String = "archive") -> MobileSnapshotContext {
        .init(serverURL: "https://localhost:3197", tlsPin: String(repeating: "a", count: 64), pairedClientID: "device",
              pairedTokenDigest: Data(repeating: 1, count: 32), archiveGeneration: generation, operatorID: "operator", ambulatoryID: nil)
    }

    private func fresh(sleep: @escaping (TimeInterval) async throws -> Void = { try await Task.sleep(for: .seconds($0)) }) -> MobileDictationStore {
        .init(directory: directory, keys: keys, defaults: preferences, now: { [unowned self] in self.instant },
              continuous: { [unowned self] in self.ticks }, sleep: sleep)
    }

    override func setUp() async throws {
        store = fresh()
        try await store.unlock(context())
    }

    override func tearDown() async throws {
        defer {
            preferences.removePersistentDomain(forName: suite)
            preferences.synchronize()
        }
        keys.cannotDelete = false
        keys.fault = { false }
        try store.revoke()
    }

    private func settle(_ seconds: Double, for condition: () -> Bool) async throws {
        let end = ContinuousClock.now + .seconds(seconds)
        while !condition() && .now < end { try await Task.sleep(for: .milliseconds(5)) }
    }

    private func recordingFiles() -> [String] {
        (FileManager.default.enumerator(atPath: directory.path)?.allObjects as? [String] ?? []).filter { $0 != "ledger" }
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
        XCTAssertEqual(store.outcome(a), .lostKey)
        XCTAssertEqual(try store.block(0, of: b).pcm, pcm)
    }

    func testDeadlineFromStartSurvivesRestartAndOnlyDeletesExpiredKey() async throws {
        let a = try store.begin(stop: stop)
        try store.append(pcm, to: a, final: true)
        ticks += 86_399
        instant.addTimeInterval(86_399)
        let b = try store.begin(stop: UUID())
        try store.append(pcm, to: b, final: true)
        XCTAssertEqual(try store.block(0, of: a).pcm, pcm)
        ticks += 1
        instant.addTimeInterval(1)
        store = fresh()
        try await store.unlock(context())
        XCTAssertTrue(FileManager.default.fileExists(atPath: directory.appendingPathComponent("ledger").path))
        XCTAssertNil(keys.secrets[a.id])
        XCTAssertFalse(FileManager.default.fileExists(atPath: file(a, 0).path))
        XCTAssertThrowsError(try store.block(0, of: a)) { XCTAssertEqual($0 as? MobileDictationError, .expired) }
        XCTAssertEqual(try store.block(0, of: b).pcm, pcm)
    }

    func testRebootConsumesPreviousTimeEvenWithClockBack() async throws {
        let a = try store.begin(stop: stop)
        try store.append(pcm, to: a, final: true)
        ticks += 80_000
        store.maintain()
        instant.addTimeInterval(-86_400)
        ticks = 10
        store = fresh()
        try await store.unlock(context())
        ticks = 6399
        XCTAssertEqual(try store.block(0, of: a).pcm, pcm)
        ticks += 1
        store.maintain()
        XCTAssertNil(keys.secrets[a.id])
        XCTAssertEqual(try store.history(stop: stop).first?.outcome, .expired)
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

    func testSyntheticMicrophoneConverts48kStereoToMono16kSignedLittleEndian() async throws {
        let format = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 2))
        let input = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 4800))
        input.frameLength = 4800
        for channel in 0..<2 {
            for sample in 0..<4800 { input.floatChannelData![channel][sample] = -0.5 }
        }
        let converter = try MobileDictationPCM(input: format)
        let data = try converter.convert(input)
        XCTAssertEqual(data.count, 3200)
        let sample = Int16(bitPattern: UInt16(data[1600]) | UInt16(data[1601]) << 8)
        XCTAssertEqual(Double(sample), -16_384, accuracy: 10)
    }

    func testRecorderCommitsOnlyFullBlocksUntilStopAndDrainsLastSamples() async throws {
        let source = TestSource()
        let recorder = MobileDictationRecorder(store: store, source: source)
        XCTAssertEqual(recorder.state, .ready)
        await recorder.start(stop: stop)
        XCTAssertEqual(recorder.state, .recording)
        source.receive?(.success(pcm.prefix(2000)))
        XCTAssertEqual(recorder.confirmedSeconds, 0)
        source.receive?(.success(pcm))
        XCTAssertEqual(recorder.confirmedSeconds, 2)
        source.remaining = Data(repeating: 8, count: 28_000)
        recorder.stop()
        source.receive?(.success(pcm.prefix(2000)))
        XCTAssertEqual(recorder.state, .saved)
        XCTAssertEqual(recorder.confirmedSeconds, 3)
        XCTAssertFalse(source.running)
        let recording = try XCTUnwrap(recorder.recording)
        XCTAssertEqual(try store.block(1, of: recording).pcm, pcm.prefix(4000) + source.remaining)
        ticks += 86_400
        store.maintain()
        XCTAssertEqual(recorder.state, .expired)
        let reopened = MobileDictationRecorder(store: store, source: source)
        try reopened.recover(recording)
        XCTAssertEqual(reopened.state, .expired)
        XCTAssertNil(keys.secrets[recording.id])
    }

    func testRecorderStopsAt120SecondsAndRejectsLateAudio() async throws {
        let source = TestSource()
        let recorder = MobileDictationRecorder(store: store, source: source)
        await recorder.start(stop: stop)
        for _ in 0..<59 { source.receive?(.success(pcm)) }
        source.receive?(.success(pcm + pcm))
        source.receive?(.failure(.phoneCall))
        XCTAssertEqual(recorder.confirmedSeconds, 120)
        XCTAssertEqual(recorder.state, .limitReached)
        XCTAssertFalse(source.running)
        let recording = try XCTUnwrap(recorder.recording)
        let recovered = MobileDictationRecorder(store: store, source: source)
        try recovered.recover(recording)
        XCTAssertEqual(recovered.state, .limitReached)
        XCTAssertEqual(try store.block(59, of: recording).pcm, pcm)
        XCTAssertThrowsError(try store.block(60, of: recording))
        XCTAssertThrowsError(try store.append(pcm, to: recording, final: true))
    }

    func testInterruptionsKeepWhatWasReceivedAndStayIncomplete() async throws {
        let reasons: [MobileDictationInterruption] = [.phoneCall, .backlog, .audioLost, .locked]
        for (reason, stopped) in reasons.flatMap({ [($0, false), ($0, true)] }) {
            let source = TestSource()
            let recorder = MobileDictationRecorder(store: store, source: source)
            await recorder.start(stop: UUID())
            source.receive?(.success(pcm + pcm.prefix(32_000)))
            if stopped { recorder.stop() }
            if reason == .locked { store.lock() } else { source.receive?(.failure(reason)) }
            source.receive?(.success(pcm))
            recorder.stop()
            XCTAssertEqual(recorder.state, .interrupted(reason))
            XCTAssertFalse(source.running)
            let recording = try XCTUnwrap(recorder.recording)
            if reason == .locked { XCTAssertThrowsError(try store.block(0, of: recording)) }
            try await store.unlock(context())
            let recovered = MobileDictationRecorder(store: store, source: TestSource())
            try recovered.recover(recording)
            XCTAssertEqual(recovered.state, .interrupted(.incomplete))
            XCTAssertEqual(recorder.confirmedSamples, 48_000)
            XCTAssertEqual(recovered.confirmedSamples, 48_000)
            XCTAssertEqual(try store.block(1, of: recording).pcm, pcm.prefix(32_000))
        }
    }

    func testNoSpaceNeverAdvancesConfirmedTimeAndRevocationStopsCapture() async throws {
        let source = TestSource()
        let recorder = MobileDictationRecorder(store: store, source: source)
        await recorder.start(stop: stop)
        source.receive?(.success(pcm))
        keys.full = true
        source.receive?(.success(pcm))
        XCTAssertEqual(recorder.state, .interrupted(.noSpace))
        XCTAssertEqual(recorder.confirmedSeconds, 2)
        XCTAssertFalse(source.running)
        keys.full = false
        let other = MobileDictationRecorder(store: store, source: source)
        await other.start(stop: UUID())
        try store.revoke()
        source.receive?(.success(pcm))
        XCTAssertFalse(source.running)
        XCTAssertTrue(keys.secrets.isEmpty)
        XCTAssertEqual(other.state, .interrupted(.locked))
    }

    func testDeniedPermissionAndStaleGrantCannotCreateKeys() async throws {
        let source = TestSource()
        source.allowed = false
        let denied = MobileDictationRecorder(store: store, source: source)
        await denied.start(stop: stop)
        XCTAssertEqual(denied.state, .interrupted(.permissionDenied))
        source.allowed = true
        source.duringPermission = { [unowned self] in try await self.store.unlock(self.context("new")) }
        let stale = MobileDictationRecorder(store: store, source: source)
        await stale.start(stop: stop)
        XCTAssertEqual(stale.state, .interrupted(.locked))
        XCTAssertFalse(source.running)
        XCTAssertTrue(keys.secrets.isEmpty)
    }
}

extension MobileDictationTests {
    func testWallJumps() async throws {
        let a = try store.begin(stop: stop)
        try store.append(pcm, to: a, final: false)
        instant.addTimeInterval(-30 * 86_400)
        XCTAssertNoThrow(try store.append(pcm, to: a, final: true))
        instant.addTimeInterval(35 * 86_400)
        XCTAssertThrowsError(try store.block(0, of: a)) { XCTAssertEqual($0 as? MobileDictationError, .expired) }
        XCTAssertNil(keys.secrets[a.id])
    }

    func testDiscardAfterFutureDate() async throws {
        instant.addTimeInterval(5 * 86_400)
        let a = try store.begin(stop: stop)
        try store.append(pcm, to: a, final: true)
        try store.discard(a)
        instant.addTimeInterval(-5 * 86_400)
        try await store.unlock(context())
        _ = try store.begin(stop: UUID())
    }

    func testMissingEntry() async throws {
        let a = try store.begin(stop: stop)
        try store.append(pcm, to: a, final: true)
        try keys.remove(a.id)
        store = fresh()
        try await store.unlock(context())
        XCTAssertFalse(FileManager.default.fileExists(atPath: file(a, 0).path))
        XCTAssertEqual(try store.history(stop: stop).first?.outcome, .lostKey)
        XCTAssertTrue(try store.history(stop: UUID()).isEmpty)
        let receipt = directory.appendingPathComponent("ledger")
        XCTAssertEqual(try receipt.resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup, true)
        let json = try String(contentsOf: receipt, encoding: .utf8)
        for field in ["samples", "authority", "deadline", "name", "duration", "pcm"] { XCTAssertFalse(json.contains(field)) }
    }

    func testRevokeAndDiscardIsolation() async throws {
        let a = try store.begin(stop: stop)
        try store.append(pcm, to: a, final: true)
        let b = try store.begin(stop: UUID())
        try store.append(pcm, to: b, final: false)
        keys.cannotDelete = true
        XCTAssertThrowsError(try store.discard(a))
        XCTAssertFalse(FileManager.default.fileExists(atPath: file(a, 0).path))
        XCTAssertNoThrow(try store.append(pcm, to: b, final: true))
        XCTAssertThrowsError(try store.revoke())
        XCTAssertFalse(FileManager.default.fileExists(atPath: file(b, 0).path))
    }

    func testReadFull() async throws {
        let a = try store.begin(stop: stop)
        try store.append(pcm, to: a, final: true)
        keys.full = true
        XCTAssertEqual(try store.block(0, of: a).pcm, pcm)
        try MobileDictationRecorder(store: store, source: TestSource()).recover(a)
    }

    func testBusy() async throws {
        let source = TestSource()
        let a = MobileDictationRecorder(store: store, source: source)
        await a.start(stop: stop)
        source.receive?(.success(pcm))
        let b = MobileDictationRecorder(store: store, source: TestSource())
        await b.start(stop: UUID())
        XCTAssertTrue(source.running)
        XCTAssertEqual(a.state, .recording)
        XCTAssertEqual(b.state, .interrupted(.busy))
    }

    func testGaps() async throws {
        let a = try store.begin(stop: stop)
        for i in 0..<5 { try store.append(pcm, to: a, final: i == 4) }
        for i in [1, 3] { try FileManager.default.removeItem(at: file(a, i)) }
        let r = MobileDictationRecorder(store: store, source: TestSource())
        try r.recover(a)
        XCTAssertEqual(r.state, .gaps([32_000..<64_000, 96_000..<128_000], .saved))
        XCTAssertEqual(r.totalSamples, 160_000)
        XCTAssertEqual(r.confirmedSeconds, 10)
    }

    func testSilence() async throws {
        let source = TestSource()
        let r = MobileDictationRecorder(store: store, source: source)
        await r.start(stop: stop)
        let spoken = ContinuousClock.now
        source.receive?(.success(pcm))
        try await settle(3) { r.state != .recording }
        XCTAssertGreaterThanOrEqual(spoken.duration(to: .now), .seconds(2))
        XCTAssertEqual(r.state, .interrupted(.audioLost))
        XCTAssertFalse(source.running)
    }

    func testTailAndDeletion() async throws {
        let source = TestSource()
        let r = MobileDictationRecorder(store: store, source: source)
        await r.start(stop: stop)
        source.receive?(.success(pcm))
        r.stop()
        try await Task.sleep(for: .milliseconds(60))
        source.receive?(.success(pcm.prefix(3200)))
        try await Task.sleep(for: .milliseconds(210))
        XCTAssertEqual(r.confirmedSamples, 33_600)
        XCTAssertEqual(r.state, .saved)
        try store.discard(XCTUnwrap(r.recording))
        XCTAssertEqual(r.state, .removed)
        XCTAssertEqual(r.confirmedSamples, 0)
    }

    func testEmpty() async throws {
        let r = MobileDictationRecorder(store: store, source: TestSource())
        await r.start(stop: stop)
        r.stop()
        try await settle(1.2) { r.state != .finishing }
        XCTAssertEqual(r.state, .interrupted(.audioLost))
        XCTAssertTrue(try store.recordings(stop: stop).isEmpty)
        XCTAssertTrue(keys.secrets.isEmpty)
    }

    func testStereo() async throws {
        let format = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 2))
        let input = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 9600))
        input.frameLength = 9600
        for channel in 0..<2 {
            for i in 0..<9600 { input.floatChannelData![channel][i] = channel == i / 4800 ? 0.5 : 0 }
        }
        let data = try MobileDictationPCM(input: format).convert(input)
        XCTAssertEqual(data.count, 6400)
        for i in [1600, 5600] { XCTAssertGreaterThan(data[i + 1], 8) }
    }
}

@MainActor
private final class TestScreen: MobileDictationScreen {
    var isIdleTimerDisabled = false
}

extension MobileDictationTests {
    func testKeychainPolicyAndInvalidation() async throws {
        let context = LAContext()
        var invalidated = false
        let keychain = MobileDictationKeychain(context: context) { invalidated = $0 === context; $0.invalidate() }
        let a = try store.begin(stop: stop)
        let index = try store.inspect(a)
        var checked = false
        let item = try keychain.attributes(index) { accessibility, flags in
            checked = true
            XCTAssertEqual(accessibility as String, kSecAttrAccessibleWhenPasscodeSetThisDeviceOnly as String)
            XCTAssertEqual(flags, .userPresence)
            return SecAccessControlCreateWithFlags(nil, accessibility, flags, nil)
        }
        XCTAssertTrue(checked)
        XCTAssertNotNil(item[kSecAttrAccessControl as String])
        XCTAssertEqual(item[kSecAttrSynchronizable as String] as? Bool, false)
        XCTAssertEqual(item[kSecUseDataProtectionKeychain as String] as? Bool, true)
        XCTAssertEqual((item[kSecValueData as String] as? Data)?.count, 32)
        keychain.lock()
        XCTAssertTrue(invalidated)
        XCTAssertThrowsError(try keychain.attributes(index))
    }

    func testMaintenanceTimer() async throws {
        var delays = [TimeInterval]()
        store = .init(directory: directory, keys: keys, defaults: preferences,
                      now: { [unowned self] in self.instant }, continuous: { [unowned self] in self.ticks },
                      sleep: { seconds in
                          try await Task.sleep(for: .milliseconds(10))
                          delays.append(seconds)
                      })
        try await store.unlock(context())
        let a = try store.begin(stop: stop)
        try store.append(pcm, to: a, final: true)
        ticks += 86_400
        try await settle(5) { delays.contains(6 * 86_400) }
        XCTAssertEqual(delays.first, 86_400)
        XCTAssertTrue(delays.contains(6 * 86_400))
        XCTAssertNil(keys.secrets[a.id])
        XCTAssertEqual(store.outcome(a), .expired)
    }

    func testDiscardWinsAndOtherExpiryStillRuns() async throws {
        let a = try store.begin(stop: stop)
        try store.append(pcm, to: a, final: true)
        let b = try store.begin(stop: UUID())
        try store.append(pcm, to: b, final: true)
        keys.blocked = a.id
        XCTAssertThrowsError(try store.discard(a))
        store = fresh()
        try await store.unlock(context())
        XCTAssertEqual(try store.history(stop: stop).first?.outcome, .discarded)
        XCTAssertThrowsError(try store.block(0, of: a))
        ticks += 86_400
        store.maintain()
        XCTAssertNil(keys.secrets[b.id])
        XCTAssertEqual(store.outcome(b), .expired)
        XCTAssertFalse(store.failures.isEmpty)
        keys.blocked = nil
        store.maintain()
        XCTAssertTrue(keys.secrets.isEmpty)
    }

    func testRebootWallExpiry() async throws {
        let a = try store.begin(stop: stop)
        try store.append(pcm, to: a, final: true)
        ticks = 20
        instant.addTimeInterval(86_400)
        store = fresh()
        try await store.unlock(context())
        XCTAssertEqual(store.outcome(a), .expired)
        XCTAssertNil(keys.secrets[a.id])
    }

    func testAtomicWriteBeforeIndexAndAuthenticatedLength() async throws {
        let a = try store.begin(stop: stop)
        let target = file(a, 0)
        try FileManager.default.createDirectory(at: target, withIntermediateDirectories: true)
        XCTAssertThrowsError(try store.append(pcm, to: a, final: false))
        XCTAssertEqual(keys.indices[a.id]?.samples, 0)
        try FileManager.default.removeItem(at: target)
        let witness = directory.appendingPathComponent("witness")
        try Data([7]).write(to: witness)
        try FileManager.default.linkItem(at: witness, to: target)
        try store.append(pcm, to: a, final: false)
        XCTAssertEqual(try Data(contentsOf: witness), Data([7]))
        try store.append(pcm, to: a, final: true)
        let first = try Data(contentsOf: target)
        let second = try Data(contentsOf: file(a, 1))
        XCTAssertNotEqual(first.prefix(12), second.prefix(12))
        let aad = Data("MediFlow.dictation.v1/\(a.id)/\(a.stop)/0".utf8)
        let key = try keys.key(a.id)
        XCTAssertEqual(try AES.GCM.open(AES.GCM.SealedBox(combined: first), using: key, authenticating: aad), pcm)
        let short = try AES.GCM.seal(pcm.prefix(50), using: key, authenticating: aad)
        try XCTUnwrap(short.combined).write(to: target)
        XCTAssertNil(try store.block(0, of: a).pcm)
    }

    func testDeadlineAndObservation() async throws {
        let source = TestSource()
        let screen = TestScreen()
        let r = MobileDictationRecorder(store: store, source: source, screen: screen, limit: .milliseconds(60))
        var changes = [MobileDictationRecorder.State]()
        let observation = r.$state.sink { changes.append($0) }
        await r.start(stop: stop)
        XCTAssertTrue(screen.isIdleTimerDisabled)
        source.receive?(.success(pcm.prefix(20)))
        try await settle(1) { r.state != .recording }
        XCTAssertEqual(changes, [.ready, .requestingPermission, .recording, .limitReached])
        XCTAssertFalse(screen.isIdleTimerDisabled)
        let reopened = MobileDictationRecorder(store: store, source: source)
        try reopened.recover(XCTUnwrap(r.recording))
        XCTAssertEqual(reopened.state, .limitReached)
        try store.revoke()
        XCTAssertEqual(reopened.state, .removed)
        observation.cancel()
    }

    func testReleaseAndStartFailureRestoreScreen() async throws {
        let screen = TestScreen()
        let source = TestSource()
        var recorder: MobileDictationRecorder? = .init(store: store, source: source, screen: screen)
        await recorder?.start(stop: stop)
        XCTAssertTrue(source.running)
        recorder = nil
        try await settle(5) { !source.running && keys.secrets.isEmpty }
        XCTAssertFalse(source.running)
        XCTAssertFalse(screen.isIdleTimerDisabled)
        XCTAssertTrue(keys.secrets.isEmpty)
        screen.isIdleTimerDisabled = true
        source.failure = .busy
        let failed = MobileDictationRecorder(store: store, source: source, screen: screen)
        await failed.start(stop: stop)
        XCTAssertEqual(failed.state, .interrupted(.busy))
        XCTAssertTrue(screen.isIdleTimerDisabled)
        XCTAssertTrue(keys.secrets.isEmpty)
    }

    func testInputAndEngineEvents() async throws {
        XCTAssertFalse(MobileDictationEvents.lostInput(["a"], current: ["a"]))
        XCTAssertTrue(MobileDictationEvents.lostInput(["a"], current: ["b"]))
        XCTAssertTrue(MobileDictationEvents.lostInput(["a"], current: []))
        let engine = AVAudioEngine()
        let background = Notification.Name(UUID().uuidString)
        let protection = Notification.Name(UUID().uuidString)
        var events = [MobileDictationInterruption]()
        let tokens = MobileDictationEvents.observe(engine: engine, background: background, protection: protection) {
            if case .failure(let reason) = $0 { events.append(reason) }
        }
        defer { tokens.forEach(NotificationCenter.default.removeObserver) }
        NotificationCenter.default.post(name: .AVAudioEngineConfigurationChange, object: AVAudioEngine())
        NotificationCenter.default.post(name: .AVAudioEngineConfigurationChange, object: engine)
        NotificationCenter.default.post(name: background, object: nil)
        NotificationCenter.default.post(name: protection, object: nil)
        try await settle(5) { events.count >= 3 }
        XCTAssertEqual(events, [.audioLost, .locked, .locked])
    }

    func testPCMPositionPartialConsumptionAndDiscontinuity() async throws {
        let format = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 1))
        let input = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 9600))
        input.frameLength = 9600
        for i in 0..<9600 { input.floatChannelData![0][i] = i < 4800 ? -0.5 : 0.5 }
        let bytes = try MobileDictationPCM(input: format).convert(input)
        XCTAssertEqual(bytes.count, 6400)
        XCTAssertGreaterThan(bytes[1601], 128)
        XCTAssertLessThan(bytes[5601], 128)
        XCTAssertThrowsError(try MobileDictationPCM(input: format).convert(input, capacity: 64))
        var reason: MobileDictationInterruption?
        let tap = try MobileDictationTap(format: format) {
            if case .failure(let failure) = $0 { reason = failure }
        }
        tap.capture(input, at: AVAudioTime(sampleTime: 0, atRate: 48_000))
        tap.capture(input, at: AVAudioTime(sampleTime: 9601, atRate: 48_000))
        tap.deliver()
        XCTAssertEqual(reason, .audioLost)
    }
}

extension MobileDictationTests {
    private var ledger: URL { directory.appendingPathComponent("ledger") }

    private func saved() throws -> MobileDictation {
        let a = try store.begin(stop: stop)
        try store.append(pcm, to: a, final: true)
        return a
    }

    func testUnseenReboot() async throws {
        preferences.removeObject(forKey: "mobile-dictation-clock-v1")
        ticks = 3600
        let a = try saved()
        instant.addTimeInterval(25 * 3600)
        ticks = 5 * 3600
        store = fresh()
        try await store.unlock(context())
        XCTAssertEqual(store.outcome(a), .expired)
        XCTAssertNil(keys.secrets[a.id])
    }

    func testDrainFailureCannotBecomeSaved() async throws {
        let source = TestSource()
        source.drainFailure = .backlog
        let r = MobileDictationRecorder(store: store, source: source)
        await r.start(stop: stop)
        source.receive?(.success(pcm))
        r.stop()
        source.receive?(.success(pcm.prefix(20)))
        XCTAssertEqual(r.state, .interrupted(.backlog))
        XCTAssertEqual(r.confirmedSamples, 32_010)
        XCTAssertFalse(try store.inspect(XCTUnwrap(r.recording)).finished)
    }

    func testDamagedKeyDoesNotHideOthers() async throws {
        let a = try saved()
        let b = try saved()
        keys.damaged = a.id
        store = fresh()
        try await store.unlock(context())
        XCTAssertEqual(store.outcome(a), .lostKey)
        XCTAssertNil(keys.secrets[a.id])
        XCTAssertFalse(FileManager.default.fileExists(atPath: file(a, 0).path))
        XCTAssertEqual(try store.block(0, of: b).pcm, pcm)
    }

    func testQueuedBeforeStopIsNotTail() async throws {
        let source = TestSource()
        let r = MobileDictationRecorder(store: store, source: source)
        await r.start(stop: stop)
        source.queued = pcm
        r.stop()
        source.deliverPending()
        XCTAssertEqual(r.state, .finishing)
        XCTAssertEqual(r.confirmedSeconds, 2)
        source.receive?(.success(pcm.prefix(100)))
        XCTAssertEqual(r.state, .saved)
        XCTAssertEqual(r.confirmedSamples, 32_050)
    }

    func testStopWithoutTail() async throws {
        let source = TestSource()
        let r = MobileDictationRecorder(store: store, source: source)
        await r.start(stop: stop)
        source.receive?(.success(pcm))
        r.stop()
        try await settle(1.2) { r.state != .finishing }
        XCTAssertEqual(r.state, .interrupted(.audioLost))
        let recovered = MobileDictationRecorder(store: store, source: source)
        try recovered.recover(XCTUnwrap(r.recording))
        XCTAssertEqual(recovered.state, .interrupted(.incomplete))
        XCTAssertEqual(recovered.confirmedSeconds, 2)
    }

    func testTailSurvivesRelease() async throws {
        let source = TestSource()
        var r: MobileDictationRecorder? = .init(store: store, source: source)
        await r?.start(stop: stop)
        source.receive?(.success(pcm.prefix(8000)))
        let a = try XCTUnwrap(r?.recording)
        r?.stop()
        r = nil
        try await Task.sleep(for: .milliseconds(400))
        source.receive?(.success(pcm.prefix(3200)))
        XCTAssertFalse(source.running)
        XCTAssertEqual(try store.inspect(a).samples, 5600)
        XCTAssertTrue(try store.inspect(a).finished)
    }

    func testSlowActivationAndQueuedAudio() async throws {
        let source = TestSource()
        source.activation = 2.05
        let r = MobileDictationRecorder(store: store, source: source)
        await r.start(stop: stop)
        source.receive?(.success(pcm))
        XCTAssertEqual(r.state, .recording)
        let pause = { Thread.sleep(forTimeInterval: 2.05) }
        pause()
        source.receive?(.success(pcm))
        source.receive?(.failure(.backlog))
        XCTAssertEqual(r.state, .interrupted(.backlog))
        XCTAssertEqual(r.confirmedSeconds, 4)
    }

    func testLockDuringTailThenExpiry() async throws {
        let source = TestSource()
        let r = MobileDictationRecorder(store: store, source: source)
        await r.start(stop: stop)
        source.receive?(.success(pcm + pcm.prefix(32_000)))
        r.stop()
        store.lock()
        XCTAssertEqual(r.state, .interrupted(.locked))
        try await store.unlock(context())
        let a = try XCTUnwrap(r.recording)
        XCTAssertEqual(try store.inspect(a).samples, 48_000)
        XCTAssertFalse(try store.inspect(a).finished)
        ticks += 86_400
        store.maintain()
        XCTAssertEqual(r.state, .expired)
    }

    func testDiscardAndExpiryDuringCapture() async throws {
        for expire in [false, true] {
            let source = TestSource()
            let r = MobileDictationRecorder(store: store, source: source)
            await r.start(stop: stop)
            source.receive?(.success(pcm))
            let a = try XCTUnwrap(r.recording)
            if expire { ticks += 86_400; store.maintain() } else { try store.discard(a) }
            XCTAssertEqual(r.state, expire ? .expired : .removed)
            XCTAssertFalse(source.running)
            XCTAssertNoThrow(try store.history(stop: stop))
            try await store.unlock(context())
            let recovered = MobileDictationRecorder(store: store, source: source)
            try recovered.recover(a)
            XCTAssertEqual(recovered.state, expire ? .expired : .removed)
        }
    }

    func testGapDoesNotHideEnding() async throws {
        let endings: [MobileDictationRecorder.Ending] = [.interrupted, .saved, .limitReached]
        for end in 0..<3 {
            let a = try store.begin(stop: stop)
            try store.append(pcm, to: a, final: false)
            try store.append(pcm, to: a, final: end != 0, limited: end == 2)
            store.end(a)
            try FileManager.default.removeItem(at: file(a, 1))
            let r = MobileDictationRecorder(store: store, source: TestSource())
            try r.recover(a)
            XCTAssertEqual(r.totalSamples, 64_000)
            XCTAssertEqual(r.confirmedSamples, 32_000)
            XCTAssertEqual(r.state, .gaps([32_000..<64_000], endings[end]))
        }
    }

    func testStopNearLimit() async throws {
        let source = TestSource()
        let r = MobileDictationRecorder(store: store, source: source, limit: .milliseconds(120))
        await r.start(stop: stop)
        source.receive?(.success(pcm))
        r.stop()
        source.receive?(.success(pcm.prefix(20)))
        try await Task.sleep(for: .milliseconds(170))
        XCTAssertEqual(r.state, .saved)
        let recovered = MobileDictationRecorder(store: store, source: source)
        try recovered.recover(XCTUnwrap(r.recording))
        XCTAssertEqual(recovered.state, .saved)
    }

    func testStopAtSampleLimitIsVoluntary() async throws {
        let source = TestSource()
        let r = MobileDictationRecorder(store: store, source: source)
        await r.start(stop: stop)
        for _ in 0..<59 { source.receive?(.success(pcm)) }
        r.stop()
        source.receive?(.success(pcm + pcm))
        XCTAssertEqual(r.confirmedSeconds, 120)
        XCTAssertEqual(r.state, .saved)
        let recovered = MobileDictationRecorder(store: store, source: source)
        try recovered.recover(XCTUnwrap(r.recording))
        XCTAssertEqual(recovered.state, .saved)
    }

    func testCorruptLedger() async throws {
        let a = try saved()
        try Data([0]).write(to: ledger)
        store = fresh()
        try await store.unlock(context())
        XCTAssertEqual(store.outcome(a), .pending)
        XCTAssertEqual(try store.block(0, of: a).pcm, pcm)
    }

    func testLedgerRetryAndDoubleFault() async throws {
        let a = try saved()
        let b = try saved()
        try FileManager.default.setAttributes([.immutable: true], ofItemAtPath: ledger.path)
        defer { try? FileManager.default.setAttributes([.immutable: false], ofItemAtPath: ledger.path) }
        XCTAssertThrowsError(try store.discard(a))
        keys.blocked = b.id
        XCTAssertThrowsError(try store.discard(b))
        store.maintain()
        XCTAssertEqual(store.outcome(a), .discarded)
        try FileManager.default.setAttributes([.immutable: false], ofItemAtPath: ledger.path)
        store.maintain()
        store = fresh()
        try await store.unlock(context())
        XCTAssertEqual(store.outcome(a), .discarded)
        try Data().write(to: ledger)
        store = fresh()
        try await store.unlock(context())
        XCTAssertEqual(store.outcome(b), .discarded)
        XCTAssertThrowsError(try store.block(0, of: b))
    }

    func testSevenDaysFromStart() async throws {
        let a = try saved()
        ticks += 86_400
        store.maintain()
        XCTAssertEqual(store.outcome(a), .expired)
        ticks += 6 * 86_400 - 1
        XCTAssertEqual(try store.history(stop: stop).count, 1)
        ticks += 1
        XCTAssertTrue(try store.history(stop: stop).isEmpty)
    }

    func testEmptyInventoryNeedsConfirmation() async throws {
        let a = try saved()
        keys.hidden = true
        keys.unavailable = true
        store.maintain()
        XCTAssertTrue(FileManager.default.fileExists(atPath: file(a, 0).path))
        XCTAssertNotNil(keys.secrets[a.id])
        XCTAssertThrowsError(try store.block(0, of: a))
        keys.unavailable = false
        store.maintain()
        XCTAssertEqual(try store.block(0, of: a).pcm, pcm)
    }

    func testDigitalSilence() async throws {
        let source = TestSource()
        let r = MobileDictationRecorder(store: store, source: source)
        await r.start(stop: stop)
        source.receive?(.success(pcm.prefix(2000) + Data(count: 62_000)))
        XCTAssertEqual(r.state, .recording)
        source.receive?(.success(Data(count: 2000)))
        XCTAssertEqual(r.state, .interrupted(.audioLost))
        XCTAssertFalse(source.running)
    }
}

extension MobileDictationTests {
    func testIndexRequiresDeadlineAndLimit() async throws {
        let a = try saved()
        let bytes = try JSONEncoder().encode(store.inspect(a))
        for field in ["deadline", "reachedLimit"] {
            var item = try XCTUnwrap(JSONSerialization.jsonObject(with: bytes) as? [String: Any])
            item[field] = nil
            let broken = try JSONSerialization.data(withJSONObject: item)
            XCTAssertThrowsError(try JSONDecoder().decode(MobileDictationIndex.self, from: broken))
        }
    }

    func testLiveThenSilent() async throws {
        let source = TestSource()
        let r = MobileDictationRecorder(store: store, source: source)
        await r.start(stop: stop)
        for _ in 0..<3 {
            try await Task.sleep(for: .milliseconds(800))
            source.receive?(.success(pcm.prefix(4000)))
        }
        XCTAssertEqual(r.state, .recording)
        try await settle(3) { r.state != .recording }
        XCTAssertEqual(r.state, .interrupted(.audioLost))
    }

    func testReadErrorStopsButExpiryRemains() async throws {
        let a = try saved()
        try FileManager.default.removeItem(at: ledger)
        try FileManager.default.createDirectory(at: ledger, withIntermediateDirectories: false)
        store = fresh()
        do { try await store.unlock(context()); XCTFail() } catch { XCTAssertNotNil(keys.secrets[a.id]) }
        ticks += 86_400
        store.maintain()
        XCTAssertNil(keys.secrets[a.id])
        XCTAssertFalse(FileManager.default.fileExists(atPath: file(a, 0).path))
    }

    func testRebuildOrphanAndReadExpiry() async throws {
        let a = try saved()
        try FileManager.default.removeItem(at: ledger)
        let orphan = directory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: orphan, withIntermediateDirectories: false)
        store = fresh()
        try await store.unlock(context())
        XCTAssertEqual(store.outcome(a), .pending)
        XCTAssertFalse(FileManager.default.fileExists(atPath: orphan.path))
        ticks += 86_400
        XCTAssertThrowsError(try store.block(0, of: a)) { XCTAssertEqual($0 as? MobileDictationError, .expired) }
        XCTAssertNil(keys.secrets[a.id])
        store = fresh()
        try await store.unlock(context("different"))
        XCTAssertTrue(try store.history(stop: stop).isEmpty)
    }

    func testCrashBeforeFirstBlockAndAutomaticRetry() async throws {
        _ = try store.begin(stop: stop)
        var delays = [TimeInterval]()
        store = .init(directory: directory, keys: keys, defaults: preferences,
                      now: { [unowned self] in self.instant }, continuous: { [unowned self] in self.ticks },
                      sleep: { delay in
                          delays.append(delay)
                          try await Task.sleep(for: delay == 30 ? .milliseconds(60) : .seconds(10))
                      })
        try await store.unlock(context())
        XCTAssertTrue(keys.secrets.isEmpty)
        XCTAssertTrue(try store.history(stop: stop).isEmpty)
        let a = try saved()
        keys.blocked = a.id
        XCTAssertThrowsError(try store.discard(a))
        store.maintain()
        keys.blocked = nil
        try await settle(5) { keys.secrets[a.id] == nil }
        XCTAssertTrue(delays.contains(30))
        XCTAssertNil(keys.secrets[a.id])
    }

    func testLedgerWriteRequiredForStart() async throws {
        _ = try saved()
        try FileManager.default.setAttributes([.immutable: true], ofItemAtPath: ledger.path)
        defer { try? FileManager.default.setAttributes([.immutable: false], ofItemAtPath: ledger.path) }
        XCTAssertThrowsError(try store.begin(stop: UUID()))
        XCTAssertEqual(keys.secrets.count, 1)
    }

    func testLostKeyWhileVisibleAndOnRecovery() async throws {
        let a = try saved()
        let r = MobileDictationRecorder(store: store, source: TestSource())
        try r.recover(a)
        try keys.remove(a.id)
        store.maintain()
        XCTAssertEqual(r.state, .lostKey)
        let other = MobileDictationRecorder(store: store, source: TestSource())
        try other.recover(a)
        XCTAssertEqual(other.state, .lostKey)
    }

    func testTapLimitsBacklogAndPreservesEarlierData() async throws {
        let format = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 1))
        let buffer = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 4800))
        buffer.frameLength = 4800
        for i in 0..<4800 { buffer.floatChannelData![0][i] = 0.5 }
        var count = 0
        var failure: MobileDictationInterruption?
        let tap = try MobileDictationTap(format: format) { event in
            switch event {
            case .success(let bytes): count += bytes.count
            case .failure(let reason): failure = reason
            }
        }
        for i in 0..<25 { tap.capture(buffer, at: AVAudioTime(sampleTime: Int64(i * 4800), atRate: 48_000)) }
        tap.deliver()
        XCTAssertEqual(count, 64_000)
        XCTAssertEqual(failure, .backlog)
    }
}

extension MobileDictationTests {
    func testProductionTimeIncludesSleep() async throws {
        var base = mach_timebase_info_data_t()
        mach_timebase_info(&base)
        func continuousSeconds() -> Double {
            Double(mach_continuous_time()) * Double(base.numer) / Double(base.denom) / 1e9
        }
        store = .init(directory: directory, keys: keys, defaults: preferences)
        let lower = continuousSeconds()
        try await store.unlock(context())
        _ = try saved()
        let clock = try XCTUnwrap(preferences.array(forKey: "mobile-dictation-clock-v1") as? [Double])
        XCTAssertGreaterThanOrEqual(clock[1], lower)
        XCTAssertLessThanOrEqual(clock[1], continuousSeconds())
    }
}

extension MobileDictationTests {
    func testZeroTailIsLostAudio() async throws {
        for (voice, confirmed) in [(pcm, 32_000), (Data(), 0)] {
            let source = TestSource()
            let r = MobileDictationRecorder(store: store, source: source)
            await r.start(stop: stop)
            source.receive?(.success(voice + Data(count: 48_000)))
            r.stop()
            source.receive?(.success(Data(count: 3_200)))
            XCTAssertEqual(r.state, .finishing)
            try await settle(1.2) { r.state != .finishing }
            XCTAssertEqual(r.state, .interrupted(.audioLost))
            XCTAssertEqual(r.confirmedSamples, confirmed)
            XCTAssertFalse(source.running)
        }
        let kept = try store.recordings(stop: stop)
        XCTAssertEqual(kept.count, 1)
        XCTAssertFalse(try store.inspect(XCTUnwrap(kept.first)).finished)
    }

    func testZerosThenVoiceAfterStopAreSaved() async throws {
        let source = TestSource()
        let r = MobileDictationRecorder(store: store, source: source)
        await r.start(stop: stop)
        source.receive?(.success(pcm))
        r.stop()
        source.receive?(.success(Data(count: 3_200)))
        source.receive?(.success(Data(count: 3_198) + Data([0, 1])))
        XCTAssertEqual(r.state, .saved)
        XCTAssertEqual(r.confirmedSamples, 35_200)
    }

    func testDeniedKeyDoesNotDestroy() async throws {
        let a = try saved()
        keys.keyDenied = true
        XCTAssertThrowsError(try store.block(0, of: a)) { XCTAssertEqual($0 as? MobileDictationError, .locked) }
        keys.keyDenied = false
        XCTAssertEqual(store.outcome(a), .pending)
        XCTAssertNotNil(keys.secrets[a.id])
        XCTAssertEqual(try store.block(0, of: a).pcm, pcm)
    }

    func testOnlyItemNotFoundMeansAbsent() async throws {
        let a = try saved()
        func keychain(_ code: OSStatus, _ value: CFTypeRef? = nil) -> MobileDictationKeychain {
            MobileDictationKeychain(context: LAContext(), search: { _, result in
                result?.pointee = value
                return code
            })
        }
        let empty = keychain(errSecItemNotFound)
        XCTAssertTrue(try empty.inventory().isEmpty)
        XCTAssertNil(try empty.index(a.id))
        XCTAssertThrowsError(try empty.key(a.id)) { XCTAssertEqual($0 as? MobileDictationError, .missingKey) }
        for code in [errSecInteractionNotAllowed, errSecAuthFailed, errSecUserCanceled, errSecNotAvailable,
                     errSecMissingEntitlement, errSecDecode, errSecIO, errSecParam, errSecSuccess] {
            let denied = keychain(code)
            let reads: [() throws -> Void] = [
                { _ = try denied.inventory() }, { _ = try denied.index(a.id) }, { _ = try denied.key(a.id) }
            ]
            for read in reads {
                XCTAssertThrowsError(try read(), "\(code)") { XCTAssertEqual($0 as? MobileDictationError, .locked) }
            }
        }
        let entry: [String: Any] = [
            kSecAttrAccount as String: a.id.uuidString, kSecAttrGeneric as String: try JSONEncoder().encode(store.inspect(a))
        ]
        XCTAssertEqual(try keychain(errSecSuccess, [entry] as CFArray).inventory(), [a.id])
        XCTAssertEqual(try keychain(errSecSuccess, entry as CFDictionary).index(a.id)?.recording, a)
        XCTAssertNoThrow(try keychain(errSecSuccess, Data(count: 32) as CFData).key(a.id))
    }

    func testScatteredZerosDoNotStop() async throws {
        let source = TestSource()
        let r = MobileDictationRecorder(store: store, source: source)
        await r.start(stop: stop)
        for _ in 0..<4 { source.receive?(.success(Data(count: 63_998) + Data([1, 0]))) }
        XCTAssertEqual(r.state, .recording)
        XCTAssertEqual(r.confirmedSeconds, 8)
    }

    func testFailedStartDoesNotStayBusy() async throws {
        var failed = 0
        for n in 1...8 {
            var calls = 0
            keys.fault = { calls += 1; return calls == n }
            do { store.end(try store.begin(stop: stop)) } catch { failed += 1 }
            keys.fault = { false }
            store.maintain()
            XCTAssertNoThrow(store.end(try store.begin(stop: stop)), "\(n)")
        }
        XCTAssertGreaterThan(failed, 0)
        XCTAssertTrue(keys.secrets.isEmpty)
    }

    func testTwoStopsWithTheSameSourceStaySeparate() async throws {
        let source = TestSource()
        let x = Data(repeating: 1, count: 64_000), y = Data(repeating: 2, count: 64_000)
        let a = MobileDictationRecorder(store: store, source: source)
        await a.start(stop: stop)
        let late = source.receive
        late?(.success(x + x.prefix(30_000)))
        late?(.failure(.phoneCall))
        let other = UUID()
        let b = MobileDictationRecorder(store: store, source: source)
        await b.start(stop: other)
        late?(.success(x))
        source.receive?(.success(y))
        late?(.failure(.phoneCall))
        b.stop()
        source.receive?(.success(y.prefix(3_200)))
        XCTAssertEqual(a.state, .interrupted(.phoneCall))
        XCTAssertEqual(b.state, .saved)
        let first = try XCTUnwrap(a.recording), second = try XCTUnwrap(b.recording)
        XCTAssertEqual(try store.recordings(stop: stop), [first])
        XCTAssertEqual(try store.recordings(stop: other), [second])
        XCTAssertEqual(try store.block(0, of: first).pcm, x)
        XCTAssertEqual(try store.block(0, of: second).pcm, y)
        XCTAssertEqual(try store.block(1, of: second).pcm, y.prefix(3_200))
        try store.discard(first)
        XCTAssertEqual(a.state, .removed)
        XCTAssertEqual(b.state, .saved)
        XCTAssertEqual(b.confirmedSamples, 33_600)
        XCTAssertEqual(try store.block(0, of: second).pcm, y)
    }

    func testAutomaticRetryAfterUnavailableKeychain() async throws {
        store = fresh(sleep: { try await Task.sleep(for: $0 == 30 ? .milliseconds(40) : .seconds(1000)) })
        try await store.unlock(context())
        let a = try saved()
        ticks += 86_400
        keys.fault = { true }
        store.maintain()
        XCTAssertNotNil(keys.secrets[a.id])
        keys.fault = { false }
        try await settle(5) { keys.secrets[a.id] == nil }
        XCTAssertNil(keys.secrets[a.id])
        XCTAssertTrue(recordingFiles().isEmpty)
    }

    func testRevokeForgetsReceiptsInTheSameProcess() async throws {
        let a = try saved()
        try await store.unlock(context("other"))
        XCTAssertTrue(try store.history(stop: stop).isEmpty)
        XCTAssertNil(store.outcome(a))
    }

    func testForeignNoteIsRevokedWithoutOwnerPreference() async throws {
        _ = try saved()
        preferences.removeObject(forKey: "mobile-dictation-owner-v1")
        store = fresh()
        try await store.unlock(context("other"))
        XCTAssertTrue(keys.secrets.isEmpty)
        XCTAssertTrue(recordingFiles().isEmpty)
        let before = keys.locks
        store.lock()
        XCTAssertEqual(keys.locks, before + 1)
    }

    func testShortNoteLockedDuringTailKeepsItsSamples() async throws {
        let source = TestSource()
        let r = MobileDictationRecorder(store: store, source: source)
        await r.start(stop: stop)
        source.receive?(.success(pcm.prefix(32_000)))
        r.stop()
        store.lock()
        XCTAssertEqual(r.state, .interrupted(.locked))
        XCTAssertEqual(r.confirmedSamples, 16_000)
        store = fresh()
        try await store.unlock(context())
        let a = try XCTUnwrap(try store.recordings(stop: stop).first)
        let recovered = MobileDictationRecorder(store: store, source: TestSource())
        try recovered.recover(a)
        XCTAssertEqual(recovered.state, .interrupted(.incomplete))
        XCTAssertEqual(try store.block(0, of: a).pcm, pcm.prefix(32_000))
    }

    func testZerosAfterStopKeepTheVoiceStillInMemory() async throws {
        for samples in [60_800, 24_000] {
            let voice = Data(repeating: 37, count: samples * 2)
            let source = TestSource()
            let r = MobileDictationRecorder(store: store, source: source)
            await r.start(stop: UUID())
            source.receive?(.success(voice))
            r.stop()
            source.receive?(.success(Data(count: 3_200)))
            try await settle(1.2) { r.state != .finishing }
            XCTAssertEqual(r.state, .interrupted(.audioLost))
            XCTAssertEqual(r.confirmedSamples, samples)
            let a = try XCTUnwrap(r.recording)
            let index = try store.inspect(a)
            XCTAssertFalse(index.finished)
            let blocks = try (0..<((index.samples + 31_999) / 32_000)).map { try XCTUnwrap(store.block($0, of: a).pcm) }
            XCTAssertEqual(Data(blocks.joined()), voice)
        }
    }

    func testFailureWhileClosingAtTheLimitStaysIncomplete() async throws {
        let source = TestSource()
        source.remaining = pcm
        source.drainFailure = .backlog
        let r = MobileDictationRecorder(store: store, source: source)
        await r.start(stop: stop)
        for _ in 0..<59 { source.receive?(.success(pcm)) }
        r.stop()
        source.receive?(.success(pcm.prefix(20)))
        XCTAssertEqual(r.state, .interrupted(.backlog))
        XCTAssertEqual(r.confirmedSeconds, 120)
        let recovered = MobileDictationRecorder(store: store, source: TestSource())
        try recovered.recover(XCTUnwrap(r.recording))
        XCTAssertEqual(recovered.state, .interrupted(.incomplete))
    }

    func testCallOnAnExpiredNoteLeavesItExpired() async throws {
        let source = TestSource()
        let r = MobileDictationRecorder(store: store, source: source)
        await r.start(stop: stop)
        source.receive?(.success(pcm.prefix(8_000)))
        ticks += 86_400
        source.receive?(.failure(.phoneCall))
        XCTAssertEqual(r.state, .expired)
        XCTAssertEqual(r.confirmedSamples, 0)
        XCTAssertTrue(keys.secrets.isEmpty)
    }

    func testVoiceBeyondTheLimitStillClosesTheNote() async throws {
        let source = TestSource()
        let r = MobileDictationRecorder(store: store, source: source)
        await r.start(stop: stop)
        for _ in 0..<59 { source.receive?(.success(pcm)) }
        source.receive?(.success(pcm.prefix(62_000)))
        r.stop()
        source.receive?(.success(Data(count: 3_200)))
        XCTAssertEqual(r.state, .finishing)
        source.receive?(.success(pcm.prefix(3_200)))
        XCTAssertEqual(r.state, .saved)
        XCTAssertEqual(r.confirmedSeconds, 120)
    }

    func testKeychainRefusesPartialAnswersAndFailedRemovals() async throws {
        let a = try saved()
        let bare = MobileDictationKeychain(context: LAContext(), search: { _, result in
            result?.pointee = [kSecAttrAccount as String: a.id.uuidString] as CFDictionary
            return errSecSuccess
        })
        XCTAssertThrowsError(try bare.index(a.id)) { XCTAssertEqual($0 as? MobileDictationError, .invalidIndex) }
        for count in [0, 31, 33] {
            let odd = MobileDictationKeychain(context: LAContext(), search: { _, result in
                result?.pointee = Data(count: count) as CFData
                return errSecSuccess
            })
            XCTAssertThrowsError(try odd.key(a.id)) { XCTAssertEqual($0 as? MobileDictationError, .locked) }
        }
        var asked = [String?]()
        func keychain(_ code: OSStatus) -> MobileDictationKeychain {
            MobileDictationKeychain(context: LAContext(), erase: { query in
                asked.append((query as? [String: Any])?[kSecAttrAccount as String] as? String)
                return code
            })
        }
        for code in [errSecSuccess, errSecItemNotFound] {
            XCTAssertNoThrow(try keychain(code).remove(a.id))
            XCTAssertNoThrow(try keychain(code).remove(nil))
        }
        for code in [errSecInteractionNotAllowed, errSecAuthFailed, errSecNotAvailable, errSecIO] {
            XCTAssertThrowsError(try keychain(code).remove(a.id)) { XCTAssertEqual($0 as? MobileDictationError, .storage) }
        }
        XCTAssertEqual(asked, [a.id.uuidString, nil, a.id.uuidString, nil] + Array(repeating: a.id.uuidString, count: 4))
    }

    func testRandomRecordingsAreExactPrefixesAndSavedMeansComplete() async throws {
        var random = SeededRandom(state: 41)
        var complete = 0
        for round in 0..<400 {
            try store.revoke()
            store = fresh()
            try await store.unlock(context())
            let source = TestSource()
            let r = MobileDictationRecorder(store: store, source: source)
            await r.start(stop: stop)
            let a = try XCTUnwrap(r.recording)
            var delivered = Data()
            var value = UInt16(round)
            func send(_ samples: Int) {
                var data = Data(capacity: samples * 2)
                for _ in 0..<samples {
                    value &+= 1
                    data.append(UInt8((value | 1) & 255))
                    data.append(UInt8(value >> 8))
                }
                if r.state == .recording || r.state == .finishing { delivered.append(data) }
                source.receive?(.success(data))
            }
            for _ in 0..<Int.random(in: 0..<(round % 40 == 0 ? 400 : 30), using: &random) {
                send(Int.random(in: 1...6_400, using: &random))
            }
            let end = Int.random(in: 0..<6, using: &random)
            switch end {
            case 0, 1: r.stop(); send(Int.random(in: 1...6_400, using: &random))
            case 2: r.stop(); store.lock()
            case 3: source.receive?(.failure(.phoneCall))
            case 4: r.stop(); source.receive?(.failure(.audioLost)); send(100)
            default: store.lock()
            }
            send(500)
            store = fresh()
            try await store.unlock(context())
            let ended = r.state == .saved || r.state == .limitReached
            guard let index = keys.indices[a.id] else { XCTAssertFalse(ended, "\(round)"); continue }
            var kept = Data()
            for n in 0..<((index.samples + 31_999) / 32_000) { kept.append(try XCTUnwrap(store.block(n, of: a).pcm)) }
            XCTAssertEqual(kept.count, index.samples * 2, "\(round)")
            XCTAssertEqual(r.confirmedSamples, index.samples, "\(round)")
            XCTAssertTrue(kept == delivered.prefix(kept.count), "\(round)")
            XCTAssertEqual(index.finished, ended, "\(round)")
            XCTAssertEqual(kept.count, min(delivered.count, 2 * MobileDictationStore.limit), "\(round)")
            if r.state == .saved {
                complete += 1
                XCTAssertLessThan(end, 2, "\(round)")
            }
        }
        XCTAssertGreaterThan(complete, 50)
    }
}

extension MobileDictationTests {
    func testLockOnAnExpiredNoteLeavesItExpired() async throws {
        for samples in [8_000, 0] {
            let source = TestSource()
            let r = MobileDictationRecorder(store: store, source: source)
            await r.start(stop: stop)
            source.receive?(.success(pcm + pcm.prefix(samples)))
            ticks += 86_400
            store.lock()
            XCTAssertFalse(source.running)
            try await store.unlock(context())
            store.maintain()
            XCTAssertEqual(r.state, .expired)
            XCTAssertEqual(r.confirmedSamples, 0)
            XCTAssertEqual(r.totalSamples, 0)
            XCTAssertTrue(keys.secrets.isEmpty)
        }
    }

    func testUnreadableEntryOfAnUnknownOwnerBlocksTheFirstUnlockUntilItIsRead() async throws {
        for (ledgerSurvives, next) in [(false, "second"), (true, "third")] {
            let old = try saved()
            preferences.removePersistentDomain(forName: suite)
            if !ledgerSurvives { try FileManager.default.removeItem(at: directory) }
            keys.unreadable = old.id
            store = fresh()
            do { try await store.unlock(context(next)); XCTFail() } catch { XCTAssertEqual(error as? MobileDictationError, .locked) }
            XCTAssertThrowsError(try store.begin(stop: stop))
            XCTAssertNotNil(keys.secrets[old.id])
            keys.unreadable = nil
            try await store.unlock(context(next))
            XCTAssertTrue(keys.secrets.isEmpty)
            let mine = try saved()
            try await store.unlock(context(next))
            XCTAssertEqual(try store.block(0, of: mine).pcm, pcm)
            try store.discard(mine)
        }
    }

    func testUnreadableEntryDoesNotStopTheCleanupOfTheOthers() async throws {
        let old = try saved()
        ticks += 3_600
        let stuck = try saved()
        ticks += 82_800
        let recent = try saved()
        keys.unreadable = stuck.id
        store.maintain()
        XCTAssertNil(keys.secrets[old.id])
        XCTAssertEqual(store.outcome(old), .expired)
        XCTAssertNotNil(keys.secrets[stuck.id])
        XCTAssertEqual(store.outcome(stuck), .pending)
        XCTAssertFalse(store.failures.isEmpty)
        XCTAssertEqual(try store.block(0, of: recent).pcm, pcm)
        XCTAssertThrowsError(try store.block(0, of: stuck)) { XCTAssertEqual($0 as? MobileDictationError, .locked) }
        store = fresh()
        try await store.unlock(context())
        XCTAssertEqual(try Set(store.recordings(stop: stop).map(\.id)), [stuck.id, recent.id])
        keys.unreadable = nil
        XCTAssertEqual(try store.block(0, of: stuck).pcm, pcm)
    }

    func testUnreadableEntryStillEndsWhenDiscardedOrExpired() async throws {
        let discarded = try saved()
        keys.blocked = discarded.id
        XCTAssertThrowsError(try store.discard(discarded))
        keys.blocked = nil
        keys.unreadable = discarded.id
        store.maintain()
        XCTAssertNil(keys.secrets[discarded.id])
        XCTAssertEqual(store.outcome(discarded), .discarded)
        let late = try saved()
        keys.unreadable = late.id
        ticks += 86_399
        store.maintain()
        XCTAssertNotNil(keys.secrets[late.id])
        ticks += 1
        store.maintain()
        XCTAssertNil(keys.secrets[late.id])
        XCTAssertEqual(store.outcome(late), .expired)
        XCTAssertTrue(recordingFiles().isEmpty)
    }

    func testDiscardedEntryIsRemovedUnreadWhenOnlyTheLedgerRemembersIt() async throws {
        let discarded = try saved()
        keys.blocked = discarded.id
        XCTAssertThrowsError(try store.discard(discarded))
        keys.blocked = nil
        keys.unreadable = discarded.id
        preferences.removeObject(forKey: "mobile-dictation-discard-v1")
        store = fresh()
        store.maintain()
        XCTAssertNil(keys.secrets[discarded.id])
    }

    func testForeignEntryThatAppearsLaterLeavesTheNewNotesAlone() async throws {
        for relaunched in [false, true] {
            let old = try saved()
            preferences.removePersistentDomain(forName: suite)
            try FileManager.default.removeItem(at: directory)
            keys.hidden = true
            store = fresh()
            try await store.unlock(context("second"))
            let mine = try saved()
            keys.hidden = false
            if relaunched {
                store = fresh()
                try await store.unlock(context("second"))
            }
            XCTAssertEqual(try store.history(stop: stop).map(\.recording), [mine])
            XCTAssertNil(keys.secrets[old.id])
            XCTAssertEqual(try store.block(0, of: mine).pcm, pcm)
            try await store.unlock(context("second"))
            XCTAssertEqual(try store.block(0, of: mine).pcm, pcm)
            try store.revoke()
            try await store.unlock(context())
        }
    }

    func testLastFragmentWithoutSpaceIsDeclared() async throws {
        for stopped in [false, true] {
            let source = TestSource()
            let r = MobileDictationRecorder(store: store, source: source)
            await r.start(stop: UUID())
            source.receive?(.success(pcm + pcm.prefix(20_000)))
            if stopped { r.stop() }
            keys.failingUpdates = 2
            source.receive?(.success(pcm.prefix(stopped ? 4_000 : 44_000)))
            let missing = stopped ? 12_000 : 32_000
            XCTAssertEqual(r.state, .interrupted(.noSpace))
            XCTAssertEqual(r.confirmedSamples, 32_000)
            XCTAssertEqual(r.totalSamples, 32_000 + missing)
            store = fresh()
            try await store.unlock(context())
            let recovered = MobileDictationRecorder(store: store, source: TestSource())
            try recovered.recover(XCTUnwrap(r.recording))
            XCTAssertEqual(recovered.state, .gaps([32_000..<(32_000 + missing)], .interrupted))
            XCTAssertEqual(recovered.confirmedSamples, 32_000)
            XCTAssertEqual(recovered.totalSamples, 32_000 + missing)
        }
    }

    func testFragmentLostOnLockOrWithoutAnyWriteIsDeclaredWhileOpen() async throws {
        let source = TestSource()
        let r = MobileDictationRecorder(store: store, source: source)
        await r.start(stop: stop)
        source.receive?(.success(pcm + pcm.prefix(10_000) + Data(count: 2_000)))
        let blocks = file(try XCTUnwrap(r.recording), 0).deletingLastPathComponent()
        try FileManager.default.setAttributes([.immutable: true], ofItemAtPath: blocks.path)
        defer { try? FileManager.default.setAttributes([.immutable: false], ofItemAtPath: blocks.path) }
        store.lock()
        XCTAssertEqual(r.state, .interrupted(.locked))
        XCTAssertEqual(r.totalSamples - r.confirmedSamples, 5_000)
        try FileManager.default.setAttributes([.immutable: false], ofItemAtPath: blocks.path)
        try await store.unlock(context())
        let recovered = MobileDictationRecorder(store: store, source: TestSource())
        try recovered.recover(XCTUnwrap(r.recording))
        XCTAssertEqual(recovered.state, .gaps([32_000..<37_000], .interrupted))
        let other = MobileDictationRecorder(store: store, source: source)
        await other.start(stop: UUID())
        keys.full = true
        source.receive?(.success(pcm))
        XCTAssertEqual(other.state, .interrupted(.noSpace))
        XCTAssertEqual(other.confirmedSamples, 0)
        XCTAssertEqual(other.totalSamples, 32_000)
    }

    func testIndexWithoutMissingSamplesStaysReadableAndImpossibleOnesAreRefused() async throws {
        let a = try saved()
        let bytes = try JSONEncoder().encode(store.inspect(a))
        XCTAssertFalse(String(decoding: bytes, as: UTF8.self).contains("lost"))
        XCTAssertNil(try MobileDictationKeychain.decode(bytes, for: a.id).lost)
        for (lost, valid) in [(1, true), (MobileDictationStore.limit - 32_000, true), (MobileDictationStore.limit, false), (-1, false), (Int.max, false)] {
            var item = try XCTUnwrap(JSONSerialization.jsonObject(with: bytes) as? [String: Any])
            item["lost"] = lost
            let data = try JSONSerialization.data(withJSONObject: item)
            if valid { XCTAssertEqual(try MobileDictationKeychain.decode(data, for: a.id).lost, lost) }
            else { XCTAssertThrowsError(try MobileDictationKeychain.decode(data, for: a.id)) }
        }
    }
}

private struct SeededRandom: RandomNumberGenerator {
    var state: UInt64
    mutating func next() -> UInt64 {
        state &+= 0x9E3779B97F4A7C15
        var z = state
        z = (z ^ (z >> 30)) &* 0xBF58476D1CE4E5B9
        z = (z ^ (z >> 27)) &* 0x94D049BB133111EB
        return z ^ (z >> 31)
    }
}
