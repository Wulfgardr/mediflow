import CryptoKit
import XCTest
@testable import MediFlowAppleShared

@MainActor
final class MobileOfflineSnapshotSyncCoordinatorTests: XCTestCase {
    private let origin = Date(timeIntervalSince1970: 1_800_000_000)
    private var time: Date!
    private var directory: URL!
    private var defaults: UserDefaults!
    private var suite: String!
    private var device: SnapshotTestDevice!
    private var host: SnapshotTestHost!
    private var model: MobileOfflineSnapshotSyncCoordinator!
    private var context: MobileSnapshotContext { host.context }

    override func setUp() async throws {
        time = origin
        directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        suite = "snapshot-test-" + UUID().uuidString
        defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        device = SnapshotTestDevice()
        host = SnapshotTestHost(time: origin)
        model = coordinator()
    }

    override func tearDown() async throws {
        model.lock()
        defaults.removePersistentDomain(forName: suite)
        if FileManager.default.fileExists(atPath: directory.path) { try FileManager.default.removeItem(at: directory) }
    }

    private func coordinator() -> MobileOfflineSnapshotSyncCoordinator {
        .init(directory: directory, unlocker: device, preferences: .init(defaults: defaults), now: { [unowned self] in self.time })
    }

    private func activate() async throws { try await model.setEnabled(true, context: context, gateway: host) }
    private func sync() async throws { try await model.syncWhenOnline(context: context, gateway: host) }
    private func queue(_ change: MobileOfflineChange = .newDiaryNote(text: "Bozza sintetica"), id: String = "p0") async throws {
        try await model.queueOfflineDraft(patientID: id, change: change, context: context)
    }
    private func vault() async throws -> MobileOfflineVaultState {
        let opened = try await model.store.readForReconciliation(context: context)
        return try XCTUnwrap(opened?.state)
    }
    private func fails(_ expected: MobileOfflineSyncError, _ action: () async throws -> Void,
                       file: StaticString = #filePath, line: UInt = #line) async {
        do { try await action(); XCTFail("Operazione accettata", file: file, line: line) }
        catch { XCTAssertEqual(error as? MobileOfflineSyncError, expected, file: file, line: line) }
    }

    func testDefaultOptOutAndDeniedUnlockReadNoNetworkAndCreateNoFile() async throws {
        try await sync()
        try await model.syncOnReconnect(context: context, gateway: host)
        XCTAssertEqual(model.syncState, .disabled)
        XCTAssertFalse(model.preferences.values(for: context).isEnabled)
        XCTAssertEqual(model.preferences.values(for: context).retentionWindow, .days3)
        XCTAssertEqual(device.requests, [])
        device.denied = true
        await fails(.locked) { try await self.activate() }
        XCTAssertFalse(model.isEnabled)
        XCTAssertFalse(model.preferences.values(for: context).isEnabled)
        XCTAssertEqual(host.reads, 0)
        XCTAssertFalse(FileManager.default.fileExists(atPath: directory.path))
    }

    func testOnlyChangedDetailIsFetchedEvenWhenClinicalVersionsAreIndependent() async throws {
        host.providesClinicalStamps = false
        try await activate()
        XCTAssertEqual(host.details, ["p0", "p1", "p2", "p3", "p4"])
        XCTAssertTrue(host.clinicalReads.isEmpty)
        host.details = []
        host.patients["p3"]!.recentNotes[0].version += 1
        host.patients["p3"]!.recentNotes[0].text = "Nuova versione sintetica"
        time = origin.addingTimeInterval(90)
        try await sync()
        XCTAssertEqual(host.details, ["p3"])
        XCTAssertEqual(host.clinicalReads, ["p0", "p1", "p2", "p3", "p4"])
        XCTAssertEqual(model.syncState, .syncedQuietly(summary: "1 scheda aggiornata."))
        XCTAssertEqual(model.cachedPatients[3].recentNotes.first?.text, "Nuova versione sintetica")
        XCTAssertEqual(model.snapshotMetadata?.lastVerifiedAt, time)
        XCTAssertEqual(model.preferences.values(for: context).lastSyncedAt, time)
    }

    func testFullIndexFastForwardsArchivedAddedAndRemovedPatients() async throws {
        try await activate()
        host.details = []
        host.patients["p2"]!.isArchived = true
        host.patients["p2"]!.version += 1
        host.patients.removeValue(forKey: "p0")
        host.patients["p5"] = host.patient("p5")
        try await sync()
        XCTAssertEqual(host.details, ["p2", "p5"])
        XCTAssertEqual(model.syncState, .syncedQuietly(summary: "1 nuovo paziente, 1 scheda archiviata, 1 scheda rimossa."))
        XCTAssertEqual(model.cachedPatients.map(\.id), ["p1", "p2", "p3", "p4", "p5"])
    }

    func testRestartOfflineRetainsEncryptedDraftAndHonestAgingExpiryAndRollback() async throws {
        try await activate()
        try await queue()
        let bytes = try Data(contentsOf: model.store.fileURL)
        XCTAssertNil(bytes.range(of: Data("Bozza sintetica".utf8)))
        XCTAssertNil(bytes.range(of: Data("Paziente sintetico".utf8)))
        model.lock()
        model = coordinator()
        try model.restore(context: context)
        host.readError = .offline
        time = origin.addingTimeInterval(86_400)
        try await model.unlock(context: context, gateway: host)
        guard case .offlineBrowsing(let meta) = model.syncState else { return XCTFail("Copia offline attesa") }
        XCTAssertEqual(meta.lastVerifiedAt, origin)
        XCTAssertEqual(meta.expiresAt, origin.addingTimeInterval(3 * 86_400))
        XCTAssertEqual(meta.freshness, .aging)
        XCTAssertEqual(model.cachedPatients.count, 5)
        XCTAssertEqual(model.pendingOutboxCount, 1)
        time = meta.expiresAt
        try await sync()
        XCTAssertEqual(model.snapshotMetadata?.freshness, .expired)
        XCTAssertTrue(model.cachedPatients.isEmpty)
        await fails(.expired) { try await self.queue() }
        time = origin.addingTimeInterval(120)
        try await sync()
        XCTAssertEqual(model.snapshotMetadata?.freshness, .clockMovedBackwards)
        XCTAssertTrue(model.cachedPatients.isEmpty)
        XCTAssertEqual(model.pendingOutboxCount, 1)
        let retained = try await vault()
        XCTAssertEqual(retained.outbox[0].change, .newDiaryNote(text: "Bozza sintetica"))
    }

    func testFastForwardPreservesDraftBaseUntilExplicitVersionedCommit() async throws {
        try await activate()
        try await queue()
        host.patients["p4"]!.phone = "Recapito di esempio"
        host.patients["p4"]!.version += 1
        host.details = []
        time = origin.addingTimeInterval(90)
        try await sync()
        XCTAssertEqual(host.details, ["p0", "p4"])
        guard case .readyToSendToMac(let count, _) = model.syncState else { return XCTFail("Conferma attesa") }
        XCTAssertEqual(count, 1)
        XCTAssertTrue(host.commands.isEmpty)
        XCTAssertEqual(model.cachedPatients.last?.phone, "Recapito di esempio")
        XCTAssertEqual(model.snapshotMetadata?.lastVerifiedAt, origin)
        try await model.sendReadyOutboxItems(context: context, gateway: host)
        let command = try XCTUnwrap(host.commands.first)
        XCTAssertEqual(host.commands.count, 1)
        XCTAssertEqual(command.expectedVersion, 1)
        XCTAssertEqual(command.expectedPatientVersion, 1)
        XCTAssertEqual(command.reviewedPatientDigest, host.patient("p0").contentDigest)
        XCTAssertEqual(host.patients["p0"]?.recentNotes.last?.id, command.entityID)
        XCTAssertEqual(model.pendingOutboxCount, 0)
        let state = try await vault()
        XCTAssertEqual(state.outbox.first?.state, .applied)
        XCTAssertEqual(state.snapshot.lastVerifiedAt, origin)
    }

    func testConcurrentDiaryResolutionCanKeepMacSendIPhoneOrKeepBothWithLatestVersion() async throws {
        let actions: [MobileReconciliationResolutionOption.Action] = [.keepBothAsSeparateDiaryNote, .keepMacVersion, .applyIPhoneChange]
        for (index, action) in actions.enumerated() {
            if index == 0 { try await activate() }
            let id = "p" + String(index)
            try await queue(.updateDiaryNote(id: "entry", text: "Testo del telefono"), id: id)
            host.patients[id]!.recentNotes[0].version = 4
            host.patients[id]!.recentNotes[0].text = "Testo sul Mac"
            try await sync()
            guard case .needsReconciliation(let report) = model.syncState else { return XCTFail("Confronto atteso") }
            let discrepancy = try XCTUnwrap(report.discrepancies.first)
            XCTAssertTrue(discrepancy.options.map(\.action).contains(action))
            XCTAssertEqual(discrepancy.title, "Due versioni della nota di diario")
            let before = host.commands.count
            try await model.resolveDiscrepancy(discrepancyID: discrepancy.id, option: action, context: context, gateway: host)
            let saved = try await vault()
            let item = try XCTUnwrap(saved.outbox.first(where: { $0.patientID == id }))
            let notes = try XCTUnwrap(host.patients[id]?.recentNotes)
            XCTAssertEqual(item.change, .updateDiaryNote(id: "entry", text: "Testo del telefono"))
            XCTAssertEqual(model.pendingOutboxCount, 0)
            switch action {
            case .keepBothAsSeparateDiaryNote:
                XCTAssertEqual(notes.map(\.text), ["Testo sul Mac", "Testo del telefono"])
                XCTAssertEqual(notes.last?.id, item.id.uuidString.lowercased())
            case .keepMacVersion:
                XCTAssertEqual(notes.map(\.text), ["Testo sul Mac"])
                XCTAssertEqual(host.commands.count, before)
                XCTAssertEqual(item.state, .discarded)
            default:
                XCTAssertEqual(notes.map(\.text), ["Testo del telefono"])
                XCTAssertEqual(host.commands.last?.expectedVersion, 4)
                XCTAssertEqual(item.state, .applied)
            }
        }
    }

    func testNewAllergyRequiresReviewAndChoiceCannotFollowAFurtherChange() async throws {
        try await activate()
        try await queue()
        host.patients["p0"]!.allergies = "Allergia sintetica A"
        host.patients["p0"]!.version = 2
        try await sync()
        let reviewed = try XCTUnwrap(model.activeReport?.discrepancies.first)
        XCTAssertEqual(reviewed.severity, .clinicalAttention)
        XCTAssertTrue(reviewed.whatChangedOnMac.contains("Allergie"))
        XCTAssertEqual(reviewed.fieldComparisons.first(where: { $0.fieldLabel == "Allergie" })?.macValue, "Allergia sintetica A")
        XCTAssertNil(model.cachedPatients.first?.allergies)
        host.patients["p0"]!.allergies = "Allergia sintetica B"
        host.patients["p0"]!.version = 3
        try await model.resolveDiscrepancy(discrepancyID: reviewed.id, option: .applyIPhoneChange, context: context, gateway: host)
        XCTAssertTrue(host.commands.isEmpty)
        XCTAssertNotEqual(model.activeReport?.discrepancies.first?.id, reviewed.id)
        XCTAssertEqual(model.activeReport?.discrepancies.first?.candidate.mac?.allergies, "Allergia sintetica B")
    }

    func testMacWithoutAtomicWritesKeepsAnUnsubmittedDraftAvailableForReview() async throws {
        host.supportsAtomicOutbox = false
        try await activate()
        try await queue()
        try await sync()
        XCTAssertFalse(model.canSendToMac)
        await fails(.unavailableWrite) { try await self.model.sendReadyOutboxItems(context: self.context, gateway: self.host) }
        XCTAssertEqual(model.pendingOutboxCount, 1)
        XCTAssertEqual(model.activeReport?.readyToSendToMac.count, 1)
        let saved = try await vault()
        XCTAssertNil(saved.outbox.first?.submission)
        XCTAssertTrue(host.commands.isEmpty)
        host.patients["p0"]!.allergies = "Allergia sintetica"
        host.patients["p0"]!.version += 1
        try await sync()
        let conflict = try XCTUnwrap(model.activeReport?.discrepancies.first)
        XCTAssertFalse(model.resolutionOptions(for: conflict).contains(where: { $0.action == .applyIPhoneChange }))
        XCTAssertTrue(model.resolutionOptions(for: conflict).contains(where: { $0.action == .keepMacVersion }))
    }

    func test409AtCommitDurablyReopensComparisonAndStopsTheBatch() async throws {
        try await activate()
        try await queue(.updateDiaryNote(id: "entry", text: "Proposta iPhone"))
        try await queue(id: "p1")
        try await sync()
        host.changeBeforeCommit = true
        host.details = []
        try await model.sendReadyOutboxItems(context: context, gateway: host)
        XCTAssertEqual(host.commands.map(\.patientID), ["p0"])
        XCTAssertTrue(host.details.contains("p0"))
        XCTAssertEqual(host.patients["p0"]?.recentNotes.first?.text, "Aggiornamento concorrente")
        guard case .needsReconciliation(let report) = model.syncState else { return XCTFail("Rilettura dopo 409 attesa") }
        XCTAssertEqual(report.discrepancies.first?.candidate.mac?.recentNotes.first?.version, 2)
        XCTAssertEqual(report.discrepancies.first?.candidate.item.state, .needsResolution)
        XCTAssertEqual(model.pendingOutboxCount, 2)
        let state = try await vault()
        XCTAssertNil(state.outbox.first?.submission)
        XCTAssertEqual(state.outbox.first?.attempt, 1)
    }

    func testLostReplySurvivesRestartAndOnlyTheExactReceiptClosesTheDraft() async throws {
        try await activate()
        try await queue()
        try await sync()
        host.loseReply = true
        try await model.sendReadyOutboxItems(context: context, gateway: host)
        guard case .offlineBrowsing = model.syncState else { return XCTFail("Copia offline attesa") }
        let sent = try XCTUnwrap(host.commands.first)
        let saved = try await vault()
        XCTAssertEqual(saved.outbox.first?.submission, sent)
        model.lock()
        model = coordinator()
        try await model.unlock(context: context, gateway: host)
        let awaiting = try XCTUnwrap(model.activeReport?.discrepancies.first)
        XCTAssertEqual(awaiting.options.map(\.action), [.reviewPatientOnMacFirst])
        XCTAssertEqual(model.pendingOutboxCount, 1)
        host.returnReceipt = true
        try await sync()
        XCTAssertEqual(host.receiptReads.last, sent)
        XCTAssertEqual(host.commands.count, 1)
        XCTAssertEqual(model.pendingOutboxCount, 0)
        XCTAssertEqual(host.patients["p0"]?.recentNotes.count, 2)
    }

    func testOptOutChecksDurableOutboxWhileLockedAndPhysicallyPurgesOnConfirmation() async throws {
        try await activate()
        try await queue()
        model.lock()
        model = coordinator()
        await fails(.pendingDrafts(1)) { try await self.model.setEnabled(false, context: self.context) }
        XCTAssertTrue(model.isEnabled)
        XCTAssertTrue(FileManager.default.fileExists(atPath: model.store.fileURL.path))
        try await model.setEnabled(false, context: context, confirmDiscardPendingOutbox: true)
        XCTAssertFalse(model.isEnabled)
        XCTAssertEqual(model.syncState, .disabled)
        XCTAssertEqual(device.revocations, 1)
        XCTAssertNil(model.snapshotMetadata)
        XCTAssertFalse(FileManager.default.fileExists(atPath: directory.path))
        XCTAssertFalse(model.preferences.values(for: context).isEnabled)
    }

    func testPurgeFailureBlocksEvenAfterRestartAndRetriesWithoutReenabling() async throws {
        try await activate()
        device.failRevoke = true
        do { try model.handleContextChangeOrUnpair(); XCTFail("Revoca incompleta") } catch {}
        XCTAssertTrue(model.preferences.purgePending)
        XCTAssertTrue(model.cachedPatients.isEmpty)
        device.failRevoke = false
        model = coordinator()
        try await sync()
        XCTAssertFalse(model.isEnabled)
        XCTAssertFalse(model.preferences.purgePending)
        XCTAssertEqual(device.revocations, 2)
    }

    func testRetentionReconnectAndConsentAreBoundToTheWholeAuthority() async throws {
        try await activate()
        try await model.configure(context: context, retention: .hours24, autoSyncOnReconnect: false)
        XCTAssertEqual(model.snapshotMetadata?.expiresAt, origin.addingTimeInterval(86_400))
        let reads = host.reads
        try await model.syncOnReconnect(context: context, gateway: host)
        XCTAssertEqual(host.reads, reads)
        model.lock()
        model = coordinator()
        try model.restore(context: context)
        XCTAssertTrue(model.isEnabled)
        XCTAssertFalse(model.preferences.values(for: context).autoSyncOnReconnect)
        let revoked = context
        host.context = MobileSnapshotContext(serverURL: revoked.serverURL, tlsPin: revoked.tlsPin, pairedClientID: revoked.pairedClientID,
            pairedTokenDigest: revoked.pairedTokenDigest, archiveGeneration: "altra-generazione", operatorID: revoked.operatorID, ambulatoryID: revoked.ambulatoryID)
        try model.restore(context: context)
        XCTAssertFalse(model.isEnabled)
        XCTAssertFalse(model.preferences.values(for: revoked).isEnabled)
        XCTAssertEqual(model.preferences.values(for: context).retentionWindow, .days3)
        XCTAssertNil(model.preferences.values(for: context).lastSyncOutcome)
        XCTAssertFalse(FileManager.default.fileExists(atPath: directory.path))
    }

    func testUnauthorizedSessionRequiresOnlineVerificationBeforeAnOfflineReopen() async throws {
        try await activate()
        try await queue()
        host.readError = .unauthorized
        await fails(.unauthorized) { try await self.sync() }
        XCTAssertTrue(model.cachedPatients.isEmpty)
        model = coordinator()
        await fails(.unauthorized) { try await self.model.unlock(context: self.context) }
        XCTAssertTrue(model.cachedPatients.isEmpty)
        host.readError = nil
        try await model.unlock(context: context, gateway: host)
        XCTAssertEqual(model.pendingOutboxCount, 1)
        host.readError = .authorityChanged
        await fails(.authorityChanged) { try await self.sync() }
        XCTAssertFalse(model.isEnabled)
        XCTAssertFalse(FileManager.default.fileExists(atPath: directory.path))
    }

    func testPartialDetailFailureDoesNotRemoveRefreshOrReclassifyAsOffline() async throws {
        try await activate()
        try await queue()
        let saved = try await vault()
        host.patients.removeValue(forKey: "p4")
        host.invalidDetail = true
        time = time.addingTimeInterval(9_000)
        await fails(.incompleteInventory) { try await self.sync() }
        let after = try await vault()
        XCTAssertEqual(after, saved)
        XCTAssertNil(model.activeReport)
        XCTAssertEqual(after.snapshot.patients.count, 5)
        XCTAssertEqual(after.snapshot.lastVerifiedAt, origin)
    }

    func testLateCommitCannotCloseAnotherSessionOrRecreateAPurgedVault() async throws {
        try await activate()
        try await queue()
        try await sync()
        let entered = expectation(description: "Comando registrato sul Mac, risposta in attesa")
        var resume: CheckedContinuation<Void, Never>?
        host.afterCommit = {
            await withCheckedContinuation { resume = $0; entered.fulfill() }
        }
        let sending = Task { try await self.model.sendReadyOutboxItems(context: self.context, gateway: self.host) }
        await fulfillment(of: [entered], timeout: 5)
        await fails(.busy) { try await self.model.sendReadyOutboxItems(context: self.context, gateway: self.host) }
        let staged = try await vault()
        XCTAssertEqual(staged.outbox.first?.submission, host.commands.first)
        model.lock()
        try await model.unlock(context: context, gateway: host)
        XCTAssertEqual(model.activeReport?.discrepancies.first?.reasons.first, .awaitingReceipt)
        try model.handleContextChangeOrUnpair()
        resume?.resume()
        do { try await sending.value; XCTFail("Conferma tardiva accettata") } catch is CancellationError {}
        XCTAssertEqual(host.commands.count, 1)
        XCTAssertNil(model.activeReport)
        XCTAssertEqual(model.syncState, .disabled)
        XCTAssertFalse(FileManager.default.fileExists(atPath: model.store.fileURL.path))
        model = coordinator()
        try model.restore(context: context)
        XCTAssertTrue(model.preferences.authorityRemovalNotice)
        model.preferences.acknowledgeAuthorityRemoval()
        XCTAssertFalse(model.preferences.authorityRemovalNotice)
    }

    func testLockDuringReadRejectsLateCompletionAndClearsAllClinicalPresentation() async throws {
        try await activate()
        try await queue()
        try await sync()
        host.patients["p0"]!.allergies = "Dato sintetico della sessione precedente"
        host.patients["p0"]!.version += 1
        let entered = expectation(description: "Richiesta di dettaglio sospesa")
        var resume: CheckedContinuation<Void, Never>?
        host.beforeDetail = {
            await withCheckedContinuation { resume = $0; entered.fulfill() }
        }
        let reading = Task { try await self.sync() }
        await fulfillment(of: [entered], timeout: 5)
        model.lock()
        XCTAssertEqual(model.syncState, .idle)
        XCTAssertTrue(model.cachedPatients.isEmpty)
        XCTAssertNil(model.snapshotMetadata)
        XCTAssertNil(model.activeReport)
        XCTAssertEqual(model.pendingOutboxCount, 0)
        try await model.unlock(context: context)
        let reopened = model.syncState
        let bytes = try Data(contentsOf: model.store.fileURL)
        guard case .offlineBrowsing = reopened else { return XCTFail("Consultazione locale attesa") }
        resume?.resume()
        do { try await reading.value; XCTFail("Lettura tardiva accettata") } catch { XCTAssertTrue(error is CancellationError) }
        XCTAssertEqual(model.syncState, reopened)
        XCTAssertNil(model.activeReport)
        XCTAssertEqual(try Data(contentsOf: model.store.fileURL), bytes)
    }
}

@MainActor
private final class SnapshotTestDevice: MobileOfflineSnapshotUnlocking {
    private let key = SymmetricKey(data: Data(repeating: 13, count: 32))
    var requests: [Bool] = []
    var revocations = 0
    var denied = false
    var failRevoke = false

    func unlock(createIfMissing: Bool) async throws -> SymmetricKey {
        requests.append(createIfMissing)
        if denied { throw MobileOfflineSyncError.locked }
        return key
    }
    func invalidate() {}
    func revoke() throws {
        revocations += 1
        if failRevoke { throw MobileOfflineSnapshotStoreError.storage }
    }
}

@MainActor
private final class SnapshotTestHost: MobileOfflineHomeBaseGateway {
    var context = MobileSnapshotContext(serverURL: "https://localhost:3443/api/v1", tlsPin: String(repeating: "a", count: 64),
        pairedClientID: "device-synthetic", pairedTokenDigest: Data(repeating: 3, count: 32),
        archiveGeneration: "archive-synthetic", operatorID: "operator-synthetic", ambulatoryID: "scope-synthetic")
    var supportsAtomicOutbox = true
    let time: Date
    var patients: [String: MobilePatientSnapshotRecord] = [:]
    var details: [String] = []
    var clinicalReads: [String] = []
    var commands: [MobileOfflineMacWrite] = []
    var receiptReads: [MobileOfflineMacWrite] = []
    var reads = 0
    var providesClinicalStamps = true
    var readError: MobileOfflineSyncError?
    var invalidDetail = false
    var changeBeforeCommit = false
    var loseReply = false
    var returnReceipt = false
    var beforeDetail: (() async -> Void)?
    var afterCommit: (() async -> Void)?

    init(time: Date) {
        self.time = time
        for index in 0..<5 {
            let id = "p" + String(index)
            patients[id] = patient(id)
        }
    }

    func patient(_ id: String) -> MobilePatientSnapshotRecord {
        var record = MobilePatientSnapshotRecord(id: id, version: 1, updatedAt: time, firstName: "Paziente sintetico", lastName: id)
        record.recentNotes = [.init(id: "entry", version: 1, updatedAt: time, text: "Nota sintetica iniziale")]
        return record
    }

    func verifyAuthority() async throws {
        reads += 1
        if let readError { throw readError }
    }

    func fetchPatientIndex() async throws -> [MobilePatientIndexEntry] {
        patients.values.map {
            providesClinicalStamps ? .init($0) : .init(id: $0.id, version: $0.version, updatedAt: $0.updatedAt, deletedAt: $0.deletedAt)
        }
    }

    func fetchClinicalRevision(patientID: String) async throws -> Data {
        clinicalReads.append(patientID)
        let record = try XCTUnwrap(patients[patientID])
        return try XCTUnwrap(MobilePatientIndexEntry(record).clinicalRevisionDigest)
    }

    func fetchPatientSnapshotRecord(patientID: String) async throws -> MobilePatientSnapshotRecord {
        details.append(patientID)
        await beforeDetail?()
        if invalidDetail { return patient("wrong-patient") }
        return try XCTUnwrap(patients[patientID])
    }

    func applyOutboxMutation(_ plan: MobileReconciliationMutationPlan) async throws -> MobileOutboxCommitOutcome {
        let write = try XCTUnwrap(plan.sendToMac)
        commands.append(write)
        var record = try XCTUnwrap(patients[write.patientID])
        if changeBeforeCommit {
            record.recentNotes[0].version += 1
            record.recentNotes[0].text = "Aggiornamento concorrente"
            patients[record.id] = record
        }
        guard record.contentDigest == write.reviewedPatientDigest && record.version == write.expectedPatientVersion else {
            return .versionConflict(liveRecord: record)
        }
        let version: Int
        switch write.change {
        case .newDiaryNote(let text):
            guard !record.recentNotes.contains(where: { $0.id == write.entityID }), record.version == write.expectedVersion else {
                return .versionConflict(liveRecord: record)
            }
            version = 1
            record.recentNotes.append(.init(id: write.entityID, version: version, updatedAt: time, text: text))
        case .updateDiaryNote(let id, let text):
            let index = try XCTUnwrap(record.recentNotes.firstIndex(where: { $0.id == id }))
            guard record.recentNotes[index].version == write.expectedVersion else { return .versionConflict(liveRecord: record) }
            version = record.recentNotes[index].version + 1
            record.recentNotes[index].version = version
            record.recentNotes[index].text = text
        default: throw MobileOfflineSyncError.unavailableWrite
        }
        patients[record.id] = record
        await afterCommit?()
        return loseReply ? .offline : .applied(newVersion: version)
    }

    func receipt(for write: MobileOfflineMacWrite) async throws -> MobileOutboxCommitOutcome? {
        receiptReads.append(write)
        return returnReceipt && commands.contains(write) ? .applied(newVersion: 1) : nil
    }
}
