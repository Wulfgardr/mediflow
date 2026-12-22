import AVFoundation
import Foundation

final class MobileDictationPCM {
    private let converter: AVAudioConverter
    private let format: AVAudioFormat

    init(input: AVAudioFormat) throws {
        guard input.sampleRate > 0, input.channelCount > 0,
              let output = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16_000, channels: 1, interleaved: true),
              let converter = AVAudioConverter(from: input, to: output) else { throw MobileDictationInterruption.audioLost }
        self.converter = converter
        self.format = output
        converter.downmix = true
        converter.primeMethod = .none
    }

    func convert(_ input: AVAudioPCMBuffer, capacity: AVAudioFrameCount? = nil) throws -> Data {
        let frames = ceil(Double(input.frameLength) * format.sampleRate / input.format.sampleRate)
        guard let output = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: capacity ?? (AVAudioFrameCount(frames) + 32)) else {
            throw MobileDictationInterruption.audioLost
        }
        var offset: AVAudioFrameCount = 0
        let result = converter.convert(to: output, error: nil) { requested, status in
            let count = min(requested, input.frameLength - offset)
            guard count > 0, let chunk = AVAudioPCMBuffer(pcmFormat: input.format, frameCapacity: count) else {
                status.pointee = .noDataNow
                return nil
            }
            chunk.frameLength = count
            let stride = Int(input.format.streamDescription.pointee.mBytesPerFrame)
            let buffers = UnsafeMutableAudioBufferListPointer(input.mutableAudioBufferList)
            for (i, buffer) in UnsafeMutableAudioBufferListPointer(chunk.mutableAudioBufferList).enumerated() {
                memcpy(buffer.mData!, buffers[i].mData!.advanced(by: Int(offset) * stride), Int(count) * stride)
            }
            offset += count
            status.pointee = .haveData
            return chunk
        }
        guard offset == input.frameLength, result != .error, output.frameLength > 0, let samples = output.int16ChannelData else {
            throw MobileDictationInterruption.audioLost
        }
        return Data(bytes: samples[0], count: Int(output.frameLength) * 2)
    }
}

final class MobileDictationTap {
    private let convert: MobileDictationPCM
    private let lock = NSLock()
    private var buffer = Data()
    private var failure: MobileDictationInterruption?
    private var nextSample: AVAudioFramePosition?
    private let receive: @MainActor (Result<Data, MobileDictationInterruption>) -> Void

    init(format: AVAudioFormat, receive: @escaping @MainActor (Result<Data, MobileDictationInterruption>) -> Void) throws {
        convert = try MobileDictationPCM(input: format)
        self.receive = receive
    }

    func capture(_ input: AVAudioPCMBuffer, at time: AVAudioTime) {
        let data = try? convert.convert(input)
        lock.lock()
        defer { lock.unlock() }
        guard failure == nil else { return }
        if buffer.isEmpty { DispatchQueue.main.async { [weak self] in self?.deliver() } }
        guard let data, time.isSampleTimeValid, nextSample == nil || nextSample == time.sampleTime else {
            failure = .audioLost
            return
        }
        nextSample = time.sampleTime + Int64(input.frameLength)
        guard buffer.count + data.count <= 64_000 else { failure = .backlog; return }
        buffer.append(data)
    }

    @MainActor func deliver() {
        lock.lock()
        let data = buffer
        buffer = Data()
        let error = failure
        lock.unlock()
        if !data.isEmpty { receive(.success(data)) }
        if let error { receive(.failure(error)) }
    }
}

enum MobileDictationEvents {
    static func lostInput(_ input: [String], current: [String]) -> Bool {
        current.isEmpty || input != current
    }

    static func observe(engine: AVAudioEngine, background: Notification.Name, protection: Notification.Name,
                        receive: @escaping @MainActor (Result<Data, MobileDictationInterruption>) -> Void) -> [NSObjectProtocol] {
        let events: [(Notification.Name, AnyObject?, MobileDictationInterruption)] = [
            (.AVAudioEngineConfigurationChange, engine, .audioLost),
            (background, nil, .locked), (protection, nil, .locked)
        ]
        return events.map { name, object, reason in
            NotificationCenter.default.addObserver(forName: name, object: object, queue: nil) { _ in
                DispatchQueue.main.async { receive(.failure(reason)) }
            }
        }
    }
}

#if os(iOS)
import UIKit

@MainActor
final class MobileDictationMicrophone: MobileDictationSource {
    private let engine = AVAudioEngine()
    private let session = AVAudioSession.sharedInstance()
    private var observers = [NSObjectProtocol]()
    private var tap: MobileDictationTap?
    private var active = false

    func requestPermission() async -> Bool {
        await AVAudioApplication.requestRecordPermission()
    }

    func start(_ receive: @escaping @MainActor (Result<Data, MobileDictationInterruption>) -> Void) throws {
        guard UIApplication.shared.applicationState != .background, UIApplication.shared.isProtectedDataAvailable else {
            throw MobileDictationInterruption.locked
        }
        do {
            try session.setCategory(.record, mode: .measurement)
            try session.setActive(true)
            active = true
            let input = engine.inputNode
            let format = input.outputFormat(forBus: 0)
            let tap = try MobileDictationTap(format: format, receive: receive)
            self.tap = tap
            input.installTap(onBus: 0, bufferSize: 2048, format: format) { buffer, time in
                tap.capture(buffer, at: time)
            }
            let inputs = session.currentRoute.inputs.map(\.uid)
            observers = MobileDictationEvents.observe(engine: engine, background: UIApplication.didEnterBackgroundNotification,
                protection: UIApplication.protectedDataWillBecomeUnavailableNotification, receive: receive)
            let events: [(Notification.Name, MobileDictationInterruption)] = [
                (AVAudioSession.interruptionNotification, .phoneCall),
                (AVAudioSession.mediaServicesWereLostNotification, .audioLost),
                (AVAudioSession.routeChangeNotification, .audioLost)
            ]
            for (name, reason) in events {
                observers.append(NotificationCenter.default.addObserver(forName: name, object: nil, queue: .main) { note in
                    if name == AVAudioSession.interruptionNotification,
                       note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt == AVAudioSession.InterruptionType.ended.rawValue { return }
                    if name == AVAudioSession.routeChangeNotification,
                       !MobileDictationEvents.lostInput(inputs, current: AVAudioSession.sharedInstance().currentRoute.inputs.map(\.uid)) { return }
                    MainActor.assumeIsolated { receive(.failure(reason)) }
                })
            }
            try engine.start()
        } catch {
            stop()
            let code = (error as NSError).code
            if code == AVAudioSession.ErrorCode.insufficientPriority.rawValue ||
               code == AVAudioSession.ErrorCode.cannotInterruptOthers.rawValue { throw MobileDictationInterruption.busy }
            throw MobileDictationInterruption.audioLost
        }
    }

    func deliverPending() { tap?.deliver() }

    func drain() {
        engine.stop()
        deliverPending()
    }

    func stop() {
        observers.forEach(NotificationCenter.default.removeObserver)
        observers.removeAll()
        engine.stop()
        if tap != nil { engine.inputNode.removeTap(onBus: 0); tap = nil }
        if active {
            try? session.setActive(false, options: .notifyOthersOnDeactivation)
            active = false
        }
    }
}
#endif
