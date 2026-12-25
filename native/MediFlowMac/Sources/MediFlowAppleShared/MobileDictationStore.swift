import Combine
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

    enum Outcome: String, Codable { case pending, expired, lostKey, discarded }
    struct Receipt: Codable, Equatable {
        let recording: MobileDictation
        var outcome: Outcome = .pending
        let retireAt: Date
        var deadline: Date { retireAt.addingTimeInterval(-6 * 86_400) }

        init(_ index: MobileDictationIndex) {
            recording = index.recording
            retireAt = index.deadline.addingTimeInterval(6 * 86_400)
        }
    }

    private let directory: URL
    private let keys: any MobileDictationKeys
    private let defaults: UserDefaults
    let removed = PassthroughSubject<(UUID?, Outcome), Never>()
    private var ledgerURL: URL { directory.appendingPathComponent("ledger") }
    private var loaded = false
    private var dirty = false
    private var ledger = [UUID: Receipt]()
    private(set) var failures = [Error]()
    private let clock: MobileDictationClock
    private let sleep: (TimeInterval) async throws -> Void
    private let purgeFlag = "mobile-dictation-purge-v1"
    private let pending = "mobile-dictation-discard-v1"
    private let owner = "mobile-dictation-owner-v1"
    private var authority: Data?
    private var writer: MobileDictation?
    private var interruption: ((Outcome?) -> Void)?
    private(set) var generation = UUID()
    private var cleanup: Task<Void, Never>?
    private static var production: MobileDictationStore?

    init(directory: URL, keys: any MobileDictationKeys, defaults: UserDefaults, now: @escaping () -> Date = Date.init,
         continuous: @escaping () -> TimeInterval = { Double(clock_gettime_nsec_np(CLOCK_MONOTONIC_RAW)) / 1e9 },
         sleep: @escaping (TimeInterval) async throws -> Void = { try await Task.sleep(for: .seconds($0)) }) {
        self.directory = directory
        self.keys = keys
        self.defaults = defaults
        self.clock = MobileDictationClock(defaults: defaults, now: now, continuous: continuous)
        self.sleep = sleep
    }

    deinit { cleanup?.cancel() }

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
        interruptWriter(nil)
        authority = nil
        keys.lock()
    }

    private func attempt(_ operation: () throws -> Void) {
        do { try operation() } catch { failures.append(error) }
    }

    func revoke() throws {
        lock()
        cleanup?.cancel()
        defaults.set(true, forKey: purgeFlag)
        ledger.removeAll()
        loaded = false
        dirty = false
        removed.send((nil, .discarded))
        failures.removeAll()
        attempt { try keys.remove(nil) }
        attempt { try removeFiles(directory) }
        if !failures.isEmpty { schedule(30); throw Failure.storage }
        defaults.removeObject(forKey: pending)
        defaults.removeObject(forKey: owner)
        defaults.removeObject(forKey: purgeFlag)
    }

    func unlock(_ context: MobileSnapshotContext) async throws {
        lock()
        guard context.isValid else { try revoke(); throw Failure.mismatch }
        let encoder = JSONEncoder()
        encoder.outputFormatting = .sortedKeys
        let digest = Data(SHA256.hash(data: try encoder.encode(context)))
        if defaults.bool(forKey: purgeFlag) || defaults.data(forKey: owner).map({ $0 != digest }) == true {
            try revoke()
        }
        try sweep(binding: digest)
        let ticket = generation
        try await keys.authorize()
        guard ticket == generation, !Task.isCancelled else { throw Failure.locked }
        defaults.set(digest, forKey: owner)
        authority = digest
    }

    func maintain() {
        do {
            if defaults.bool(forKey: purgeFlag) { try revoke() }
            try sweep()
        } catch { failures.append(error); schedule(30) }
    }

    private func schedule(_ delay: TimeInterval) {
        cleanup?.cancel()
        cleanup = Task { [weak self, sleep] in
            do { try await sleep(delay) } catch { return }
            if !Task.isCancelled { self?.maintain() }
        }
    }

    private func loadLedger() throws {
        guard !loaded else { return }
        do { ledger = try JSONDecoder().decode([UUID: Receipt].self, from: Data(contentsOf: ledgerURL)) }
        catch let error as CocoaError where error.code == .fileReadNoSuchFile { ledger = [:] }
        catch is DecodingError { ledger = [:]; dirty = true }
        loaded = true
    }

    private func writeLedger() throws {
        dirty = true
        try persist(JSONEncoder().encode(ledger), at: ledgerURL)
        dirty = false
    }

    private func sweep(binding digest: Data? = nil) throws {
        failures.removeAll()
        var ids = try keys.inventory()
        let instant = clock.reading()
        do { try loadLedger() }
        catch {
            for id in ids {
                if let index = try? keys.index(id), index.deadline <= instant { erase(id) }
            }
            throw error
        }
        var remove = Set((defaults.stringArray(forKey: pending) ?? []).compactMap(UUID.init(uuidString:)))
        ids.formUnion(remove)
        for (id, receipt) in ledger where receipt.outcome == .pending { ids.insert(id) }
        if FileManager.default.fileExists(atPath: directory.path) {
            let names = try FileManager.default.contentsOfDirectory(atPath: directory.path)
            ids.formUnion(names.compactMap(UUID.init(uuidString:)))
        }
        var indices = [UUID: MobileDictationIndex]()
        var unreadable = Set<UUID>()
        for id in ids {
            do { indices[id] = try keys.index(id) }
            catch Failure.invalidIndex { remove.insert(id) }
            catch {
                failures.append(error)
                unreadable.insert(id)
            }
        }
        if let digest, defaults.data(forKey: owner) == nil, indices.values.contains(where: { $0.authority != digest }) {
            try revoke()
            return
        }
        let old = ledger
        var delay = TimeInterval.infinity
        for id in ids {
            guard let index = indices[id] else {
                let receipt = ledger[id]
                let expired = receipt.map { $0.deadline <= instant } ?? false
                let hidden = unreadable.contains(id)
                if hidden, !expired, !remove.contains(id), receipt?.outcome ?? .pending == .pending { continue }
                if receipt?.outcome == .pending {
                    ledger[id]?.outcome = !hidden ? .lostKey : expired ? .expired : .discarded
                }
                remove.insert(id)
                continue
            }
            let left = index.deadline.timeIntervalSince(instant)
            if index.authority != digest ?? authority ?? index.authority || (index.samples == 0 && writer != index.recording) {
                ledger[id] = nil
                remove.insert(id)
            } else if let receipt = ledger[id], receipt.outcome != .pending {
                remove.insert(id)
            } else {
                var receipt = Receipt(index)
                if remove.contains(id) || left <= 0 {
                    receipt.outcome = left <= 0 ? .expired : .discarded
                    remove.insert(id)
                } else { delay = min(delay, left) }
                ledger[id] = receipt
            }
        }
        for (id, receipt) in ledger where receipt.outcome != .pending {
            let left = receipt.retireAt.timeIntervalSince(instant)
            if left <= 0 { ledger[id] = nil }
            else { delay = min(delay, left) }
        }
        if dirty || ledger != old { attempt { try writeLedger() } }
        for id in remove { erase(id) }
        if !failures.isEmpty { delay = min(30, delay) }
        if delay.isFinite { schedule(delay) } else { cleanup?.cancel() }
        if digest != nil, defaults.data(forKey: owner) == nil, !unreadable.isEmpty { throw Failure.locked }
    }

    private func erase(_ id: UUID) {
        if writer?.id == id { interruptWriter(ledger[id]?.outcome ?? .discarded) }
        removed.send((id, ledger[id]?.outcome ?? .discarded))
        var ids = Set(defaults.stringArray(forKey: pending) ?? [])
        ids.insert(id.uuidString)
        defaults.set(Array(ids), forKey: pending)
        let count = failures.count
        attempt { try keys.remove(id) }
        attempt { try removeFiles(directory.appendingPathComponent(id.uuidString)) }
        if count == failures.count {
            ids.remove(id.uuidString)
            defaults.set(Array(ids), forKey: pending)
        } else { schedule(30) }
    }

    private func remove(_ recording: MobileDictation, outcome: Outcome?) {
        failures.removeAll()
        if let outcome { ledger[recording.id]?.outcome = outcome }
        else { ledger[recording.id] = nil }
        attempt { try writeLedger() }
        erase(recording.id)
        if dirty { schedule(30) }
    }

    func discard(_ recording: MobileDictation) throws {
        guard authority != nil, ledger[recording.id]?.recording == recording else { throw Failure.mismatch }
        remove(recording, outcome: .discarded)
        if !failures.isEmpty { throw Failure.storage }
    }

    func outcome(_ recording: MobileDictation) -> Outcome? {
        guard authority != nil, let receipt = ledger[recording.id], receipt.recording == recording else { return nil }
        return receipt.outcome
    }

    func history(stop: UUID) throws -> [Receipt] {
        guard authority != nil else { throw Failure.locked }
        try sweep()
        return ledger.values.filter { $0.recording.stop == stop }.sorted { $0.recording.started < $1.recording.started }
    }

    private func removeFiles(_ url: URL) throws {
        do { try FileManager.default.removeItem(at: url) }
        catch let error as CocoaError where error.code == .fileNoSuchFile { }
    }

    private func interruptWriter(_ outcome: Outcome?) {
        let callback = interruption
        if outcome != nil {
            interruption = nil
            writer = nil
        }
        callback?(outcome)
        if let writer { end(writer) }
    }

    func end(_ recording: MobileDictation) {
        guard writer == recording else { return }
        writer = nil
        interruption = nil
        if let entry = try? keys.index(recording.id), entry.samples == 0 { remove(recording, outcome: nil) }
    }

    func begin(stop: UUID, onInterrupt: @escaping (Outcome?) -> Void = { _ in }) throws -> MobileDictation {
        guard let authority else { throw Failure.locked }
        guard writer == nil else { throw Failure.busy }
        try sweep()
        let recording = MobileDictation(id: UUID(), stop: stop, started: clock.now())
        let expiry = clock.reading().addingTimeInterval(86_400)
        let index = MobileDictationIndex(recording: recording, authority: authority, deadline: expiry)
        try keys.create(index)
        ledger[recording.id] = Receipt(index)
        do { try writeLedger() } catch { remove(recording, outcome: nil); throw error }
        writer = recording
        interruption = onInterrupt
        do { try sweep() } catch { end(recording); throw error }
        return recording
    }

    func recordings(stop: UUID) throws -> [MobileDictation] {
        try history(stop: stop).filter { $0.outcome == .pending }.map(\.recording)
    }

    func inspect(_ recording: MobileDictation) throws -> MobileDictationIndex {
        guard let authority else { throw Failure.locked }
        guard let receipt = ledger[recording.id], receipt.recording == recording else { throw Failure.mismatch }
        if receipt.outcome == .expired { throw Failure.expired }
        if receipt.outcome == .discarded { throw Failure.discarded }
        guard receipt.outcome == .pending else { throw Failure.missingKey }
        let entry: MobileDictationIndex?
        do { entry = try keys.index(recording.id) }
        catch Failure.invalidIndex { entry = nil }
        guard let index = entry else {
            remove(recording, outcome: .lostKey)
            throw Failure.missingKey
        }
        guard index.recording == recording, index.authority == authority else { throw Failure.mismatch }
        guard clock.reading() < index.deadline else {
            remove(recording, outcome: .expired)
            throw Failure.expired
        }
        return index
    }

    private func key(for recording: MobileDictation) throws -> SymmetricKey {
        do { return try keys.key(recording.id) }
        catch Failure.missingKey {
            remove(recording, outcome: .lostKey)
            throw Failure.missingKey
        }
    }

    func append(_ pcm: Data, to recording: MobileDictation, final: Bool, limited: Bool = false, interrupted: Bool = false) throws {
        var index = try inspect(recording)
        guard recording == writer, !index.finished, index.samples % Self.blockSamples == 0,
              pcm.count.isMultiple(of: 2), pcm.count <= 2 * Self.blockSamples,
              final || interrupted || pcm.count == 2 * Self.blockSamples, index.samples + pcm.count / 2 <= Self.limit,
              index.samples + pcm.count / 2 > 0 else { throw Failure.invalidBlock }
        if !pcm.isEmpty {
            let number = index.samples / Self.blockSamples
            let key = try key(for: recording)
            let box = try AES.GCM.seal(pcm, using: key, authenticating: aad(recording, number))
            guard let bytes = box.combined else { throw Failure.storage }
            try persist(bytes, at: folder(recording).appendingPathComponent(String(number)))
            index.samples += pcm.count / 2
        }
        index.reachedLimit = limited || (!final && !interrupted && index.samples == Self.limit)
        index.finished = final || index.reachedLimit
        try keys.update(index)
        if index.finished { end(recording) }
    }

    func declareLost(_ samples: Int, of recording: MobileDictation) throws {
        var index = try inspect(recording)
        guard recording == writer, !index.finished else { throw Failure.invalidBlock }
        index.lost = samples
        try keys.update(index)
    }

    func block(_ number: Int, of recording: MobileDictation) throws -> Block {
        let index = try inspect(recording)
        guard (0..<60).contains(number), number * Self.blockSamples < index.samples else { throw Failure.invalidBlock }
        let start = number * Self.blockSamples
        let range = start..<min(start + Self.blockSamples, index.samples)
        let key = try key(for: recording)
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

    private func persist(_ bytes: Data, at target: URL) throws {
        let files = FileManager.default
        let dir = target.deletingLastPathComponent()
        for url in dir.path == directory.path ? [directory] : [directory, dir] {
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
        guard rename(staging.path, target.path) == 0 else {
            throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
        }
    }
}
