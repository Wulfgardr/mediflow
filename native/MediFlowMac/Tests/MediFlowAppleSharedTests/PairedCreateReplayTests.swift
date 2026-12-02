import XCTest
@testable import MediFlowCore
@testable import MediFlowAppleShared

@MainActor final class PairedCreateReplayTests: XCTestCase {
    struct Parent: Decodable { let id: String }
    struct Item: Decodable { let prescriptionId: String; let ordinal: Int; let serviceName: String }

    func testOnePrescriptionSurvivesInterruptAndRetry() async throws {
        func names(_ items: [Item]) -> [String] {
            items.sorted { $0.ordinal < $1.ordinal }
                .map { PatientFieldCrypto.decryptStringField($0.serviceName, masterKey: OfflineCacheFixture.key) ?? "" }
        }
        try XCTSkipUnless(ProcessInfo.processInfo.environment["MF_BRIDGE_PORT"] != nil, "Run the paired replay integration harness")
        let h = try LockReadHarness(test: self)
        let parentPath = "/api/v1/network/service-prescriptions"
        let itemPath = "/api/v1/network/service-prescription-items"
        let completePath = parentPath + "/complete"
        let bridge = try FaultBridge(h, test: self, paths: [parentPath, itemPath, completePath],
                                     dropBefore: (3, itemPath), dropAfter: 2, dropAfterPath: completePath)
        h.model.newServiceName = "Prescrizione sintetica"
        h.model.newServiceItemsText = "PrestazioneA\nPrestazioneB"
        XCTAssertTrue(h.model.canCreateServicePrescription)

        await h.model.createServicePrescriptionForSelectedPatient()
        XCTAssertNotNil(h.model.errorMessage)
        XCTAssertEqual(h.model.newServiceItemsText, "PrestazioneA\nPrestazioneB")
        let first = try await bridge.read(parentPath + "?patientId=p1", as: [Parent].self)
        let partial = try await bridge.read(itemPath + "?patientId=p1", as: [Item].self)
        XCTAssertTrue(first.isEmpty)
        XCTAssertTrue(partial.isEmpty)
        let rollbackAudit = try await bridge.read("/_synthetic/audit", as: [String: Int].self)
        XCTAssertNil(rollbackAudit["service.prescription.created"])
        XCTAssertNil(rollbackAudit["service.prescription_item.created"])

        await h.model.createServicePrescriptionForSelectedPatient()
        await h.model.createServicePrescriptionForSelectedPatient()
        XCTAssertEqual(bridge.webPosts, [500, 201, 200])
        let final = try await bridge.read(parentPath + "?patientId=p1", as: [Parent].self)
        let items = try await bridge.read(itemPath + "?patientId=p1", as: [Item].self)
        let groups = Dictionary(grouping: items, by: \.prescriptionId).values.map { $0.map(\.ordinal).sorted() }.sorted { $0.count < $1.count }
        XCTAssertNil(h.model.errorMessage)
        XCTAssertEqual(h.model.newServiceItemsText, "")
        XCTAssertEqual(final.count, 1, "The same draft may result in only one prescription")
        XCTAssertEqual(groups, [[1, 2]], "The prescription must contain both items once")
        XCTAssertEqual(names(items), ["PrestazioneA", "PrestazioneB"])
        let audit = try await bridge.read("/_synthetic/audit", as: [String: Int].self)
        XCTAssertEqual(audit["service.prescription.created"], 1)
        XCTAssertEqual(audit["service.prescription_item.created"], 2)
    }

    struct Therapy: Decodable { let id: String; let drugName: String; let dosage: String; let status: String }

    func testRetryAfterLost201KeepsOneActiveTherapyAndOneAuditEvent() async throws {
        try XCTSkipUnless(ProcessInfo.processInfo.environment["MF_BRIDGE_PORT"] != nil, "Run the paired replay integration harness")
        let h = try LockReadHarness(test: self)
        let path = "/api/v1/network/patients/p1/therapies"
        let bridge = try FaultBridge(h, test: self, paths: [path], dropAfter: 1)
        h.model.newTherapyDrugName = "Farmaco di prova"
        h.model.newTherapyDosage = "Una dose sintetica"
        h.model.newTherapyMotivation = "Motivo sintetico"
        XCTAssertTrue(h.model.canCreateTherapy)

        await h.model.createTherapyForSelectedPatient()
        XCTAssertEqual(bridge.webPosts, [201])
        let first = try await bridge.read(path, as: [Therapy].self)
        let audit1 = try await bridge.read("/_synthetic/audit", as: [String: Int].self)
        XCTAssertEqual(first.count, 1)
        XCTAssertEqual(audit1["therapy.created"], 1)
        XCTAssertNotNil(h.model.errorMessage)
        XCTAssertEqual(h.model.newTherapyDrugName, "Farmaco di prova")
        XCTAssertEqual(h.model.newTherapyDosage, "Una dose sintetica")
        XCTAssertTrue(h.model.canCreateTherapy)

        await h.model.createTherapyForSelectedPatient()
        let final = try await bridge.read(path, as: [Therapy].self)
        let audit2 = try await bridge.read("/_synthetic/audit", as: [String: Int].self)
        XCTAssertNil(h.model.errorMessage)
        XCTAssertTrue(final.allSatisfy { $0.drugName == first.first?.drugName && $0.dosage == first.first?.dosage && $0.status == "active" })
        XCTAssertEqual(bridge.webPosts, [201, 200])
        XCTAssertEqual(final.count, 1)
        XCTAssertEqual(audit2["therapy.created"], 1)
    }

    struct Entry: Decodable { let id: String }

    func testDiaryRetryReconcilesACommittedEntryAfterThe201WasLost() async throws {
        try XCTSkipUnless(ProcessInfo.processInfo.environment["MF_BRIDGE_PORT"] != nil, "Run the paired replay integration harness")
        let h = try LockReadHarness(test: self)
        let path = "/api/v1/network/patients/p1/entries"
        let bridge = try FaultBridge(h, test: self, paths: [path], dropAfter: 1)
        let existingIDs = Set(try await bridge.read(path, as: [Entry].self).map(\.id))
        let initialAudit = try await bridge.read("/_synthetic/audit", as: [String: Int].self)
        h.model.newEntryTitle = "Nota sintetica"
        h.model.newEntryEditorDocument = .load(html: "<p>Una nota sintetica</p>")
        let draft = h.model.newEntryEditorDocument
        XCTAssertTrue(h.model.canCreateEntry)

        await h.model.createEntryForSelectedPatient()
        let first = try await bridge.read(path, as: [Entry].self)
        XCTAssertEqual(Set(first.map(\.id)).subtracting(existingIDs).count, 1)
        XCTAssertEqual(bridge.webPosts, [201])
        XCTAssertNotNil(h.model.errorMessage)
        XCTAssertEqual(h.model.newEntryEditorDocument, draft)

        await h.model.createEntryForSelectedPatient()
        await h.model.createEntryForSelectedPatient()
        let final = try await bridge.read(path, as: [Entry].self)
        let audit = try await bridge.read("/_synthetic/audit", as: [String: Int].self)
        let before = first.map(\.id)
        XCTAssertEqual(final.map(\.id), before)
        XCTAssertEqual(audit["entry.created"], initialAudit["entry.created", default: 0] + 1)
        XCTAssertTrue(h.model.newEntryEditorDocument.blocks.isEmpty, "A retry must confirm the committed entry and close the unchanged draft")
        XCTAssertEqual(bridge.webPosts, [201, 200])
        XCTAssertNil(h.model.pendingConflict)
    }

    func testReturningToUnacknowledgedDiaryVersionConfirmsTheSavedEntry() async throws {
        try XCTSkipUnless(ProcessInfo.processInfo.environment["MF_BRIDGE_PORT"] != nil, "Run the paired replay integration harness")
        let h = try LockReadHarness(test: self)
        let path = "/api/v1/network/patients/p1/entries"
        let bridge = try FaultBridge(h, test: self, paths: [path], dropBefore: (1, path), dropAfter: 2)
        let initialIDs = Set(try await bridge.read(path, as: [Entry].self).map(\.id))
        let initialAudit = try await bridge.read("/_synthetic/audit", as: [String: Int].self)
        for title in ["Prima", "Salvata", "Diversa", "Salvata"] {
            h.model.newEntryTitle = title
            h.model.newEntryEditorDocument = .load(html: "<p>Una nota sintetica</p>")
            await h.model.createEntryForSelectedPatient()
        }
        let finalIDs = Set(try await bridge.read(path, as: [Entry].self).map(\.id))
        let finalAudit = try await bridge.read("/_synthetic/audit", as: [String: Int].self)
        XCTAssertEqual(bridge.webPosts, [201, 409, 200])
        XCTAssertTrue(h.model.newEntryEditorDocument.blocks.isEmpty)
        XCTAssertTrue(initialIDs.isSubset(of: finalIDs))
        XCTAssertEqual(finalIDs.count, initialIDs.count + 1)
        XCTAssertEqual(finalAudit["entry.created"], initialAudit["entry.created", default: 0] + 1)
    }
}
