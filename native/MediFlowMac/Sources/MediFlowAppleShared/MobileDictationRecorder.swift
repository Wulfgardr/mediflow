import Foundation

enum MobileDictationInterruption: Error, Equatable {
    case permissionDenied, phoneCall, locked, noSpace, storage, audioLost, backlog, incomplete
}

@MainActor
protocol MobileDictationSource: AnyObject {
    func requestPermission() async -> Bool
    func start(_ receive: @escaping @MainActor (Result<Data, MobileDictationInterruption>) -> Void) throws
    func drain()
    func stop()
}

@MainActor
final class MobileDictationRecorder {
    typealias Store = MobileDictationStore
    typealias Reason = MobileDictationInterruption

    enum State: Equatable {
        case ready, requestingPermission, recording, interrupted(Reason), saved, expired
    }

    private let source: any MobileDictationSource
    private let store: Store
    private var pending = Data()
    private var deadline: Task<Void, Never>?
    private var phase = State.ready
    private(set) var recording: MobileDictation?
    private(set) var confirmedSamples = 0
    var confirmedSeconds: Int { confirmedSamples / Store.samplesPerSecond }
    var state: State {
        if let recording, store.hasExpired(recording) { return .expired }
        return phase
    }

    init(store: Store, source: any MobileDictationSource) {
        self.store = store
        self.source = source
    }

    deinit {
        deadline?.cancel()
        if phase == .recording, let recording {
            Task { @MainActor [source, store] in
                source.stop()
                store.end(recording)
            }
        }
    }

    func recover(_ recording: MobileDictation) throws {
        guard phase == .ready else { throw MobileDictationError.locked }
        do {
            let index = try store.inspect(recording)
            var intact = true
            var contiguous = 0
            for number in 0..<((index.samples + Store.blockSamples - 1) / Store.blockSamples) {
                let block = try store.block(number, of: recording)
                guard block.pcm != nil else { intact = false; break }
                contiguous = block.samples.upperBound
            }
            confirmedSamples = contiguous
            self.recording = recording
            phase = intact && index.finished ? .saved : .interrupted(.incomplete)
        } catch MobileDictationError.expired { phase = .expired }
    }

    func start(stop: UUID) async {
        guard phase == .ready else { return }
        phase = .requestingPermission
        let ticket = store.generation
        let permitted = await source.requestPermission()
        guard phase == .requestingPermission else { return }
        guard permitted else { phase = .interrupted(.permissionDenied); return }
        guard ticket == store.generation, !Task.isCancelled else { phase = .interrupted(.locked); return }
        do {
            recording = try store.begin(stop: stop) { [weak self] in self?.interrupt(.locked) }
            phase = .recording
            deadline = Task { [weak self] in
                do { try await Task.sleep(for: .seconds(120)) } catch { return }
                self?.stop()
            }
            try source.start { [weak self] event in
                guard let self, self.phase == .recording else { return }
                switch event {
                case .success(let data): self.consume(data)
                case .failure(let reason): self.interrupt(reason)
                }
            }
        } catch { fail(error) }
    }

    private func consume(_ pcm: Data) {
        guard let recording, !pcm.isEmpty, pcm.count.isMultiple(of: 2) else { interrupt(.audioLost); return }
        let capacity = 2 * (Store.limit - confirmedSamples) - pending.count
        pending.append(pcm.prefix(capacity))
        do {
            while pending.count >= Store.blockSamples * 2 {
                try store.append(pending.prefix(Store.blockSamples * 2), to: recording, final: false)
                confirmedSamples += Store.blockSamples
                pending.removeFirst(Store.blockSamples * 2)
                if confirmedSamples == Store.limit { finish(.saved); return }
            }
        } catch { fail(error) }
    }

    func stop() {
        guard phase == .recording, let recording else { return }
        source.drain()
        guard phase == .recording else { return }
        guard confirmedSamples > 0 || !pending.isEmpty else { interrupt(.audioLost); return }
        do {
            try store.append(pending, to: recording, final: true)
            confirmedSamples += pending.count / 2
            finish(.saved)
        } catch { fail(error) }
    }

    func interrupt(_ reason: Reason) {
        guard phase == .recording || phase == .requestingPermission else { return }
        finish(.interrupted(reason))
        if reason == .locked { store.lock() }
    }

    private func fail(_ error: Error) {
        switch error {
        case MobileDictationError.expired: finish(.expired)
        case MobileDictationError.locked, MobileDictationError.clockRollback: interrupt(.locked)
        case CocoaError.fileWriteOutOfSpace, POSIXError.ENOSPC: interrupt(.noSpace)
        case let reason as Reason: interrupt(reason)
        default: interrupt(.storage)
        }
    }

    private func finish(_ state: State) {
        phase = state
        deadline?.cancel()
        if let recording { store.end(recording) }
        pending.removeAll()
        source.stop()
    }
}
