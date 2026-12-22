// Codex: created 2026-04-18
// @Codex
import Foundation
import XCTest
@testable import MediFlowAppleShared

final class HomeBaseBonjourDiscoveryTests: XCTestCase {
    func testMakeCandidateParsesBonjourMetadataAndNormalizesHost() {
        let txtRecord = NetService.data(fromTXTRecord: [
            HomeBaseBonjourService.txtKeyDisplay: Data("Studio Demo".utf8),
            HomeBaseBonjourService.txtKeyNode: Data("node-42".utf8),
            HomeBaseBonjourService.txtKeyProtocol: Data("1.11.0".utf8),
            HomeBaseBonjourService.txtKeyMode: Data("network-home-base".utf8),
            HomeBaseBonjourService.txtKeyPin: Data("abc123".utf8),
        ])

        let candidate = HomeBaseBonjourService.makeCandidate(
            serviceName: "MediFlow Smoke",
            hostName: "mediflow-smoke.local.",
            port: 3443,
            txtRecordData: txtRecord
        )

        XCTAssertEqual(
            candidate,
            HomeBaseDiscoveryCandidate(
                serviceName: "MediFlow Smoke",
                displayName: "Studio Demo",
                serverURLString: "https://mediflow-smoke.local:3443",
                tlsPin: "abc123",
                nodeId: "node-42",
                protocolVersion: "1.11.0",
                operatingMode: "network-home-base"
            )
        )
    }

    func testMakeCandidateFallsBackToServiceNameWithoutTxtDisplay() {
        let candidate = HomeBaseBonjourService.makeCandidate(
            serviceName: "MediFlow Home Base",
            hostName: "127.0.0.1",
            port: 3443,
            txtRecordData: nil
        )

        XCTAssertEqual(candidate?.displayName, "MediFlow Home Base")
        XCTAssertEqual(candidate?.serverURLString, "https://127.0.0.1:3443")
        XCTAssertNil(candidate?.tlsPin)
    }

    func testMakeCandidateRejectsMissingHostOrPort() {
        XCTAssertNil(
            HomeBaseBonjourService.makeCandidate(
                serviceName: "MediFlow",
                hostName: nil,
                port: 3443,
                txtRecordData: nil
            )
        )

        XCTAssertNil(
            HomeBaseBonjourService.makeCandidate(
                serviceName: "MediFlow",
                hostName: "localhost",
                port: 0,
                txtRecordData: nil
            )
        )
    }
}

private final class ResolvedFixtureService: NetService {
    private var response = 0
    override var hostName: String? { response == 1 ? "127.0.0.1" : "localhost" }
    override var port: Int { 3443 }
    override func txtRecordData() -> Data? {
        let changed = response > 1
        return NetService.data(fromTXTRecord: [
            "pin": Data((changed && domain == "pin." ? "different" : "synthetic-candidate").utf8),
            "node": Data((changed && domain == "node." ? "different" : "fixture").utf8)
        ])
    }

    override func resolve(withTimeout timeout: TimeInterval) {
        response += 1
        delegate?.netServiceDidResolveAddress?(self)
        if response == 1, ["repeated.", "pin.", "node."].contains(domain) {
            DispatchQueue.main.async { self.resolve(withTimeout: timeout) }
        }
    }
}

private final class SilentFixtureService: NetService {
    override func resolve(withTimeout timeout: TimeInterval) {}
}

private final class ScriptedFixtureService: NetService {
    enum Answer { case resolved, failed }
    private let pin: String?
    private let answers: [Answer]

    init(_ answers: Answer..., pin: String? = "synthetic-candidate") {
        self.pin = pin
        self.answers = answers
        super.init(domain: HomeBaseBonjourService.domain, type: HomeBaseBonjourService.type, name: "Fixture", port: 3443)
    }

    override var hostName: String? { "localhost" }
    override var port: Int { 3443 }
    override func txtRecordData() -> Data? {
        NetService.data(fromTXTRecord: pin.map { ["pin": Data($0.utf8)] } ?? [:])
    }

    override func resolve(withTimeout timeout: TimeInterval) {
        for answer in answers {
            switch answer {
            case .resolved: delegate?.netServiceDidResolveAddress?(self)
            case .failed: delegate?.netService?(self, didNotResolve: [:])
            }
        }
    }
}

@MainActor private var searchScript: ((NetServiceBrowser) -> [NetService])?

private extension NetServiceBrowser {
    @MainActor @objc func resolveFixtureService(_ type: String, inDomain domain: String) {
        if let searchScript {
            for service in searchScript(self) { delegate?.netServiceBrowser?(self, didFind: service, moreComing: false) }
            return
        }
        let first = ResolvedFixtureService(domain: domain, type: type, name: "Fixture")
        delegate?.netServiceBrowser?(self, didFind: first, moreComing: domain == "two.")
        if domain == "interfaces." {
            let same = ResolvedFixtureService(domain: domain, type: type, name: first.name)
            delegate?.netServiceBrowser?(self, didFind: same, moreComing: false)
        }
        if domain == "two." {
            let other = SilentFixtureService(domain: domain, type: type, name: "Secondo")
            delegate?.netServiceBrowser?(self, didFind: other, moreComing: false)
        }
    }
}

@MainActor
extension HomeBaseBonjourDiscoveryTests {
    private func withBrowserFixture(_ test: () async throws -> Void) async throws {
        let search = try XCTUnwrap(class_getInstanceMethod(NetServiceBrowser.self, #selector(NetServiceBrowser.searchForServices(ofType:inDomain:))))
        let fixture = try XCTUnwrap(class_getInstanceMethod(NetServiceBrowser.self, #selector(NetServiceBrowser.resolveFixtureService(_:inDomain:))))
        method_exchangeImplementations(search, fixture)
        defer { method_exchangeImplementations(search, fixture) }
        try await test()
    }

    func testRepeatedResolutionKeepsOneService() async throws {
        try await withBrowserFixture {
            for domain in ["repeated.", "interfaces."] {
                let found = try await HomeBaseBonjourDiscovery(domain: domain).discoverFirst(timeout: 0.5)
                XCTAssertEqual(found.nodeId, "fixture")
                XCTAssertEqual(found.tlsPin, "synthetic-candidate")
            }
        }
    }

    func testConflictingIdentityOrSecondServiceStopsDiscovery() async throws {
        try await withBrowserFixture {
            for domain in ["pin.", "node.", "two."] {
                do {
                    _ = try await HomeBaseBonjourDiscovery(domain: domain).discoverFirst(timeout: 0.5)
                    XCTFail(domain)
                } catch { XCTAssertEqual(error as? HomeBaseDiscoveryError, .browseFailed, domain) }
            }
        }
    }

    func testCancellationStopsDiscoveryBeforeTimeout() async throws {
        try await withBrowserFixture {
            let task = Task { try await HomeBaseBonjourDiscovery().discoverFirst(timeout: 2) }
            try await Task.sleep(for: .milliseconds(50))
            let start = ContinuousClock.now
            task.cancel()
            do {
                _ = try await task.value
                XCTFail("Ricerca annullata")
            } catch { XCTAssertTrue(error is CancellationError) }
            XCTAssertLessThan(start.duration(to: .now), .seconds(1))
        }
    }

    private func withSearches(_ script: @escaping (NetServiceBrowser) -> [NetService], _ test: () async throws -> Void) async throws {
        searchScript = script
        defer { searchScript = nil }
        try await withBrowserFixture(test)
    }

    private func outcome(_ search: Task<HomeBaseDiscoveryCandidate, Error>) async -> HomeBaseDiscoveryError? {
        switch await search.result {
        case .success: return nil
        case .failure(let error):
            XCTAssertNotNil(error as? HomeBaseDiscoveryError, "\(error)")
            return error as? HomeBaseDiscoveryError
        }
    }

    func testResolvedMacSurvivesAnInterfaceThatFailsOrStaysSilent() async throws {
        let cases: [[ScriptedFixtureService]] = [
            [.init(.resolved, .failed)], [.init(.resolved), .init()], [.init(), .init(.resolved)],
            [.init(.resolved), .init(.failed)], [.init(.failed), .init(.resolved)]
        ]
        for services in cases {
            try await withSearches({ _ in services }) {
                let found = try await HomeBaseBonjourDiscovery().discoverFirst(timeout: 0.5)
                XCTAssertEqual(found.serverURLString, "https://localhost:3443")
                XCTAssertEqual(found.tlsPin, "synthetic-candidate")
            }
        }
    }

    func testSearchWithoutAnyResolvedServiceFindsNothing() async throws {
        for services in [[], [ScriptedFixtureService()], [ScriptedFixtureService(.failed)]] {
            try await withSearches({ _ in services }) {
                let error = await self.outcome(Task { try await HomeBaseBonjourDiscovery().discoverFirst(timeout: 0.5) })
                XCTAssertEqual(error, .noServiceFound)
            }
        }
    }

    func testMissingPinConflictsWithAnAnnouncedPinInBothOrders() async throws {
        for pins in [["synthetic-candidate", nil], [nil, "synthetic-candidate"]] {
            try await withSearches({ _ in pins.map { ScriptedFixtureService(.resolved, pin: $0) } }) {
                let error = await self.outcome(Task { try await HomeBaseBonjourDiscovery().discoverFirst(timeout: 0.5) })
                XCTAssertEqual(error, .browseFailed)
            }
        }
    }

    func testLateNotificationsFromThePreviousSearchDoNotReachTheNextOne() async throws {
        let known = ScriptedFixtureService(.resolved)
        var browsers: [NetServiceBrowser] = []
        try await withSearches({ browsers.append($0); return browsers.count == 1 ? [known] : [] }) {
            let discovery = HomeBaseBonjourDiscovery()
            let found = try await discovery.discoverFirst(timeout: 0.5)
            XCTAssertEqual(found.tlsPin, "synthetic-candidate")
            let next = Task { try await discovery.discoverFirst(timeout: 0.5) }
            while browsers.count < 2 { await Task.yield() }
            discovery.netServiceDidResolveAddress(known)
            discovery.netServiceBrowser(browsers[0], didFind: ScriptedFixtureService(.resolved), moreComing: false)
            discovery.netServiceBrowser(browsers[0], didNotSearch: [:])
            let error = await self.outcome(next)
            XCTAssertEqual(error, .noServiceFound)
        }
    }

    func testLateCancellationStopsOnlyItsOwnSearch() async throws {
        var started = 0
        try await withSearches({ _ in started += 1; return [] }) {
            for round in 0..<20 {
                let discovery = HomeBaseBonjourDiscovery()
                var thirdEnded = false
                let first = Task { try await discovery.discoverFirst(timeout: 5) }
                while started == round * 3 { await Task.yield() }
                let second = Task { try await discovery.discoverFirst(timeout: 5) }
                let third = Task {
                    defer { thirdEnded = true }
                    return try await discovery.discoverFirst(timeout: 5)
                }
                first.cancel()
                let closed = self.expectation(description: "Ricerche precedenti chiuse")
                Task {
                    let interrupted = [await self.outcome(first), await self.outcome(second)]
                    XCTAssertEqual(interrupted, [.browseFailed, .browseFailed])
                    closed.fulfill()
                }
                await self.fulfillment(of: [closed], timeout: 2)
                for _ in 0..<5 { await Task.yield() }
                XCTAssertFalse(thirdEnded)
                third.cancel()
                _ = await third.result
            }
        }
    }

    func testSearchCancelledBeforeStartingNeverBrowses() async throws {
        var started = 0
        try await withSearches({ _ in started += 1; return [ScriptedFixtureService(.resolved)] }) {
            let search = Task { try await HomeBaseBonjourDiscovery().discoverFirst(timeout: 0.5) }
            search.cancel()
            let result = await search.result
            XCTAssertThrowsError(try result.get()) { XCTAssertTrue($0 is CancellationError) }
            XCTAssertEqual(started, 0)
        }
    }

    func testDiscoveryProposesTheNewBaseAndKeepsItsPinPendingReview() async throws {
        let model = try LockReadHarness(test: self).model
        model.pairedClientId = ""
        model.pairedClientToken = ""
        model.tlsPin = "previously-confirmed"
        try await withBrowserFixture { await model.discoverHomeBase() }
        XCTAssertEqual(model.serverURL, "https://127.0.0.1:3443")
        XCTAssertEqual(model.tlsPin, "")
        XCTAssertTrue(model.discoveryMessage?.contains("synthetic-candidate") == true)
    }
}
