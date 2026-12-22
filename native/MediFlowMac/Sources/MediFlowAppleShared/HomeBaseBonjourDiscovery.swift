// Codex: created 2026-04-18
// @Codex
import Foundation

public struct HomeBaseDiscoveryCandidate: Equatable, Sendable {
    public let serviceName: String
    public let displayName: String
    public let serverURLString: String
    public let tlsPin: String?
    public let nodeId: String?
    public let protocolVersion: String?
    public let operatingMode: String?

    public init(
        serviceName: String,
        displayName: String,
        serverURLString: String,
        tlsPin: String?,
        nodeId: String?,
        protocolVersion: String?,
        operatingMode: String?
    ) {
        self.serviceName = serviceName
        self.displayName = displayName
        self.serverURLString = serverURLString
        self.tlsPin = tlsPin
        self.nodeId = nodeId
        self.protocolVersion = protocolVersion
        self.operatingMode = operatingMode
    }

    public var reviewLine: String {
        var parts = [displayName]
        if let operatingMode, !operatingMode.isEmpty {
            parts.append(operatingMode)
        }
        if let protocolVersion, !protocolVersion.isEmpty {
            parts.append("protocollo \(protocolVersion)")
        }
        return parts.joined(separator: " · ")
    }
}

public enum HomeBaseBonjourService {
    public static let type = "_mediflow-homebase._tcp"
    public static let domain = "local."
    public static let localNetworkUsageDescription = "MediFlow cerca il Mac sulla rete locale per aprire la cartella e registrare gli appunti della visita."

    static let txtKeyDisplay = "display"
    static let txtKeyNode = "node"
    static let txtKeyProtocol = "proto"
    static let txtKeyMode = "mode"
    static let txtKeyPin = "pin"

    public static func makeCandidate(
        serviceName: String,
        hostName: String?,
        port: Int,
        txtRecordData: Data?
    ) -> HomeBaseDiscoveryCandidate? {
        guard
            let hostName = normalized(hostName),
            port > 0
        else {
            return nil
        }

        let txt = txtRecordValues(from: txtRecordData)
        let displayName = normalized(txt[txtKeyDisplay]) ?? serviceName
        return HomeBaseDiscoveryCandidate(
            serviceName: serviceName,
            displayName: displayName,
            serverURLString: "https://\(hostName):\(port)",
            tlsPin: normalized(txt[txtKeyPin]),
            nodeId: normalized(txt[txtKeyNode]),
            protocolVersion: normalized(txt[txtKeyProtocol]),
            operatingMode: normalized(txt[txtKeyMode])
        )
    }

    static func txtRecordValues(from data: Data?) -> [String: String] {
        guard let data else { return [:] }
        return NetService
            .dictionary(fromTXTRecord: data)
            .reduce(into: [:]) { result, item in
                guard let value = String(data: item.value, encoding: .utf8) else { return }
                result[item.key] = value
            }
    }

    private static func normalized(_ value: String?) -> String? {
        let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let withoutTrailingDot = trimmed.hasSuffix(".") ? String(trimmed.dropLast()) : trimmed
        return withoutTrailingDot.isEmpty ? nil : withoutTrailingDot
    }
}

public enum HomeBaseDiscoveryError: LocalizedError, Equatable {
    case noServiceFound
    case browseFailed

    public var errorDescription: String? {
        switch self {
        case .noServiceFound:
            return "Nessun home-base trovato sulla rete locale."
        case .browseFailed:
            return "La ricerca Bonjour dell'home-base non e riuscita."
        }
    }
}

@MainActor
public final class HomeBaseBonjourDiscovery: NSObject {
    private let serviceType: String
    private let domain: String
    private var browser = NetServiceBrowser()

    private var continuation: CheckedContinuation<HomeBaseDiscoveryCandidate, Error>?
    private var timeoutTask: Task<Void, Never>?
    private var services: [NetService] = []
    private var pending = Set<ObjectIdentifier>()
    private var resolved: HomeBaseDiscoveryCandidate?

    public init(
        serviceType: String = HomeBaseBonjourService.type,
        domain: String = HomeBaseBonjourService.domain
    ) {
        self.serviceType = serviceType
        self.domain = domain
        super.init()
    }

    public func discoverFirst(timeout: TimeInterval = 4) async throws -> HomeBaseDiscoveryCandidate {
        try Task.checkCancellation()
        finishIfNeeded(.failure(HomeBaseDiscoveryError.browseFailed))
        browser = NetServiceBrowser()
        let search = ObjectIdentifier(browser)
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                self.continuation = continuation
                browser.delegate = self
                browser.searchForServices(ofType: serviceType, inDomain: domain)
                timeoutTask = Task {
                    do { try await Task.sleep(for: .seconds(max(timeout, 0.5))) } catch { return }
                    if let resolved, pending.isEmpty { finishIfNeeded(.success(resolved)) }
                    else { finishIfNeeded(.failure(HomeBaseDiscoveryError.noServiceFound)) }
                }
            }
        } onCancel: {
            Task { @MainActor in
                guard ObjectIdentifier(self.browser) == search else { return }
                self.finishIfNeeded(.failure(CancellationError()))
            }
        }
    }

    private func finishIfNeeded(_ result: Result<HomeBaseDiscoveryCandidate, Error>) {
        guard let continuation else { return }
        self.continuation = nil
        timeoutTask?.cancel()
        timeoutTask = nil
        browser.delegate = nil
        browser.stop()
        for service in services {
            service.delegate = nil
            service.stop()
        }
        services.removeAll()
        pending.removeAll()
        resolved = nil
        continuation.resume(with: result)
    }
}

extension HomeBaseBonjourDiscovery: NetServiceBrowserDelegate, NetServiceDelegate {
    nonisolated public func netServiceBrowser(_ browser: NetServiceBrowser, didFind service: NetService, moreComing: Bool) {
        Task { @MainActor in
            guard browser === self.browser, continuation != nil, !services.contains(where: { $0 === service }) else { return }
            if let first = services.first, first.name != service.name {
                finishIfNeeded(.failure(HomeBaseDiscoveryError.browseFailed))
                return
            }
            services.append(service)
            pending.insert(ObjectIdentifier(service))
            service.delegate = self
            service.resolve(withTimeout: 3)
        }
    }

    nonisolated public func netServiceBrowser(_ browser: NetServiceBrowser, didNotSearch errorDict: [String : NSNumber]) {
        Task { @MainActor in
            guard browser === self.browser else { return }
            finishIfNeeded(.failure(HomeBaseDiscoveryError.browseFailed))
        }
    }

    nonisolated public func netServiceDidResolveAddress(_ sender: NetService) {
        let candidate = HomeBaseBonjourService.makeCandidate(serviceName: sender.name, hostName: sender.hostName,
            port: sender.port, txtRecordData: sender.txtRecordData())
        Task { @MainActor in
            guard services.contains(where: { $0 === sender }), let candidate else { return }
            if let resolved, resolved.nodeId != candidate.nodeId || resolved.tlsPin != candidate.tlsPin {
                finishIfNeeded(.failure(HomeBaseDiscoveryError.browseFailed))
                return
            }
            pending.remove(ObjectIdentifier(sender))
            resolved = candidate
        }
    }

    nonisolated public func netService(_ sender: NetService, didNotResolve errorDict: [String : NSNumber]) {
        Task { @MainActor in
            guard services.contains(where: { $0 === sender }) else { return }
            finishIfNeeded(.failure(HomeBaseDiscoveryError.noServiceFound))
        }
    }
}
