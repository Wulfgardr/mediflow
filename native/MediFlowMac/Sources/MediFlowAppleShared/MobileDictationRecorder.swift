import Combine
import Foundation
#if os(iOS)
import UIKit
#endif

enum MobileDictationInterruption: Error, Equatable {
    case permissionDenied, phoneCall, locked, noSpace, storage, audioLost, backlog, incomplete, busy
}

@MainActor
protocol MobileDictationSource: AnyObject {
    func requestPermission() async -> Bool
    func start(_ receive: @escaping @MainActor (Result<Data, MobileDictationInterruption>) -> Void) throws
    func deliverPending()
    func drain()
    func stop()
}

@MainActor
protocol MobileDictationScreen: AnyObject {
    var isIdleTimerDisabled: Bool { get set }
}

#if os(iOS)
extension UIApplication: MobileDictationScreen {}
#endif

@MainActor
final class MobileDictationRecorder: ObservableObject {
    typealias Store = MobileDictationStore
    typealias Reason = MobileDictationInterruption

    enum Ending { case saved, interrupted, limitReached }

    enum State: Equatable {
        case ready, requestingPermission, recording, finishing, interrupted(Reason), saved, limitReached
        case gaps([Range<Int>], Ending), expired, removed, lostKey
    }

    private let source: any MobileDictationSource
    private let store: Store
    private let screen: (any MobileDictationScreen)?
    private let limit: Duration
    private var previousIdle: Bool?
    private var pending = Data()
    private var zeros = 0
    private var draining = false
    private var deadline: Task<Void, Never>?
    private var tail: Task<Void, Never>?
    private var lastAudio = ContinuousClock.now
    private var removal: AnyCancellable?
    @Published private(set) var state = State.ready
    private(set) var recording: MobileDictation?
    @Published private(set) var confirmedSamples = 0
    private(set) var totalSamples = 0
    private var lost = 0
    var confirmedSeconds: Int { confirmedSamples / Store.samplesPerSecond }
    private var active: Bool { state == .recording || state == .finishing }

    init(store: Store, source: any MobileDictationSource, screen: (any MobileDictationScreen)? = nil,
         limit: Duration = .seconds(120)) {
        self.store = store
        self.source = source
        self.limit = limit
        #if os(iOS)
        self.screen = screen ?? UIApplication.shared
        #else
        self.screen = screen
        #endif
        removal = store.removed.sink { [weak self] id, outcome in
            guard let self, let recording = self.recording, id == nil || id == recording.id else { return }
            self.confirmedSamples = 0
            self.totalSamples = 0
            if self.active || (id == nil && self.state == .interrupted(.locked)) { return }
            switch outcome {
            case .expired: self.state = .expired
            case .lostKey: self.state = .lostKey
            default: self.state = .removed
            }
        }
    }

    deinit {
        deadline?.cancel()
        tail?.cancel()
        if let recording, deadline != nil {
            Task { @MainActor [source, store, screen, previousIdle] in
                source.stop()
                if let previousIdle { screen?.isIdleTimerDisabled = previousIdle }
                store.end(recording)
            }
        }
    }

    func recover(_ recording: MobileDictation) throws {
        guard state == .ready else { throw MobileDictationError.locked }
        do {
            let index = try store.inspect(recording)
            var gaps = [Range<Int>]()
            var last = 0
            for number in 0..<((index.samples + Store.blockSamples - 1) / Store.blockSamples) {
                let block = try store.block(number, of: recording)
                if block.pcm == nil { gaps.append(block.samples) }
                else { last = block.samples.upperBound }
            }
            let missing = index.lost ?? 0
            if missing > 0 { gaps.append(index.samples..<(index.samples + missing)) }
            totalSamples = index.samples + missing
            confirmedSamples = last
            self.recording = recording
            if !gaps.isEmpty {
                state = .gaps(gaps, index.finished ? (index.reachedLimit ? .limitReached : .saved) : .interrupted)
            } else if !index.finished { state = .interrupted(.incomplete) }
            else { state = index.reachedLimit ? .limitReached : .saved }
        } catch MobileDictationError.expired { state = .expired }
        catch MobileDictationError.discarded { state = .removed }
        catch MobileDictationError.missingKey { state = .lostKey }
    }

    func start(stop: UUID) async {
        guard state == .ready else { return }
        state = .requestingPermission
        let ticket = store.generation
        let permitted = await source.requestPermission()
        guard state == .requestingPermission else { return }
        guard permitted else { state = .interrupted(.permissionDenied); return }
        guard ticket == store.generation, !Task.isCancelled else { state = .interrupted(.locked); return }
        do {
            recording = try store.begin(stop: stop) { [weak self] outcome in self?.storeInterrupted(outcome) }
            previousIdle = screen?.isIdleTimerDisabled
            screen?.isIdleTimerDisabled = true
            state = .recording
            try source.start { [weak self] event in
                guard let self, self.active else { return }
                switch event {
                case .success(let data): self.consume(data)
                case .failure(let reason): self.interrupt(reason)
                }
            }
            guard active else { return }
            lastAudio = .now
            watch(until: lastAudio + limit)
        } catch { fail(error) }
    }

    private func watch(until end: ContinuousClock.Instant) {
        let wake = min(lastAudio + .seconds(2), end)
        deadline = Task { [weak self] in
            do { try await Task.sleep(until: wake, clock: .continuous) } catch { return }
            guard let self, self.state == .recording else { return }
            if ContinuousClock.now >= self.lastAudio + .seconds(2) { self.interrupt(.audioLost) }
            else if .now >= end { self.complete(limited: true) }
            else { self.watch(until: end) }
        }
    }

    private func consume(_ pcm: Data) {
        guard let recording, !pcm.isEmpty, pcm.count.isMultiple(of: 2) else { interrupt(.audioLost); return }
        lastAudio = .now
        let capacity = 2 * (Store.limit - confirmedSamples) - pending.count
        let data = pcm.prefix(capacity)
        for i in stride(from: data.startIndex, to: data.endIndex, by: 2) {
            zeros = data[i] == 0 && data[i + 1] == 0 ? zeros + 1 : 0
            if zeros == Store.blockSamples { interrupt(.audioLost); return }
        }
        pending.append(data)
        do {
            while pending.count >= Store.blockSamples * 2 {
                if state == .finishing && confirmedSamples + Store.blockSamples == Store.limit { break }
                try store.append(pending.prefix(Store.blockSamples * 2), to: recording, final: false)
                confirmedSamples += Store.blockSamples
                pending.removeFirst(Store.blockSamples * 2)
                if confirmedSamples == Store.limit { finish(.limitReached); return }
            }
            if state == .finishing && !draining && pcm.contains(where: { $0 != 0 }) { complete(limited: false) }
        } catch { fail(error) }
    }

    func stop() {
        guard state == .recording else { return }
        let until = ContinuousClock.now + .milliseconds(600)
        source.deliverPending()
        guard state == .recording else { return }
        state = .finishing
        deadline?.cancel()
        tail = Task { [self] in
            do { try await Task.sleep(until: until, clock: .continuous) } catch { return }
            interrupt(.audioLost)
        }
    }

    private func complete(limited: Bool) {
        guard let recording else { return }
        draining = true
        source.drain()
        draining = false
        guard active else { return }
        guard confirmedSamples > 0 || !pending.isEmpty else { interrupt(.audioLost); return }
        do {
            try store.append(pending, to: recording, final: true, limited: limited)
            confirmedSamples += pending.count / 2
            finish(limited ? .limitReached : .saved)
        } catch { fail(error) }
    }

    func interrupt(_ reason: Reason) {
        guard active || state == .requestingPermission else { return }
        if reason == .locked { store.lock() } else { keepPending() }
        guard active || state == .requestingPermission else { return }
        finish(.interrupted(reason))
    }

    private func keepPending() {
        let samples = pending.lastIndex { $0 != 0 }.map { pending.distance(from: pending.startIndex, to: $0) / 2 + 1 } ?? 0
        guard let recording, samples > 0 else { return }
        do {
            try store.append(pending.prefix(2 * samples), to: recording, final: false, interrupted: true)
            confirmedSamples += samples
        } catch {
            guard active else { return }
            lost = samples
            try? store.declareLost(samples, of: recording)
        }
    }

    private func storeInterrupted(_ outcome: Store.Outcome?) {
        switch outcome {
        case .expired: finish(.expired)
        case .lostKey: finish(.lostKey)
        case .discarded, .pending: finish(.removed)
        case nil:
            keepPending()
            if active { finish(.interrupted(.locked)) }
        }
    }

    private func fail(_ error: Error) {
        switch error {
        case MobileDictationError.expired: finish(.expired)
        case MobileDictationError.busy: interrupt(.busy)
        case MobileDictationError.locked: interrupt(.locked)
        case CocoaError.fileWriteOutOfSpace, POSIXError.ENOSPC: interrupt(.noSpace)
        case let reason as Reason: interrupt(reason)
        default: interrupt(.storage)
        }
    }

    private func finish(_ result: State) {
        deadline?.cancel()
        deadline = nil
        tail?.cancel()
        if let recording {
            source.stop()
            if let previousIdle { screen?.isIdleTimerDisabled = previousIdle }
            store.end(recording)
        }
        pending.removeAll()
        totalSamples = confirmedSamples + lost
        state = result
    }
}
