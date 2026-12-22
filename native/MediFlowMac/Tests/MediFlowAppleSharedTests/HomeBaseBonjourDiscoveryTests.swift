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

private extension NetServiceBrowser {
    @objc func resolveFixtureService(_ type: String, inDomain domain: String) {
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
