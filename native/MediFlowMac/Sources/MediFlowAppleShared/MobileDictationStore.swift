import CryptoKit
import Darwin
import Foundation
import MediFlowCore
#if os(iOS)
import UIKit
#endif

@MainActor
final class MobileDictationStore {
    typealias Failure = MobileDictationError
    static let samplesPerSecond = 16_000
    static let blockSamples = 2 * samplesPerSecond
    static let limit = 120 * samplesPerSecond

    struct Block: Equatable {
        let number: Int
        let samples: Range<Int>
        let pcm: Data?
    }

    private let directory: URL
    private let keys: any MobileDictationKeys
    private let defaults: UserDefaults
    private let now: () -> Date
    private let purgeFlag = "mobile-dictation-purge-v1"
    private let pending = "mobile-dictation-discard-v1"
    private let latest = "mobile-dictation-last-access-v1"
    private var authority: Data?
    private var writer: MobileDictation?
    private var interruption: (() -> Void)?
    private(set) var generation = UUID()
    private var cleanup: Task<Void, Never>?
    private static var production: MobileDictationStore?

    init(directory: URL, keys: any MobileDictationKeys, defaults: UserDefaults, now: @escaping () -> Date = Date.init) {
        self.directory = directory
        self.keys = keys
        self.defaults = defaults
        self.now = now
    }

    static func applicationStore() throws -> MobileDictationStore {
        if let production { return production }
        let support = try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
        let store = MobileDictationStore(directory: support.appendingPathComponent("MediFlow/Dictation"),
                                         keys: MobileDictationKeychain(), defaults: .standard)
        #if os(iOS)
        for event in [UIApplication.didEnterBackgroundNotification, UIApplication.protectedDataWillBecomeUnavailableNotification] {
            _ = NotificationCenter.default.addObserver(forName: event, object: nil, queue: .main) { _ in
                MainActor.assumeIsolated { store.lock() }
            }
        }
        for event in [UIApplication.didBecomeActiveNotification, UIApplication.significantTimeChangeNotification,
                      UIApplication.protectedDataDidBecomeAvailableNotification] {
            _ = NotificationCenter.default.addObserver(forName: event, object: nil, queue: .main) { _ in
                MainActor.assumeIsolated { store.maintain() }
            }
        }
        #endif
        production = store
        store.maintain()
        return store
    }

    func lock() {
        generation = UUID()
        authority = nil
        interruptWriter()
        keys.lock()
    }

    func revoke() throws {
        lock()
        defaults.set(true, forKey: purgeFlag)
        try keys.remove(nil)
        try removeFiles(directory)
        defaults.removeObject(forKey: pending)
        defaults.removeObject(forKey: latest)
        defaults.removeObject(forKey: purgeFlag)
    }

    func unlock(_ context: MobileSnapshotContext) async throws {
        lock()
        guard context.isValid else { try revoke(); throw Failure.mismatch }
        let encoder = JSONEncoder()
        encoder.outputFormatting = .sortedKeys
        let digest = Data(SHA256.hash(data: try encoder.encode(context)))
        if defaults.bool(forKey: purgeFlag) { try revoke() }
        if try keys.inventory().contains(where: { $0.authority != digest }) { try revoke() }
        try sweep()
        let ticket = generation
        try await keys.authorize()
        guard ticket == generation, !Task.isCancelled else { throw Failure.locked }
        authority = digest
    }

    private func maintain() {
        do {
            if defaults.bool(forKey: purgeFlag) { try revoke() }
            try sweep()
        } catch { lock() }
    }

    private func sweep() throws {
        cleanup?.cancel()
        let instant = now()
        var next: Date?
        try finishDiscards()
        var rollback = false
        let indices = try keys.inventory()
        for entry in indices {
            let recording = entry.recording
            if instant >= recording.expires {
                try discard(recording)
            } else {
                rollback = rollback || instant < entry.lastAccess
                next = min(next ?? .distantFuture, recording.expires)
            }
        }
        if let next {
            try checkClock(instant)
            cleanup = Task { [weak self] in
                do { try await Task.sleep(for: .seconds(next.timeIntervalSince(instant))) } catch { return }
                self?.maintain()
            }
        }
        if rollback { lock(); throw Failure.clockRollback }
    }

    private func checkClock(_ instant: Date) throws {
        if let last = defaults.object(forKey: latest) as? Date, instant < last {
            lock()
            throw Failure.clockRollback
        }
        defaults.set(instant, forKey: latest)
    }

    func discard(_ recording: MobileDictation) throws {
        if writer == recording { interruptWriter() }
        let ids = defaults.stringArray(forKey: pending) ?? []
        defaults.set(ids + [recording.id.uuidString], forKey: pending)
        try finishDiscards()
    }

    private func finishDiscards() throws {
        guard let ids = defaults.stringArray(forKey: pending) else { return }
        for name in ids {
            guard let id = UUID(uuidString: name) else { throw Failure.storage }
            try keys.remove(id)
            try removeFiles(directory.appendingPathComponent(id.uuidString))
        }
        defaults.removeObject(forKey: pending)
    }

    private func removeFiles(_ url: URL) throws {
        do { try FileManager.default.removeItem(at: url) }
        catch let error as CocoaError where error.code == .fileNoSuchFile { }
    }

    private func interruptWriter() {
        let callback = interruption
        writer = nil
        interruption = nil
        callback?()
    }

    func end(_ recording: MobileDictation) {
        if writer == recording {
            writer = nil
            interruption = nil
        }
    }

    func hasExpired(_ recording: MobileDictation) -> Bool { now() >= recording.expires }

    func begin(stop: UUID, onInterrupt: @escaping () -> Void = {}) throws -> MobileDictation {
        guard let authority, writer == nil else { throw Failure.locked }
        try sweep()
        let recording = MobileDictation(id: UUID(), stop: stop, started: now())
        try keys.create(.init(recording: recording, authority: authority, lastAccess: recording.started))
        try sweep()
        writer = recording
        interruption = onInterrupt
        return recording
    }

    func recordings(stop: UUID) throws -> [MobileDictation] {
        guard let authority else { throw Failure.locked }
        try sweep()
        return try keys.inventory().filter { $0.authority == authority && $0.recording.stop == stop }.map(\.recording)
    }

    private func access(_ recording: MobileDictation) throws -> MobileDictationIndex {
        guard let authority else { throw Failure.locked }
        let instant = now()
        try finishDiscards()
        guard var index = try keys.inventory().first(where: { $0.recording.id == recording.id }) else {
            throw instant >= recording.expires ? Failure.expired : Failure.missingKey
        }
        guard index.recording == recording, index.authority == authority else { throw Failure.mismatch }
        guard instant < recording.expires else { try discard(recording); throw Failure.expired }
        guard instant >= index.lastAccess else { lock(); throw Failure.clockRollback }
        try checkClock(instant)
        index.lastAccess = instant
        return index
    }

    func inspect(_ recording: MobileDictation) throws -> MobileDictationIndex {
        let index = try access(recording)
        try keys.update(index)
        return index
    }

    func append(_ pcm: Data, to recording: MobileDictation, final: Bool) throws {
        var index = try access(recording)
        guard recording == writer, !index.finished, index.samples % Self.blockSamples == 0,
              pcm.count.isMultiple(of: 2), pcm.count <= 2 * Self.blockSamples,
              final || pcm.count == 2 * Self.blockSamples, index.samples + pcm.count / 2 <= Self.limit,
              index.samples + pcm.count / 2 > 0 else { throw Failure.invalidBlock }
        if !pcm.isEmpty {
            let number = index.samples / Self.blockSamples
            let key = try keys.key(recording.id)
            let box = try AES.GCM.seal(pcm, using: key, authenticating: aad(recording, number))
            guard let bytes = box.combined else { throw Failure.storage }
            try persist(bytes, for: recording, number: number)
            index.samples += pcm.count / 2
        }
        index.finished = final || index.samples == Self.limit
        try keys.update(index)
        if index.finished { end(recording) }
    }

    func block(_ number: Int, of recording: MobileDictation) throws -> Block {
        let index = try inspect(recording)
        guard (0..<60).contains(number), number * Self.blockSamples < index.samples else { throw Failure.invalidBlock }
        let start = number * Self.blockSamples
        let range = start..<min(start + Self.blockSamples, index.samples)
        let key = try keys.key(recording.id)
        let url = folder(recording).appendingPathComponent(String(number))
        let bytes: Data
        do { bytes = try Data(contentsOf: url) }
        catch let error as CocoaError where error.code == .fileReadNoSuchFile {
            return Block(number: number, samples: range, pcm: nil)
        }
        let pcm = try? AES.GCM.open(AES.GCM.SealedBox(combined: bytes), using: key, authenticating: aad(recording, number))
        return Block(number: number, samples: range, pcm: pcm?.count == range.count * 2 ? pcm : nil)
    }

    private func aad(_ recording: MobileDictation, _ number: Int) -> Data {
        Data("MediFlow.dictation.v1/\(recording.id)/\(recording.stop)/\(number)".utf8)
    }

    private func folder(_ recording: MobileDictation) -> URL {
        directory.appendingPathComponent(recording.id.uuidString, isDirectory: true)
    }

    private func protect(_ url: URL, mode: Int) throws {
        let files = FileManager.default
        try files.setAttributes([.posixPermissions: mode], ofItemAtPath: url.path)
        guard (try files.attributesOfItem(atPath: url.path)[.posixPermissions] as? NSNumber)?.intValue == mode else {
            throw Failure.storage
        }
        try MobileVisitStore.protect(url)
    }

    private func persist(_ bytes: Data, for recording: MobileDictation, number: Int) throws {
        let files = FileManager.default
        let dir = folder(recording)
        for url in [directory, dir] {
            try files.createDirectory(at: url, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
            try protect(url, mode: 0o700)
        }
        let staging = dir.appendingPathComponent(UUID().uuidString)
        defer { try? files.removeItem(at: staging) }
        #if os(iOS)
        try bytes.write(to: staging, options: [.withoutOverwriting, .completeFileProtection])
        #else
        try bytes.write(to: staging, options: .withoutOverwriting)
        #endif
        try protect(staging, mode: 0o600)
        guard rename(staging.path, dir.appendingPathComponent(String(number)).path) == 0 else {
            throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
        }
    }
}
