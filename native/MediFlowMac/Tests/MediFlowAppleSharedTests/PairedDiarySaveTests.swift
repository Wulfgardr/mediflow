import Combine
import CryptoKit
import Foundation
import Security
import XCTest
@testable import MediFlowCore
@testable import MediFlowAppleShared

/* Actual model/client/sealing, substituted transport; no host or UI. */
final class PairedDiarySaveTests: XCTestCase {
    @MainActor private func requireConfirmation(_ field: ReferenceWritableKeyPath<PairedPatientsWorkspaceModel, String>,
                                                 file: StaticString = #filePath, line: UInt = #line) async throws {
        let (model, _) = try harness(mobile: true)
        model[keyPath: field] = "Modifica sintetica"
        let decision = await model.prepareOfflineExit()
        XCTAssertEqual(decision, .confirmProfile, file: file, line: line)
        XCTAssertEqual(model[keyPath: field], "Modifica sintetica", file: file, line: line)
        let confirmed = await model.prepareOfflineExit(confirmedProfile: true)
        XCTAssertEqual(confirmed, .ready, file: file, line: line)
    }

    @MainActor func testOfflineExitTherapy() async throws { try await requireConfirmation(\.newTherapyMotivation) }
    @MainActor func testOfflineExitCheckup() async throws { try await requireConfirmation(\.newCheckupNotes) }
    @MainActor func testOfflineExitObservation() async throws { try await requireConfirmation(\.newObservationNotes) }
    @MainActor func testOfflineExitPrescription() async throws { try await requireConfirmation(\.newServiceClinicalQuestion) }
    @MainActor func testOfflineExitProsthetic() async throws { try await requireConfirmation(\.newProstheticClinicalReason) }

    @MainActor func testOfflineExitOpenEditors() async throws {
        let (model, _) = try harness(mobile: true)
        let patient = DiaryFixture.patient.id
        model.startPatientArchive()
        let archive = await model.prepareOfflineExit()
        XCTAssertEqual(archive, .confirmProfile)
        model.cancelPatientArchive()
        model.startEditingTherapy(.init(id: "t", patientId: patient, drugName: "Sintetico", aic: nil, atc: nil,
            activePrinciple: nil, dosage: "1", motivation: nil, diagnosisCode: nil, diagnosisName: nil, status: "active",
            startDate: Date(), endDate: nil, version: 1, createdAt: nil, updatedAt: nil, deletedAt: nil, deletionReason: nil))
        model.editTherapyDosage = "2"
        let therapy = await model.prepareOfflineExit()
        XCTAssertEqual(therapy, .confirmProfile)
        model.cancelEditingTherapy()
        model.startEditingCheckup(.init(id: "c", patientId: patient, date: Date(), title: "Sintetico", notes: nil,
            status: "pending", source: nil, version: 1, createdAt: nil, updatedAt: nil, deletedAt: nil, deletionReason: nil))
        let checkup = await model.prepareOfflineExit()
        XCTAssertEqual(checkup, .confirmProfile)
        model.cancelEditingCheckup()
        model.startEditingObservation(.init(id: "o", patientId: patient, codeSystem: "LOINC", code: "8480-6",
            display: "Sintetico", unitSystem: "UCUM", unitCode: "mm[Hg]", value: "120", notes: nil,
            observedAt: Date(), source: nil, version: 1, createdAt: nil, updatedAt: nil, deletedAt: nil, deletionReason: nil))
        let observation = await model.prepareOfflineExit()
        XCTAssertEqual(observation, .confirmProfile)
        model.cancelEditingObservation()
        let clean = await model.prepareOfflineExit()
        XCTAssertEqual(clean, .ready)
    }

    @MainActor func testStayingOnProfileLetsPendingPreparationFinish() async throws {
        let (model, transport) = try harness(mobile: true)
        let coordinator = try XCTUnwrap(model.mobileVisit)
        await coordinator.prepare()
        let store = coordinator.vault.store
        let previous = try Data(contentsOf: store.fileURL)
        model.newTherapyMotivation = "Terapia di prova"
        let started = transport.holdNext(method: "GET")
        let preparation = Task { await coordinator.prepare() }
        await fulfillment(of: [started], timeout: 3)
        let decision = await model.prepareOfflineExit()
        XCTAssertEqual(decision, .confirmProfile)
        XCTAssertTrue(coordinator.vault.isBusy)
        transport.release()
        await preparation.value
        XCTAssertFalse(coordinator.vault.isBusy)
        XCTAssertNil(coordinator.vault.errorMessage)
        XCTAssertNotEqual(try Data(contentsOf: store.fileURL), previous)
        XCTAssertEqual(try store.read(key: DiaryFixture.key).count, 1)
        XCTAssertEqual(model.newTherapyMotivation, "Terapia di prova")
    }

    @MainActor func testOfflineExitRetiresPendingPreparationBeforePreservingDiary() async throws {
        let (model, transport) = try harness(mobile: true)
        let coordinator = try XCTUnwrap(model.mobileVisit)
        await coordinator.prepare()
        let vault = coordinator.vault
        let stored = try Data(contentsOf: vault.store.fileURL)
        model.newEntryTitle = "Bozza sintetica"
        let started = transport.holdNext(method: "GET")
        let pending = Task { await coordinator.prepare() }
        await fulfillment(of: [started], timeout: 3)
        XCTAssertTrue(vault.isBusy)
        let decision = await model.prepareOfflineExit()
        XCTAssertEqual(decision, .ready)
        XCTAssertTrue(model.hasStoredDiaryDraft)
        XCTAssertFalse(vault.isBusy)
        transport.release()
        await pending.value
        XCTAssertEqual(try Data(contentsOf: vault.store.fileURL), stored)
    }

    @MainActor private func leave(_ model: PairedPatientsWorkspaceModel) async -> [String] {
        var steps: [String] = []
        model.leaveChart(or: { steps.append("resta") }) { steps.append("procede") }
        for _ in 0..<300 where steps.isEmpty && model.chartExit == nil { try? await Task.sleep(nanoseconds: 10_000_000) }
        return steps
    }

    @MainActor func testLeavingAChartStoresItsDraftOrAsksFirst() async throws {
        for prepared in [true, false] {
            let (model, transport) = try harness(mobile: true)
            if prepared { await model.mobileVisit?.prepare() }
            let clean = await leave(model)
            XCTAssertEqual(clean, ["procede"])
            model.newEntryEditorDocument = .load(html: "<p>Testo inventato</p>")
            let steps = await leave(model)
            XCTAssertEqual(steps, prepared ? ["procede"] : []); XCTAssertEqual(model.hasStoredDiaryDraft, prepared)
            XCTAssertEqual(model.newEntryEditorDocument.renderedHTML, "<p>Testo inventato</p>")
            if prepared {
                let (again, _) = try harness(mobile: true, using: transport)
                let resumed = await again.resumeDiaryDraft()
                XCTAssertTrue(resumed); XCTAssertEqual(again.newEntryEditorDocument.renderedHTML, "<p>Testo inventato</p>")
            } else {
                let patient = DiaryFixture.patient
                XCTAssertEqual(model.chartExit?.message,
                               "Ci sono modifiche di \(patient.lastName) \(patient.firstName) non registrate. Se continui, le perdi.")
                await model.lockForOfflineVisits().value
                XCTAssertNil(model.chartExit)
            }
        }
    }

    @MainActor func testLeavingAChartAsksForOpenForms() async throws {
        let (model, _) = try harness(mobile: true)
        await model.mobileVisit?.prepare()
        model.newTherapyMotivation = "Modifica sintetica"
        let form = await leave(model)
        XCTAssertEqual(form, []); XCTAssertNotNil(model.chartExit)
        XCTAssertEqual(model.newTherapyMotivation, "Modifica sintetica")
        model.chartExit = nil
        model.newEntryEditorDocument = .load(html: "<p>Testo inventato</p>")
        let both = await leave(model)
        XCTAssertEqual(both, []); XCTAssertNotNil(model.chartExit); XCTAssertTrue(model.hasStoredDiaryDraft)
        model.chartExit = nil
        model.ambulatoryId = "scope-a"
        model.selectAmbulatory("scope-b")
        for _ in 0..<300 where model.chartExit == nil { try? await Task.sleep(nanoseconds: 10_000_000) }
        XCTAssertEqual(model.ambulatoryId, "scope-a"); XCTAssertNotNil(model.selectedPatient)
        model.chartExit?.proceed()
        XCTAssertEqual(model.ambulatoryId, "scope-b"); XCTAssertNil(model.selectedPatient); XCTAssertNil(model.chartExit)
        model.startCreatingPatient()
        let creation = await leave(model)
        XCTAssertEqual(creation, []); XCTAssertEqual(model.chartExit?.message, "Ci sono modifiche non registrate. Se continui, le perdi.")
        await model.lockForOfflineVisits().value
        XCTAssertNil(model.chartExit)
    }

    @MainActor func testLeavingAnImportedVisitAsksWithoutUnlocking() async throws {
        let unlocker = DiaryMobileUnlock()
        let (model, _, _) = try await mobileScenario(unlocker: unlocker)
        unlocker.duringUnlock = { XCTFail("Sblocco richiesto senza bisogno") }
        let steps = await leave(model)
        XCTAssertEqual(steps, []); XCTAssertNotNil(model.chartExit)
        XCTAssertNotNil(model.mobileVisitDraft)
    }

    @MainActor func testASessionEndedWhileUnlockingStaysWithoutAsking() async throws {
        let unlocker = DiaryMobileUnlock()
        let (model, _) = try harness(mobile: true, unlocker: unlocker)
        await model.mobileVisit?.prepare()
        model.newEntryEditorDocument = .load(html: "<p>Testo inventato</p>")
        unlocker.duringUnlock = { [weak model] in model?.lockForOfflineVisits() }
        let steps = await leave(model)
        XCTAssertEqual(steps, ["resta"]); XCTAssertNil(model.chartExit)
    }

    @MainActor func testASecondTapWhileUnlockingIsIgnored() async throws {
        let unlocker = DiaryMobileUnlock()
        let (model, _) = try harness(mobile: true, unlocker: unlocker)
        await model.mobileVisit?.prepare()
        model.newEntryEditorDocument = .load(html: "<p>Testo inventato</p>")
        var steps: [String] = []
        unlocker.duringUnlock = { [weak model] in
            model?.leaveChart(or: { steps.append("ignorato") }) { steps.append("secondo") }
        }
        let first = await leave(model)
        XCTAssertEqual(first, ["procede"]); XCTAssertEqual(steps, ["ignorato"])
        XCTAssertNil(model.chartExit); XCTAssertTrue(model.hasStoredDiaryDraft)
    }

    @MainActor private func storedDraft() async throws -> (DiarySaveTransport, URL) {
        let (model, transport) = try harness(mobile: true)
        let coordinator = try XCTUnwrap(model.mobileVisit)
        await coordinator.prepare()
        model.newEntryEditorDocument = .load(html: "<p>Testo inventato</p>")
        let exit = await model.prepareOfflineExit()
        XCTAssertEqual(exit, .ready)
        let files = try FileManager.default.contentsOfDirectory(at: coordinator.vault.store.directory, includingPropertiesForKeys: nil)
        let url = try XCTUnwrap(files.first { $0.lastPathComponent.hasPrefix("diary-") })
        await model.lockForOfflineVisits().value
        return (transport, url)
    }

    @MainActor func testSessionExpiryDuringUnlockDoesNotPromiseLostText() async throws {
        let unlocker = DiaryMobileUnlock()
        let (model, transport) = try harness(mobile: true, unlocker: unlocker)
        await model.mobileVisit?.prepare()
        model.newEntryTitle = "Testo sintetico"
        XCTAssertTrue(PrivacyShield.failureMessage(gate: .unlockFailed, hasDiaryDraft: model.hasNewEntryDraft)
            .contains("La bozza è ancora nel diario."))
        unlocker.duringUnlock = { [weak model] in
            transport.readStatus = 401
            _ = await model?.checkNetworkRevisionOnForeground()
        }
        let decision = await model.prepareOfflineExit()
        XCTAssertEqual(decision, .unlockFailed)
        XCTAssertFalse(model.hasNewEntryDraft)
        XCTAssertNil(model.selectedPatient)
        XCTAssertEqual(PrivacyShield.failureMessage(gate: .unlockFailed, hasDiaryDraft: model.hasNewEntryDraft),
                       "Archivio delle visite non aperto.")
    }

    @MainActor func testCancelledOrDeniedUnlockOnlyAllowsRetry() async throws {
        let (transport, url) = try await storedDraft()
        let unlocker = DiaryMobileUnlock()
        let (model, _) = try harness(mobile: true, using: transport, unlocker: unlocker)
        let original = try Data(contentsOf: url)
        for failure in [MobileVisitError.locked, .denied] {
            unlocker.failure = failure
            let opened = await model.resumeDiaryDraft()
            XCTAssertFalse(opened)
            XCTAssertTrue(model.canRetryDiaryDraft)
            XCTAssertFalse(model.canDiscardUnreadableDraft)
            XCTAssertEqual(model.errorMessage, "Bozza non sbloccata. Riprova a sbloccarla sul dispositivo.")
            model.discardResumedDiaryDraft()
            XCTAssertEqual(try Data(contentsOf: url), original)
        }
        unlocker.failure = nil
        let retried = await model.resumeDiaryDraft()
        XCTAssertTrue(retried)
        XCTAssertEqual(model.newEntryEditorDocument.renderedHTML, "<p>Testo inventato</p>")
        XCTAssertNil(model.errorMessage)
    }

    @MainActor func testUnavailableVisitArchiveNeverOffersToDiscardDraft() async throws {
        let (transport, url) = try await storedDraft()
        let (model, _) = try harness(mobile: true, using: transport)
        let archive = try XCTUnwrap(model.mobileVisit?.vault.store.fileURL)
        let visits = try Data(contentsOf: archive)
        let original = try Data(contentsOf: url)
        try FileManager.default.removeItem(at: archive)
        for missing in [true, false] {
            if !missing { try Data("archivio illeggibile".utf8).write(to: archive) }
            let opened = await model.resumeDiaryDraft()
            XCTAssertFalse(opened)
            XCTAssertTrue(model.canRetryDiaryDraft)
            XCTAssertFalse(model.canDiscardUnreadableDraft)
            XCTAssertEqual(model.errorMessage, "Archivio delle visite non disponibile. Riprova più tardi.")
            model.discardResumedDiaryDraft()
            XCTAssertEqual(try Data(contentsOf: url), original)
        }
        try visits.write(to: archive)
        let retried = await model.resumeDiaryDraft()
        XCTAssertTrue(retried)
        XCTAssertEqual(model.newEntryEditorDocument.renderedHTML, "<p>Testo inventato</p>")
        XCTAssertNil(model.errorMessage)
    }

    @MainActor func testMissingKeyAllowsExplicitDiscardUntilUnlockIsDenied() async throws {
        for status in [errSecAuthFailed, errSecInteractionNotAllowed, errSecNotAvailable] {
            XCTAssertThrowsError(try MobileVisitLocalUnlock.existingKey(status: status, data: nil)) {
                XCTAssertEqual($0 as? MobileVisitError, .denied)
            }
        }
        let (transport, url) = try await storedDraft()
        let unlocker = DiaryMobileUnlock()
        let (model, _) = try harness(mobile: true, using: transport, unlocker: unlocker)
        let original = try Data(contentsOf: url)
        for status in [errSecItemNotFound, errSecUserCanceled, errSecDecode, errSecInternalComponent] {
            XCTAssertThrowsError(try MobileVisitLocalUnlock.existingKey(status: status, data: nil)) {
                unlocker.failure = $0
            }
            let opened = await model.resumeDiaryDraft()
            XCTAssertFalse(opened)
            XCTAssertTrue(model.canRetryDiaryDraft)
            XCTAssertEqual(model.canDiscardUnreadableDraft, status != errSecUserCanceled)
            if status == errSecUserCanceled { XCTAssertEqual(unlocker.failure as? MobileVisitError, .locked) }
            XCTAssertEqual(try Data(contentsOf: url), original)
        }
        model.discardResumedDiaryDraft()
        XCTAssertFalse(model.hasStoredDiaryDraft)
        XCTAssertFalse(model.canRetryDiaryDraft)
        XCTAssertNil(model.errorMessage)
    }

    @MainActor func testUnreadableDraftCanBeRetriedOrDiscardedWithoutDeletingVisits() async throws {
        let (transport, url) = try await storedDraft()
        let (model, _) = try harness(mobile: true, using: transport)
        let vault = try XCTUnwrap(model.mobileVisit?.vault)
        let visits = try Data(contentsOf: vault.store.fileURL)
        try Data("illeggibile".utf8).write(to: url)
        for _ in 0..<2 {
            let opened = await model.resumeDiaryDraft()
            XCTAssertFalse(opened)
            XCTAssertTrue(model.hasStoredDiaryDraft)
            XCTAssertFalse(model.hasNewEntryDraft)
        }
        model.discardResumedDiaryDraft()
        XCTAssertFalse(model.hasStoredDiaryDraft)
        let opened = await model.resumeDiaryDraft()
        XCTAssertTrue(opened)
        XCTAssertEqual(try Data(contentsOf: vault.store.fileURL), visits)
    }

    @MainActor func testFailedDiscardKeepsOpenDiaryAndStoredText() async throws {
        let (transport, url) = try await storedDraft()
        let (model, _) = try harness(mobile: true, using: transport)
        let resumed = await model.resumeDiaryDraft()
        XCTAssertTrue(resumed)
        model.isDiaryComposerOpen = true
        model.newEntryTitle = "Modifica da conservare"
        let original = try Data(contentsOf: url)
        let directory = url.deletingLastPathComponent().path
        let manager = FileManager.default
        try manager.setAttributes([.posixPermissions: 0o500], ofItemAtPath: directory)
        defer { try? manager.setAttributes([.posixPermissions: 0o700], ofItemAtPath: directory) }
        model.discardResumedDiaryDraft()
        XCTAssertEqual(model.errorMessage, "Non ho potuto rimuovere la bozza dal dispositivo.")
        XCTAssertTrue(model.isDiaryComposerOpen)
        XCTAssertNotNil(model.resumedDiaryDate)
        XCTAssertEqual(model.newEntryTitle, "Modifica da conservare")
        XCTAssertEqual(model.newEntryEditorDocument.renderedHTML, "<p>Testo inventato</p>")
        XCTAssertEqual(try Data(contentsOf: url), original)
    }

    @MainActor func testDiscardOfferExpiresWhenReturningFromAnotherPatient() async throws {
        let (transport, url) = try await storedDraft()
        let (model, _) = try harness(mobile: true, using: transport)
        let damaged = Data("bozza incompleta".utf8)
        try damaged.write(to: url)
        let opened = await model.resumeDiaryDraft()
        XCTAssertFalse(opened)
        XCTAssertTrue(model.canDiscardUnreadableDraft)
        let other = HomeBasePatientDetail(id: "patient-b", firstName: "Altra", lastName: "Persona", birthDate: nil,
            taxCode: "SYNTHETIC", address: nil, phone: nil, caregiver: nil, exemptions: nil, diagnoses: nil,
            monitoringProfile: nil, statusReason: nil, notes: nil, aiSummary: nil, documentInsights: nil,
            isAdi: false, isArchived: false, version: 1, ambulatoryId: "scope-a", createdAt: nil, updatedAt: nil)
        for patient in [other, DiaryFixture.patient] {
            model.configurePairedOnlineForTests(credentials: .init(clientId: "diary-synthetic", clientToken: "diary-synthetic-token"),
                sessionCookie: "mediflow_session=diary-synthetic", operatorId: "operator-synthetic",
                masterKey: DiaryFixture.key, selectedPatient: patient)
            XCTAssertFalse(model.canDiscardUnreadableDraft)
            model.discardResumedDiaryDraft()
        }
        XCTAssertTrue(model.hasStoredDiaryDraft)
        XCTAssertEqual(try Data(contentsOf: url), damaged)
    }

    @MainActor func testLateResumeFailureCannotOfferDiscardAfterNewLogin() async throws {
        let (transport, url) = try await storedDraft()
        let unlocker = DiaryMobileUnlock()
        let (model, _) = try harness(mobile: true, using: transport, unlocker: unlocker)
        let original = try Data(contentsOf: url)
        unlocker.failure = MobileVisitError.missingKey
        unlocker.duringUnlock = { [weak model] in
            guard let model else { return }
            await model.lockForOfflineVisits().value
            model.password = transport.legacyPasscode
            await model.login()
            if let patient = model.patients.first { await model.loadPatient(patient) }
        }
        let opened = await model.resumeDiaryDraft()
        XCTAssertFalse(opened)
        XCTAssertEqual(model.selectedPatientID, DiaryFixture.patient.id)
        XCTAssertTrue(model.hasStoredDiaryDraft)
        XCTAssertFalse(model.canDiscardUnreadableDraft)
        XCTAssertFalse(model.canRetryDiaryDraft)
        XCTAssertNil(model.errorMessage)
        model.discardResumedDiaryDraft()
        XCTAssertEqual(try Data(contentsOf: url), original)
    }

    @MainActor func testSessionEndNotifiesOpenSheetsOncePerLock() async throws {
        for offline in [true, false] {
            let (model, _) = try harness(mobile: true)
            var notices = 0
            let subscription = model.sessionEnded.sink { notices += 1 }
            defer { subscription.cancel() }
            if offline {
                let logout = model.lockForOfflineVisits()
                XCTAssertEqual(notices, 1)
                await logout.value
            } else {
                await model.lockSessionNow()
            }
            await model.lockSessionNow()
            XCTAssertEqual(notices, 1)
        }
    }

    @MainActor func testSessionRenewalKeepsTheVisitReviewOpen() async throws {
        let transport = DiarySaveTransport()
        let (model, _) = try harness(mobile: true, using: transport)
        var notices = 0
        let subscription = model.sessionEnded.sink { notices += 1 }
        defer { subscription.cancel() }
        model.password = transport.legacyPasscode
        await model.login()
        XCTAssertEqual(model.connectionState, .pairedOnline)
        XCTAssertEqual(notices, 0)
        await model.lockSessionNow()
        XCTAssertEqual(notices, 1)
    }

    @MainActor func testOfflineExitConfirmsAPartlyAnsweredScale() async throws {
        let (model, _) = try harness(mobile: true)
        let scale = try XCTUnwrap(ClinicalScales.all.first)
        let draft = try XCTUnwrap(model.makeScaleDraft(scale))
        let untouched = await model.prepareOfflineExit()
        XCTAssertEqual(untouched, .ready)
        draft.answers = [scale.questions[0].id: scale.questions[0].options[0].value]
        let answered = await model.prepareOfflineExit()
        XCTAssertEqual(answered, .confirmProfile)
        let confirmed = await model.prepareOfflineExit(confirmedProfile: true, profileWasOpen: true)
        XCTAssertEqual(confirmed, .ready)
        draft.answers = [:]
        let closed = await model.prepareOfflineExit()
        XCTAssertEqual(closed, .ready)
    }

    @MainActor func testOfflineExitConfirmsDateOnlyChangesInEachForm() async throws {
        let (model, _) = try harness(mobile: true)
        let dates: [ReferenceWritableKeyPath<PairedPatientsWorkspaceModel, Date>] = [
            \.newTherapyStartDate, \.newCheckupDate, \.newObservationObservedAt,
            \.newServicePrescribedAt, \.newProstheticPrescribedAt
        ]
        for date in dates {
            let original = model[keyPath: date]
            model[keyPath: date] = original.addingTimeInterval(86400)
            let changed = await model.prepareOfflineExit()
            XCTAssertEqual(changed, .confirmProfile, "\(date)")
            model[keyPath: date] = original
            let restored = await model.prepareOfflineExit()
            XCTAssertEqual(restored, .ready, "\(date)")
        }
    }

    @MainActor func testAutomaticProposalMustBeReviewedAgainOnResume() async throws {
        let (transport, url) = try await storedDraft()
        let (model, _) = try harness(mobile: true, using: transport)
        let store = try XCTUnwrap(model.mobileVisit?.vault.store)
        let draft = try store.readDraft(at: url, key: DiaryFixture.key)
        let response = HomeBaseVisitDraftResponse(schemaVersion: "test", draftText: "",
            sections: .init(subjective: ["Sintetico"], objective: [], assessment: [], plan: []), medications: [],
            session: .init(state: "idle", eventCount: 0, pauseCount: 0, resumeCount: 0, recordedMs: 0, pausedMs: 0, warnings: []),
            safety: .init(reviewRequired: true, forbiddenAutoWriteCount: 0, rawAudioPersisted: false, writesPerformed: []))
        try store.saveDraft(.init(context: draft.context, id: draft.id, date: draft.date, title: "", type: draft.type,
            html: draft.html, attachmentIDs: [], transcript: "Sintetico", response: response, retries: []),
            at: url, key: DiaryFixture.key)
        let opened = await model.resumeDiaryDraft()
        XCTAssertTrue(opened)
        XCTAssertNotNil(model.newEntryVisitDraftResponse)
        XCTAssertFalse(model.newEntryVisitDraftReviewed)
        XCTAssertFalse(model.canInsertVisitDraftIntoNewEntry)
        model.newEntryVisitDraftReviewed = true
        XCTAssertTrue(model.canInsertVisitDraftIntoNewEntry)
        let exit = await model.prepareOfflineExit()
        XCTAssertEqual(exit, .ready)
        let (next, _) = try harness(mobile: true, using: transport)
        let restored = await next.resumeDiaryDraft()
        XCTAssertTrue(restored)
        XCTAssertNotNil(next.newEntryVisitDraftResponse)
        XCTAssertFalse(next.newEntryVisitDraftReviewed)
        XCTAssertFalse(next.canInsertVisitDraftIntoNewEntry)
    }

    @MainActor func testResumedDraftPersistsAttemptBeforePostAndReplaysAfterRestart() async throws {
        let (transport, url) = try await storedDraft()
        let (model, _) = try harness(mobile: true, using: transport)
        let resumed = await model.resumeDiaryDraft()
        XCTAssertTrue(resumed)
        model.newEntryTitle = "Aggiunta prima di registrare"
        transport.loseNextCreateAcknowledgement = true
        let posted = transport.holdNext(method: "POST", suffix: "/entries")
        let pending = Task { await model.createEntryForSelectedPatient() }
        await fulfillment(of: [posted], timeout: 3)
        let saved = try model.mobileVisit?.vault.store.readDraft(at: url, key: DiaryFixture.key)
        XCTAssertEqual(saved?.retries.count, 1)
        XCTAssertEqual(saved?.title, model.newEntryTitle)
        transport.release()
        await pending.value
        let (next, _) = try harness(mobile: true, using: transport)
        let reopened = await next.resumeDiaryDraft()
        XCTAssertTrue(reopened)
        XCTAssertEqual(next.newEntryTitle, model.newEntryTitle)
        await next.createEntryForSelectedPatient()
        XCTAssertEqual(transport.entryCreates.count, 2)
        XCTAssertEqual(try json(XCTUnwrap(transport.entryCreates.first)) as NSDictionary,
                       try json(XCTUnwrap(transport.entryCreates.last)) as NSDictionary)
        XCTAssertFalse(next.hasStoredDiaryDraft)
    }

    @MainActor func testResumedDraftChangedDuringUnlockDoesNotPostStaleText() async throws {
        let (transport, url) = try await storedDraft()
        let unlocker = DiaryMobileUnlock()
        let (model, _) = try harness(mobile: true, using: transport, unlocker: unlocker)
        let resumed = await model.resumeDiaryDraft()
        XCTAssertTrue(resumed)
        let previous = try Data(contentsOf: url)
        unlocker.duringUnlock = { [weak model] in model?.newEntryTitle = "Modifica successiva" }
        await model.createEntryForSelectedPatient()
        XCTAssertTrue(transport.entryCreates.isEmpty)
        XCTAssertEqual(model.newEntryTitle, "Modifica successiva")
        XCTAssertEqual(try Data(contentsOf: url), previous)
    }

    @MainActor func testRegisterAfterCancelledUnlockKeepsDraftAndWaitsForRetry() async throws {
        let (transport, url) = try await storedDraft()
        let unlocker = DiaryMobileUnlock()
        let (model, _) = try harness(mobile: true, using: transport, unlocker: unlocker)
        let resumed = await model.resumeDiaryDraft()
        XCTAssertTrue(resumed)
        let original = try Data(contentsOf: url)
        unlocker.failure = MobileVisitError.locked
        await model.createEntryForSelectedPatient()
        XCTAssertEqual(model.errorMessage, "Sblocco annullato. Riprova a sbloccare la bozza. Il testo è ancora nel diario.")
        XCTAssertTrue(transport.entryCreates.isEmpty)
        XCTAssertEqual(model.newEntryEditorDocument.renderedHTML, "<p>Testo inventato</p>")
        XCTAssertEqual(try Data(contentsOf: url), original)
        unlocker.failure = MobileVisitError.denied
        await model.createEntryForSelectedPatient()
        XCTAssertEqual(model.errorMessage, "Sblocco non riuscito. Riprova a sbloccare la bozza. Il testo è ancora nel diario.")
        XCTAssertTrue(transport.entryCreates.isEmpty)
        unlocker.failure = nil
        await model.createEntryForSelectedPatient()
        XCTAssertEqual(transport.entryCreates.count, 1)
        XCTAssertFalse(model.hasStoredDiaryDraft)
    }

    @MainActor func testRegisterDuringPreparationKeepsDraftAndWaitsForRetry() async throws {
        let (transport, url) = try await storedDraft()
        let (model, _) = try harness(mobile: true, using: transport)
        let coordinator = try XCTUnwrap(model.mobileVisit)
        let resumed = await model.resumeDiaryDraft()
        XCTAssertTrue(resumed)
        let original = try Data(contentsOf: url)
        let started = transport.holdNext(method: "GET")
        let pending = Task { await coordinator.prepare() }
        await fulfillment(of: [started], timeout: 3)
        await model.createEntryForSelectedPatient()
        XCTAssertEqual(model.errorMessage, "Visita in preparazione. Riprova quando è pronta. Il testo è ancora nel diario.")
        XCTAssertTrue(transport.entryCreates.isEmpty)
        XCTAssertEqual(model.newEntryEditorDocument.renderedHTML, "<p>Testo inventato</p>")
        XCTAssertEqual(try Data(contentsOf: url), original)
        transport.release()
        await pending.value
        await model.createEntryForSelectedPatient()
        XCTAssertEqual(transport.entryCreates.count, 1)
        XCTAssertFalse(model.hasStoredDiaryDraft)
    }

    @MainActor func testFailedRegisterDoesNotPromiseTextClearedDuringUnlock() async throws {
        let (transport, _) = try await storedDraft()
        let unlocker = DiaryMobileUnlock()
        let (model, _) = try harness(mobile: true, using: transport, unlocker: unlocker)
        let resumed = await model.resumeDiaryDraft()
        XCTAssertTrue(resumed)
        unlocker.duringUnlock = { [weak model] in model?.newEntryEditorDocument = .init() }
        unlocker.failure = MobileVisitError.locked
        await model.createEntryForSelectedPatient()
        XCTAssertFalse(model.hasNewEntryDraft)
        XCTAssertEqual(model.errorMessage, "Sblocco annullato. Riprova a sbloccare la bozza.")
        XCTAssertTrue(transport.entryCreates.isEmpty)
    }

    @MainActor func testResumedDraftFailedWritePreventsPost() async throws {
        let (transport, url) = try await storedDraft()
        let original = try Data(contentsOf: url)
        let failure = DiaryMobilePersistenceFailure()
        let (model, _) = try harness(mobile: true, using: transport, persistenceFailure: failure)
        let resumed = await model.resumeDiaryDraft()
        XCTAssertTrue(resumed)
        failure.fail = true
        await model.createEntryForSelectedPatient()
        XCTAssertTrue(transport.entryCreates.isEmpty)
        XCTAssertEqual(model.errorMessage, "Bozza non salvata sul dispositivo. Controlla lo spazio disponibile e riprova. Il testo è ancora nel diario.")
        XCTAssertEqual(model.newEntryEditorDocument.renderedHTML, "<p>Testo inventato</p>")
        XCTAssertEqual(try Data(contentsOf: url), original)
        failure.fail = false
        await model.createEntryForSelectedPatient()
        XCTAssertEqual(transport.entryCreates.count, 1)
        XCTAssertFalse(model.hasStoredDiaryDraft)
    }

    @MainActor func testAcknowledgementDetachesDraftEvenIfRemovalFails() async throws {
        let (transport, url) = try await storedDraft()
        let (model, _) = try harness(mobile: true, using: transport)
        let store = try XCTUnwrap(model.mobileVisit?.vault.store)
        let saved = try store.readDraft(at: url, key: DiaryFixture.key)
        let yesterday = saved.date.addingTimeInterval(-86400)
        try store.saveDraft(.init(context: saved.context, id: saved.id, date: yesterday, title: saved.title,
            type: saved.type, html: saved.html, attachmentIDs: [], transcript: "", response: nil, retries: []),
            at: url, key: DiaryFixture.key)
        let resumed = await model.resumeDiaryDraft()
        XCTAssertTrue(resumed)
        XCTAssertEqual(model.resumedDiaryDate, yesterday)
        let posted = transport.holdNext(method: "POST", suffix: "/entries")
        let pending = Task { await model.createEntryForSelectedPatient() }
        await fulfillment(of: [posted], timeout: 3)
        try FileManager.default.setAttributes([.posixPermissions: 0o500], ofItemAtPath: store.directory.path)
        defer { try? FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: store.directory.path) }
        transport.release()
        await pending.value
        XCTAssertNotNil(model.errorMessage)
        XCTAssertTrue(model.hasStoredDiaryDraft)
        XCTAssertNil(model.resumedDiaryDate)
        model.newEntryEditorDocument = .load(html: "<p>Oggi</p>")
        let start = floor(Date().timeIntervalSince1970)
        await model.createEntryForSelectedPatient()
        XCTAssertEqual(transport.entryCreates.count, 2)
        let created = try json(XCTUnwrap(transport.entryCreates.last))
        let date = try XCTUnwrap(HomeBaseDateCoding.parseISO8601(XCTUnwrap(created["date"] as? String)))
        XCTAssertGreaterThanOrEqual(date.timeIntervalSince1970, start)
    }

    @MainActor
    func testOrdinaryDiaryDraftSurvivesOfflineExit() async throws {
        let (model, transport) = try harness(mobile: true)
        let vault = try XCTUnwrap(model.mobileVisit?.vault)
        await vault.prepare(patientID: DiaryFixture.patient.id, online: try model.mobileVisitReader(), consent: true)
        XCTAssertTrue(vault.hasStoredVisits)
        model.newEntryTitle = "Titolo inventato"
        model.newEntryType = .visit
        model.newEntryEditorDocument = .load(html: "<p>Bozza <strong>sintetica</strong></p>")
        let content = model.newEntryEditorDocument.renderedHTML
        let oldFile = try Data(contentsOf: vault.store.fileURL)
        let exit = await model.prepareOfflineExit()
        XCTAssertEqual(exit, .ready)
        XCTAssertEqual(try Data(contentsOf: vault.store.fileURL), oldFile)
        XCTAssertEqual(model.newEntryTitle, "Titolo inventato")
        let date = try XCTUnwrap(model.resumedDiaryDate)
        let files = try FileManager.default.contentsOfDirectory(at: vault.store.directory, includingPropertiesForKeys: nil)
        let encrypted = try XCTUnwrap(files.first { $0.lastPathComponent.hasPrefix("diary-") })
        XCTAssertFalse(encrypted.lastPathComponent.contains(DiaryFixture.patient.id))
        XCTAssertNil(try Data(contentsOf: encrypted).range(of: Data("Titolo inventato".utf8)))
        XCTAssertTrue(try encrypted.resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup == true)
        XCTAssertThrowsError(try vault.store.readDraft(at: encrypted, key: SymmetricKey(size: .bits256)))
        await model.lockForOfflineVisits().value
        XCTAssertNil(model.selectedPatient)
        let (next, _) = try harness(mobile: true, using: transport)
        next.password = transport.legacyPasscode
        await next.login()
        await next.loadPatient(try XCTUnwrap(next.patients.first))
        XCTAssertTrue(next.hasStoredDiaryDraft)
        XCTAssertFalse(next.hasNewEntryDraft)
        let restored = await next.resumeDiaryDraft()
        XCTAssertTrue(restored)
        XCTAssertEqual(next.resumedDiaryDate, date)
        XCTAssertTrue(next.hasNewEntryDraft)
        XCTAssertEqual(next.newEntryTitle, "Titolo inventato")
        XCTAssertEqual(next.newEntryType, .visit)
        XCTAssertEqual(next.newEntryEditorDocument.renderedHTML, content)
        XCTAssertTrue(transport.entryCreates.isEmpty)
        await next.createEntryForSelectedPatient()
        XCTAssertEqual(transport.entryCreates.count, 1)
        XCTAssertFalse(next.hasStoredDiaryDraft)
        XCTAssertFalse(FileManager.default.fileExists(atPath: encrypted.path))
        XCTAssertEqual(try Data(contentsOf: vault.store.fileURL), oldFile)
    }

    @MainActor
    func testDraftAfterLostReceiptReusesTheOriginalRequest() async throws {
        let (model, transport) = try harness(mobile: true)
        let vault = try XCTUnwrap(model.mobileVisit?.vault)
        await vault.prepare(patientID: DiaryFixture.patient.id, online: try model.mobileVisitReader(), consent: true)
        model.newEntryEditorDocument = .load(html: "<p>Conferma persa</p>")
        transport.loseNextCreateAcknowledgement = true
        await model.createEntryForSelectedPatient()
        XCTAssertTrue(model.hasNewEntryDraft)
        let decision = await model.prepareOfflineExit()
        XCTAssertEqual(decision, .ready)
        await model.lockForOfflineVisits().value
        let (next, _) = try harness(mobile: true, using: transport)
        let restored = await next.resumeDiaryDraft()
        XCTAssertTrue(restored)
        XCTAssertEqual(transport.entryCreates.count, 1)
        await next.createEntryForSelectedPatient()
        let original = try json(XCTUnwrap(transport.entryCreates.first))
        let retried = try json(XCTUnwrap(transport.entryCreates.last))
        XCTAssertEqual(transport.entryCreates.count, 2)
        XCTAssertEqual(original as NSDictionary, retried as NSDictionary)
        XCTAssertFalse(next.hasStoredDiaryDraft)
    }

    @MainActor
    func testDraftScopeAndDiscard() async throws {
        let (model, transport) = try harness(mobile: true)
        let vault = try XCTUnwrap(model.mobileVisit?.vault)
        XCTAssertFalse(vault.hasStoredVisits)
        await vault.prepare(patientID: DiaryFixture.patient.id, online: try model.mobileVisitReader(), consent: true)
        model.newEntryVisitTranscript = "Trascrizione sintetica"
        let exit = await model.prepareOfflineExit()
        XCTAssertEqual(exit, .ready)
        await model.lockForOfflineVisits().value
        let (next, _) = try harness(mobile: true, using: transport)
        func select(archive: String? = "archive-a", operatorID: String = "operator-synthetic", patient: String = DiaryFixture.patient.id) {
            next.configurePairedOnlineForTests(credentials: .init(clientId: "diary-synthetic", clientToken: "diary-synthetic-token"),
                sessionCookie: "mediflow_session=next", operatorId: operatorID, archiveGeneration: archive, masterKey: DiaryFixture.key,
                selectedPatient: HomeBasePatientDetail(id: patient, firstName: "A", lastName: "B", birthDate: nil,
                    taxCode: "SYNTHETIC", address: nil, phone: nil, caregiver: nil, exemptions: nil, diagnoses: nil,
                    monitoringProfile: nil, statusReason: nil, notes: nil, aiSummary: nil, documentInsights: nil,
                    isAdi: false, isArchived: false, version: 1, ambulatoryId: "scope-a", createdAt: nil, updatedAt: nil))
        }
        select(archive: nil)
        XCTAssertFalse(next.hasStoredDiaryDraft)
        select(archive: "other")
        XCTAssertFalse(next.hasStoredDiaryDraft)
        select(operatorID: "other")
        XCTAssertFalse(next.hasStoredDiaryDraft)
        select(patient: "other")
        XCTAssertFalse(next.hasStoredDiaryDraft)
        select()
        XCTAssertTrue(next.hasStoredDiaryDraft)
        next.tlsPin = String(repeating: "b", count: 64)
        select()
        XCTAssertFalse(next.hasStoredDiaryDraft)
        next.tlsPin = String(repeating: "a", count: 64)
        select()
        let restored = await next.resumeDiaryDraft()
        XCTAssertTrue(restored)
        XCTAssertEqual(next.newEntryVisitTranscript, "Trascrizione sintetica")
        next.newEntryVisitTranscript += " aggiornata"
        let again = await next.prepareOfflineExit()
        XCTAssertEqual(again, .ready)
        let (same, _) = try harness(mobile: true, using: transport)
        let reread = await same.resumeDiaryDraft()
        XCTAssertTrue(reread)
        XCTAssertEqual(same.newEntryVisitTranscript, "Trascrizione sintetica aggiornata")
        same.discardResumedDiaryDraft()
        XCTAssertFalse(same.hasStoredDiaryDraft)
        XCTAssertFalse(same.hasNewEntryDraft)
        next.ambulatoryId = "scope-b"
        XCTAssertFalse(next.hasStoredDiaryDraft)
        XCTAssertFalse(next.hasNewEntryDraft)
        XCTAssertTrue(transport.entryCreates.isEmpty)
    }

    @MainActor
    func testDraftFailureAndProfileKeepTheSessionCovered() async throws {
        let failure = DiaryMobilePersistenceFailure()
        let (model, _) = try harness(mobile: true, persistenceFailure: failure)
        let vault = try XCTUnwrap(model.mobileVisit?.vault)
        await vault.prepare(patientID: DiaryFixture.patient.id, online: try model.mobileVisitReader(), consent: true)
        model.startEditingPatient()
        let profile = await model.prepareOfflineExit()
        XCTAssertEqual(profile, .confirmProfile)
        model.cancelEditingPatient()
        model.startCreatingPatient()
        model.newPatientFirstName = "Sintetico"
        let profileWasOpen = model.hasOpenProfile
        model.isCreatingPatient = false
        let closed = await model.prepareOfflineExit(profileWasOpen: profileWasOpen)
        XCTAssertEqual(closed, .confirmProfile)
        let confirmed = await model.prepareOfflineExit(confirmedProfile: true, profileWasOpen: profileWasOpen)
        XCTAssertEqual(confirmed, .ready)
        model.newEntryTitle = "Intatto"
        failure.fail = true
        let failed = await model.prepareOfflineExit()
        XCTAssertEqual(failed, .confirmDiaryLoss)
        XCTAssertFalse(model.hasStoredDiaryDraft)
        XCTAssertEqual(model.selectedPatient?.id, DiaryFixture.patient.id)
        XCTAssertEqual(model.newEntryTitle, "Intatto")
        try Data("corrupt".utf8).write(to: vault.store.fileURL)
        let locked = await model.prepareOfflineExit()
        XCTAssertEqual(locked, .unlockFailed)
        XCTAssertEqual(model.newEntryTitle, "Intatto")
        XCTAssertEqual(model.connectionState, .pairedOnline)
    }

    @MainActor
    func testManualLockAlsoClosesLocalVaultWithoutSession() async throws {
        let (model, _) = try harness(mobile: true)
        let vault = try XCTUnwrap(model.mobileVisit?.vault)
        await vault.prepare(patientID: DiaryFixture.patient.id, online: try model.mobileVisitReader(), consent: true)
        let id = try XCTUnwrap(vault.selectedNote?.id)
        let coordinator = try XCTUnwrap(model.mobileVisit)
        coordinator.requestOnlineReview(id)
        XCTAssertTrue(coordinator.needsAuthentication)
        await model.lockSessionNow()
        XCTAssertFalse(coordinator.needsAuthentication)
        XCTAssertNil(coordinator.message)
        await vault.unlock()
        XCTAssertTrue(vault.isUnlocked)
        await model.lockSessionNow()
        XCTAssertFalse(vault.isUnlocked)
        XCTAssertTrue(vault.retainedNotes.isEmpty)
    }

    @MainActor
    func testDiagnosticDecisionRemainsReadableAndImmutable() async throws {
        let (model, transport) = try harness()
        let entry = DiaryFixture.entry(id: "dx1.abc.00000001.adozione.def", metadata: #"{"original":{"description":"Sintetica"},"previous":null}"#)
        let decoded = try JSONDecoder().decode(HomeBaseEntrySummary.self, from: JSONEncoder().encode(entry))
        XCTAssertEqual(decoded, entry)
        transport.entries = [decoded]
        XCTAssertFalse(model.canMutateEntry(decoded))
        model.startEditingEntry(decoded)
        XCTAssertNil(model.editingEntryId)
        await model.softDeleteEntry(id: decoded.id, reason: nil)
        XCTAssertTrue(transport.writes.isEmpty)
    }

    @MainActor
    func testTitleEditPreservesRemoteAndScaleType() async throws {
        var writes: [String: [String: Any]] = [:]
        for kind in ["note", "remote", "scale", "visit"] {
            let (model, transport) = try harness()
            let entry = DiaryFixture.entry(type: kind, metadata: #"{"assessment":{"mode":"per_atti"},"visitItems":[]}"#)
            transport.entries = [entry]
            model.startEditingEntry(entry)
            model.editEntryTitle = "Solo titolo corretto"
            XCTAssertTrue(model.canUpdateEditingEntry, kind)
            await model.updateEditingEntry()
            XCTAssertNil(model.errorMessage)
            let write = try XCTUnwrap(transport.writes.first)
            XCTAssertEqual(transport.writes.count, 1)
            XCTAssertEqual(write.request.httpMethod, "PUT")
            let body = try json(write)
            writes[kind] = body
            XCTAssertEqual(try decrypted(write, "title"), "Solo titolo corretto")
            XCTAssertEqual(body["version"] as? Int, 1)
            XCTAssertNil(body["content"])
            XCTAssertNil(body["metadata"])
            XCTAssertEqual(body["type"] as? String ?? kind, kind)
        }
        if let output = ProcessInfo.processInfo.environment["MEDIFLOW_DIARY_EDIT_TRACE"] {
            try JSONSerialization.data(withJSONObject: writes).write(to: URL(fileURLWithPath: output))
        }
    }

    @MainActor
    func testEditingSupportedDiaryTypeStillSendsExplicitChange() async throws {
        let (model, transport) = try harness()
        let entry = DiaryFixture.entry(type: "note")
        transport.entries = [entry]
        model.startEditingEntry(entry)
        model.editEntryType = .visit
        await model.updateEditingEntry()
        let write = try XCTUnwrap(transport.writes.first)
        XCTAssertEqual(try json(write)["type"] as? String, "visit")
    }

    @MainActor
    func testReconciledEditPreservesTypeThatTheEditorCannotChange() async throws {
        let (model, transport) = try harness()
        model.startEditingEntry(DiaryFixture.entry(type: "note"))
        model.editEntryTitle = "Titolo sintetico corretto"
        transport.entries = [DiaryFixture.entry(version: 2, type: "remote")]
        transport.writeStatus = 409
        await model.updateEditingEntry()
        await model.reloadAfterConflict()
        XCTAssertTrue(model.canConfirmEditingEntryReconciliation)
        model.confirmEditingEntryReconciliation()
        transport.writeStatus = nil
        await model.updateEditingEntry()
        XCTAssertEqual(transport.writes.count, 2)
        let retry = try XCTUnwrap(transport.writes.last)
        XCTAssertEqual(try json(retry)["version"] as? Int, 2)
        XCTAssertNil(try json(retry)["type"])
        XCTAssertEqual(try decrypted(retry, "title"), "Titolo sintetico corretto")
    }

    @MainActor
    func testCreateAcknowledgementDoesNotEraseChangesAfterTheSubmittedSnapshot() async throws {
        let (model, transport) = try harness()
        model.newEntryTitle = "Titolo inviato"
        model.newEntryEditorDocument = .load(html: "<p>Prima <strong>versione sintetica</strong></p>")
        let sentHTML = model.newEntryEditorDocument.renderedHTML
        let started = transport.holdNext(method: "POST")
        let save = Task { await model.createEntryForSelectedPatient() }
        await fulfillment(of: [started], timeout: 3)
        defer { transport.release() }
        XCTAssertTrue(model.isWorking)
        XCTAssertFalse(model.canCreateEntry)
        // Simulate a delayed native-input callback despite the disabled UI.
        model.newEntryTitle = "Correzione successiva"
        model.newEntryEditorDocument = .load(html: "<p>Bozza <em>successiva</em> non inviata</p>")
        let retained = model.newEntryEditorDocument
        await model.createEntryForSelectedPatient()
        XCTAssertEqual(transport.writes.count, 1, "A second Save while pending is a no-op.")
        transport.release()
        await save.value
        XCTAssertEqual(model.newEntryTitle, "Correzione successiva")
        XCTAssertEqual(model.newEntryEditorDocument, retained)
        XCTAssertTrue(model.canCreateEntry)
        XCTAssertEqual(transport.writes.count, 1, "Preservation must not auto-submit the new draft.")
        XCTAssertEqual(try decrypted(transport.writes[0], "content"), sentHTML)
        XCTAssertEqual(try decrypted(transport.writes[0], "title"), "Titolo inviato")
        XCTAssertEqual(model.entries.count, 1)
        XCTAssertEqual(model.entries.first?.content, sentHTML)
        XCTAssertTrue(model.statusMessage?.contains("non salvata") == true)
        XCTAssertEqual(transport.writes[0].request.value(forHTTPHeaderField: "Cookie"),
                       "mediflow_session=diary-synthetic; ambulatory_id=scope-a")
    }

    @MainActor
    func testUnchangedCreateClearsOnlyAfterSuccessAndFailedRetryKeepsItsStableID() async throws {
        let (model, transport) = try harness()
        model.newEntryTitle = "Bozza sintetica"
        model.newEntryEditorDocument = .load(html: "<p>Da conservare se la risposta manca</p>")
        let draft = model.newEntryEditorDocument
        transport.writeStatus = 503
        await model.createEntryForSelectedPatient()
        XCTAssertEqual(model.newEntryEditorDocument, draft)
        XCTAssertEqual(model.newEntryTitle, "Bozza sintetica")
        XCTAssertEqual(model.entries.count, 1)
        transport.writeStatus = nil
        await model.createEntryForSelectedPatient()
        XCTAssertEqual(transport.writes.count, 2)
        XCTAssertEqual(try json(transport.writes[0])["id"] as? String, try json(transport.writes[1])["id"] as? String)
        XCTAssertTrue(model.newEntryEditorDocument.blocks.isEmpty)
        XCTAssertEqual(model.newEntryTitle, "")
        XCTAssertFalse(model.isWorking)
    }

    @MainActor
    func testConfirmedUnchangedCreateClosesComposerAndUnblocksRefresh() async throws {
        let (model, transport) = try harness()
        model.isDiaryComposerOpen = true
        model.newEntryTitle = "Bozza Duo sintetica"
        model.newEntryEditorDocument = .load(html: "<p>Bozza sintetica iniziata prima dell'aggiornamento.</p>")
        XCTAssertFalse(model.canRequestPatientDataRefresh)
        await model.createEntryForSelectedPatient()
        XCTAssertNil(model.errorMessage)
        XCTAssertEqual(transport.entryCreates.count, 1)
        XCTAssertFalse(model.isDiaryComposerOpen)
        XCTAssertFalse(model.hasNewEntryDraft)
        XCTAssertTrue(model.canRequestPatientDataRefresh)
        XCTAssertEqual(transport.entryCreates.count, 1, "Closing must not resubmit or add a write.")
    }

    @MainActor
    func testComposerStaysOpenAfterChangeDuringSendFailureOrRetainedTranscript() async throws {
        for variant in ["edited", "failed", "transcript"] {
            let (model, transport) = try harness()
            model.isDiaryComposerOpen = true
            model.newEntryTitle = "Bozza sintetica"
            model.newEntryEditorDocument = .load(html: "<p>Snapshot sintetico in invio</p>")
            if variant == "transcript" { model.newEntryVisitTranscript = "Trascrizione sintetica da conservare" }
            if variant == "failed" { transport.writeStatus = 503 }
            if variant == "edited" {
                let started = transport.holdNext(method: "POST")
                let save = Task { await model.createEntryForSelectedPatient() }
                await fulfillment(of: [started], timeout: 3)
                model.newEntryTitle = "Correzione arrivata durante l'invio"
                transport.release()
                await save.value
                XCTAssertEqual(model.newEntryTitle, "Correzione arrivata durante l'invio", variant)
            } else {
                await model.createEntryForSelectedPatient()
            }
            XCTAssertEqual(transport.entryCreates.count, 1, variant)
            XCTAssertTrue(model.isDiaryComposerOpen, variant)
            XCTAssertTrue(model.hasNewEntryDraft, variant)
            XCTAssertFalse(model.canRequestPatientDataRefresh, variant)
        }
    }

    @MainActor
    func testUpdateAcknowledgementPreservesLaterEditsAndRequiresExplicitVersionReview() async throws {
        let (model, transport) = try harness()
        model.startEditingEntry(DiaryFixture.entry())
        model.editEntryTitle = "Titolo inviato"
        model.editEntryEditorDocument = .load(html: "<p>Snapshot <strong>inviato</strong></p>")
        let sentHTML = model.editEntryEditorDocument.renderedHTML
        let started = transport.holdNext(method: "PUT")
        let save = Task { await model.updateEditingEntry() }
        await fulfillment(of: [started], timeout: 3)
        defer { transport.release() }
        XCTAssertTrue(model.isWorking)
        XCTAssertFalse(model.canUpdateEditingEntry)
        model.editEntryTitle = "Correzione dopo Save"
        model.editEntryEditorDocument = .load(html: "<p>Correzione <em>successiva</em></p>")
        let retained = model.editEntryEditorDocument
        await model.updateEditingEntry()
        transport.release()
        await save.value
        XCTAssertEqual(transport.writes.count, 1)
        XCTAssertEqual(try decrypted(transport.writes[0], "content"), sentHTML)
        XCTAssertEqual(model.editEntryTitle, "Correzione dopo Save")
        XCTAssertEqual(model.editEntryEditorDocument, retained)
        XCTAssertEqual(model.editingEntryVersion, 1, "The boolean ACK cannot supply a guessed version.")
        XCTAssertTrue(model.editingEntryRequiresReconciliation)
        XCTAssertFalse(model.canUpdateEditingEntry)
        XCTAssertEqual(model.editingEntryRemoteReview?.version, 2)
        model.confirmEditingEntryReconciliation()
        XCTAssertEqual(model.editingEntryVersion, 2)
        XCTAssertEqual(model.editEntryEditorDocument, retained)
        XCTAssertEqual(transport.writes.count, 1, "Review confirmation performs no write.")
        await model.updateEditingEntry()
        XCTAssertEqual(transport.writes.count, 2)
        XCTAssertEqual(try json(transport.writes[1])["version"] as? Int, 2)
        XCTAssertEqual(try decrypted(transport.writes[1], "content"), retained.renderedHTML)
        XCTAssertFalse(model.isEditingEntry)
    }

    @MainActor
    func testConflictReloadPreservesDraftAndRebasesOnlyAfterManualComparison() async throws {
        let (model, transport) = try harness()
        let original = DiaryFixture.entry()
        model.startEditingEntry(original)
        model.editEntryTitle = "Titolo locale corretto"
        let localDocument = model.editEntryEditorDocument
        transport.entries = [DiaryFixture.entry(version: 2, content: "<p>Correzione da altro client</p>")]
        transport.writeStatus = 409
        await model.updateEditingEntry()
        XCTAssertNotNil(model.pendingConflict)
        XCTAssertTrue(model.editingEntryRequiresReconciliation)
        XCTAssertEqual(model.editEntryEditorDocument, localDocument)
        model.dismissConflict()
        await model.updateEditingEntry()
        XCTAssertEqual(transport.writes.count, 1, "Ignoring the banner cannot bypass reconciliation.")
        let started = transport.holdNext(method: "GET", suffix: "/patients/patient-a")
        let reload = Task { await model.reloadAfterConflict() }
        await fulfillment(of: [started], timeout: 3)
        defer { transport.release() }
        model.editEntryTitle = "Bozza ritoccata durante la rilettura"
        transport.release()
        await reload.value
        XCTAssertNil(model.pendingConflict)
        XCTAssertEqual(model.editingEntryVersion, 1)
        XCTAssertEqual(model.editEntryEditorDocument, localDocument)
        XCTAssertEqual(model.editEntryTitle, "Bozza ritoccata durante la rilettura")
        XCTAssertFalse(model.canUpdateEditingEntry)
        XCTAssertEqual(model.editingEntryRemoteReview?.content, "<p>Correzione da altro client</p>")
        model.startEditingEntry(try XCTUnwrap(model.entries.first))
        XCTAssertEqual(model.editEntryEditorDocument, localDocument, "Reopening the same row must not discard the draft.")
        model.confirmEditingEntryReconciliation()
        XCTAssertEqual(model.editingEntryVersion, 2)
        XCTAssertEqual(model.editEntryEditorDocument, localDocument)
        XCTAssertEqual(transport.writes.count, 1)
        transport.writeStatus = nil
        await model.updateEditingEntry()
        XCTAssertEqual(transport.writes.count, 2)
        XCTAssertEqual(try json(transport.writes[1])["version"] as? Int, 2)
        // The retained original HTML now differs from the refreshed server copy;
        // it must be included, not omitted as if the pre-conflict baseline held.
        XCTAssertEqual(try decrypted(transport.writes[1], "content"), original.content)
        XCTAssertFalse(model.isEditingEntry)
    }

    @MainActor
    func testAnotherConflictAfterReviewNeedsANewExplicitReconciliation() async throws {
        let (model, transport) = try harness()
        model.startEditingEntry(DiaryFixture.entry())
        model.editEntryTitle = "Bozza locale"
        transport.writeStatus = 409
        transport.entries = [DiaryFixture.entry(version: 2)]
        await model.updateEditingEntry()
        await model.reloadAfterConflict()
        model.confirmEditingEntryReconciliation()
        transport.entries = [DiaryFixture.entry(version: 3)]
        await model.updateEditingEntry()
        XCTAssertEqual(model.editingEntryVersion, 2)
        XCTAssertTrue(model.editingEntryRequiresReconciliation)
        XCTAssertNil(model.editingEntryRemoteReview)
        XCTAssertEqual(model.editEntryTitle, "Bozza locale")
        XCTAssertEqual(transport.writes.count, 2)
        XCTAssertEqual(try json(transport.writes[1])["version"] as? Int, 2)
    }

    @MainActor
    func testMissingDeletedOrUnreadableRefreshedEntryCannotAuthorizeSave() async throws {
        for state in 0..<3 {
            let (model, transport) = try harness()
            model.startEditingEntry(DiaryFixture.entry())
            model.editEntryTitle = "Bozza da non perdere"
            let document = model.editEntryEditorDocument
            transport.writeStatus = 409
            await model.updateEditingEntry()
            transport.entries = state == 0 ? [] : [DiaryFixture.entry(
                version: 2, content: state == 2 ? "ENC:unreadable-synthetic" : "<p>Voce eliminata</p>",
                deletedAt: state == 1 ? Date(timeIntervalSince1970: 2) : nil)]
            await model.reloadAfterConflict()
            model.confirmEditingEntryReconciliation()
            XCTAssertFalse(model.canConfirmEditingEntryReconciliation)
            XCTAssertFalse(model.canUpdateEditingEntry)
            XCTAssertEqual(model.editingEntryVersion, 1)
            XCTAssertEqual(model.editEntryTitle, "Bozza da non perdere")
            XCTAssertEqual(model.editEntryEditorDocument, document)
            XCTAssertEqual(transport.writes.count, 1)
        }
    }

    @MainActor
    func testFailedReconciliationReadKeepsDraftAndCannotAdoptAConflictPayloadVersion() async throws {
        let (model, transport) = try harness()
        model.startEditingEntry(DiaryFixture.entry())
        model.editEntryTitle = "Bozza sintetica intatta"
        transport.writeStatus = 409
        await model.updateEditingEntry()
        transport.readStatus = 503
        await model.reloadAfterConflict()
        model.confirmEditingEntryReconciliation()
        XCTAssertEqual(model.editingEntryVersion, 1)
        XCTAssertNil(model.editingEntryRemoteReview)
        XCTAssertTrue(model.editingEntryRequiresReconciliation)
        XCTAssertEqual(model.editEntryTitle, "Bozza sintetica intatta")
        XCTAssertEqual(transport.writes.count, 1)
    }

    @MainActor
    func testLateWriteAfterScopeChangeCannotResetNewDraftOrPublishOldEntries() async throws {
        for edit in [false, true] {
            let (model, transport) = try harness()
            if edit {
                model.startEditingEntry(DiaryFixture.entry())
                model.editEntryTitle = "Snapshot in invio"
            } else {
                model.newEntryEditorDocument = .load(html: "<p>Snapshot in invio</p>")
            }
            let started = transport.holdNext(method: edit ? "PUT" : "POST")
            let save = Task {
                if edit { await model.updateEditingEntry() } else { await model.createEntryForSelectedPatient() }
            }
            await fulfillment(of: [started], timeout: 3)
            defer { transport.release() }
            model.ambulatoryId = "scope-b"
            model.newEntryTitle = "Bozza del contesto successivo"
            transport.release()
            await save.value
            XCTAssertNil(model.selectedPatient)
            XCTAssertTrue(model.entries.isEmpty)
            XCTAssertEqual(model.newEntryTitle, "Bozza del contesto successivo")
            XCTAssertFalse(model.editingEntryRequiresReconciliation)
            XCTAssertNil(model.editingEntryRemoteReview)
            XCTAssertEqual(transport.requests.count, 1, "No post-ACK refresh may use the replacement scope.")
        }
    }

    @MainActor
    func testRefreshFailureAfterAcknowledgedUpdateDoesNotPretendTheWriteFailed() async throws {
        let (model, transport) = try harness()
        model.startEditingEntry(DiaryFixture.entry())
        model.editEntryTitle = "Titolo salvato"
        transport.readStatus = 503
        await model.updateEditingEntry()
        XCTAssertFalse(model.isEditingEntry)
        XCTAssertEqual(transport.writes.count, 1)
        XCTAssertTrue(model.statusMessage?.contains("aggiornata") == true)
        XCTAssertTrue(model.errorMessage?.contains("rilettura") == true)
    }

    @MainActor
    func testUnauthorizedPostSaveReadStillUsesTheOrdinarySessionExpiry() async throws {
        for edit in [false, true] {
            let (model, transport) = try harness()
            if edit {
                model.startEditingEntry(DiaryFixture.entry())
                model.editEntryTitle = "Aggiornamento sintetico"
            } else {
                model.newEntryEditorDocument = .load(html: "<p>Nuova voce sintetica</p>")
            }
            transport.readStatus = 401
            if edit { await model.updateEditingEntry() } else { await model.createEntryForSelectedPatient() }
            XCTAssertEqual(transport.writes.count, 1, "The save was acknowledged before the unauthorized read.")
            XCTAssertEqual(model.connectionState, .sessionExpired)
            XCTAssertEqual(model.navigationAvailability, .locked)
            XCTAssertFalse(model.canCreateEntry)
            XCTAssertFalse(model.canUpdateEditingEntry)
            let count = transport.requests.count
            if edit { await model.updateEditingEntry() } else { await model.createEntryForSelectedPatient() }
            XCTAssertEqual(transport.requests.count, count, "An expired session must not dispatch another write.")
        }
    }

    @MainActor
    private func mobileScenario(visitDate: Date? = nil, persistenceFailure: DiaryMobilePersistenceFailure? = nil,
                                unlocker: DiaryMobileUnlock? = nil) async throws -> (PairedPatientsWorkspaceModel, DiarySaveTransport, UUID) {
        let (model, transport) = try harness(mobile: true, persistenceFailure: persistenceFailure, unlocker: unlocker)
        let coordinator = try XCTUnwrap(model.mobileVisit)
        await coordinator.prepare()
        let id = try XCTUnwrap(coordinator.vault.selected?.id)
        coordinator.vault.saveNote("Appunto clinico sintetico durevole", for: try XCTUnwrap(coordinator.vault.selectedNote?.id))
        if let visitDate { coordinator.vault.setVisitDate(visitDate, for: try XCTUnwrap(coordinator.vault.selectedNote?.id)) }
        coordinator.requestOnlineReview(id)
        XCTAssertFalse(coordinator.vault.isUnlocked)
        model.password = transport.legacyPasscode
        await coordinator.authenticateAndReview()
        XCTAssertNotNil(coordinator.vault.onlineReview, coordinator.message ?? coordinator.vault.errorMessage ?? "Review assente")
        await coordinator.importNote(confirmed: true)
        XCTAssertNotNil(model.mobileVisitDraft, coordinator.vault.errorMessage ?? "Import assente")
        return (model, transport, id)
    }

    @MainActor
    private func reviewedVisit() async throws -> (PairedPatientsWorkspaceModel, DiarySaveTransport, MobileVisitProductCoordinator, UUID) {
        let (model, transport) = try harness(mobile: true)
        let coordinator = try XCTUnwrap(model.mobileVisit)
        await coordinator.prepare()
        let id = try XCTUnwrap(coordinator.vault.selected?.id)
        coordinator.vault.saveNote("Appunto clinico sintetico durevole", for: id)
        coordinator.requestOnlineReview(id)
        model.password = transport.legacyPasscode
        await coordinator.authenticateAndReview()
        XCTAssertNotNil(coordinator.vault.onlineReview, coordinator.message ?? "Review assente")
        return (model, transport, coordinator, id)
    }

    @MainActor
    func testMobileVisitRegistersInOneGestureOnlyAfterTheNoteWasRead() async throws {
        let (model, transport, coordinator, id) = try await reviewedVisit()
        await coordinator.register(id, read: false)
        XCTAssertTrue(transport.entryCreates.isEmpty)
        XCTAssertNil(model.mobileVisitDraft)
        XCTAssertNotNil(coordinator.vault.onlineReview)
        await coordinator.register(id, read: true)
        XCTAssertEqual(transport.entryCreates.count, 1)
        XCTAssertEqual(coordinator.vault.selectedNote?.id, id)
        XCTAssertEqual(coordinator.vault.selectedNote?.status, .registered)
        XCTAssertNil(coordinator.message)
        XCTAssertNil(model.mobileVisitDraft)
        await coordinator.register(id, read: true)
        XCTAssertEqual(transport.entryCreates.count, 1, "Una voce registrata non parte due volte")
    }

    @MainActor
    func testMobileVisitDirectRegistrationKeepsAnUncertainOutcomeAndRetriesTheSameText() async throws {
        let (model, transport, coordinator, id) = try await reviewedVisit()
        transport.entryCreateStatus = 503
        await coordinator.register(id, read: true)
        XCTAssertEqual(coordinator.vault.selectedNote?.status, .awaitingReceipt)
        XCTAssertFalse(coordinator.canRetry(id))
        XCTAssertTrue(coordinator.hasFreshLogin(for: id))
        await coordinator.register(id, read: true)
        XCTAssertEqual(transport.entryCreates.count, 1, "Un esito incerto si verifica prima di riprovare")
        transport.entryCreateStatus = nil
        await coordinator.reconcile(id)
        XCTAssertEqual(transport.entryCreates.count, 1)
        XCTAssertTrue(coordinator.canRetry(id))
        await coordinator.register(id, read: true)
        XCTAssertEqual(transport.entryCreates.count, 2)
        XCTAssertEqual(try json(transport.entryCreates[0]) as NSDictionary, try json(transport.entryCreates[1]) as NSDictionary)
        XCTAssertEqual(coordinator.vault.selectedNote?.status, .registered)
        XCTAssertNil(model.mobileVisitDraft)
    }

    @MainActor
    func testMobileVisitCorrectionAfterReviewNeedsANewReview() async throws {
        let (model, transport, coordinator, id) = try await reviewedVisit()
        coordinator.correct(id)
        XCTAssertNil(coordinator.vault.onlineReview)
        XCTAssertTrue(coordinator.vault.canEditNote(id))
        coordinator.vault.saveNote("Appunto corretto", for: id)
        await coordinator.register(id, read: true)
        XCTAssertTrue(transport.entryCreates.isEmpty)
        XCTAssertNil(model.mobileVisitDraft)
        XCTAssertEqual(coordinator.vault.selectedNote?.status, .notRegistered)
    }

    @MainActor
    func testMobileVisitRejectsOnlyChangedCertificateBeforeComposer() async throws {
        let (model, transport) = try harness(mobile: true)
        let coordinator = try XCTUnwrap(model.mobileVisit)
        await coordinator.prepare()
        let vault = coordinator.vault
        let id = try XCTUnwrap(vault.selected?.id)
        vault.saveNote("Sintetico", for: try XCTUnwrap(vault.selectedNote?.id))
        let binding = try vault.prepareImport(recordID: id)
        let c = binding.context
        let other = MobileVisitContext(serverURL: c.serverURL, tlsPin: String(repeating: "b", count: 64),
            pairedClientID: c.pairedClientID, pairedTokenDigest: c.pairedTokenDigest, archiveGeneration: c.archiveGeneration,
            operatorID: c.operatorID, scopeID: c.scopeID, patientID: c.patientID)
        let bad = MobileVisitImport(recordID: id, noteID: binding.noteID, revision: binding.revision, entryID: binding.entryID,
            context: other, text: binding.text, visitDate: binding.visitDate)
        XCTAssertThrowsError(try model.importMobileVisit(bad)) { XCTAssertEqual($0 as? MobileVisitError, .invalidContext) }
        XCTAssertNil(model.mobileVisitDraft)
        try model.importMobileVisit(binding)
        XCTAssertEqual(model.mobileVisitDraft, binding)
        XCTAssertTrue(transport.entryCreates.isEmpty)
    }

    @MainActor
    func testMobileVisitNewPreparationKeepsRegisteredVisitAndRejectsUnsentChanges() async throws {
        let (model, transport, id) = try await mobileScenario(visitDate: Date(timeIntervalSince1970: 1_700_000_000))
        let coordinator = try XCTUnwrap(model.mobileVisit)
        let vault = coordinator.vault
        await model.createEntryForSelectedPatient()
        let original = try XCTUnwrap(vault.retainedNotes.first { $0.id == id })
        await coordinator.prepare()
        let next = try XCTUnwrap(vault.selectedNote, vault.errorMessage ?? "")
        XCTAssertNotEqual(id, next.id)
        XCTAssertNil(next.visitDate)
        XCTAssertEqual(vault.noteText, "")
        vault.saveNote("Seconda visita", for: try XCTUnwrap(vault.selectedNote?.id))
        XCTAssertNotEqual(vault.selectedNote?.visitDate, original.visitDate)
        await coordinator.prepare()
        XCTAssertTrue(vault.errorMessage?.contains("non registrat") == true)
        XCTAssertEqual(vault.noteText, "Seconda visita")
        vault.open(id)
        XCTAssertEqual(vault.selectedNote, original)
        XCTAssertEqual(vault.noteText, "Appunto clinico sintetico durevole")
        XCTAssertEqual(transport.entryCreates.count, 1)
    }

    @MainActor
    func testMobileVisitUncertainSubmissionSurvivesClearingAndBlocksPreparation() async throws {
        let (model, transport, id) = try await mobileScenario()
        let coordinator = try XCTUnwrap(model.mobileVisit)
        transport.loseNextCreateAcknowledgement = true
        await model.createEntryForSelectedPatient()
        let vault = coordinator.vault
        vault.open(id)
        let date = try XCTUnwrap(vault.selectedNote?.visitDate)
        vault.saveNote("", for: try XCTUnwrap(vault.selectedNote?.id))
        XCTAssertEqual(vault.selectedNote?.visitDate, date)
        await coordinator.prepare()
        XCTAssertEqual(vault.errorMessage, MobileVisitError.pendingRegistration.localizedDescription)
        XCTAssertEqual(try vault.unresolvedImport(recordID: id).visitDate, date)
        XCTAssertTrue(vault.retainedNoteIDs.contains(id))
    }

    @MainActor
    func testMobileVisitRegistrationAfterAddressChange() async throws {
        let (first, transport) = try harness(mobile: true)
        let original = try XCTUnwrap(first.mobileVisit)
        await original.prepare()
        let id = try XCTUnwrap(original.vault.selected?.id)
        original.vault.saveNote("Appunto sintetico", for: try XCTUnwrap(original.vault.selectedNote?.id))
        original.lock()
        transport.endpoint = nil
        let (model, _) = try harness(mobile: true, using: transport)
        XCTAssertNotEqual(first.serverURL, model.serverURL)
        let coordinator = try XCTUnwrap(model.mobileVisit)
        coordinator.requestOnlineReview(id)
        model.password = transport.legacyPasscode
        await coordinator.authenticateAndReview()
        XCTAssertNotNil(coordinator.vault.onlineReview)
        await coordinator.importNote(confirmed: true)
        let binding = try XCTUnwrap(model.mobileVisitDraft)
        await model.createEntryForSelectedPatient()
        XCTAssertEqual(try model.mobileVisit!.vault.registration(for: binding).phase, .registered)
        XCTAssertEqual(transport.entryCreates.count, 1)
    }

    @MainActor
    func testMobileVisitPostsVisitDateInsteadOfSubmissionTime() async throws {
        let visit = "2025-12-31T22:58:00"
        let (model, transport, _) = try await mobileScenario(visitDate: ISO8601DateFormatter().date(from: visit + "Z"))
        await model.createEntryForSelectedPatient()
        let post = try XCTUnwrap(transport.entryCreates.first)
        XCTAssertTrue(try XCTUnwrap(json(post)["date"] as? String).hasPrefix(visit))
    }

    @MainActor
    func testMobileVisitRealLoginUnlockReviewImportAndOrdinaryReceipt() async throws {
        let (model, transport, id) = try await mobileScenario()
        XCTAssertTrue(model.newEntryEditorDocument.renderedHTML.contains("Appunto clinico sintetico durevole"))
        XCTAssertEqual(model.activePatientSection, .diary)
        XCTAssertEqual(transport.entryCreates.count, 0)
        let binding = try XCTUnwrap(model.mobileVisitDraft)
        await model.createEntryForSelectedPatient()
        XCTAssertEqual(transport.entryCreates.count, 1)
        let registration = try model.mobileVisit!.vault.registration(for: binding)
        XCTAssertEqual(registration.phase, .registered)
        XCTAssertEqual(registration.entryID, try json(transport.entryCreates[0])["id"] as? String)
        XCTAssertEqual(registration.acknowledgedVersion, 1)
        XCTAssertNotNil(registration.confirmedAt)
        XCTAssertEqual(model.mobileVisit!.vault.retainedNotes.first(where: { $0.id == id })?.revision, binding.revision)
        XCTAssertNil(model.mobileVisitDraft)
        XCTAssertThrowsError(try model.mobileVisit!.vault.prepareImport(recordID: id))
        await model.createEntryForSelectedPatient()
        XCTAssertEqual(transport.entryCreates.count, 1)
        XCTAssertEqual(transport.requests.filter { $0.request.url?.path == "/api/auth/native/login" }.count, 1,
            "Import and Registra reuse the newly authenticated session.")
    }

    @MainActor
    func testMobileVisitLostAckRestartReconcilesExactIDWithoutNewCreate() async throws {
        let (model, transport, id) = try await mobileScenario()
        let binding = try XCTUnwrap(model.mobileVisitDraft)
        transport.loseNextCreateAcknowledgement = true
        await model.createEntryForSelectedPatient()
        XCTAssertFalse(model.canCreateEntry)
        let vault = try XCTUnwrap(model.mobileVisit?.vault)
        vault.open(id)
        vault.setVisitDate(binding.visitDate.addingTimeInterval(-3600), for: try XCTUnwrap(vault.selectedNote?.id))
        XCTAssertEqual(vault.selectedNote?.visitDate, binding.visitDate)
        XCTAssertEqual(try model.mobileVisit!.vault.registration(for: binding).phase, .uncertain)
        await model.createEntryForSelectedPatient()
        XCTAssertEqual(transport.entryCreates.count, 1)
        model.mobileVisit?.lock()
        let (restarted, _) = try harness(mobile: true, using: transport)
        let coordinator = try XCTUnwrap(restarted.mobileVisit)
        coordinator.requestOnlineReview(id)
        restarted.password = transport.legacyPasscode
        await coordinator.authenticateAndReview()
        await coordinator.reconcile(id)
        XCTAssertEqual(try coordinator.vault.registration(for: binding).phase, .registered)
        coordinator.vault.setVisitDate(binding.visitDate.addingTimeInterval(-3600), for: try XCTUnwrap(coordinator.vault.selectedNote?.id))
        XCTAssertThrowsError(try coordinator.vault.prepareImport(recordID: id)) { XCTAssertEqual($0 as? MobileVisitError, .alreadyRegistered) }
        XCTAssertEqual(transport.entryCreates.count, 1)
        XCTAssertTrue(transport.requests.contains { $0.request.url?.lastPathComponent == binding.entryID && $0.request.httpMethod == "GET" })
    }

    @MainActor
    func testMobileVisitConfirmedAbsenceAllowsOnlyExplicitIdenticalPayloadRetry() async throws {
        let date = try XCTUnwrap(ISO8601DateFormatter().date(from: "2025-12-31T22:58:00Z"))
        let (model, transport, id) = try await mobileScenario(visitDate: date)
        transport.writeStatus = 503
        await model.createEntryForSelectedPatient()
        XCTAssertFalse(model.canCreateEntry)
        XCTAssertEqual(try model.mobileVisit!.vault.unresolvedImport(recordID: id).visitDate, date)
        transport.writeStatus = nil
        await model.mobileVisit!.reconcile(id)
        XCTAssertEqual(transport.entryCreates.count, 1, "404 reconciliation itself cannot write")
        XCTAssertTrue(model.mobileVisit?.message?.contains("riprovare") == true, model.mobileVisit?.message ?? "")
        XCTAssertTrue(model.canCreateEntry)
        await model.createEntryForSelectedPatient()
        XCTAssertEqual(transport.entryCreates.count, 2)
        XCTAssertEqual(try json(transport.entryCreates[0]) as NSDictionary, try json(transport.entryCreates[1]) as NSDictionary,
            "ID, timestamp and every sealed field must stay byte-identical.")
        XCTAssertNil(model.mobileVisitDraft)
    }

    @MainActor
    func testMobileVisit404AfterRestartPreservesBodylessOrdinaryDrafts() async throws {
        for occupiedField in ["title", "attachments", "transcript"] {
            let (model, transport, binding) = try await mobileUncertainRestart()
            switch occupiedField {
            case "title": model.newEntryTitle = "Titolo sintetico da conservare"
            case "attachments": model.newEntryAttachmentIds = ["synthetic-attachment"]
            default: model.newEntryVisitTranscript = "Trascrizione sintetica da conservare"
            }
            let title = model.newEntryTitle
            let attachments = model.newEntryAttachmentIds
            let transcript = model.newEntryVisitTranscript
            XCTAssertTrue(model.newEntryEditorDocument.isEffectivelyEmpty)
            do {
                try await model.reconcileMobileVisit(binding)
                XCTFail("404 must reject an occupied \(occupiedField) draft before restoring the frozen payload")
            } catch {
                XCTAssertEqual(error as? MobileVisitError, .occupied)
            }
            XCTAssertEqual(model.newEntryTitle, title, occupiedField)
            XCTAssertEqual(model.newEntryAttachmentIds, attachments, occupiedField)
            XCTAssertEqual(model.newEntryVisitTranscript, transcript, occupiedField)
            XCTAssertTrue(model.newEntryEditorDocument.isEffectivelyEmpty, occupiedField)
            XCTAssertNil(model.mobileVisitDraft, occupiedField)
            XCTAssertEqual(try model.mobileVisit!.vault.registration(for: binding).phase, .uncertain,
                           "Rejected reconciliation must retain its recoverable phase: \(occupiedField)")
            XCTAssertEqual(transport.entryCreates.count, 1, "Reconciliation cannot submit another entry")
        }
    }

    @MainActor
    func testMobileVisit404OccupiedBodyCanRecoverAfterComposerIsCleared() async throws {
        let (model, transport, binding) = try await mobileUncertainRestart()
        let ordinaryDraft = ClinicalRichTextEditorDocument.load(html: "<p>Altra bozza sintetica</p>")
        model.newEntryEditorDocument = ordinaryDraft
        do {
            try await model.reconcileMobileVisit(binding)
            XCTFail("An unrelated body must prevent restoration")
        } catch {
            XCTAssertEqual(error as? MobileVisitError, .occupied)
        }
        XCTAssertEqual(model.newEntryEditorDocument, ordinaryDraft)
        XCTAssertNil(model.mobileVisitDraft)
        XCTAssertEqual(try model.mobileVisit!.vault.registration(for: binding).phase, .uncertain,
                       "A rejected restore cannot consume the uncertain registration")

        model.newEntryEditorDocument = ClinicalRichTextEditorDocument()
        do {
            try await model.reconcileMobileVisit(binding)
        } catch {
            XCTFail("After the unrelated draft is cleared, the same canonical 404 must remain recoverable: \(error)")
        }
        XCTAssertEqual(model.mobileVisitDraft?.entryID, binding.entryID)
        XCTAssertTrue(model.canCreateEntry)
        XCTAssertEqual(transport.entryCreates.count, 1, "Restoration waits for an explicit Registra")
        await model.createEntryForSelectedPatient()
        XCTAssertEqual(transport.entryCreates.count, 2)
        if transport.entryCreates.count == 2 {
            XCTAssertEqual(try json(transport.entryCreates[0]) as NSDictionary,
                           try json(transport.entryCreates[1]) as NSDictionary)
        }
    }

    @MainActor
    func testMobileVisitSuccessfulAckReconciliationPreservesLaterComposerEdits() async throws {
        let (model, transport, _) = try await mobileScenario()
        let binding = try XCTUnwrap(model.mobileVisitDraft)
        transport.loseNextCreateAcknowledgement = true
        await model.createEntryForSelectedPatient()
        XCTAssertEqual(try model.mobileVisit!.vault.registration(for: binding).phase, .uncertain)
        let editedTitle = "Titolo sintetico corretto dopo l’invio"
        let editedDocument = ClinicalRichTextEditorDocument.load(html: "<p>Correzione sintetica successiva all’ACK perso</p>")
        model.newEntryTitle = editedTitle
        model.newEntryEditorDocument = editedDocument
        model.newEntryAttachmentIds = ["synthetic-later-attachment"]
        model.newEntryVisitTranscript = "Trascrizione sintetica successiva"
        model.startEditingEntry(DiaryFixture.entry())
        model.editEntryTitle = "Modifica sintetica ancora aperta"
        let editingDocument = model.editEntryEditorDocument

        try await model.reconcileMobileVisit(binding)

        XCTAssertEqual(try model.mobileVisit!.vault.registration(for: binding).phase, .registered)
        XCTAssertEqual(model.newEntryTitle, editedTitle)
        XCTAssertEqual(model.newEntryEditorDocument, editedDocument)
        XCTAssertEqual(model.newEntryAttachmentIds, ["synthetic-later-attachment"])
        XCTAssertEqual(model.newEntryVisitTranscript, "Trascrizione sintetica successiva")
        XCTAssertEqual(model.editingEntryId, "entry-a")
        XCTAssertEqual(model.editEntryTitle, "Modifica sintetica ancora aperta")
        XCTAssertEqual(model.editEntryEditorDocument, editingDocument)
        XCTAssertEqual(transport.entryCreates.count, 1, "Confirmation must not resend a locally modified draft")
    }

    @MainActor
    func testMobileVisit404RetrySurvivesBackgroundAndRestartBeforeRegistra() async throws {
        let (model, transport, binding) = try await mobileUncertainRestart()
        try await model.reconcileMobileVisit(binding)
        XCTAssertTrue(model.canCreateEntry)
        XCTAssertEqual(try model.mobileVisit!.vault.registration(for: binding).phase, .draft)
        model.mobileVisit?.lock()

        let (restarted, _) = try harness(mobile: true, using: transport)
        let coordinator = try XCTUnwrap(restarted.mobileVisit)
        coordinator.requestOnlineReview(binding.recordID)
        restarted.password = transport.legacyPasscode
        await coordinator.authenticateAndReview()
        XCTAssertNotNil(coordinator.vault.onlineReview, coordinator.message ?? "Review assente")
        await coordinator.reconcile(binding.recordID)
        XCTAssertTrue(coordinator.message?.contains("riprovare") == true, coordinator.message ?? "")
        XCTAssertEqual(coordinator.message, coordinator.vault.statusMessage)
        XCTAssertEqual(restarted.mobileVisitDraft?.entryID, binding.entryID)
        XCTAssertTrue(restarted.canCreateEntry)
        XCTAssertEqual(transport.entryCreates.count, 1, "Restart and reconciliation cannot send automatically")
    }

    @MainActor
    func testMobileVisitOnlineReviewPreservesAnExistingOrdinaryComposer() async throws {
        let (model, transport, id) = try await mobileScenario()
        let coordinator = try XCTUnwrap(model.mobileVisit)
        coordinator.lock()
        let title = "Altra bozza ordinaria sintetica"
        let document = ClinicalRichTextEditorDocument.load(html: "<p>Contenuto ordinario da conservare durante l’accesso</p>")
        model.newEntryTitle = title
        model.newEntryEditorDocument = document
        model.newEntryAttachmentIds = ["synthetic-ordinary-attachment"]
        model.newEntryVisitTranscript = "Trascrizione ordinaria sintetica"
        model.startEditingEntry(DiaryFixture.entry())
        let loginCount = transport.requests.filter { $0.request.url?.path == "/api/auth/native/login" }.count

        coordinator.requestOnlineReview(id)
        model.password = transport.legacyPasscode
        await coordinator.authenticateAndReview()

        XCTAssertEqual(model.newEntryTitle, title)
        XCTAssertEqual(model.newEntryEditorDocument, document)
        XCTAssertEqual(model.newEntryAttachmentIds, ["synthetic-ordinary-attachment"])
        XCTAssertEqual(model.newEntryVisitTranscript, "Trascrizione ordinaria sintetica")
        XCTAssertEqual(model.editingEntryId, "entry-a")
        XCTAssertFalse(coordinator.needsAuthentication)
        XCTAssertEqual(transport.requests.filter { $0.request.url?.path == "/api/auth/native/login" }.count, loginCount)
        XCTAssertEqual(transport.entryCreates.count, 0, "Opening the online review cannot register an entry")
    }

    @MainActor
    func testMobileVisit404NeverOverwritesChangesOnTheSameBinding() async throws {
        for field in ["title", "body", "attachments", "transcript", "edit"] {
            let (model, transport, _) = try await mobileScenario()
            let binding = try XCTUnwrap(model.mobileVisitDraft)
            transport.writeStatus = 503
            await model.createEntryForSelectedPatient()
            transport.writeStatus = nil
            let registration = try model.mobileVisit!.vault.registration(for: binding)
            switch field {
            case "title": model.newEntryTitle += " modificato"
            case "body": model.newEntryEditorDocument = .load(html: "<p>Modifica sintetica locale</p>")
            case "attachments": model.newEntryAttachmentIds = ["synthetic-local-attachment"]
            case "transcript": model.newEntryVisitTranscript = "Trascrizione sintetica locale"
            default: model.startEditingEntry(DiaryFixture.entry())
            }
            let title = model.newEntryTitle
            let document = model.newEntryEditorDocument
            let attachments = model.newEntryAttachmentIds
            let transcript = model.newEntryVisitTranscript
            do { try await model.reconcileMobileVisit(binding); XCTFail("Occupied \(field) must survive the 404") }
            catch { XCTAssertEqual(error as? MobileVisitError, .occupied) }
            XCTAssertEqual(model.newEntryTitle, title, field)
            XCTAssertEqual(model.newEntryEditorDocument, document, field)
            XCTAssertEqual(model.newEntryAttachmentIds, attachments, field)
            XCTAssertEqual(model.newEntryVisitTranscript, transcript, field)
            XCTAssertEqual(model.isEditingEntry, field == "edit")
            XCTAssertEqual(try model.mobileVisit!.vault.registration(for: binding), registration)
            XCTAssertEqual(transport.entryCreates.count, 1)
        }
    }

    @MainActor
    func testMobileVisit404RejectsFrozenPlaceholdersBeforeRetry() async throws {
        for (title, content) in [
            ("[LOCKED DATA]", "<p>Testo sintetico da conservare</p>"),
            ("Titolo sintetico", " \tContenuto cifrato non leggibile con la chiave di questa sessione.\n"),
            ("Titolo sintetico", "<p><strong>[LOCKED</strong> DATA]</p>")
        ] {
            let (model, transport, binding) = try await mobileUncertainRestart(title: title, content: content)
            let store = MobileVisitStore(directory: try XCTUnwrap(transport.mobileDirectory))
            let saved = try Data(contentsOf: store.fileURL)
            let first = try XCTUnwrap(transport.entryCreates.first)
            XCTAssertEqual(try decrypted(first, "title"), title)
            XCTAssertEqual(try decrypted(first, "content"), content)
            do {
                try await model.reconcileMobileVisit(binding)
                XCTFail("Restored a frozen placeholder in \(model.newEntryTitle) / \(model.newEntryEditorDocument.renderedHTML)")
            } catch { XCTAssertEqual(error as? MobileVisitError, .corrupt) }
            XCTAssertNil(model.mobileVisitDraft)
            XCTAssertTrue(model.newEntryTitle.isEmpty)
            XCTAssertTrue(model.newEntryEditorDocument.blocks.isEmpty)
            XCTAssertFalse(model.canCreateEntry)
            await model.createEntryForSelectedPatient()
            XCTAssertEqual(transport.entryCreates.count, 1)
            XCTAssertEqual(try model.mobileVisit!.vault.registration(for: binding).phase, .uncertain)
            XCTAssertEqual(try Data(contentsOf: store.fileURL), saved)
        }
    }

    @MainActor
    func testMobileVisit404PreservesQuotedPlaceholdersOnExplicitRetry() async throws {
        let title = "Citazione di [LOCKED DATA]"
        let content = "<p>[LOCKED DATA]</p><p>Segue un altro paragrafo sintetico.</p>"
        let (model, transport, binding) = try await mobileUncertainRestart(title: title, content: content)
        try await model.reconcileMobileVisit(binding)
        XCTAssertEqual(model.newEntryTitle, title)
        XCTAssertEqual(model.newEntryEditorDocument.renderedHTML, content)
        XCTAssertTrue(model.canCreateEntry)
        XCTAssertEqual(transport.entryCreates.count, 1)
        await model.createEntryForSelectedPatient()
        XCTAssertEqual(transport.entryCreates.count, 2)
        XCTAssertEqual(try json(XCTUnwrap(transport.entryCreates.first)) as NSDictionary,
                       try json(XCTUnwrap(transport.entryCreates.last)) as NSDictionary)
        XCTAssertEqual(try model.mobileVisit!.vault.registration(for: binding).phase, .registered)
    }

    @MainActor
    func testMobileVisitConfirmedPlaceholderDoesNotBecomeANewDraft() async throws {
        let (model, transport, _) = try await mobileScenario()
        let binding = try XCTUnwrap(model.mobileVisitDraft)
        model.newEntryTitle = "[LOCKED DATA]"
        transport.loseNextCreateAcknowledgement = true
        await model.createEntryForSelectedPatient()
        try await model.reconcileMobileVisit(binding)
        XCTAssertEqual(try model.mobileVisit!.vault.registration(for: binding).phase, .registered)
        XCTAssertNil(model.mobileVisitDraft)
        XCTAssertFalse(model.canCreateEntry)
        await model.createEntryForSelectedPatient()
        XCTAssertEqual(transport.entryCreates.count, 1)
    }

    @MainActor
    func testMobileVisit404DecodesEveryFrozenFieldBeforeEnablingRetry() async throws {
        for (field, value) in [
            ("title", "ENC:unreadable"), ("content", "ENC:unreadable"), ("attachments", "ENC:unreadable"),
            ("title", " [LOCKED DATA]\n"), ("content", "[LOCKED DATA]")
        ] {
            let (model, transport, binding) = try await mobileUncertainRestart()
            let store = MobileVisitStore(directory: try XCTUnwrap(transport.mobileDirectory))
            let original = try store.read(key: DiaryFixture.key)
            var unreadable = original
            let frozen = try XCTUnwrap(original.first?.registrations?.first?.payload)
            unreadable[0].registrations![0].payload = MobileVisitEntryPayload(.init(
                id: frozen.id, type: frozen.type, title: field == "title" ? value : frozen.title,
                date: frozen.date, content: field == "content" ? value : frozen.content,
                attachmentReferences: HomeBaseSealedEntryAttachmentReferences(encodedValue: field == "attachments" ? value : frozen.attachments)))
            model.mobileVisit!.vault.lock()
            try store.write(unreadable, key: DiaryFixture.key)
            await model.mobileVisit!.vault.unlock()
            do { try await model.reconcileMobileVisit(binding); XCTFail("Unreadable \(field) must reject restoration") }
            catch { XCTAssertEqual(error as? MobileVisitError, .corrupt) }
            XCTAssertEqual(try model.mobileVisit!.vault.registration(for: binding).phase, .uncertain)
            XCTAssertNil(model.mobileVisitDraft)
            XCTAssertTrue(model.newEntryEditorDocument.blocks.isEmpty)
            XCTAssertEqual(try store.read(key: DiaryFixture.key).first?.registrations?.first?.phase, .uncertain)
            model.mobileVisit!.vault.lock()
            try store.write(original, key: DiaryFixture.key)
            await model.mobileVisit!.vault.unlock()
            try await model.reconcileMobileVisit(binding)
            XCTAssertEqual(model.mobileVisitDraft?.entryID, binding.entryID)
            XCTAssertTrue(model.canCreateEntry)
            XCTAssertEqual(transport.entryCreates.count, 1)
        }
    }

    @MainActor
    func testMobileVisit404PersistenceFailureBeforePresentationCanRecoverAfterRestart() async throws {
        let failure = DiaryMobilePersistenceFailure()
        let (model, transport, id) = try await mobileScenario(persistenceFailure: failure)
        let binding = try XCTUnwrap(model.mobileVisitDraft)
        transport.writeStatus = 503
        await model.createEntryForSelectedPatient()
        transport.writeStatus = nil
        failure.fail = true
        do { try await model.reconcileMobileVisit(binding); XCTFail("Failed retry persistence must be reported") }
        catch { XCTAssertEqual(error as? MobileVisitError, .storage) }
        XCTAssertEqual(try model.mobileVisit!.vault.registration(for: binding).phase, .uncertain)
        failure.fail = false
        model.mobileVisit?.lock()
        let (restarted, _) = try harness(mobile: true, using: transport, persistenceFailure: failure)
        let coordinator = try XCTUnwrap(restarted.mobileVisit)
        coordinator.requestOnlineReview(id)
        restarted.password = transport.legacyPasscode
        await coordinator.authenticateAndReview()
        try await restarted.reconcileMobileVisit(binding)
        XCTAssertTrue(restarted.canCreateEntry)
        XCTAssertEqual(transport.entryCreates.count, 1)
        await restarted.createEntryForSelectedPatient()
        XCTAssertEqual(transport.entryCreates.count, 2)
        XCTAssertEqual(try json(transport.entryCreates[0]) as NSDictionary, try json(transport.entryCreates[1]) as NSDictionary)
    }

    @MainActor
    func testMobileVisitReviewRejectsDraftCreatedBeforeAuthenticationStarts() async throws {
        let (model, transport, id) = try await mobileScenario()
        let coordinator = try XCTUnwrap(model.mobileVisit)
        coordinator.lock()
        coordinator.requestOnlineReview(id)
        XCTAssertTrue(coordinator.needsAuthentication)
        model.newEntryType = .visit
        let count = transport.requests.count
        model.password = transport.legacyPasscode
        await coordinator.authenticateAndReview()
        XCTAssertEqual(transport.requests.count, count)
        XCTAssertEqual(model.newEntryType, .visit)
        XCTAssertFalse(coordinator.vault.isUnlocked)
        XCTAssertNil(coordinator.vault.onlineReview)
        XCTAssertTrue(coordinator.message?.contains("bozza") == true)
    }

    @MainActor
    func testMobileVisitReviewRejectsDraftCreatedWhileLoginIsPending() async throws {
        let (model, transport, id) = try await mobileScenario()
        let coordinator = try XCTUnwrap(model.mobileVisit)
        coordinator.lock()
        coordinator.requestOnlineReview(id)
        model.password = transport.legacyPasscode
        let started = transport.holdNext(method: "POST", suffix: "/api/auth/native/login")
        let login = Task { await coordinator.authenticateAndReview() }
        await fulfillment(of: [started], timeout: 3)
        model.newEntryTitle = "Bozza sintetica durante accesso"
        transport.release()
        await login.value
        XCTAssertEqual(model.newEntryTitle, "Bozza sintetica durante accesso")
        XCTAssertFalse(coordinator.vault.isUnlocked)
        XCTAssertNil(coordinator.vault.onlineReview)
        XCTAssertTrue(coordinator.message?.contains("bozza") == true)
        XCTAssertTrue(transport.requests.contains { $0.request.url?.path == "/api/auth/native/logout" })
        XCTAssertEqual(transport.entryCreates.count, 0)
        XCTAssertEqual(model.password, "")
    }

    @MainActor
    func testMobileVisitPatientSelectionPreservesExistingComposer() async throws {
        for editing in [false, true] {
            let (model, transport) = try harness(mobile: true)
            await model.loadPatients()
            await model.loadPatient(try XCTUnwrap(model.patients.first))
            let coordinator = try XCTUnwrap(model.mobileVisit)
            await coordinator.prepare()
            let context = try XCTUnwrap(coordinator.vault.selected?.context)
            if editing {
                model.startEditingEntry(DiaryFixture.entry())
                model.editEntryTitle = "Modifica ordinaria da conservare"
            } else {
                model.newEntryTitle = "Bozza ordinaria da conservare"
                model.newEntryEditorDocument = .load(html: "<p>Testo originale non registrato</p>")
            }
            let requests = transport.requests.count
            do { try await model.selectMobileVisitPatient(context) }
            catch { XCTAssertEqual(error as? MobileVisitError, .occupied) }
            await coordinator.selectPatient(try XCTUnwrap(model.patients.first))
            XCTAssertEqual(transport.requests.count, requests, "Selecting the same chart must not reload it")
            if editing {
                XCTAssertTrue(model.isEditingEntry)
                XCTAssertEqual(model.editEntryTitle, "Modifica ordinaria da conservare")
            } else {
                XCTAssertEqual(model.newEntryTitle, "Bozza ordinaria da conservare")
                XCTAssertTrue(model.newEntryEditorDocument.renderedHTML.contains("Testo originale non registrato"))
            }
        }
    }

    @MainActor
    func testMobileVisitReviewSourcesCannotEraseDraftCreatedAfterLogin() async throws {
        let (model, transport) = try harness(mobile: true)
        let coordinator = try XCTUnwrap(model.mobileVisit)
        await coordinator.prepare()
        let id = try XCTUnwrap(coordinator.vault.selected?.id)
        coordinator.vault.saveNote("Nota locale protetta", for: try XCTUnwrap(coordinator.vault.selectedNote?.id))
        coordinator.requestOnlineReview(id)
        model.password = transport.legacyPasscode
        let started = transport.holdNext(method: "GET", suffix: "/api/auth/profile")
        let review = Task { await coordinator.authenticateAndReview() }
        await fulfillment(of: [started], timeout: 5)
        model.newEntryTitle = "Bozza creata durante la rilettura"
        model.newEntryEditorDocument = .load(html: "<p>Contenuto scritto durante le attese</p>")
        transport.release()
        await review.value
        XCTAssertEqual(model.newEntryTitle, "Bozza creata durante la rilettura")
        XCTAssertTrue(model.newEntryEditorDocument.renderedHTML.contains("Contenuto scritto durante le attese"))
        XCTAssertNil(model.selectedPatient, "The review must not navigate over a newly occupied composer")
        XCTAssertTrue(coordinator.message?.contains("bozza") == true)
        XCTAssertEqual(transport.entryCreates.count, 0)
    }

    @MainActor
    func testMobileVisitDismissalRetiresReadAndPatientNavigationWithoutClearingDraft() async throws {
        for pause in ["sources", "navigation", "navigation-without-dismissal"] {
            let (model, transport) = try harness(mobile: true)
            let coordinator = try XCTUnwrap(model.mobileVisit)
            await coordinator.prepare()
            let id = try XCTUnwrap(coordinator.vault.selected?.id)
            coordinator.vault.saveNote("Nota locale ancora da registrare", for: try XCTUnwrap(coordinator.vault.selectedNote?.id))
            coordinator.requestOnlineReview(id)
            model.password = transport.legacyPasscode
            let started = transport.holdNext(method: "GET",
                suffix: pause == "sources" ? "/api/auth/profile" : "/patients/patient-a",
                skip: pause == "sources" ? 0 : 2)
            let review = Task { await coordinator.authenticateAndReview() }
            await fulfillment(of: [started], timeout: 5)
            if pause != "navigation-without-dismissal" { coordinator.dismiss() }
            model.newEntryTitle = "Bozza successiva alla chiusura"
            model.newEntryEditorDocument = .load(html: "<p>Da preservare</p>")
            transport.release()
            await review.value
            XCTAssertEqual(model.newEntryTitle, "Bozza successiva alla chiusura", pause)
            XCTAssertTrue(model.newEntryEditorDocument.renderedHTML.contains("Da preservare"), pause)
            XCTAssertNil(model.selectedPatient, pause)
            if pause != "navigation-without-dismissal" { XCTAssertNil(coordinator.vault.onlineReview, pause) }
            XCTAssertFalse(coordinator.isWorking, pause)
            XCTAssertEqual(transport.entryCreates.count, 0)
        }
    }

    @MainActor
    func testMobileVisitDismissalDuringLoginPreservesDraftAndRetiresLateSession() async throws {
        let (model, transport) = try harness(mobile: true)
        let coordinator = try XCTUnwrap(model.mobileVisit)
        await coordinator.prepare()
        let id = try XCTUnwrap(coordinator.vault.selected?.id)
        coordinator.vault.saveNote("Nota prima dell’accesso", for: try XCTUnwrap(coordinator.vault.selectedNote?.id))
        coordinator.requestOnlineReview(id)
        model.password = transport.legacyPasscode
        let started = transport.holdNext(method: "POST", suffix: "/api/auth/native/login")
        let review = Task { await coordinator.authenticateAndReview() }
        await fulfillment(of: [started], timeout: 5)
        model.newEntryTitle = "Bozza indipendente dall’accesso"
        coordinator.dismiss()
        transport.release()
        await review.value
        XCTAssertEqual(model.newEntryTitle, "Bozza indipendente dall’accesso")
        XCTAssertFalse(coordinator.needsAuthentication)
        XCTAssertFalse(coordinator.vault.isUnlocked)
        XCTAssertNil(coordinator.vault.onlineReview)
        XCTAssertTrue(transport.requests.contains { $0.request.url?.path == "/api/auth/native/logout" })
        XCTAssertEqual(transport.entryCreates.count, 0)
    }

    @MainActor
    func testMobileVisitDismissalAfterImportKeepsExplicitRegistrationAvailable() async throws {
        let (model, transport, _) = try await mobileScenario()
        let coordinator = try XCTUnwrap(model.mobileVisit)
        let binding = try XCTUnwrap(model.mobileVisitDraft)
        let document = model.newEntryEditorDocument
        coordinator.dismiss()
        XCTAssertEqual(model.newEntryEditorDocument, document)
        XCTAssertEqual(model.mobileVisitDraft?.entryID, binding.entryID)
        await model.createEntryForSelectedPatient()
        XCTAssertEqual(transport.entryCreates.count, 1)
        XCTAssertEqual(try coordinator.vault.registration(for: binding).phase, .registered)
    }

    @MainActor
    func testMobileVisitReviewAlsoPreservesAnOrdinaryTherapyDraft() async throws {
        let (model, transport) = try harness(mobile: true)
        let coordinator = try XCTUnwrap(model.mobileVisit)
        await coordinator.prepare()
        let id = try XCTUnwrap(coordinator.vault.selected?.id)
        model.newTherapyDrugName = "Terapia sintetica non registrata"
        let requests = transport.requests.count
        coordinator.requestOnlineReview(id)
        model.password = transport.legacyPasscode
        await coordinator.authenticateAndReview()
        XCTAssertEqual(model.newTherapyDrugName, "Terapia sintetica non registrata")
        XCTAssertEqual(transport.requests.count, requests)
        XCTAssertFalse(coordinator.needsAuthentication)
        XCTAssertTrue(coordinator.message?.contains("bozza") == true)
    }

    @MainActor
    func testMobileVisitDismissalRetiresReconciliationBeforeAndAfterEntryRead() async throws {
        for pause in ["sources", "entry-404", "entry-ack"] {
            let (model, transport, binding) = try await mobileUncertainRestart(acknowledged: pause == "entry-ack")
            let coordinator = try XCTUnwrap(model.mobileVisit)
            let registration = try coordinator.vault.registration(for: binding)
            let started = transport.holdNext(method: "GET", suffix: pause == "sources" ? "/api/auth/profile" : "/entries/" + binding.entryID)
            let recovery = Task { await coordinator.reconcile(binding.recordID) }
            await fulfillment(of: [started], timeout: 5)
            coordinator.dismiss()
            model.activePatientSection = .therapies
            transport.release()
            await recovery.value
            XCTAssertEqual(try coordinator.vault.registration(for: binding), registration, pause)
            XCTAssertNil(model.mobileVisitDraft, pause)
            XCTAssertTrue(model.newEntryEditorDocument.blocks.isEmpty, pause)
            XCTAssertEqual(model.activePatientSection, .therapies, pause)
            XCTAssertNil(coordinator.message, pause)
            XCTAssertFalse(coordinator.isWorking, pause)
            XCTAssertEqual(transport.entryCreates.count, 1, pause)
        }
    }

    @MainActor
    func testMobileVisitRetiredReconciliationCannotFinishANewerRequest() async throws {
        let (model, transport, binding) = try await mobileUncertainRestart()
        let coordinator = try XCTUnwrap(model.mobileVisit)
        let started = transport.holdNext(method: "GET", suffix: "/entries/" + binding.entryID)
        let old = Task { await coordinator.reconcile(binding.recordID) }
        await fulfillment(of: [started], timeout: 5)
        let finishOld = transport.takeHeldResponse()
        coordinator.dismiss()
        let newStarted = transport.holdNext(method: "GET", suffix: "/api/auth/profile")
        let new = Task { await coordinator.reconcile(binding.recordID) }
        await fulfillment(of: [newStarted], timeout: 5)
        finishOld()
        await old.value
        XCTAssertTrue(coordinator.isWorking, "Only the new request owns the working state")
        XCTAssertNil(coordinator.message)
        XCTAssertNil(model.mobileVisitDraft)
        XCTAssertEqual(try coordinator.vault.registration(for: binding).phase, .uncertain)
        transport.release()
        await new.value
        XCTAssertFalse(coordinator.isWorking)
        XCTAssertEqual(model.mobileVisitDraft?.entryID, binding.entryID)
        XCTAssertEqual(try coordinator.vault.registration(for: binding).phase, .draft)
        XCTAssertEqual(transport.entryCreates.count, 1)
    }

    @MainActor
    private func mobileUncertainRestart(
        acknowledged: Bool = false, title: String? = nil, content: String? = nil
    ) async throws -> (PairedPatientsWorkspaceModel, DiarySaveTransport, MobileVisitImport) {
        let (original, transport, id) = try await mobileScenario()
        let binding = try XCTUnwrap(original.mobileVisitDraft)
        if let title { original.newEntryTitle = title }
        if let content { original.newEntryEditorDocument = .load(html: content) }
        if acknowledged { transport.loseNextCreateAcknowledgement = true }
        else { transport.writeStatus = 503 }
        await original.createEntryForSelectedPatient()
        XCTAssertEqual(try original.mobileVisit!.vault.registration(for: binding).phase, .uncertain)
        original.mobileVisit?.lock()
        transport.writeStatus = nil
        let (restarted, _) = try harness(mobile: true, using: transport)
        let coordinator = try XCTUnwrap(restarted.mobileVisit)
        coordinator.requestOnlineReview(id)
        restarted.password = transport.legacyPasscode
        await coordinator.authenticateAndReview()
        XCTAssertNotNil(coordinator.vault.onlineReview, coordinator.message ?? "Review assente")
        XCTAssertNil(restarted.mobileVisitDraft)
        XCTAssertEqual(try coordinator.vault.registration(for: binding).phase, .uncertain)
        return (restarted, transport, binding)
    }

    @MainActor
    func testMobileVisitWrongPatientOrChangedReadbackCannotConfirmOrRetry() async throws {
        for mutation in ["patient", "content", "version"] {
            let (model, transport, id) = try await mobileScenario()
            let binding = try XCTUnwrap(model.mobileVisitDraft)
            let started = transport.holdNext(method: "GET", suffix: "/entries/" + binding.entryID)
            let saving = Task { await model.createEntryForSelectedPatient() }
            await fulfillment(of: [started], timeout: 3)
            let sent = try XCTUnwrap(transport.entries.first)
            transport.entries = [DiaryFixture.entry(id: sent.id,
                version: mutation == "version" ? sent.version + 1 : sent.version,
                content: mutation == "content" ? "Contenuto successivo non riconciliato" : sent.content,
                title: sent.title, type: sent.type, attachments: sent.attachments,
                date: sent.date, patientID: mutation == "patient" ? "another-patient" : sent.patientId)]
            transport.release()
            await saving.value
            await model.mobileVisit!.reconcile(id)
            XCTAssertEqual(try model.mobileVisit!.vault.registration(for: binding).phase, .uncertain)
            XCTAssertFalse(model.canCreateEntry)
            await model.createEntryForSelectedPatient()
            XCTAssertEqual(transport.entryCreates.count, 1)
        }
    }

    @MainActor
    func testMobileVisitNoteRevisionAndWrongContextCannotWrite() async throws {
        let (model, transport, id) = try await mobileScenario()
        let binding = try XCTUnwrap(model.mobileVisitDraft)
        model.mobileVisit!.vault.open(id)
        model.mobileVisit!.vault.saveNote("Correzione locale successiva all’importazione", for: try XCTUnwrap(model.mobileVisit!.vault.selectedNote?.id))
        await model.createEntryForSelectedPatient()
        XCTAssertEqual(transport.entryCreates.count, 0)
        XCTAssertEqual(try model.mobileVisit!.vault.registration(for: binding).phase, .draft)
        model.ambulatoryId = "scope-b"
        XCTAssertNil(model.mobileVisitDraft)
        XCTAssertEqual(model.newEntryEditorDocument.blocks.count, 0)
        await model.createEntryForSelectedPatient()
        XCTAssertEqual(transport.entryCreates.count, 0)
    }

    @MainActor
    func testMobileVisitLateAckAfterScopeChangeRemainsUncertainAndCannotClearNewContext() async throws {
        let (model, transport, id) = try await mobileScenario()
        let binding = try XCTUnwrap(model.mobileVisitDraft)
        let started = transport.holdNext(method: "POST", suffix: "/entries")
        let saving = Task { await model.createEntryForSelectedPatient() }
        await fulfillment(of: [started], timeout: 3)
        model.ambulatoryId = "scope-b"
        transport.release()
        await saving.value
        XCTAssertNil(model.mobileVisitDraft)
        XCTAssertEqual(transport.entryCreates.count, 1)
        await model.mobileVisit!.vault.unlock()
        XCTAssertEqual(try model.mobileVisit!.vault.registration(for: binding).phase, .uncertain)
        XCTAssertTrue(model.mobileVisit!.vault.retainedNoteIDs.contains(id))
    }

    @MainActor
    func testMobileVisitModifiedAfterUnknownCannotAllocateAnotherIDBeforeReconciliation() async throws {
        let (model, transport, id) = try await mobileScenario()
        let original = try XCTUnwrap(model.mobileVisitDraft)
        transport.loseNextCreateAcknowledgement = true
        await model.createEntryForSelectedPatient()
        let vault = model.mobileVisit!.vault
        vault.open(id)
        vault.saveNote("Versione locale successiva, non ancora inviata", for: try XCTUnwrap(vault.selectedNote?.id))
        XCTAssertThrowsError(try vault.prepareImport(recordID: id))
        await model.mobileVisit!.reconcile(id)
        XCTAssertEqual(try vault.registration(for: original).phase, .registered)
        XCTAssertTrue(vault.statusMessage?.contains("modifiche successive non sono registrate") == true)
        let next = try vault.prepareImport(recordID: id)
        XCTAssertNotEqual(next.entryID, original.entryID)
        XCTAssertGreaterThan(next.revision, original.revision)
        XCTAssertEqual(transport.entryCreates.count, 1)
    }

    @MainActor
    func testMobileVisitReceiptPersistenceFailureRetainsNoteAndBlocksAnotherSend() async throws {
        let failure = DiaryMobilePersistenceFailure()
        let (model, transport) = try harness(mobile: true, persistenceFailure: failure)
        let coordinator = try XCTUnwrap(model.mobileVisit)
        await coordinator.prepare()
        let id = try XCTUnwrap(coordinator.vault.selected?.id)
        coordinator.vault.saveNote("Conservare anche se la ricevuta non è salvabile", for: try XCTUnwrap(coordinator.vault.selectedNote?.id))
        coordinator.requestOnlineReview(id)
        model.password = transport.legacyPasscode
        await coordinator.authenticateAndReview()
        await coordinator.importNote(confirmed: true)
        let binding = try XCTUnwrap(model.mobileVisitDraft)
        let started = transport.holdNext(method: "GET", suffix: "/entries/" + binding.entryID)
        let save = Task { await model.createEntryForSelectedPatient() }
        await fulfillment(of: [started], timeout: 3)
        failure.fail = true
        transport.release()
        await save.value
        XCTAssertEqual(try coordinator.vault.registration(for: binding).phase, .uncertain)
        XCTAssertFalse(model.canCreateEntry)
        XCTAssertEqual(transport.entryCreates.count, 1)
        coordinator.vault.open(id)
        XCTAssertEqual(coordinator.vault.noteText, "Conservare anche se la ricevuta non è salvabile")
        XCTAssertNil(coordinator.vault.selected, "A failed read watermark cannot authorize dossier presentation")
        await model.createEntryForSelectedPatient()
        XCTAssertEqual(transport.entryCreates.count, 1)
    }

    @MainActor
    func testMobileVisitAuthenticationCancelledByBackgroundCannotPublishLateSession() async throws {
        let (model, transport) = try harness(mobile: true)
        let coordinator = try XCTUnwrap(model.mobileVisit)
        await coordinator.prepare()
        let id = try XCTUnwrap(coordinator.vault.selected?.id)
        coordinator.vault.saveNote("Nota conservata durante l’accesso interrotto", for: try XCTUnwrap(coordinator.vault.selectedNote?.id))
        coordinator.requestOnlineReview(id)
        model.password = transport.legacyPasscode
        let started = transport.holdNext(method: "POST", suffix: "/api/auth/native/login")
        let login = Task { await coordinator.authenticateAndReview() }
        await fulfillment(of: [started], timeout: 3)
        coordinator.lock()
        transport.release()
        await login.value
        XCTAssertFalse(coordinator.vault.isUnlocked)
        XCTAssertNil(coordinator.vault.onlineReview)
        XCTAssertNil(model.operatorIdentity)
        XCTAssertEqual(model.connectionState, .sessionExpired)
        XCTAssertEqual(model.password, "")
        XCTAssertEqual(transport.entryCreates.count, 0)
        await coordinator.vault.unlock()
        coordinator.vault.open(id)
        XCTAssertEqual(coordinator.vault.noteText, "Nota conservata durante l’accesso interrotto")
    }

    @MainActor
    private func harness(mobile: Bool = false, using existing: DiarySaveTransport? = nil,
                         persistenceFailure: DiaryMobilePersistenceFailure? = nil, unlocker: DiaryMobileUnlock? = nil) throws -> (PairedPatientsWorkspaceModel, DiarySaveTransport) {
        let id = UUID().uuidString.lowercased()
        let transport = existing ?? DiarySaveTransport()
        let endpoint = transport.endpoint ?? DiarySaveURLProtocol.register(transport)
        transport.endpoint = endpoint
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpShouldSetCookies = false
        configuration.protocolClasses = [DiarySaveURLProtocol.self]
        let session = URLSession(configuration: configuration)
        let source = HomeBasePatientsClient(configuration: .init(serverURLString: endpoint.absoluteString), session: session)
        let defaults = try XCTUnwrap(UserDefaults(suiteName: "DiarySaveTests.\(id)"))
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("DiarySaveTests-\(id)")
        let store = HomeBasePairedStore(userDefaults: defaults,
            keychainReader: { _, _ in .success(nil) }, keychainWriter: { _, _, _ in .success(()) },
            keychainDeleter: { _, _ in .success(()) })
        let cache = HomeBasePatientCacheStore(cacheDirectory: directory, keyProvider: { DiaryFixture.key })
        let mobileDirectory = transport.mobileDirectory ?? directory.appendingPathComponent("visit")
        transport.mobileDirectory = mobileDirectory
        let model = PairedPatientsWorkspaceModel(pairedStore: store, cacheStore: cache, dataSourceFactory: { _ in source },
            mobileVisitStore: mobile ? MobileVisitStore(directory: mobileDirectory, afterSave: { url in
                try MobileVisitStore.protect(url)
                if persistenceFailure?.fail == true { throw MobileVisitError.storage }
            }) : nil,
            mobileVisitUnlocker: mobile ? (unlocker ?? DiaryMobileUnlock()) : nil)
        model.mobileVisitClientFactory = { source }
        if mobile { model.tlsPin = String(repeating: "a", count: 64) }
        model.serverURL = endpoint.absoluteString
        model.ambulatoryId = "scope-a"
        model.configurePairedOnlineForTests(
            credentials: .init(clientId: "diary-synthetic", clientToken: "diary-synthetic-token"),
            sessionCookie: "mediflow_session=diary-synthetic", operatorId: "operator-synthetic",
            masterKey: DiaryFixture.key, selectedPatient: DiaryFixture.patient, entries: [DiaryFixture.entry()])
        model.updateAvailableCapabilities(["network.replica.write-clinical-diary"])
        addTeardownBlock {
            transport.release()
            session.invalidateAndCancel()
            DiarySaveURLProtocol.remove(endpoint: endpoint)
            defaults.removePersistentDomain(forName: "DiarySaveTests.\(id)")
            if FileManager.default.fileExists(atPath: directory.path) { try FileManager.default.removeItem(at: directory) }
        }
        return (model, transport)
    }

    private func json(_ captured: DiaryCapturedRequest) throws -> [String: Any] {
        try XCTUnwrap(JSONSerialization.jsonObject(with: captured.body) as? [String: Any])
    }

    private func decrypted(_ captured: DiaryCapturedRequest, _ field: String) throws -> String {
        let sealed = try XCTUnwrap(try json(captured)[field] as? String)
        XCTAssertTrue(sealed.hasPrefix("ENC:"))
        return try XCTUnwrap(CryptoService.jsonDecodeString(try XCTUnwrap(CryptoService.decryptField(sealed, masterKey: DiaryFixture.key))))
    }
}

private enum DiaryFixture {
    static let key = SymmetricKey(data: Data(repeating: 19, count: 32))
    static let patient = HomeBasePatientDetail(
        id: "patient-a", firstName: "Paziente", lastName: "Sintetico", birthDate: nil, taxCode: "SYNTHETIC",
        address: nil, phone: nil, caregiver: nil, exemptions: nil, diagnoses: nil, monitoringProfile: nil,
        statusReason: nil, notes: nil, aiSummary: nil, documentInsights: nil, isAdi: false, isArchived: false,
        version: 1, ambulatoryId: "scope-a", createdAt: nil, updatedAt: nil)
    static func entry(id: String = "entry-a", version: Int = 1,
                      content: String = "<p>Voce <strong>sintetica</strong> iniziale</p>",
                      title: String = "Titolo sintetico", type: String = "note", metadata: String? = nil, attachments: String? = nil,
                      deletedAt: Date? = nil, date: Date = Date(timeIntervalSince1970: 1), patientID: String = "patient-a") -> HomeBaseEntrySummary {
        .init(id: id, patientId: patientID, type: type, title: title,
              date: date, content: content, setting: nil, metadata: metadata,
              attachments: attachments, deletedAt: deletedAt, deletionReason: nil, version: version, createdAt: nil, updatedAt: nil)
    }
}

private struct DiaryCapturedRequest {
    let request: URLRequest
    let body: Data
}

private final class DiarySaveTransport: @unchecked Sendable {
    private let lock = NSLock()
    var endpoint: URL?
    var mobileDirectory: URL?
    let legacyPasscode = String(Int.random(in: 1000...9999))
    var loseNextCreateAcknowledgement = false
    var entryCreateStatus: Int?
    private var loginCounter = 0
    private var captured: [DiaryCapturedRequest] = []
    var requests: [DiaryCapturedRequest] { lock.withLock { captured } }
    var entryCreates: [DiaryCapturedRequest] { requests.filter { $0.request.httpMethod == "POST" && $0.request.url?.path.hasSuffix("/entries") == true } }
    var writes: [DiaryCapturedRequest] { requests.filter { ["POST", "PUT"].contains($0.request.httpMethod ?? "") } }
    private var rows = [DiaryFixture.entry()]
    var entries: [HomeBaseEntrySummary] {
        get { lock.withLock { rows } }
        set { lock.withLock { rows = newValue } }
    }
    private var writeCode: Int?
    private var readCode: Int?
    var writeStatus: Int? {
        get { lock.withLock { writeCode } }
        set { lock.withLock { writeCode = newValue } }
    }
    var readStatus: Int? {
        get { lock.withLock { readCode } }
        set { lock.withLock { readCode = newValue } }
    }
    private var gate: (String, String?, Int, XCTestExpectation)?
    private var held: DiarySaveURLProtocol?
    func holdNext(method: String, suffix: String? = nil, skip: Int = 0) -> XCTestExpectation {
        lock.withLock {
            let started = XCTestExpectation(description: "Synthetic diary transport held")
            gate = (method, suffix, skip, started)
            return started
        }
    }
    func takeHeldResponse() -> () -> Void {
        let pending = lock.withLock { let value = held; held = nil; return value }
        return { [weak self] in if let pending { self?.respond(pending) } }
    }
    func release() { takeHeldResponse()() }
    func start(_ request: DiarySaveURLProtocol) {
        let shouldHold = lock.withLock {
            captured.append(.init(request: request.request, body: request.body))
            if let gate, request.request.httpMethod == gate.0,
               gate.1 == nil || request.request.url?.path.hasSuffix(gate.1!) == true {
                if gate.2 > 0 {
                    self.gate = (gate.0, gate.1, gate.2 - 1, gate.3)
                    return false
                }
                held = request
                self.gate = nil
                gate.3.fulfill()
                return true
            }
            return false
        }
        if !shouldHold { respond(request) }
    }
    private func respond(_ request: DiarySaveURLProtocol) {
        let method = request.request.httpMethod ?? "GET"
        let isWrite = method != "GET"
        let creates = method == "POST" && request.request.url?.path.hasSuffix("/entries") == true
        if let status = isWrite ? (creates ? entryCreateStatus : nil) ?? writeStatus : readStatus {
            let data = status == 409 ? Data(#"{"error":"Conflict","code":"VERSION_CONFLICT","entity":"entry","recordId":"entry-a","expectedVersion":1,"currentVersion":2,"currentUpdatedAt":null,"currentState":"present","currentSnapshot":{"id":"entry-a","patientId":"patient-a","version":2,"updatedAt":null,"deletedAt":null}}"#.utf8) : Data()
            request.complete(status: status, data: data)
            return
        }
        do {
            let encoder = JSONEncoder()
            encoder.dateEncodingStrategy = .custom { date, encoder in
                var box = encoder.singleValueContainer()
                let formatter = ISO8601DateFormatter(); formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
                try box.encode(formatter.string(from: date))
            }
            let path = request.request.url?.path ?? ""
            let data: Data
            if path == "/api/auth/check" {
                data = Data(#"{"status":"ok","isSetup":true,"unlock":{"credential":"pin"}}"#.utf8)
            } else if path == "/api/auth/native/login" {
                loginCounter += 1
                let salt = Data(repeating: 8, count: 16)
                let wrapped = CryptoService.wrapMasterKeyVersioned(DiaryFixture.key, pin: legacyPasscode, salt: salt, version: 2)!
                data = try JSONSerialization.data(withJSONObject: ["success": true, "id": "operator-synthetic", "username": "synthetic", "archiveGeneration": "archive-a",
                    "encryptedMasterKey": wrapped, "salt": salt.base64EncodedString()])
                request.complete(status: 200, data: data, cookie: "mediflow_session=diary-fresh-\(loginCounter); Path=/; Secure; HttpOnly")
                return
            } else if path == "/api/auth/profile" {
                data = Data(#"{"operation":"account-profile.read.v1","contractVersion":1,"userId":"operator-synthetic","username":"synthetic","displayName":null,"ambulatoryName":null,"profileVersion":"v1","archiveGeneration":"archive-a"}"#.utf8)
            } else if path.hasSuffix("/identity") {
                data = Data(#"{"identityModel":"paired","pairingBoundary":"separate","credentialState":"session-bound","loginMode":"explicit","operator":{"userId":"operator-synthetic","role":"admin","authChannel":"paired-native"},"scope":{"policy":"session-context","effectiveAmbulatoryId":"scope-a","source":"session-context"},"audit":{"actorType":"user","actorBinding":"session-user"},"limitations":[]}"#.utf8)
            } else if path.hasSuffix("/capabilities") {
                data = try JSONSerialization.data(withJSONObject: ["nodeId": "node-a", "operatingMode": "network-home-base", "protocolVersion": "1",
                    "capabilities": ["network.replica.readonly-patients", "network.replica.write-clinical-diary"].map {
                        ["key": $0, "status": "available", "requiresPairing": true, "description": "synthetic"] as [String: Any] }])
            } else if path.hasSuffix("/patients") {
                data = try encoder.encode([HomeBasePatientSummary(id: "patient-a", firstName: "Paziente", lastName: "Sintetico", birthDate: nil,
                    taxCode: "SYNTHETIC", isAdi: false, isArchived: false, version: 1, updatedAt: nil)])
            } else if !isWrite && path.contains("/entries/") {
                guard let entry = entries.first(where: { $0.id == request.request.url?.lastPathComponent }) else {
                    request.complete(status: 404, data: Data()); return
                }
                data = try encoder.encode(entry)
            } else if isWrite {
                let body = try JSONSerialization.jsonObject(with: request.body) as! [String: Any]
                let existing = entries.first ?? DiaryFixture.entry()
                let id = method == "POST" ? (body["id"] as! String) : existing.id
                entries = [DiaryFixture.entry(id: id, version: method == "POST" ? 1 : existing.version + 1,
                    content: body["content"] as? String ?? existing.content,
                    title: body["title"] as? String ?? existing.title,
                    type: body["type"] as? String ?? existing.type,
                    attachments: body["attachments"] as? String ?? existing.attachments,
                    date: Self.date(body["date"] as? String) ?? existing.date)]
                if method == "POST", loseNextCreateAcknowledgement {
                    loseNextCreateAcknowledgement = false
                    request.client?.urlProtocol(request, didFailWithError: URLError(.networkConnectionLost))
                    return
                }
                let acknowledgement: [String: Any] = method == "POST" ? ["id": id, "version": 1] : ["success": true]
                data = try JSONSerialization.data(withJSONObject: acknowledgement)
            } else if path.hasSuffix("/patients/patient-a") {
                data = try encoder.encode(DiaryFixture.patient)
            } else if path.hasSuffix("/entries") {
                data = try encoder.encode(entries)
            } else { data = Data("[]".utf8) }
            request.complete(status: 200, data: data)
        } catch { request.client?.urlProtocol(request, didFailWithError: error) }
    }

    private static func date(_ value: String?) -> Date? {
        guard let value else { return nil }
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter.date(from: value) ?? ISO8601DateFormatter().date(from: value)
    }

}

private final class DiarySaveURLProtocol: URLProtocol, @unchecked Sendable {
    private static let lock = NSLock()
    private static var transports: [Int: DiarySaveTransport] = [:]
    private static var nextPort = 47000
    private(set) var body = Data()
    static func register(_ transport: DiarySaveTransport) -> URL {
        lock.withLock {
            let port = nextPort
            nextPort += 1
            transports[port] = transport
            var endpoint = URLComponents()
            endpoint.scheme = "https"
            endpoint.host = "127.0.0.1"
            endpoint.port = port
            return endpoint.url!
        }
    }
    static func remove(endpoint: URL) { _ = lock.withLock { transports.removeValue(forKey: endpoint.port!) } }
    // Fail closed in URLProtocol even for unregistered requests; no network fallback.
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        let transport = Self.lock.withLock {
            guard request.url?.scheme == "https", request.url?.host == "127.0.0.1",
                  let port = request.url?.port else { return nil as DiarySaveTransport? }
            return Self.transports[port]
        }
        guard let transport else { client?.urlProtocol(self, didFailWithError: URLError(.unsupportedURL)); return }
        if let data = request.httpBody { body = data }
        else if let stream = request.httpBodyStream {
            stream.open()
            defer { stream.close() }
            var buffer = [UInt8](repeating: 0, count: 4096)
            while true {
                let count = stream.read(&buffer, maxLength: buffer.count)
                guard count > 0 else { break }
                body.append(contentsOf: buffer.prefix(count))
            }
        }
        transport.start(self)
    }
    override func stopLoading() {}
    func complete(status: Int, data: Data, cookie: String? = nil) {
        let response = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil,
                                      headerFields: ["Content-Type": "application/json"].merging(cookie.map { ["Set-Cookie": $0] } ?? [:]) { _, new in new })!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: data)
        client?.urlProtocolDidFinishLoading(self)
    }
}

@MainActor
private final class DiaryMobileUnlock: MobileVisitUnlocking {
    var failure: Error?
    var duringUnlock: (() async -> Void)?
    func unlock(createIfMissing: Bool) async throws -> SymmetricKey {
        await duringUnlock?()
        if let failure { throw failure }
        return DiaryFixture.key
    }
    func invalidate() {}
}

private final class DiaryMobilePersistenceFailure { var fail = false }
