#if os(macOS)
import CryptoKit
import XCTest
@testable import MediFlowAppleShared

@MainActor
final class MediFlowQAStorageTests: XCTestCase {
    private let namespaceA = "0123456789abcdef0123456789abcdef"
    private let namespaceB = "fedcba9876543210fedcba9876543210"
    private var temporaryDirectory: URL!

    override func setUpWithError() throws {
        temporaryDirectory = FileManager.default.temporaryDirectory.appendingPathComponent("MediFlowQAStorageTests-\(UUID())")
        try FileManager.default.createDirectory(at: temporaryDirectory, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        try FileManager.default.removeItem(at: temporaryDirectory)
    }

    func testQAPairingOperationsNeverRouteToOrdinaryIdentity() throws {
        var seen: [(String, String)] = []
        let store = HomeBasePairedStore(
            userDefaults: UserDefaults(suiteName: "MediFlowQAStorageTests.\(UUID())")!,
            service: "com.mediflow.home-base-paired.qa.\(namespaceA)",
            keychainReader: { service, account in seen.append((service, account)); return .success(nil) },
            keychainWriter: { service, account, _ in seen.append((service, account)); return .success(()) },
            keychainDeleter: { service, account in seen.append((service, account)); return .success(()) }
        )
        _ = try store.loadSnapshot()
        try store.save(settings: HomeBasePairedSettings(), pairedClientToken: "token")
        try store.save(settings: HomeBasePairedSettings(), pairedClientToken: "")
        try store.clear()
        XCTAssertEqual(Set(seen.map(\.0)), ["com.mediflow.home-base-paired.qa.\(namespaceA)"])
        XCTAssertEqual(Set(seen.map(\.1)), ["paired-client-token"])
    }

    func testQAIdentityRoutesCacheKeysAndKeepsNamespacesSeparate() throws {
        let first = temporaryDirectory.appendingPathComponent(namespaceA)
        let second = temporaryDirectory.appendingPathComponent(namespaceB)
        var identities: [(String, String)] = []
        let key = SymmetricKey(data: Data(repeating: 7, count: 32))
        let firstStore = HomeBasePatientCacheStore(cacheDirectory: first, identityCacheLoader: { service, account in
            identities.append((service, account)); return key
        }, cacheService: "com.mediflow.home-base-patient-cache.qa.\(namespaceA)", cacheAccount: "cache-key-v1")
        let secondStore = HomeBasePatientCacheStore(cacheDirectory: second, identityCacheLoader: { service, account in
            identities.append((service, account)); return key
        }, cacheService: "com.mediflow.home-base-patient-cache.qa.\(namespaceB)", cacheAccount: "cache-key-v1")
        let context = OfflineCacheFixture.context()
        try firstStore.savePatientList([OfflineCacheFixture.summary()], context: context)
        try secondStore.savePatientList([OfflineCacheFixture.summary(id: "p2")], context: context)
        XCTAssertNotNil(try firstStore.loadPatientList(context: context))
        XCTAssertEqual(try secondStore.loadPatientList(context: context)?.patients, [OfflineCacheFixture.summary(id: "p2")])
        XCTAssertEqual(Set(identities.map(\.0)), [
            "com.mediflow.home-base-patient-cache.qa.\(namespaceA)",
            "com.mediflow.home-base-patient-cache.qa.\(namespaceB)",
        ])
        XCTAssertEqual(Set(identities.map(\.1)), ["cache-key-v1"])
    }
}
#endif
