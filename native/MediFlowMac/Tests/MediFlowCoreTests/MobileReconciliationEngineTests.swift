import Foundation
import XCTest
@testable import MediFlowCore

final class MobileReconciliationEngineTests: XCTestCase {
    typealias Engine = MobileReconciliationEngine
    typealias Patient = MobilePatientSnapshotRecord
    typealias Action = MobileReconciliationResolutionOption.Action

    let time = Date(timeIntervalSinceReferenceDate: 1000)
    let context = MobileSnapshotContext(serverURL: "https://localhost:3443", tlsPin: String(repeating: "a", count: 64),
        pairedClientID: "device-example", pairedTokenDigest: Data(repeating: 1, count: 32), archiveGeneration: "archive-example",
        operatorID: "operator-example", ambulatoryID: "scope-example")

    func patient(_ id: String = "p1") -> Patient {
        var patient = Patient(id: id, version: 3, updatedAt: time, firstName: "Paziente Esempio", lastName: "Uno")
        patient.phone = "recapito iniziale"
        patient.activeTherapies = [.init(id: "t1", version: 5, updatedAt: time, drugName: "Terapia esempio", dosage: "dose iniziale", note: "nota iniziale")]
        patient.checkups = [.init(id: "c1", version: 2, updatedAt: time, title: "Controllo esempio", date: time, status: "scheduled")]
        patient.recentNotes = [.init(id: "n1", version: 7, updatedAt: time, text: "Testo iniziale")]
        return patient
    }

    func snapshot(_ patients: [Patient]) throws -> MobileOfflineSnapshot {
        try .init(context: context, capturedAt: time, lastVerifiedAt: time, patients: patients)
    }

    func draft(_ change: MobileOfflineChange, _ snapshot: MobileOfflineSnapshot, id: UUID = UUID()) throws -> MobileOfflineOutboxItem {
        try .init(id: id, patientID: "p1", change: change, capturedAt: time, snapshot: snapshot)
    }

    func testDeltaFromCompleteInventoryIncludesNewChangedMissingAndTombstone() throws {
        let local = try snapshot([patient(), patient("p2"), patient("p3"), patient("p4"), patient("p5"), patient("p6")])
        var changed = patient("p2")
        changed.version += 1
        var childOnly = patient("p3")
        childOnly.recentNotes[0].version += 1
        var timestampOnly = patient("p6")
        timestampOnly.updatedAt.addTimeInterval(1)
        let list = [MobileSnapshotPatientRevision(id: "p1", version: 3, updatedAt: time), .init(changed), .init(childOnly),
                    .init(id: "p4", version: 4, updatedAt: time, deletedAt: time), .init(timestampOnly), .init(patient("p7")),
                    .init(id: "already-absent", version: 2, updatedAt: time, deletedAt: time)]
        let plan = try local.computeIncrementalFetchPlan(completeInventory: list.reversed())
        XCTAssertEqual(plan.toFetch, ["p2", "p3", "p6", "p7"])
        XCTAssertEqual(plan.toRemove, ["p4", "p5"])
        XCTAssertEqual(plan.unchanged, ["p1"])
        XCTAssertThrowsError(try local.computeIncrementalFetchPlan(completeInventory: list + [list[0]]))
    }

    func testClinicalInventoryNeedsOnlyChildRevisionMetadata() throws {
        typealias Row = MobileSnapshotPatientRevision.ClinicalRow
        let therapies = [Row(id: "t1", version: 5, updatedAt: time)]
        let checkups = [Row(id: "c1", version: 2, updatedAt: time)]
        let notes = [Row(id: "n1", version: 7, updatedAt: time)]
        let digest = try MobileSnapshotPatientRevision.clinicalDigest(therapies: therapies, checkups: checkups, notes: notes)
        XCTAssertEqual(MobileSnapshotPatientRevision(patient()).clinicalRevisionDigest, digest)
        XCTAssertThrowsError(try MobileSnapshotPatientRevision.clinicalDigest(therapies: therapies + therapies, checkups: checkups, notes: notes))
        let absent = try MobileSnapshotPatientRevision.clinicalDigest(therapies: therapies, checkups: checkups, notes: [])
        let plan = try snapshot([patient()]).computeIncrementalFetchPlan(completeInventory: [
            .init(id: "p1", version: 3, updatedAt: time, clinicalRevisionDigest: absent)])
        XCTAssertEqual(plan.toFetch, ["p1"])
    }

    func testExcerptCanBeReadButCannotReplaceAFullDiaryEntry() throws {
        var partial = patient()
        partial.recentNotes[0].isExcerpt = true
        XCTAssertThrowsError(try draft(.updateDiaryNote(id: "n1", text: "Testo da estratto"), snapshot([partial])))
        let base = try snapshot([patient()])
        let item = try draft(.updateDiaryNote(id: "n1", text: "Nota completa"), base)
        let report = Engine.reconcile(snapshot: base, outbox: [item], livePatients: [partial])
        XCTAssertTrue(report.readyToSendToMac.isEmpty)
        let conflict = try XCTUnwrap(report.discrepancies.first)
        XCTAssertTrue(conflict.reasons.contains(.entityUnavailable))
        XCTAssertFalse(conflict.options.contains { $0.action == .applyIPhoneChange })
        XCTAssertTrue(conflict.options.contains { $0.action == .keepBothAsSeparateDiaryNote })
    }

    func testAgeBoundariesAndRollbackToBeforeVerification() throws {
        let verified = time.addingTimeInterval(10)
        let local = try MobileOfflineSnapshot(context: context, capturedAt: time, lastVerifiedAt: verified, retentionSeconds: 172_800, patients: [patient()])
        XCTAssertEqual(local.freshness(at: time.addingTimeInterval(-1)), .clockMovedBackwards)
        XCTAssertEqual(local.freshness(at: time), .clockMovedBackwards)
        XCTAssertEqual(local.freshness(at: verified), .fresh)
        XCTAssertEqual(local.freshness(at: verified.addingTimeInterval(86_399)), .fresh)
        XCTAssertEqual(local.freshness(at: verified.addingTimeInterval(86_400)), .aging)
        XCTAssertEqual(local.freshness(at: verified.addingTimeInterval(172_800)), .expired)
        for retention in [0, -1, MobileOfflineSnapshot.maximumRetention + 1] {
            XCTAssertThrowsError(try MobileOfflineSnapshot(context: context, capturedAt: time, lastVerifiedAt: time, retentionSeconds: retention, patients: []))
        }
        XCTAssertThrowsError(try MobileOfflineOutboxItem(patientID: "p1", change: .newDiaryNote(text: "Bozza"), capturedAt: time, snapshot: local))
    }

    func testContentDigestHasStableFramingAndIgnoresPresentationOrder() throws {
        var original = Patient(id: "p1", version: 3, updatedAt: time, firstName: "Paziente Esempio", lastName: "Uno")
        XCTAssertEqual(original.contentDigest.map { String(format: "%02x", $0) }.joined(), "aef82204feadd35d040650be09d73165432c51adf7454271a8c3e27b79d6fd6a")
        original = patient()
        original.recentNotes.append(.init(id: "n2", version: 1, updatedAt: time, text: "Testo distinto"))
        var changed = original
        changed.recentNotes.reverse()
        XCTAssertEqual(changed.contentDigest, original.contentDigest)
        changed.phone = ""
        XCTAssertNotEqual(changed.contentDigest, original.contentDigest)
        changed = original
        changed.activeTherapies[0].dosage += " cambiata"
        XCTAssertNotEqual(changed.contentDigest, original.contentDigest)
        changed = original
        changed.recentNotes[0].updatedAt.addTimeInterval(0.125)
        XCTAssertNotEqual(changed.contentDigest, original.contentDigest)
        changed = original
        changed.firstName += changed.lastName
        changed.lastName = ""
        XCTAssertNotEqual(changed.contentDigest, original.contentDigest)
    }

    func testCleanMacChangesAreCountedAndFastForwardIsDeterministic() throws {
        let base = try snapshot([patient(), patient("p2"), patient("p3"), patient("p4")])
        var archived = patient("p3")
        archived.isArchived = true
        var updated = patient("p2")
        updated.caregiver = "Contatto esempio"
        let live = [archived, patient("p5"), updated, patient()]
        let report = Engine.reconcile(snapshot: base, outbox: [], livePatients: live)
        XCTAssertNil(report.blockingError)
        XCTAssertEqual(report.aligned, ["p1"])
        XCTAssertEqual(report.macUpdatedCleanly.map(\.kind), [.updated, .archived, .removed, .newPatient])
        XCTAssertEqual(report.localUpdateSummary, "1 nuovo paziente, 1 scheda aggiornata, 1 scheda archiviata, 1 scheda rimossa.")
        XCTAssertEqual(Engine.reconcile(snapshot: base, outbox: [], livePatients: live.reversed()), report)
        let next = try Engine.fastForward(.init(snapshot: base), livePatients: live)
        XCTAssertEqual(next.snapshot.patients, Dictionary(uniqueKeysWithValues: live.map { ($0.id, $0) }))
        XCTAssertEqual(Engine.reconcile(snapshot: next.snapshot, outbox: [], livePatients: live).aligned, ["p1", "p2", "p3", "p5"])
    }

    func testEveryCleanChangeRequiresConfirmationAndUsesItsOwnEntityVersion() throws {
        let base = try snapshot([patient()])
        let changes: [(MobileOfflineChange, Int)] = [(.newDiaryNote(text: "Nuova nota esempio"), 3), (.updateDiaryNote(id: "n1", text: "Nota esempio"), 7),
            (.updatePatientContacts([.phone: "Recapito esempio"]), 3), (.updateTherapyNote(id: "t1", note: "Annotazione esempio"), 5),
            (.updateCheckupStatus(id: "c1", status: "completed"), 2)]
        for (change, version) in changes {
            let item = try draft(change, base)
            let report = Engine.reconcile(snapshot: base, outbox: [item], livePatients: [patient()])
            XCTAssertTrue(report.discrepancies.isEmpty)
            let ready = try XCTUnwrap(report.readyToSendToMac.first)
            let plan = try Engine.confirmSend(ready, snapshot: base, outbox: [item])
            let write = try XCTUnwrap(plan.sendToMac)
            XCTAssertEqual(write.expectedVersion, version)
            XCTAssertEqual(write.expectedPatientVersion, 3)
            XCTAssertEqual(write.reviewedPatientDigest, patient().contentDigest)
            XCTAssertEqual(write.change, change)
            XCTAssertEqual(write.context, context)
            XCTAssertEqual(write.idempotencyKey, item.id)
            XCTAssertEqual(plan.vault.outbox.first?.state, .pending)
            XCTAssertEqual(plan.vault.outbox.first?.submission, write)
            XCTAssertEqual(plan.vault.snapshot, base)
        }
    }

    func testConcurrentFieldsShowAllThreeValuesAndUseReviewedVersions() throws {
        let base = try snapshot([patient()])
        var mac = patient()
        mac.version = 4
        mac.phone = "Recapito Mac"
        mac.activeTherapies[0].version = 6
        mac.activeTherapies[0].note = "Annotazione Mac"
        mac.checkups[0].version = 3
        mac.checkups[0].status = "cancelled"
        mac.recentNotes[0].version = 9
        mac.recentNotes[0].text = "Nota del Mac"
        let scenarios: [(MobileOfflineChange, MobileReconciliationDiscrepancy.Reason, String, String, String, Int)] = [
            (.updatePatientContacts([.phone: "Recapito iPhone"]), .concurrentContacts, "recapito iniziale", "Recapito Mac", "Recapito iPhone", 4),
            (.updateTherapyNote(id: "t1", note: "Annotazione iPhone"), .concurrentTherapy, "nota iniziale", "Annotazione Mac", "Annotazione iPhone", 6),
            (.updateCheckupStatus(id: "c1", status: "completed"), .concurrentCheckup, "scheduled", "cancelled", "completed", 3),
            (.updateDiaryNote(id: "n1", text: "Nota iPhone"), .concurrentDiaryNote, "Testo iniziale", "Nota del Mac", "Nota iPhone", 9)]
        for (change, reason, previous, current, local, version) in scenarios {
            let item = try draft(change, base)
            let report = Engine.reconcile(snapshot: base, outbox: [item], livePatients: [mac])
            XCTAssertTrue(report.readyToSendToMac.isEmpty)
            XCTAssertTrue(report.macUpdatedCleanly.isEmpty)
            let conflict = try XCTUnwrap(report.discrepancies.first)
            XCTAssertTrue(conflict.reasons.contains(reason))
            let field = try XCTUnwrap(conflict.fieldComparisons.first)
            XCTAssertEqual(field.baseValue, previous)
            XCTAssertEqual(field.macValue, current)
            XCTAssertEqual(field.iphoneValue, local)
            let plan = try Engine.applyResolution(.applyIPhoneChange, to: conflict, snapshot: base, outbox: [item])
            XCTAssertEqual(plan.sendToMac?.expectedVersion, version)
            XCTAssertEqual(plan.sendToMac?.reviewedPatientDigest, mac.contentDigest)
            XCTAssertEqual(plan.vault.snapshot, base)
        }
    }

    func testNewClinicalNoteRequiresReadingChangedAllergiesOrTherapyEvenWithSamePatientVersion() throws {
        let base = try snapshot([patient()])
        let item = try draft(.newDiaryNote(text: "Appunto clinico esempio"), base)
        var allergy = patient()
        allergy.allergies = "Allergia esempio"
        var therapy = patient()
        therapy.activeTherapies[0].dosage = "dose aggiornata"
        for (live, field) in [(allergy, "Allergie"), (therapy, "Terapia · Terapia esempio")] {
            let report = Engine.reconcile(snapshot: base, outbox: [item], livePatients: [live])
            XCTAssertTrue(report.readyToSendToMac.isEmpty)
            let conflict = try XCTUnwrap(report.discrepancies.first)
            XCTAssertTrue(conflict.reasons.contains(.clinicalContextChanged))
            XCTAssertEqual(conflict.severity, .clinicalAttention)
            XCTAssertTrue(conflict.fieldComparisons.contains { $0.fieldLabel == field && $0.baseValue != $0.macValue })
            XCTAssertTrue(conflict.whatChangedOnMac.contains(field))
            XCTAssertEqual(conflict.options.filter(\.isRecommended).map(\.action), [.reviewPatientOnMacFirst])
        }
    }

    func testArchivedDeletedAndAbsentPatientsKeepEveryPendingDraft() throws {
        let base = try snapshot([patient()])
        let item = try draft(.newDiaryNote(text: "Appunto conservato"), base)
        var archived = patient()
        archived.isArchived = true
        var removed = patient()
        removed.deletedAt = time
        for (live, reason): ([Patient], MobileReconciliationDiscrepancy.Reason) in [([archived], .patientArchived), ([removed], .patientRemoved), ([], .patientRemoved)] {
            let report = Engine.reconcile(snapshot: base, outbox: [item], livePatients: live)
            let conflict = try XCTUnwrap(report.discrepancies.first)
            XCTAssertTrue(conflict.reasons.contains(reason))
            XCTAssertTrue(report.readyToSendToMac.isEmpty && report.macUpdatedCleanly.isEmpty)
            XCTAssertEqual(conflict.severity, .clinicalAttention)
            XCTAssertThrowsError(try Engine.applyResolution(.applyIPhoneChange, to: conflict, snapshot: base, outbox: [item]))
            XCTAssertThrowsError(try Engine.applyResolution(.keepBothAsSeparateDiaryNote, to: conflict, snapshot: base, outbox: [item]))
            let review = try Engine.applyResolution(.reviewPatientOnMacFirst, to: conflict, snapshot: base, outbox: [item])
            XCTAssertNil(review.sendToMac)
            XCTAssertEqual(review.vault.outbox.first?.state, .needsResolution)
            XCTAssertEqual(review.vault.outbox.first?.change, item.change)
            XCTAssertEqual(review.vault.snapshot, base)
        }
    }

    func testEveryOfferedResolutionHasOneConservativeDefaultAndRetainsBothOriginalTexts() throws {
        let base = try snapshot([patient()])
        let item = try draft(.updateDiaryNote(id: "n1", text: "Versione iPhone"), base)
        var mac = patient()
        mac.recentNotes[0].version = 8
        mac.recentNotes[0].text = "Versione Mac"
        let conflict = try XCTUnwrap(Engine.reconcile(snapshot: base, outbox: [item], livePatients: [mac]).discrepancies.first)
        XCTAssertEqual(conflict.options.filter(\.isRecommended).map(\.action), [.keepBothAsSeparateDiaryNote])
        XCTAssertEqual(conflict.options.count, 5)
        for text in [conflict.title, conflict.whatChangedOnMac, conflict.whatChangedOnIPhone, conflict.whyItMatters] { XCTAssertFalse(text.isEmpty) }
        for option in conflict.options {
            XCTAssertFalse(option.label.isEmpty)
            XCTAssertGreaterThan(option.plainExplanation.split(separator: " ").count, 5)
            let plan = try Engine.applyResolution(option.action, to: conflict, snapshot: base, outbox: [item])
            let retained = try XCTUnwrap(plan.vault.outbox.first)
            XCTAssertEqual(retained.change, item.change)
            switch option.action {
            case .applyIPhoneChange:
                XCTAssertEqual(plan.sendToMac?.change, item.change)
                XCTAssertEqual(plan.sendToMac?.expectedVersion, 8)
                XCTAssertEqual(retained.state, .pending)
            case .keepBothAsSeparateDiaryNote:
                XCTAssertEqual(plan.sendToMac?.change, .newDiaryNote(text: "Versione iPhone"))
                XCTAssertEqual(plan.sendToMac?.entityID, item.id.uuidString.lowercased())
                XCTAssertNotEqual(plan.sendToMac?.entityID, "n1")
                XCTAssertEqual(plan.sendToMac?.expectedVersion, mac.version)
            case .reviewPatientOnMacFirst:
                XCTAssertNil(plan.sendToMac)
                XCTAssertEqual(retained.state, .needsResolution)
            case .keepMacVersion:
                XCTAssertNil(plan.sendToMac)
                XCTAssertEqual(plan.vault.snapshot.patients["p1"], mac)
                XCTAssertEqual(retained.state, .discarded)
            case .discardIPhoneDraft:
                XCTAssertNil(plan.sendToMac)
                XCTAssertEqual(plan.vault.snapshot, base)
                XCTAssertEqual(retained.state, .discarded)
            }
        }
    }

    func testOtherDraftPinsItsBaseWhenFirstIsResolved() throws {
        let base = try snapshot([patient()])
        let first = try draft(.updatePatientContacts([.phone: "Primo recapito"]), base)
        let second = try draft(.newDiaryNote(text: "Seconda bozza"), base)
        var mac = patient()
        mac.version += 1
        let items = [first, second]
        let report = Engine.reconcile(snapshot: base, outbox: items, livePatients: [mac])
        let conflict = try XCTUnwrap(report.discrepancies.first { $0.candidate.item.id == first.id })
        let plan = try Engine.applyResolution(.keepMacVersion, to: conflict, snapshot: base, outbox: items)
        XCTAssertEqual(plan.vault.snapshot, base)
        XCTAssertEqual(plan.vault.outbox[1], second)
        XCTAssertThrowsError(try Engine.applyResolution(.applyIPhoneChange, to: conflict, snapshot: plan.vault.snapshot, outbox: plan.vault.outbox))
        XCTAssertThrowsError(try Engine.applyResolution(.applyIPhoneChange, to: conflict, snapshot: snapshot([mac]), outbox: items))
    }

    func testOutboxRetryAfterRestartAndLateReceiptsCannotApplyTwiceOrChangePayload() throws {
        let base = try snapshot([patient()])
        let item = try draft(.newDiaryNote(text: "Bozza inviata"), base)
        var vault = try MobileOfflineVaultState(snapshot: base)
        try vault.enqueue(item)
        try vault.enqueue(item)
        XCTAssertEqual(vault.outbox, [item])
        XCTAssertThrowsError(try vault.enqueue(draft(.newDiaryNote(text: "Altra bozza"), base, id: item.id)))
        let ready = try XCTUnwrap(Engine.reconcile(snapshot: base, outbox: [item, item], livePatients: [patient()]).readyToSendToMac.first)
        let plan = try Engine.confirmSend(ready, snapshot: base, outbox: vault.outbox)
        let write = try XCTUnwrap(plan.sendToMac)
        vault = try JSONDecoder().decode(MobileOfflineVaultState.self, from: JSONEncoder().encode(plan.vault))
        let uncertain = try XCTUnwrap(Engine.reconcile(snapshot: base, outbox: vault.outbox, livePatients: [patient()]).discrepancies.first)
        XCTAssertEqual(uncertain.reasons, [.awaitingReceipt])
        XCTAssertEqual(uncertain.options.map(\.action), [.reviewPatientOnMacFirst])
        XCTAssertThrowsError(try Engine.confirmSend(ready, snapshot: base, outbox: vault.outbox))
        XCTAssertThrowsError(try Engine.applyResolution(.discardIPhoneDraft, to: uncertain, snapshot: base, outbox: vault.outbox))
        let rejected = try Engine.recording(.versionConflict, for: write, in: vault)
        XCTAssertEqual(rejected.outbox[0].state, .needsResolution)
        XCTAssertNil(rejected.outbox[0].submission)
        XCTAssertThrowsError(try Engine.recording(.committed, for: write, in: rejected))
        var newer = patient()
        newer.version += 1
        let again = try XCTUnwrap(Engine.reconcile(snapshot: base, outbox: rejected.outbox, livePatients: [newer]).discrepancies.first)
        let retry = try Engine.applyResolution(.applyIPhoneChange, to: again, snapshot: base, outbox: rejected.outbox)
        XCTAssertEqual(retry.sendToMac?.idempotencyKey, write.idempotencyKey)
        XCTAssertThrowsError(try Engine.recording(.committed, for: write, in: retry.vault))
        let applied = try Engine.recording(.committed, for: write, in: vault)
        XCTAssertEqual(try Engine.recording(.committed, for: write, in: applied), applied)
        XCTAssertThrowsError(try Engine.recording(.versionConflict, for: write, in: applied))
        var replay = applied
        try replay.enqueue(item)
        XCTAssertEqual(replay, applied)
        XCTAssertTrue(Engine.reconcile(snapshot: base, outbox: replay.outbox, livePatients: [patient()]).readyToSendToMac.isEmpty)
    }

    func testLateConflictFromPreviousAttemptCannotCancelIdenticalResubmission() throws {
        let base = try snapshot([patient()])
        let item = try draft(.updatePatientContacts([.phone: "Recapito iPhone"]), base)
        let ready = try XCTUnwrap(Engine.reconcile(snapshot: base, outbox: [item], livePatients: [patient()]).readyToSendToMac.first)
        let first = try Engine.confirmSend(ready, snapshot: base, outbox: [item])
        let oldWrite = try XCTUnwrap(first.sendToMac)
        let rejected = try Engine.recording(.versionConflict, for: oldWrite, in: first.vault)
        let again = try XCTUnwrap(Engine.reconcile(snapshot: base, outbox: rejected.outbox, livePatients: [patient()]).discrepancies.first)
        let second = try Engine.applyResolution(.applyIPhoneChange, to: again, snapshot: base, outbox: rejected.outbox)
        let write = try XCTUnwrap(second.sendToMac)
        XCTAssertEqual(oldWrite.idempotencyKey, write.idempotencyKey)
        XCTAssertEqual(oldWrite.reviewedPatientDigest, write.reviewedPatientDigest)
        XCTAssertEqual(oldWrite.change, write.change)
        XCTAssertNotEqual(oldWrite.attempt, write.attempt)
        XCTAssertThrowsError(try Engine.recording(.versionConflict, for: oldWrite, in: second.vault))
        XCTAssertThrowsError(try Engine.recording(.committed, for: oldWrite, in: second.vault))
        XCTAssertEqual(try Engine.recording(.committed, for: write, in: second.vault).outbox.first?.state, .applied)
    }

    func testMissingTargetStaleBaseCollisionAndAmbiguousInventoryFailClosed() throws {
        let base = try snapshot([patient()])
        let item = try draft(.updateDiaryNote(id: "n1", text: "Bozza"), base)
        var missing = patient()
        missing.recentNotes = []
        let conflict = try XCTUnwrap(Engine.reconcile(snapshot: base, outbox: [item], livePatients: [missing]).discrepancies.first)
        XCTAssertTrue(conflict.reasons.contains(.entityUnavailable))
        XCTAssertFalse(conflict.options.contains { $0.action == .applyIPhoneChange })
        let stale = try XCTUnwrap(Engine.reconcile(snapshot: snapshot([missing]), outbox: [item], livePatients: [patient()]).discrepancies.first)
        XCTAssertTrue(stale.reasons.contains(.unverifiedBase))
        XCTAssertFalse(stale.options.contains { $0.action == .applyIPhoneChange })
        var lower = patient()
        lower.recentNotes[0].version = 1
        XCTAssertEqual(Engine.reconcile(snapshot: base, outbox: [], livePatients: [lower]).blockingError, .invalidInventory)
        let older = try XCTUnwrap(Engine.reconcile(snapshot: base, outbox: [item], livePatients: [lower]).discrepancies.first)
        XCTAssertFalse(older.options.contains { $0.action == .keepMacVersion || $0.action == .applyIPhoneChange })
        let fresh = try draft(.newDiaryNote(text: "Testo"), base)
        var collision = patient()
        collision.recentNotes.append(.init(id: fresh.entityID, version: 1, updatedAt: time, text: "Altra nota"))
        let occupied = try XCTUnwrap(Engine.reconcile(snapshot: base, outbox: [fresh], livePatients: [collision]).discrepancies.first)
        XCTAssertTrue(occupied.reasons.contains(.noteIDInUse))
        XCTAssertFalse(occupied.options.contains { $0.action == .applyIPhoneChange })
        XCTAssertEqual(Engine.reconcile(snapshot: base, outbox: [], livePatients: [patient(), patient()]).blockingError, .invalidInventory)
        let other = try draft(.newDiaryNote(text: "Altra bozza"), base, id: fresh.id)
        XCTAssertEqual(Engine.reconcile(snapshot: base, outbox: [fresh, other], livePatients: [patient()]).blockingError, .invalidOutbox)
    }
}
