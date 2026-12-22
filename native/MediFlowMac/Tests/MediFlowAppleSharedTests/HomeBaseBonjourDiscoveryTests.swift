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
    override var hostName: String? { "127.0.0.1" }
    override var port: Int { 3443 }
    override func txtRecordData() -> Data? {
        NetService.data(fromTXTRecord: [HomeBaseBonjourService.txtKeyPin: Data("synthetic-candidate".utf8)])
    }
}

private extension NetServiceBrowser {
    @objc func resolveTwoServices(_ type: String, inDomain domain: String) {
        for name in ["Primo", "Secondo"] {
            let service = ResolvedFixtureService(domain: domain, type: type, name: name)
            (delegate as? HomeBaseBonjourDiscovery)?.netServiceDidResolveAddress(service)
        }
    }

    @objc func resolveFixtureService(_ type: String, inDomain domain: String) {
        let service = ResolvedFixtureService(domain: domain, type: type, name: "Fixture")
        (delegate as? HomeBaseBonjourDiscovery)?.netServiceDidResolveAddress(service)
    }
}

extension HomeBaseBonjourDiscoveryTests {
    @MainActor func testConcurrentBonjourAnswersAreNotAChoice() async throws {
        let search = try XCTUnwrap(class_getInstanceMethod(NetServiceBrowser.self, #selector(NetServiceBrowser.searchForServices(ofType:inDomain:))))
        let fixture = try XCTUnwrap(class_getInstanceMethod(NetServiceBrowser.self, #selector(NetServiceBrowser.resolveTwoServices(_:inDomain:))))
        method_exchangeImplementations(search, fixture)
        defer { method_exchangeImplementations(search, fixture) }
        do {
            _ = try await HomeBaseBonjourDiscovery().discoverFirst(timeout: 0.5)
            XCTFail("Due risposte non identificano un solo Mac")
        } catch { XCTAssertTrue(error is HomeBaseDiscoveryError) }
    }

    @MainActor func testDiscoveryProposesTheNewBaseAndKeepsItsPinPendingReview() async throws {
        let model = try LockReadHarness(test: self).model
        model.pairedClientId = ""
        model.pairedClientToken = ""
        model.tlsPin = "previously-confirmed"
        let search = try XCTUnwrap(class_getInstanceMethod(NetServiceBrowser.self, #selector(NetServiceBrowser.searchForServices(ofType:inDomain:))))
        let fixture = try XCTUnwrap(class_getInstanceMethod(NetServiceBrowser.self, #selector(NetServiceBrowser.resolveFixtureService(_:inDomain:))))
        method_exchangeImplementations(search, fixture)
        defer { method_exchangeImplementations(search, fixture) }
        await model.discoverHomeBase()
        XCTAssertEqual(model.serverURL, "https://127.0.0.1:3443")
        XCTAssertEqual(model.tlsPin, "")
        XCTAssertTrue(model.discoveryMessage?.contains("synthetic-candidate") == true)
    }
}
