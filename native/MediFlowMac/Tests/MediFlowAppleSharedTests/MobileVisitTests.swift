import CryptoKit
import Foundation
import MediFlowCore
import XCTest
@testable import MediFlowAppleShared

@MainActor
final class MobileVisitTests: XCTestCase {
    private var directory: URL!
    private let key = SymmetricKey(size: .bits256)
    private let instant = Date(timeIntervalSince1970: 1_800_000_000)

    override func setUp() async throws {
        directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    }

    override func tearDown() async throws {
        if FileManager.default.fileExists(atPath: directory.path) { try FileManager.default.removeItem(at: directory) }
    }

    private var store: MobileVisitStore { MobileVisitStore(directory: directory) }
    private func context(patient: String = "synthetic-patient", archive: String = "archive-a", operatorID: String = "operator-a",
                         scope: String = "scope-a", server: String = "https://localhost:3443/api/v1",
                         tlsFingerprint: String = "pin-a", client: String = "device-a", token: UInt8 = 1) -> MobileVisitContext {
        MobileVisitContext(serverURL: server, tlsPin: tlsFingerprint, pairedClientID: client, pairedTokenDigest: Data(repeating: token, count: 32),
            archiveGeneration: archive, operatorID: operatorID, scopeID: scope, patientID: patient)
    }
    private func dossier(context: MobileVisitContext? = nil, version: Int = 1, at: Date? = nil, person: MobileVisitPerson? = nil) -> MobileVisitDossier {
        let time = at ?? instant
        return MobileVisitDossier(id: UUID(), context: context ?? self.context(), patientName: "Paziente Sintetico",
            acquiredAt: time, expiresAt: time.addingTimeInterval(86_400), sections: [
                MobileVisitSection(id: "profile", source: "canonical/profile", rows: [
                    .init(id: "synthetic-patient", version: version, text: "Profilo sintetico")])
            ], omissions: ["Documenti"], person: person)
    }
    private func model(now: @escaping () -> Date) -> MobileVisitModel {
        MobileVisitModel(store: store, unlocker: VisitTestUnlock(key: key), now: now)
    }
    private func prepared() async throws -> (MobileVisitModel, UUID) {
        let model = model(now: { self.instant })
        let reader = VisitTestReader(dossier: dossier())
        await model.prepare(patientID: "synthetic-patient", online: reader, consent: true)
        return (model, try XCTUnwrap(model.selected?.id))
    }

    func testFirstWritingSurvivesMidnightAndRepeatedHourUntilImport() async throws {
        for (start, end) in [("2026-12-31T23:59:55+01:00", "2027-01-01T00:05:00+01:00"),
                             ("2026-10-25T02:45:00+02:00", "2026-10-25T02:15:00+01:00")] {
            let visit = try XCTUnwrap(ISO8601DateFormatter().date(from: start))
            var clock = visit.addingTimeInterval(-60)
            let mobile = model(now: { clock })
            await mobile.prepare(patientID: "synthetic-patient", online: VisitTestReader(dossier: dossier(at: clock)), consent: true)
            let id = try XCTUnwrap(mobile.selected?.id)
            XCTAssertNil(mobile.selectedNote?.visitDate)
            clock = visit
            mobile.saveNote("Inizio", for: try XCTUnwrap(mobile.selectedNote?.id))
            clock = try XCTUnwrap(ISO8601DateFormatter().date(from: end))
            mobile.saveNote("Fine", for: try XCTUnwrap(mobile.selectedNote?.id))
            mobile.lock()
            let reopened = model(now: { clock })
            await reopened.unlock()
            reopened.open(id)
            XCTAssertEqual(reopened.selectedNote?.visitDate, visit)
            let latest = VisitTestReader(dossier: dossier(at: clock), login: 2)
            await reopened.reviewOnline(id: id, freshLogin: { _ in latest })
            var imported: Date?
            await reopened.importReviewedNote(confirmed: true, freshLogin: { _ in latest },
                insertIntoOrdinaryComposer: { imported = $0.visitDate })
            XCTAssertEqual(imported, visit)
            try FileManager.default.removeItem(at: directory)
        }
    }

    func testEncryptedV1WithoutVisitDateAllergiesOrTherapyStatusOpensWithoutRewriting() throws {
        let oldContext: [String: Any] = ["serverURL": "https://localhost:3443/api/v1", "tlsPin": "pin-a",
            "pairedClientID": "device-a", "pairedTokenDigest": Data(repeating: 1, count: 32).base64EncodedString(),
            "archiveGeneration": "archive-a", "operatorID": "operator-a", "scopeID": "scope-a", "patientID": "synthetic-patient"]
        let section: [String: Any] = ["id": "therapies", "source": "legacy", "limitation": "Massimo 100 terapie",
            "rows": [["id": "a", "version": 1, "text": "Farmaco sintetico · Sospesa"]]]
        let copy: [String: Any] = ["id": UUID().uuidString, "context": oldContext, "patientName": "Paziente Sintetico",
            "acquiredAt": 1, "expiresAt": 86401, "sections": [section], "omissions": []]
        let note: [String: Any] = ["id": UUID().uuidString, "context": oldContext, "text": "Appunto precedente",
            "revision": 1, "updatedAt": 10]
        let record: [String: Any] = ["dossier": copy, "note": note, "lastOpenedAt": 10,
            "preparationLoginDigest": Data(repeating: 2, count: 32).base64EncodedString()]
        let bytes = try JSONSerialization.data(withJSONObject: [record])
        let sealed = try XCTUnwrap(AES.GCM.seal(bytes, using: key, authenticating: Data("MediFlow.mobile-visit.v1".utf8)).combined)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let file = directory.appendingPathComponent("visit-vault.v1")
        try sealed.write(to: file)
        let restored = try XCTUnwrap(store.read(key: key).first)
        XCTAssertEqual(restored.note.text, "Appunto precedente")
        XCTAssertNil(restored.note.visitDate)
        XCTAssertNil(restored.dossier.allergies)
        XCTAssertNil(restored.dossier.person)
        XCTAssertTrue(restored.dossier.sections[0].rows[0].isPastTherapy)
        XCTAssertEqual(try Data(contentsOf: file), sealed)
    }

    func testLegacyNoteRequiresExplicitDateAndFutureCannotBeImported() async throws {
        let (mobile, id) = try await prepared()
        mobile.saveNote("Appunto precedente", for: try XCTUnwrap(mobile.selectedNote?.id))
        mobile.lock()
        var saved = try store.read(key: key)
        saved[0].note.visitDate = nil
        try store.write(saved, key: key)
        await mobile.unlock()
        mobile.open(id)
        XCTAssertNil(mobile.selectedNote?.visitDate)
        mobile.saveNote("Riscrittura prematura", for: try XCTUnwrap(mobile.selectedNote?.id))
        XCTAssertEqual(try store.read(key: key).first?.note.text, "Appunto precedente")
        XCTAssertEqual(mobile.errorMessage, MobileVisitError.missingVisitDate.localizedDescription)
        XCTAssertThrowsError(try mobile.prepareImport(recordID: id)) { XCTAssertEqual($0 as? MobileVisitError, .missingVisitDate) }
        mobile.setVisitDate(instant.addingTimeInterval(1), for: try XCTUnwrap(mobile.selectedNote?.id))
        XCTAssertNil(mobile.selectedNote?.visitDate)
        mobile.setVisitDate(try XCTUnwrap(mobile.selectedNote?.updatedAt), for: try XCTUnwrap(mobile.selectedNote?.id))
        XCTAssertEqual(try mobile.prepareImport(recordID: id).visitDate, instant)
        let earlier = model(now: { self.instant.addingTimeInterval(-1) })
        await earlier.unlock()
        XCTAssertThrowsError(try earlier.prepareImport(recordID: id)) { XCTAssertEqual($0 as? MobileVisitError, .futureVisitDate) }
    }

    func testEmptyNoteStartsWithFreshDateEvenAfterPreparingAgain() async throws {
        let (mobile, id) = try await prepared()
        mobile.saveNote("Prima", for: try XCTUnwrap(mobile.selectedNote?.id))
        mobile.saveNote("", for: try XCTUnwrap(mobile.selectedNote?.id))
        XCTAssertNil(mobile.selectedNote?.visitDate)
        mobile.lock()
        var records = try store.read(key: key)
        records[0].note.visitDate = instant
        try store.write(records, key: key)
        let later = instant.addingTimeInterval(7200)
        let next = model(now: { later })
        await next.prepare(patientID: "synthetic-patient", online: VisitTestReader(dossier: dossier(at: later)), consent: true)
        XCTAssertEqual(next.selectedNote?.id, id)
        XCTAssertNil(next.selectedNote?.visitDate)
        next.saveNote("Nuova visita", for: try XCTUnwrap(next.selectedNote?.id))
        XCTAssertEqual(next.selectedNote?.visitDate, later)
    }

    func testUpdatedAddressRemainsReadableByPreviousVaultReader() async throws {
        let (mobile, id) = try await prepared()
        await mobile.prepare(patientID: "other", online: VisitTestReader(dossier: dossier(context: context(patient: "other"))), consent: true)
        mobile.saveNote("Da conservare", for: try XCTUnwrap(mobile.selectedNote?.id))
        let moved = context(server: "https://127.0.0.1:3456")
        await mobile.prepare(patientID: moved.patientID, online: VisitTestReader(dossier: dossier(context: moved)), consent: true)
        XCTAssertEqual(mobile.selected?.id, id)
        XCTAssertEqual(mobile.selected?.context.serverURL, moved.serverURL)
        let box = try AES.GCM.SealedBox(combined: Data(contentsOf: store.fileURL))
        let clear = try AES.GCM.open(box, using: key, authenticating: Data("MediFlow.mobile-visit.v1".utf8))
        let old = try JSONDecoder().decode([MobileVisitRecord].self, from: clear)
        XCTAssertTrue(old.allSatisfy { $0.note.context == $0.dossier.context && $0.note.context.serverURL == $0.dossier.context.serverURL })
        XCTAssertEqual(old.last?.note.text, "Da conservare")
    }

    func testInvalidNoteAddressIsRejectedEvenWithMatchingIdentity() async throws {
        _ = try await prepared()
        var saved = try store.read(key: key)
        let old = saved[0].note
        saved[0].note = MobileVisitNote(id: old.id, context: context(server: "http://localhost"), text: old.text,
                                        revision: old.revision, updatedAt: old.updatedAt)
        try store.write(saved, key: key)
        XCTAssertThrowsError(try store.read(key: key)) { XCTAssertEqual($0 as? MobileVisitError, .corrupt) }
    }

    func testClockRollbackBetweenImportAndSubmissionRejectsFutureDate() async throws {
        let (mobile, id) = try await prepared()
        mobile.saveNote("Visita", for: try XCTUnwrap(mobile.selectedNote?.id))
        let binding = try mobile.prepareImport(recordID: id)
        let earlier = model(now: { self.instant.addingTimeInterval(-1) })
        await earlier.unlock()
        XCTAssertThrowsError(try earlier.beginSubmission(binding, candidate: .init(id: binding.entryID, type: "note",
            date: binding.visitDate, content: "Testo"), composerDigest: Data())) {
            XCTAssertEqual($0 as? MobileVisitError, .futureVisitDate)
        }
        XCTAssertEqual(try earlier.registration(for: binding).phase, .draft)
    }

    func testRestartOfflineRestoresEncryptedNoteWithoutHostSession() async throws {
        let (first, id) = try await prepared()
        first.saveNote("Appunto sanitario solo sintetico", for: try XCTUnwrap(first.selectedNote?.id))
        first.lock()
        XCTAssertTrue(first.dossiers.isEmpty)
        XCTAssertEqual(first.noteText, "")
        let restarted = model(now: { self.instant.addingTimeInterval(60) })
        await restarted.unlock()
        restarted.open(id)
        XCTAssertEqual(restarted.noteText, "Appunto sanitario solo sintetico")
        XCTAssertEqual(restarted.selected?.context, context())
        XCTAssertEqual(try store.read(key: key).first?.note.revision, 1)
        let bytes = try Data(contentsOf: store.fileURL)
        for value in ["Paziente", "Appunto", "synthetic-patient", "operator-a", "archive-a"] {
            XCTAssertNil(bytes.range(of: Data(value.utf8)))
        }
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: directory.path), ["visit-vault.v1"])
        XCTAssertEqual(try store.fileURL.resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup, true)
    }

    func testTamperAndWrongKeyDenyWithoutReplacingCiphertext() async throws {
        _ = try await prepared()
        XCTAssertThrowsError(try store.read(key: SymmetricKey(size: .bits256)))
        var bytes = try Data(contentsOf: store.fileURL)
        bytes[bytes.count / 2] ^= 1
        try bytes.write(to: store.fileURL)
        XCTAssertThrowsError(try store.read(key: key))
        XCTAssertEqual(try Data(contentsOf: store.fileURL), bytes)
    }

    func testConsentAndAuthenticationDenialNeverCreateVault() async throws {
        let denied = MobileVisitModel(store: store, unlocker: VisitTestUnlock(key: nil), now: { self.instant })
        let reader = VisitTestReader(dossier: dossier())
        await denied.prepare(patientID: "synthetic-patient", online: reader, consent: false)
        XCTAssertEqual(reader.calls, 0)
        await denied.prepare(patientID: "synthetic-patient", online: reader, consent: true)
        XCTAssertFalse(store.exists)
        XCTAssertFalse(denied.isUnlocked)
        XCTAssertNil(denied.selected)
        XCTAssertNotNil(denied.errorMessage)
    }

    func testMissingKeyAfterRestartNeverRequestsReplacement() async throws {
        _ = try await prepared()
        let bytes = try Data(contentsOf: store.fileURL)
        let unlock = VisitTestUnlock(key: nil)
        let restarted = MobileVisitModel(store: store, unlocker: unlock, now: { self.instant })
        await restarted.unlock()
        XCTAssertEqual(unlock.creationRequests, [false])
        await restarted.prepare(patientID: "synthetic-patient", online: VisitTestReader(dossier: dossier()), consent: true)
        XCTAssertEqual(unlock.creationRequests, [false, false])
        XCTAssertEqual(try Data(contentsOf: store.fileURL), bytes)
    }

    func testExactExpiryAndRollbackHideDossierButAllowOwnNoteOffline() async throws {
        let (first, id) = try await prepared()
        first.saveNote("Conservare anche dopo scadenza", for: try XCTUnwrap(first.selectedNote?.id))
        first.lock()
        for time in [instant.addingTimeInterval(86_400), instant.addingTimeInterval(-1)] {
            let closed = model(now: { time })
            await closed.unlock()
            XCTAssertTrue(closed.dossiers.isEmpty)
            closed.open(id)
            XCTAssertNil(closed.selected)
            XCTAssertEqual(closed.noteText, "Conservare anche dopo scadenza")
            XCTAssertEqual(closed.selectedNote?.context, context())
            XCTAssertEqual(try store.read(key: key).first?.note.text, "Conservare anche dopo scadenza")
        }
        let recovered = model(now: { self.instant.addingTimeInterval(90_000) })
        await recovered.unlock()
        let online = VisitTestReader(dossier: dossier(at: instant.addingTimeInterval(90_000)), login: 2)
        await recovered.reviewOnline(id: id, freshLogin: { _ in online })
        XCTAssertEqual(recovered.noteText, "Conservare anche dopo scadenza")
        XCTAssertNotNil(recovered.onlineReview)
    }

    func testOpenedDossierExpiresWithoutHidingOrBlockingOwnNote() async throws {
        var time = instant
        let mobile = model(now: { time })
        await mobile.prepare(patientID: "synthetic-patient", online: VisitTestReader(dossier: dossier()), consent: true)
        mobile.saveNote("Prima della scadenza", for: try XCTUnwrap(mobile.selectedNote?.id))
        time = instant.addingTimeInterval(86_400)
        mobile.checkExpiry()
        XCTAssertNil(mobile.selected)
        XCTAssertEqual(mobile.noteText, "Prima della scadenza")
        mobile.saveNote("Dopo scadenza", for: try XCTUnwrap(mobile.selectedNote?.id))
        XCTAssertEqual(try store.read(key: key).first?.note.text, "Dopo scadenza")
    }

    func testLastOpeningWatermarkRejectsClockRollbackAfterRestart() async throws {
        let (_, id) = try await prepared()
        let later = model(now: { self.instant.addingTimeInterval(3600) })
        await later.unlock()
        later.open(id)
        later.lock()
        let rollback = model(now: { self.instant.addingTimeInterval(1800) })
        await rollback.unlock()
        rollback.open(id)
        XCTAssertNil(rollback.selected)
    }

    func testNewAddressWithSameIdentityCanReviewAndImport() async throws {
        let (mobile, id) = try await prepared()
        mobile.saveNote("Appunto sintetico", for: try XCTUnwrap(mobile.selectedNote?.id))
        let moved = VisitTestReader(dossier: dossier(context: context(server: "https://127.0.0.1:3444")), login: 2)
        await mobile.reviewOnline(id: id, freshLogin: { _ in moved })
        XCTAssertNotNil(mobile.onlineReview)
        var imported = false
        await mobile.importReviewedNote(confirmed: true, freshLogin: { _ in moved }, insertIntoOrdinaryComposer: { _ in imported = true })
        XCTAssertTrue(imported)
    }

    func testEveryContextDimensionRejectsImportAndPreservesNote() async throws {
        let (mobile, id) = try await prepared()
        mobile.saveNote("Non riassegnare", for: try XCTUnwrap(mobile.selectedNote?.id))
        for changed in [context(patient: "other"), context(archive: "other"), context(operatorID: "other"), context(scope: "other"),
                        context(server: "http://localhost:3444"), context(tlsFingerprint: "other"), context(client: "other"), context(token: 2)] {
            await mobile.reviewOnline(id: id, freshLogin: { _ in VisitTestReader(dossier: self.dossier(context: changed), login: 2) })
            XCTAssertNil(mobile.onlineReview)
            XCTAssertEqual(try store.read(key: key).first?.note.text, "Non riassegnare")
        }
    }

    func testFreshLoginRequiredEvenAfterRestartAndReconnectionDoesNotWrite() async throws {
        let (mobile, id) = try await prepared()
        mobile.saveNote("Nessun invio automatico", for: try XCTUnwrap(mobile.selectedNote?.id))
        mobile.lock()
        let restarted = model(now: { self.instant })
        await restarted.unlock()
        let sameLogin = VisitTestReader(dossier: dossier())
        await restarted.reviewOnline(id: id, freshLogin: { _ in sameLogin })
        XCTAssertEqual(sameLogin.calls, 0)
        XCTAssertNil(restarted.onlineReview)
        let fresh = VisitTestReader(dossier: dossier(), login: 2)
        await restarted.reviewOnline(id: id, freshLogin: { _ in fresh })
        var inserts = 0
        await restarted.importReviewedNote(confirmed: false, freshLogin: { _ in fresh }, insertIntoOrdinaryComposer: { _ in inserts += 1 })
        XCTAssertEqual(inserts, 0)
        XCTAssertEqual(fresh.calls, 1)
        XCTAssertEqual(try store.read(key: key).first?.note.text, "Nessun invio automatico")
    }

    func testChangedVersionsRequireReviewAndASecondReadBeforeImport() async throws {
        let (mobile, id) = try await prepared()
        mobile.saveNote("Proposta clinica sintetica", for: try XCTUnwrap(mobile.selectedNote?.id))
        let changed = VisitTestReader(dossier: dossier(version: 2), login: 2)
        await mobile.reviewOnline(id: id, freshLogin: { _ in changed })
        XCTAssertEqual(mobile.statusMessage, "Sul Mac la scheda è stata aggiornata.")
        var inserted = false
        await mobile.importReviewedNote(confirmed: true, freshLogin: { _ in VisitTestReader(dossier: self.dossier(version: 3), login: 3) },
            insertIntoOrdinaryComposer: { _ in inserted = true })
        XCTAssertFalse(inserted)
        await mobile.reviewOnline(id: id, freshLogin: { _ in changed })
        await mobile.importReviewedNote(confirmed: true, freshLogin: { _ in changed }, insertIntoOrdinaryComposer: { request in
            XCTAssertEqual(request.context, self.context())
            XCTAssertEqual(request.text, "Proposta clinica sintetica")
            inserted = true
        })
        XCTAssertTrue(inserted)
        XCTAssertEqual(try store.read(key: key).first?.note.text, "Proposta clinica sintetica")
    }

    func testDeniedOnlineAndUncertainComposerOutcomeNeverDeleteOrRetry() async throws {
        let (mobile, id) = try await prepared()
        mobile.saveNote("Persistente", for: try XCTUnwrap(mobile.selectedNote?.id))
        let reader = VisitTestReader(dossier: dossier(), login: 2)
        await mobile.reviewOnline(id: id, freshLogin: { _ in throw MobileVisitError.denied })
        XCTAssertNil(mobile.onlineReview)
        await mobile.reviewOnline(id: id, freshLogin: { _ in reader })
        var calls = 0
        await mobile.importReviewedNote(confirmed: true, freshLogin: { _ in reader }, insertIntoOrdinaryComposer: { _ in
            calls += 1
            throw URLError(.timedOut)
        })
        XCTAssertEqual(calls, 1)
        XCTAssertEqual(try store.read(key: key).first?.note.text, "Persistente")
        mobile.checkExpiry()
        XCTAssertEqual(calls, 1)
    }

    func testLateLocalUnlockAfterLockCannotRecoverPresentation() async throws {
        let (first, _) = try await prepared()
        first.saveNote("Conservato e coperto", for: try XCTUnwrap(first.selectedNote?.id))
        first.lock()
        let unlocker = VisitTestUnlock(key: key)
        unlocker.suspend = true
        let mobile = MobileVisitModel(store: store, unlocker: unlocker, now: { self.instant })
        let task = Task { await mobile.unlock() }
        while unlocker.continuation == nil { await Task.yield() }
        mobile.lock()
        unlocker.continuation?.resume()
        await task.value
        XCTAssertFalse(mobile.isUnlocked)
        XCTAssertTrue(mobile.dossiers.isEmpty)
        XCTAssertEqual(mobile.noteText, "")
        XCTAssertEqual(try store.read(key: key).first?.note.text, "Conservato e coperto")
    }

    func testLateAcquisitionAfterBackgroundCannotPublishOrPersist() async throws {
        let mobile = model(now: { self.instant })
        let reader = VisitTestReader(dossier: dossier())
        reader.suspend = true
        let task = Task { await mobile.prepare(patientID: "synthetic-patient", online: reader, consent: true) }
        while reader.continuation == nil { await Task.yield() }
        mobile.lock()
        reader.resume()
        await task.value
        XCTAssertNil(mobile.selected)
        XCTAssertFalse(mobile.isUnlocked)
        XCTAssertFalse(store.exists)
    }

    func testLateReviewAndImportAfterLogoutCannotPublishOrInsert() async throws {
        let (mobile, id) = try await prepared()
        mobile.saveNote("Conservato prima del logout", for: try XCTUnwrap(mobile.selectedNote?.id))
        let reader = VisitTestReader(dossier: dossier(), login: 2)
        reader.suspend = true
        let review = Task { await mobile.reviewOnline(id: id, freshLogin: { _ in reader }) }
        while reader.continuation == nil { await Task.yield() }
        mobile.lock()
        reader.resume()
        await review.value
        XCTAssertNil(mobile.onlineReview)
        XCTAssertEqual(mobile.noteText, "")
        await mobile.unlock()
        await mobile.reviewOnline(id: id, freshLogin: { _ in reader })
        reader.suspend = true
        var inserts = 0
        let importing = Task {
            await mobile.importReviewedNote(confirmed: true, freshLogin: { _ in reader },
                insertIntoOrdinaryComposer: { _ in inserts += 1 })
        }
        while reader.continuation == nil { await Task.yield() }
        mobile.lock()
        reader.resume()
        await importing.value
        XCTAssertEqual(inserts, 0)
        XCTAssertEqual(try store.read(key: key).first?.note.text, "Conservato prima del logout")
    }

    private func submitted(_ mobile: MobileVisitModel, _ id: UUID) throws -> (MobileVisitImport, HomeBaseEntrySummary) {
        let binding = try mobile.prepareImport(recordID: id)
        let payload = HomeBaseEntryCreatePayload(id: binding.entryID, type: "note", title: "Visita",
            date: binding.visitDate, content: "Sintetico")
        _ = try mobile.beginSubmission(binding, candidate: payload, composerDigest: Data())
        return (binding, HomeBaseEntrySummary(id: payload.id, patientId: binding.context.patientID, type: payload.type,
            title: "Visita", date: payload.date, content: payload.content, setting: nil, metadata: nil, attachments: nil,
            deletedAt: nil, deletionReason: nil, version: 1, createdAt: nil, updatedAt: nil))
    }

    private func listStatus(_ mobile: MobileVisitModel) -> MobileVisitNoteStatus? {
        mobile.closeDossier()
        return mobile.retainedNotes.first?.status
    }

    func testUncertainSubmissionStaysVisibleInListAfterEditingAndClearing() async throws {
        let (mobile, id) = try await prepared()
        XCTAssertEqual(listStatus(mobile), .empty)
        mobile.open(id)
        mobile.saveNote("Visita sintetica", for: try XCTUnwrap(mobile.selectedNote?.id))
        XCTAssertEqual(listStatus(mobile), .notRegistered)
        let (binding, _) = try submitted(mobile, id)
        XCTAssertEqual(listStatus(mobile), .awaitingReceipt)
        for text in ["Visita sintetica corretta", ""] {
            mobile.open(id)
            mobile.saveNote(text, for: try XCTUnwrap(mobile.selectedNote?.id))
            XCTAssertEqual(listStatus(mobile), .awaitingReceipt, text)
        }
        try mobile.allowExplicitRetry(binding)
        XCTAssertEqual(listStatus(mobile), .awaitingReceipt)
    }

    func testRegisteredNoteEditedLaterKeepsTheEarlierRegistrationInList() async throws {
        let (mobile, id) = try await prepared()
        mobile.saveNote("Visita sintetica", for: try XCTUnwrap(mobile.selectedNote?.id))
        let (binding, entry) = try submitted(mobile, id)
        try mobile.confirm(binding, entry: entry)
        XCTAssertEqual(listStatus(mobile), .registered)
        for text in ["Visita sintetica corretta", ""] {
            mobile.open(id)
            mobile.saveNote(text, for: try XCTUnwrap(mobile.selectedNote?.id))
            XCTAssertEqual(listStatus(mobile), .editedAfterRegistration, text)
        }
        mobile.open(id)
        mobile.saveNote("Visita sintetica corretta", for: try XCTUnwrap(mobile.selectedNote?.id))
        let (next, second) = try submitted(mobile, id)
        XCTAssertEqual(listStatus(mobile), .awaitingReceipt)
        try mobile.confirm(next, entry: second)
        XCTAssertEqual(listStatus(mobile), .registered)
    }

    func testUnlockReturnsToTheVisitThatWasOpen() async throws {
        let (_, id) = try await prepared()
        let (workspace, coordinator) = visits()
        await coordinator.unlock()
        XCTAssertNil(coordinator.vault.selectedNote)
        coordinator.vault.open(id)
        coordinator.vault.saveNote("Visita sintetica", for: id)
        for end in [coordinator.lock, coordinator.invalidateAuthority] {
            end()
            XCTAssertFalse(coordinator.vault.isUnlocked)
            XCTAssertNil(coordinator.vault.selectedNote)
            XCTAssertTrue(coordinator.vault.retainedNotes.isEmpty)
            XCTAssertTrue(coordinator.vault.noteText.isEmpty)
            end()
            await coordinator.unlock()
            XCTAssertEqual(coordinator.vault.selectedNote?.id, id)
            XCTAssertEqual(coordinator.vault.noteText, "Visita sintetica")
            XCTAssertTrue(coordinator.vault.canEditNote(id))
        }
        coordinator.closeDossier()
        coordinator.lock()
        await coordinator.unlock()
        XCTAssertNil(coordinator.vault.selectedNote)
        XCTAssertNotNil(workspace)
    }

    func testUnlockNeverReopensAVisitAlreadySent() async throws {
        let (_, id) = try await prepared()
        let (workspace, coordinator) = visits()
        await coordinator.unlock()
        coordinator.vault.open(id)
        coordinator.vault.saveNote("Visita sintetica", for: id)
        let (binding, entry) = try submitted(coordinator.vault, id)
        coordinator.vault.open(id)
        coordinator.lock()
        await coordinator.unlock()
        XCTAssertTrue(coordinator.vault.isUnlocked)
        XCTAssertNil(coordinator.vault.selectedNote)
        XCTAssertFalse(coordinator.vault.canEditNote(id))
        try coordinator.vault.confirm(binding, entry: entry)
        coordinator.vault.open(id)
        coordinator.lock()
        await coordinator.unlock()
        XCTAssertNil(coordinator.vault.selectedNote)
        XCTAssertFalse(coordinator.vault.canEditNote(id))
        XCTAssertNotNil(workspace)
    }

    private func visits() -> (PairedPatientsWorkspaceModel, MobileVisitProductCoordinator) {
        let workspace = PairedPatientsWorkspaceModel(
            pairedStore: HomeBasePairedStore(userDefaults: InMemoryUserDefaults.make(),
                keychainReader: { _, _ in .success(nil) }, keychainWriter: { _, _, _ in .success(()) },
                keychainDeleter: { _, _ in .success(()) }),
            cacheStore: HomeBasePatientCacheStore(cacheDirectory: directory.appendingPathComponent("cache"),
                keyProvider: { throw MobileVisitError.denied }))
        return (workspace, MobileVisitProductCoordinator(workspace: workspace, store: store, unlocker: VisitTestUnlock(key: key)))
    }

    func testDoubtfulWordsStopTheImportUntilSettledOrCorrected() async throws {
        let (mobile, id) = try await prepared()
        mobile.saveNote("Peso 61,9 kg, pressione 130 su 75", for: id)
        mobile.lock()
        var saved = try store.read(key: key)
        XCTAssertNil(saved[0].note.doubts)
        saved[0].note.doubts = ["61,9 kg", "130 su 75", "parole tolte"]
        try store.write(saved, key: key)
        await mobile.unlock()
        mobile.open(id)
        XCTAssertEqual(mobile.selectedNote?.doubts, ["61,9 kg", "130 su 75"])
        XCTAssertThrowsError(try mobile.prepareImport(recordID: id)) { XCTAssertEqual($0 as? MobileVisitError, .openDoubts) }
        mobile.settleDoubt("61,9 kg", for: id)
        XCTAssertEqual(mobile.selectedNote?.doubts, ["130 su 75"])
        XCTAssertEqual(mobile.text(for: id), "Peso 61,9 kg, pressione 130 su 75")
        XCTAssertThrowsError(try mobile.prepareImport(recordID: id))
        mobile.saveNote("Peso 61,9 kg, pressione 135 su 75", for: id)
        XCTAssertEqual(mobile.selectedNote?.doubts, [])
        XCTAssertEqual(try mobile.prepareImport(recordID: id).text, "Peso 61,9 kg, pressione 135 su 75")
    }

    func testChangeSinceTheCopyIsNamedInWords() {
        func copy(_ rows: [String: (Int, String)]) -> MobileVisitDossier {
            MobileVisitDossier(id: UUID(), context: context(), patientName: "Paziente Sintetico", acquiredAt: instant,
                expiresAt: instant.addingTimeInterval(86_400), sections: ["allergies", "therapies", "profile", "diary"].compactMap { id in
                    rows[id].map { MobileVisitSection(id: id, source: id, rows: [.init(id: id, version: $0.0, text: $0.1)]) }
                }, omissions: [])
        }
        let before = copy(["allergies": (1, "Lattice"), "therapies": (1, "Farmaco A"), "diary": (1, "Voce")])
        XCTAssertNil(before.changeText(since: before))
        XCTAssertEqual(copy(["allergies": (1, "Lattice"), "therapies": (2, "Farmaco B"), "diary": (2, "Voce nuova")]).changeText(since: before),
                       "Sul Mac è cambiato: terapie, diario.")
        XCTAssertEqual(copy(["allergies": (1, "Penicillina"), "therapies": (1, "Farmaco A"), "diary": (1, "Voce")]).changeText(since: before),
                       "Sul Mac è cambiato: allergie.")
        XCTAssertEqual(copy(["allergies": (2, "Lattice"), "therapies": (1, "Farmaco A"), "diary": (1, "Voce")]).changeText(since: before),
                       "Sul Mac la scheda è stata aggiornata.")
    }

    func testOnlyUnsettledNotesAwaitADecision() {
        for status in [MobileVisitNoteStatus.awaitingReceipt, .editedAfterRegistration, .notRegistered] {
            XCTAssertTrue(status.needsDecision, status.title)
        }
        for status in [MobileVisitNoteStatus.registered, .empty] { XCTAssertFalse(status.needsDecision, status.title) }
    }

    func testRewritingARegisteredNoteKeepsTheDateOfTheVisit() async throws {
        let (mobile, id) = try await prepared()
        mobile.saveNote("Visita sintetica", for: try XCTUnwrap(mobile.selectedNote?.id))
        let (binding, entry) = try submitted(mobile, id)
        try mobile.confirm(binding, entry: entry)
        let date = try XCTUnwrap(mobile.selectedNote?.visitDate)
        let corrected = model(now: { self.instant.addingTimeInterval(86_400) })
        await corrected.unlock()
        for text in ["", "Visita sintetica riscritta", "", "Visita sintetica riscritta di nuovo"] {
            corrected.open(id)
            corrected.saveNote(text, for: try XCTUnwrap(corrected.selectedNote?.id))
            XCTAssertEqual(corrected.selectedNote?.visitDate, date, text)
            XCTAssertEqual(try store.read(key: key).first?.note.visitDate, date, text)
        }
        XCTAssertEqual(try corrected.prepareImport(recordID: id).visitDate, date)
    }

    func testSentNoteAlreadyLeftWithoutDateRecoversTheDateOfTheVisit() async throws {
        for confirmed in [true, false] {
            let (mobile, id) = try await prepared()
            mobile.saveNote("Visita sintetica", for: try XCTUnwrap(mobile.selectedNote?.id))
            let date = try XCTUnwrap(mobile.selectedNote?.visitDate)
            let (binding, entry) = try submitted(mobile, id)
            if confirmed { try mobile.confirm(binding, entry: entry) }
            mobile.lock()
            var records = try store.read(key: key)
            records[0].note.text = ""
            records[0].note.visitDate = nil
            records[0].note.revision += 1
            try store.write(records, key: key)
            let next = model(now: { self.instant.addingTimeInterval(7200) })
            await next.unlock()
            next.open(id)
            next.saveNote("Visita sintetica riscritta", for: try XCTUnwrap(next.selectedNote?.id))
            XCTAssertEqual(next.selectedNote?.visitDate, date)
            XCTAssertEqual(next.noteText, "Visita sintetica riscritta")
            try store.write([], key: key)
        }
    }

    func testNoteClearedBeforeTheReceiptKeepsTheDateOfTheVisit() async throws {
        let (mobile, id) = try await prepared()
        mobile.saveNote("Visita sintetica", for: try XCTUnwrap(mobile.selectedNote?.id))
        let date = try XCTUnwrap(mobile.selectedNote?.visitDate)
        let (binding, entry) = try submitted(mobile, id)
        let later = model(now: { self.instant.addingTimeInterval(7200) })
        await later.unlock()
        later.open(id)
        later.saveNote("", for: try XCTUnwrap(later.selectedNote?.id))
        XCTAssertEqual(later.selectedNote?.visitDate, date)
        try later.confirm(binding, entry: entry)
        later.open(id)
        later.saveNote("Visita sintetica riscritta", for: try XCTUnwrap(later.selectedNote?.id))
        XCTAssertEqual(later.selectedNote?.visitDate, date)
    }

    func testListStatusTitles() {
        XCTAssertEqual([MobileVisitNoteStatus.awaitingReceipt, .registered, .editedAfterRegistration, .notRegistered, .empty].map(\.title),
            ["Invio da verificare", "Registrata", "Modificata dopo la registrazione", "Appunto non registrato", "Nessun appunto"])
    }

    func testPreviewNormalizesSpacesAndStopsAtTheLastWholeWord() async throws {
        let (mobile, _) = try await prepared()
        let ninety = Array(repeating: "parola", count: 12).joined(separator: " ") + " finale"
        XCTAssertEqual(ninety.count, 90)
        for (text, expected) in [
            (String(repeating: " \n", count: 60) + "Dose\n\n  serale", "Dose serale"),
            ("Controllo a domicilio, condizioni stabili, si alimenta. Ho portato la dose serale a 18 unità.",
             "Controllo a domicilio, condizioni stabili, si alimenta. Ho portato la dose serale a 18…"),
            (ninety, ninety), (ninety + " \n ", ninety), (ninety + " e", ninety + "…"),
            (String(repeating: "a", count: 91), String(repeating: "a", count: 90) + "…"), (" \n ", "")
        ] {
            mobile.saveNote(text, for: try XCTUnwrap(mobile.selectedNote?.id))
            XCTAssertEqual(mobile.selectedNote?.preview, expected)
        }
        XCTAssertEqual(mobile.selectedNote?.status, .empty)
    }

    func testRowActionsNameThePersonAndTheVisit() async throws {
        let (mobile, _) = try await prepared()
        let day = ClinicalDatePresentation.timestamp.string(from: instant)
        XCTAssertEqual(mobile.selectedNote?.accessibilityLabel(for: "Rivedi sul Mac"),
            "Rivedi sul Mac, Paziente Sintetico, Ultima modifica \(day)")
        mobile.saveNote("Visita sintetica", for: try XCTUnwrap(mobile.selectedNote?.id))
        XCTAssertEqual(mobile.selectedNote?.accessibilityLabel(for: "Rivedi sul Mac"),
            "Rivedi sul Mac, Paziente Sintetico, Visita del \(day)")
    }

    func testSubmittedEditorRequiresExplicitReopening() async throws {
        let (mobile, id) = try await prepared()
        mobile.saveNote("Testo", for: id)
        let (binding, entry) = try submitted(mobile, id)
        XCTAssertFalse(mobile.canEditNote(id))
        try mobile.confirm(binding, entry: entry)
        XCTAssertFalse(mobile.canEditNote(id))
        mobile.open(id)
        XCTAssertTrue(mobile.canEditNote(id))
        XCTAssertEqual(mobile.reopenedSubmission, binding.entryID)
        mobile.closeDossier()
        XCTAssertNil(mobile.reopenedSubmission)
        XCTAssertFalse(mobile.canEditNote(id))
        mobile.open(id)
        mobile.lock()
        XCTAssertNil(mobile.reopenedSubmission)
        XCTAssertFalse(mobile.canEditNote(id))
    }

    func testLateDateDoesNotAuthorizeAChangedDraftUnderOnlineReview() async throws {
        let (mobile, first) = try await prepared()
        mobile.saveNote("Prima", for: first)
        let secondReader = VisitTestReader(dossier: dossier(context: context(patient: "patient-b")))
        await mobile.prepare(patientID: "patient-b", online: secondReader, consent: true)
        let second = try XCTUnwrap(mobile.selectedNote?.id)
        mobile.saveNote("Seconda", for: second)
        let current = VisitTestReader(dossier: dossier(context: context(patient: "patient-b")), login: 2)
        await mobile.reviewOnline(id: second, freshLogin: { _ in current })
        let reviewed = try XCTUnwrap(mobile.onlineReview)
        mobile.setVisitDate(instant.addingTimeInterval(-600), for: first)
        XCTAssertEqual(mobile.onlineReview, reviewed)
        XCTAssertEqual(mobile.selectedNote?.visitDate, instant)
        var inserted: MobileVisitImport?
        await mobile.importReviewedNote(confirmed: true, freshLogin: { _ in current }, insertIntoOrdinaryComposer: { inserted = $0 })
        XCTAssertEqual(inserted?.recordID, second)
        XCTAssertEqual(inserted?.visitDate, instant)
        XCTAssertEqual(try store.read(key: key).first { $0.id == first }?.note.visitDate, instant.addingTimeInterval(-600))
    }

    func testDelayedChangesCannotReviseMissingFrozenOrRegisteredNotes() async throws {
        let (mobile, first) = try await prepared()
        mobile.saveNote("Appunto originale", for: first)
        let (binding, entry) = try submitted(mobile, first)
        func reject(_ id: UUID) throws {
            let before = try Data(contentsOf: store.fileURL)
            mobile.saveNote("Dettato in ritardo", for: id)
            XCTAssertNotNil(mobile.errorMessage)
            mobile.setVisitDate(instant.addingTimeInterval(-3600), for: id)
            XCTAssertNotNil(mobile.errorMessage)
            XCTAssertEqual(try Data(contentsOf: store.fileURL), before)
        }
        try reject(first)
        try mobile.confirm(binding, entry: entry)
        try reject(first)
        await mobile.prepare(patientID: "patient-b", online: VisitTestReader(dossier: dossier(context: context(patient: "patient-b"))), consent: true)
        try reject(first)
        try reject(UUID())
        mobile.lock()
        try reject(first)
    }

    func testDelayedMatchingTextAndDateStillUpdateTheOriginalVisit() async throws {
        let (mobile, first) = try await prepared()
        mobile.saveNote("Inizio", for: first)
        await mobile.prepare(patientID: "patient-b", online: VisitTestReader(dossier: dossier(context: context(patient: "patient-b"))), consent: true)
        let second = try XCTUnwrap(mobile.selectedNote?.id)
        let date = instant.addingTimeInterval(-60)
        mobile.saveNote("Uguale", for: second)
        mobile.setVisitDate(date, for: second)
        let before = try XCTUnwrap(mobile.selectedNote)
        mobile.saveNote("Uguale", for: first)
        mobile.setVisitDate(date, for: first)
        XCTAssertEqual(mobile.selectedNote, before)
        let saved = try XCTUnwrap(store.read(key: key).first { $0.id == first })
        XCTAssertEqual(saved.note.text, "Uguale")
        XCTAssertEqual(saved.note.visitDate, date)
    }

    func testDelayedTextAndDateBelongToTheOriginalVisit() async throws {
        let (mobile, first) = try await prepared()
        mobile.saveNote("Prima persona", for: try XCTUnwrap(mobile.selectedNote?.id))
        let textFromFirst = { mobile.saveNote("Dettato della prima persona", for: first) }
        let dateFromFirst = { mobile.setVisitDate(self.instant.addingTimeInterval(-60), for: first) }
        await mobile.prepare(patientID: "patient-b", online: VisitTestReader(dossier: dossier(context: context(patient: "patient-b"))), consent: true)
        mobile.saveNote("Seconda persona", for: try XCTUnwrap(mobile.selectedNote?.id))
        let second = try XCTUnwrap(mobile.selectedNote)
        XCTAssertEqual(mobile.text(for: first), "Prima persona")
        XCTAssertEqual(mobile.text(for: second.id), "Seconda persona")
        XCTAssertEqual(mobile.text(for: UUID()), "")
        mobile.setVisitDate(instant.addingTimeInterval(60), for: second.id)
        let textWarning = try XCTUnwrap(mobile.errorMessage)
        textFromFirst()
        XCTAssertEqual(mobile.noteText, "Seconda persona")
        XCTAssertEqual(mobile.errorMessage, textWarning)
        XCTAssertEqual(mobile.text(for: first), "Dettato della prima persona")
        mobile.setVisitDate(instant.addingTimeInterval(500), for: second.id)
        let warning = try XCTUnwrap(mobile.errorMessage)
        dateFromFirst()
        XCTAssertEqual(mobile.errorMessage, warning)
        XCTAssertEqual(mobile.selectedNote, second)
        XCTAssertEqual(mobile.noteText, "Seconda persona")
        let saved = try store.read(key: key)
        XCTAssertEqual(saved.first { $0.id == first }?.note.text, "Dettato della prima persona")
        XCTAssertEqual(saved.first { $0.id == first }?.note.visitDate, instant.addingTimeInterval(-60))
        XCTAssertEqual(saved.first { $0.id == second.id }?.note.text, "Seconda persona")
        XCTAssertEqual(saved.first { $0.id == second.id }?.note.visitDate, instant)
    }

    func testPatientSwitchAndRepreparationNeverLoseOrRebaseSavedNote() async throws {
        let (mobile, id) = try await prepared()
        mobile.saveNote("Primo paziente", for: try XCTUnwrap(mobile.selectedNote?.id))
        let second = VisitTestReader(dossier: dossier(context: context(patient: "patient-b")))
        await mobile.prepare(patientID: "patient-b", online: second, consent: true)
        mobile.saveNote("Secondo paziente", for: try XCTUnwrap(mobile.selectedNote?.id))
        mobile.open(id)
        XCTAssertEqual(mobile.noteText, "Primo paziente")
        await mobile.prepare(patientID: "synthetic-patient", online: VisitTestReader(dossier: dossier(version: 2)), consent: true)
        XCTAssertEqual(try store.read(key: key).first?.dossier.revisions["profile"]?["synthetic-patient"], 1)
        XCTAssertEqual(try store.read(key: key).first?.note.text, "Primo paziente")
    }
}

@MainActor
private final class VisitTestUnlock: MobileVisitUnlocking {
    let key: SymmetricKey?
    var creationRequests: [Bool] = []
    var suspend = false
    var continuation: CheckedContinuation<Void, Never>?
    init(key: SymmetricKey?) { self.key = key }
    func unlock(createIfMissing: Bool) async throws -> SymmetricKey {
        creationRequests.append(createIfMissing)
        if suspend { await withCheckedContinuation { continuation = $0 } }
        guard let key else { throw MobileVisitError.denied }
        return key
    }
    func invalidate() {}
}

@MainActor
extension MobileVisitTests {
    func testALatePreparationNeverReplacesTheOpenVisit() async throws {
        let mobile = model(now: { self.instant })
        await mobile.prepare(patientID: "synthetic-patient", online: VisitTestReader(dossier: dossier()), consent: true)
        let open = try XCTUnwrap(mobile.selected?.id)
        mobile.closeDossier()
        let slow = VisitTestReader(dossier: dossier(context: context(patient: "synthetic-other")))
        slow.suspend = true
        let task = Task { await mobile.prepare(patientID: "synthetic-other", online: slow, consent: true) }
        while slow.continuation == nil { await Task.yield() }
        mobile.open(open)
        mobile.saveNote("Appunto in corso", for: open)
        slow.resume()
        await task.value
        XCTAssertEqual(mobile.selectedNote?.id, open)
        XCTAssertEqual(mobile.noteText, "Appunto in corso")
        XCTAssertEqual(mobile.retainedNotes.count, 2, "La copia chiesta resta comunque sul dispositivo")
        mobile.saveNote("Appunto finito", for: open)
        XCTAssertEqual(mobile.text(for: open), "Appunto finito")
    }

    func testALateReviewNeverReplacesTheOpenVisit() async throws {
        let mobile = model(now: { self.instant })
        await mobile.prepare(patientID: "synthetic-patient", online: VisitTestReader(dossier: dossier()), consent: true)
        let reviewed = try XCTUnwrap(mobile.selected?.id)
        mobile.saveNote("Appunto da rivedere", for: reviewed)
        await mobile.prepare(patientID: "synthetic-other",
            online: VisitTestReader(dossier: dossier(context: context(patient: "synthetic-other"))), consent: true)
        let open = try XCTUnwrap(mobile.selected?.id)
        for leaves in [false, true] {
            let slow = VisitTestReader(dossier: dossier(), login: 2)
            slow.suspend = true
            let task = Task { await mobile.reviewOnline(id: reviewed, freshLogin: { _ in slow }) }
            while slow.continuation == nil { await Task.yield() }
            if leaves { mobile.closeDossier() } else { mobile.open(open) }
            slow.resume()
            await task.value
            XCTAssertEqual(mobile.selectedNote?.id, leaves ? nil : open)
            XCTAssertNil(mobile.onlineReview, "Una revisione non più in vista non si può registrare")
        }
        await mobile.reviewOnline(id: reviewed, freshLogin: { _ in VisitTestReader(dossier: self.dossier(), login: 2) })
        XCTAssertEqual(mobile.selectedNote?.id, reviewed)
        XCTAssertNotNil(mobile.onlineReview)
    }
}

private final class VisitTestReader: MobileVisitOnlineReading {
    let dossier: MobileVisitDossier
    let loginDigest: Data
    var calls = 0
    var suspend = false
    var continuation: CheckedContinuation<Void, Never>?
    init(dossier: MobileVisitDossier, login: UInt8 = 1) {
        self.dossier = dossier
        self.loginDigest = Data(repeating: login, count: 32)
    }
    func acquire(patientID: String, forImport: Bool) async throws -> MobileVisitDossier {
        calls += 1
        if suspend { await withCheckedContinuation { continuation = $0 } }
        return dossier
    }
    func resume() { suspend = false; continuation?.resume(); continuation = nil }
}

extension MobileVisitTests {
    private func wireAdapter(_ fixture: VisitWireFixture) -> MobileVisitOnlineAdapter {
        VisitWireProtocol.fixture = fixture
        let config = HomeBaseConnectionConfiguration(serverURLString: "https://localhost:3443", tlsPin: "aa")
        return MobileVisitOnlineAdapter(configuration: config,
            credentials: .init(clientId: "device-a", clientToken: "synthetic-pairing-token"),
            sessionCookie: "mediflow_session=synthetic-session", operatorID: "operator-a", scopeID: "scope-a",
            masterKey: key, isCurrent: { fixture.isValid }, now: { self.instant }, clientFactory: {
                let session = URLSessionConfiguration.ephemeral
                session.protocolClasses = [VisitWireProtocol.self]
                session.urlCache = nil
                return HomeBasePatientsClient(configuration: config, session: URLSession(configuration: session))
            })
    }

    func testAllergiesIncludeReactionAndSeverityAndDistinguishUnreadableFromAbsent() async throws {
        let json = #"[{"substance":"Sostanza A","reaction":"Orticaria","severity":"severe"}]"#
        let sealed = try XCTUnwrap(CryptoService.encryptField(json, masterKey: key))
        let reported = #"[{"substance":"Sostanza A","reaction":"Orticaria","severity":"severe","attestation":{"status":"reported","by":"patient"}}]"#
        let attested = try XCTUnwrap(CryptoService.encryptField(reported, masterKey: key))
        for (raw, expected) in [(sealed, "Sostanza A · Orticaria · Grave"),
                                (attested, "Sostanza A · Riferito · paziente · Orticaria · Grave"),
                                ("ENC:invalid:unreadable", "Allergie presenti ma non leggibili"),
                                ("{}", "Allergie presenti ma non leggibili"),
                                ("[]", "Nessuna allergia registrata nella scheda")] {
            let adapter = wireAdapter(VisitWireFixture(allergies: raw))
            let result = try await adapter.acquire(patientID: "synthetic-patient", forImport: false)
            XCTAssertEqual(result.sections.first?.rows.first?.text, expected)
        }
    }

    func testPersonComesFromTheProfileAlreadyReadAndNeverInventsContacts() async throws {
        let address = try XCTUnwrap(CryptoService.encryptField("Via Inventata 12, Test", masterKey: key))
        let wire = VisitWireFixture(contacts: ["birthDate": "1947-03-14T00:00:00.000Z", "address": address,
            "phone": "ENC:invalid:unreadable", "caregiver": "Figlia, 300 0000000"])
        let copy = try await wireAdapter(wire).acquire(patientID: "synthetic-patient", forImport: false)
        let person = try XCTUnwrap(copy.person)
        XCTAssertEqual(person.address, "Via Inventata 12, Test")
        XCTAssertNil(person.phone)
        XCTAssertEqual(person.unreadable, [.phone])
        XCTAssertEqual(person.caregiverNumbers.map(\.url.absoluteString), ["tel:3000000000"])
        XCTAssertEqual(person.directions?.absoluteString, "https://maps.apple.com/?daddr=Via%20Inventata%2012%2C%20Test")
        XCTAssertEqual(person.ageText(at: instant), "79 anni")
        XCTAssertEqual(wire.requests.count, 12)
        let empty = try await wireAdapter(VisitWireFixture()).acquire(patientID: "synthetic-patient", forImport: false)
        XCTAssertEqual(empty.person, MobileVisitPerson())
        XCTAssertNil(empty.person?.directions)
        XCTAssertEqual(empty.person?.canCall, false)
    }

    func testPersonSurvivesASecondPreparationAndAnOlderCopyKeepsItsNote() async throws {
        let first = MobileVisitPerson(birthYear: 1950, address: "Via Inventata 1")
        let second = MobileVisitPerson(birthYear: 1950, address: "Via Inventata 2")
        let mobile = model(now: { self.instant })
        for person in [first, second] {
            await mobile.prepare(patientID: "synthetic-patient", online: VisitTestReader(dossier: dossier(person: person)), consent: true)
            XCTAssertEqual(try store.read(key: key).map(\.dossier.person), [person])
        }
        mobile.saveNote("Appunto", for: try XCTUnwrap(mobile.selectedNote?.id))
        var records = try store.read(key: key)
        records[0].dossier.person = nil
        try store.write(records, key: key)
        let reopened = model(now: { self.instant })
        await reopened.unlock()
        XCTAssertEqual(reopened.retainedNotes.first?.preview, "Appunto")
        XCTAssertEqual(reopened.dossiers.count, 1)
    }

    func testTheReviewShowsTheContactsReadFromTheMacEvenAfterTheCopyExpired() async throws {
        let before = MobileVisitPerson(birthYear: 1950, address: "Via Test Demo 001", phone: "00 0000 0001")
        let after = MobileVisitPerson(birthYear: 1950, address: "Via Test Demo 002", phone: "00 0000 0002")
        var clock = instant
        let mobile = model(now: { clock })
        await mobile.prepare(patientID: "synthetic-patient", online: VisitTestReader(dossier: dossier(person: before)), consent: true)
        let id = try XCTUnwrap(mobile.selectedNote?.id)
        mobile.saveNote("Appunto", for: id)
        XCTAssertEqual(mobile.selectedNote?.updated(from: mobile.onlineReview).person, before)
        for later in [60.0, 90_000] {
            clock = instant.addingTimeInterval(later)
            await mobile.reviewOnline(id: id, freshLogin: { _ in VisitTestReader(dossier: self.dossier(at: clock, person: after), login: 2) })
            XCTAssertNotNil(mobile.onlineReview)
            XCTAssertEqual(mobile.selectedNote?.updated(from: mobile.onlineReview).person, after)
        }
        let other = dossier(context: context(patient: "synthetic-other"), person: after)
        XCTAssertNotEqual(mobile.selectedNote?.updated(from: other).person, after)
        XCTAssertNotEqual(try store.read(key: key).first?.dossier.person, after)
    }

    func testPhoneNumbersAreReadFromFreeTextWithoutGuessing() {
        for (text, expected) in [("00 0000000", ["tel:000000000"]), ("00/0000000", ["tel:000000000"]),
                                 ("+39 300 0000000", ["tel:+393000000000"]),
                                 ("00 0000000 / 300 0000000", ["tel:000000000", "tel:3000000000"]),
                                 ("000000000/3000000000", ["tel:000000000", "tel:3000000000"]),
                                 ("00 0000000 - 300 0000000", ["tel:000000000", "tel:3000000000"]),
                                 ("Figlia Xone 300.000.0000; vicino 00-0000001", ["tel:3000000000", "tel:000000001"]),
                                 ("300 0000000, 300 0000000", ["tel:3000000000"]),
                                 ("Interno 12, nata il 14/03/1947", []), ("", []), ("Da chiedere", [])] {
            XCTAssertEqual(MobileVisitPhoneNumber.read(in: text).map(\.url.absoluteString), expected, text)
        }
        XCTAssertEqual(MobileVisitPhoneNumber.read(in: nil), [])
        XCTAssertEqual(MobileVisitPhoneNumber.read(in: "Casa 00 0000000.").first?.written, "00 0000000")
    }

    func testEveryAllergyWordingKeepsItsMeaning() {
        func reading(_ text: String?) -> MobileVisitAllergies {
            .init(text.map { MobileVisitSection(id: "allergies", source: "patient.allergies", rows: [.init(id: "a", version: 1, text: $0)]) })
        }
        XCTAssertEqual(reading(nil), .unknown(MobileVisitAllergies.missingText))
        XCTAssertEqual(reading(""), .unknown(MobileVisitAllergies.missingText))
        XCTAssertEqual(reading("Nessuna allergia registrata nella scheda"), .noneRecorded)
        XCTAssertEqual(reading("Allergie presenti ma non leggibili"), .unknown("Allergie presenti ma non leggibili"))
        XCTAssertEqual(reading("Allergie non ricevute dal Mac"), .unknown("Allergie non ricevute dal Mac"))
        let list = reading("Penicillina · Orticaria · Grave\nLattice")
        XCTAssertEqual(list, .list([.init(substance: "Penicillina", detail: "Orticaria, Grave"), .init(substance: "Lattice", detail: nil)]))
        XCTAssertEqual(list.names, "Penicillina, Lattice")
        XCTAssertEqual(list.spoken, "Allergie. Penicillina, Orticaria, Grave. Lattice")
    }

    func testMissingAllergiesDifferFromExplicitNullAndCannotChangeDuringAcquisition() async throws {
        for (mode, expected) in [("missing-allergies", "Allergie non ricevute dal Mac"), ("normal", "Nessuna allergia registrata nella scheda")] {
            let copy = try await wireAdapter(VisitWireFixture(mode: mode)).acquire(patientID: "synthetic-patient", forImport: false)
            XCTAssertEqual(copy.allergies?.rows.first?.text, expected)
        }
        for mode in ["vary-allergies", "omit-second"] {
            do {
                _ = try await wireAdapter(VisitWireFixture(mode: mode)).acquire(patientID: "synthetic-patient", forImport: false)
                XCTFail("Letture discordanti: \(mode)")
            } catch { XCTAssertEqual(error as? MobileVisitError, .changed) }
        }
    }

    func testChangedAllergiesRequireReviewEvenAtSameVersion() async throws {
        let mobile = model(now: { self.instant })
        let first = try await wireAdapter(VisitWireFixture()).acquire(patientID: "synthetic-patient", forImport: false)
        let second = try await wireAdapter(VisitWireFixture(allergies: #"[{"substance":"A"}]"#))
            .acquire(patientID: "synthetic-patient", forImport: true)
        XCTAssertEqual(first.revisions, second.revisions)
        XCTAssertNil(dossier().allergies)
        await mobile.prepare(patientID: "synthetic-patient", online: VisitTestReader(dossier: first), consent: true)
        mobile.saveNote("Appunto sintetico", for: try XCTUnwrap(mobile.selectedNote?.id))
        await mobile.reviewOnline(id: first.id, freshLogin: { _ in VisitTestReader(dossier: second, login: 2) })
        XCTAssertEqual(mobile.statusMessage, "Sul Mac è cambiato: allergie.")
        await mobile.importReviewedNote(confirmed: true, freshLogin: { _ in VisitTestReader(dossier: first, login: 2) },
            insertIntoOrdinaryComposer: { _ in XCTFail("Allergie cambiate dopo la rilettura") })
        XCTAssertNil(mobile.onlineReview)
    }

    func testDossierDistinguishesMissingAndUnreadableDiagnosesWithoutRepeatingNameOrLimits() async throws {
        let codes = try XCTUnwrap(CryptoService.encryptField(#"[{"code":"X","description":"Prova"}]"#, masterKey: key))
        for (value, expected) in [(nil, "Nessuna diagnosi registrata"), ("ENC:invalid:data", "Diagnosi non leggibili"),
                                  ("{}", "Diagnosi non leggibili"), (codes, "X - Prova")] {
            let adapter = wireAdapter(VisitWireFixture(diagnoses: value))
            let copy = try await adapter.acquire(patientID: "synthetic-patient", forImport: false)
            let profile = try XCTUnwrap(copy.sections.first { $0.id == "profile" }?.rows.first?.text)
            XCTAssertTrue(profile.contains(expected), profile)
            XCTAssertFalse(profile.contains(copy.patientName))
            XCTAssertFalse(copy.omissions.contains("Funzioni intelligenti"))
            XCTAssertTrue(copy.sections.allSatisfy { $0.limitation == nil })
        }
    }

    func testEveningPreparationCoversNextAfternoonButNotFollowingEvening() {
        let copy = dossier()
        XCTAssertTrue(copy.isReadable(at: instant.addingTimeInterval(21 * 3600), lastOpenedAt: instant))
        XCTAssertFalse(copy.isReadable(at: instant.addingTimeInterval(25 * 3600), lastOpenedAt: instant))
    }

    func testLimitIncludesDeletedRowsAndUnfamiliarStatusesRemainVisible() async throws {
        let copy = try await wireAdapter(VisitWireFixture(mode: "limit")).acquire(patientID: "synthetic-patient", forImport: false)
        let therapies = try XCTUnwrap(copy.sections.first { $0.id == "therapies" })
        let diary = try XCTUnwrap(copy.sections.first { $0.id == "diary" })
        XCTAssertEqual(therapies.rows.count, 99)
        XCTAssertEqual(diary.rows.count, 99)
        XCTAssertEqual(therapies.limitation, "Possono mancare altre terapie, anche in corso")
        XCTAssertEqual(diary.limitation, "Possono mancare voci più vecchie")
        let saved = try JSONDecoder().decode(MobileVisitSection.self, from: JSONEncoder().encode(therapies))
        XCTAssertEqual(saved.rows.filter { !$0.isPastTherapy }.map(\.id), ["row-0", "row-1"])
        XCTAssertTrue(saved.rows[0].text.hasSuffix("sperimentale"))
        XCTAssertTrue(saved.rows[1].text.hasSuffix("Da verificare"))
        XCTAssertTrue(saved.rows[2].text.hasSuffix("Sospesa"))
    }

    func testEarlierTherapyCopyRemainsReadableWithoutInventingALimit() throws {
        let data = Data(#"{"id":"therapies","source":"legacy","limitation":"Massimo 100 terapie","rows":[{"id":"a","version":1,"text":"A · suspended"},{"id":"b","version":2,"text":"B · Concluse"},{"id":"c","version":1,"text":"C · attiva"},{"id":"d","version":1,"text":"D · Sospesa"},{"id":"e","version":1,"text":"E · Conclusa"},{"id":"f","version":1,"text":"F · In corso"}]}"#.utf8)
        let legacy = try JSONDecoder().decode(MobileVisitSection.self, from: data)
        XCTAssertNil(legacy.limitation)
        XCTAssertEqual(legacy.rows.map(\.isPastTherapy), [true, true, false, true, true, false])
    }

    func testCanonicalAdapterAcquiresRealProfileTherapyAndDiaryWithVersionsAndNoWrites() async throws {
        let wire = VisitWireFixture()
        let adapter = wireAdapter(wire)
        let acquired = try await adapter.acquire(patientID: "synthetic-patient", forImport: true)
        XCTAssertEqual(acquired.context.archiveGeneration, "archive-a")
        XCTAssertEqual(acquired.sections.map(\.id), ["allergies", "therapies", "profile", "diary", "observations", "checkups"])
        XCTAssertEqual(acquired.revisions["therapies"]?["therapy-a"], 7)
        XCTAssertEqual(acquired.sections[1].rows.map(\.text), ["Farmaco sintetico · Dose sintetica · In corso"])
        XCTAssertEqual(acquired.revisions["diary"]?["entry-a"], 3)
        XCTAssertTrue(acquired.section("diary")!.rows[0].text.contains("campo non decifrabile"))
        XCTAssertEqual(acquired.expiresAt.timeIntervalSince(acquired.acquiredAt), 86_400)
        XCTAssertEqual(acquired.omissionText, "Esclusi dalla copia: documenti e allegati, prescrizioni.")
        XCTAssertEqual(wire.requests.count, 12)
        XCTAssertTrue(wire.requests.allSatisfy { $0.httpMethod == "GET" })
        XCTAssertTrue(wire.requests.allSatisfy { $0.value(forHTTPHeaderField: "x-mediflow-paired-client-id") == "device-a" })
        let clinical = wire.requests.filter { $0.url?.path.contains("/patients/") == true }
        XCTAssertTrue(clinical.allSatisfy { $0.value(forHTTPHeaderField: "Cache-Control") == "no-store" })
        XCTAssertTrue(clinical.allSatisfy { $0.cachePolicy == .reloadIgnoringLocalAndRemoteCacheData })
        XCTAssertTrue(clinical.allSatisfy { $0.value(forHTTPHeaderField: "Cookie")?.contains("ambulatory_id=scope-a") == true })
    }

    func testValuesKeepTheLatestWithThePreviousAndOpenCheckupsKeepTheirDay() async throws {
        let copy = try await wireAdapter(VisitWireFixture()).acquire(patientID: "synthetic-patient", forImport: false)
        XCTAssertEqual(copy.section("observations")?.rows.map(\.lines), [
            ["Peso", "61.9 kg", "Prima 62.4 kg, \(ClinicalDatePresentation.recordDay.string(from: try date("2026-10-08T09:00:00Z")))"],
            ["Pressione sistolica", "130 mmHg"],
        ])
        XCTAssertEqual(copy.revisions["observations"], ["weight-b": 2, "pressure-a": 1])
        XCTAssertEqual(copy.section("checkups")?.rows.map(\.id), ["checkup-late", "checkup-next"])
        XCTAssertEqual(copy.section("checkups")?.rows.map(\.text), ["Creatinina e potassio\nA digiuno", "Medicazione\nNota non leggibile"])
        let again = try JSONDecoder().decode(MobileVisitDossier.self, from: JSONEncoder().encode(copy))
        XCTAssertEqual(again, copy)
    }

    func testAMacWithoutValuesOrCheckupsSaysSoInsteadOfShowingNone() async throws {
        let wire = VisitWireFixture(mode: "old-mac")
        let copy = try await wireAdapter(wire).acquire(patientID: "synthetic-patient", forImport: true)
        XCTAssertNil(copy.section("observations"))
        XCTAssertNil(copy.section("checkups"))
        XCTAssertEqual(copy.omissionText, "Esclusi dalla copia: documenti e allegati, valori, controlli, prescrizioni.")
        XCTAssertEqual(wire.requests.count, 10)
        let updated = try await wireAdapter(VisitWireFixture()).acquire(patientID: "synthetic-patient", forImport: true)
        XCTAssertTrue(updated.hasSameSources(as: copy), "Una copia preparata prima dell’aggiornamento si registra ancora")
        XCTAssertTrue(copy.hasSameSources(as: updated))
    }

    func testAFailedReadOfValuesOrCheckupsStopsTheCopy() async throws {
        for mode in ["missing-observations", "missing-checkups"] {
            do {
                _ = try await wireAdapter(VisitWireFixture(mode: mode)).acquire(patientID: "synthetic-patient", forImport: false)
                XCTFail(mode)
            } catch {}
        }
    }

    func testChangedValuesAndCheckupsAskForANewReading() async throws {
        let before = try await wireAdapter(VisitWireFixture()).acquire(patientID: "synthetic-patient", forImport: false)
        let after = try await wireAdapter(VisitWireFixture(mode: "new-weight")).acquire(patientID: "synthetic-patient", forImport: true)
        XCTAssertFalse(after.hasSameSources(as: before))
        XCTAssertEqual(after.changeText(since: before), "Sul Mac è cambiato: valori, controlli.")
    }

    func testDueWordsCountWholeDays() throws {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = .current
        let now = try XCTUnwrap(calendar.date(from: DateComponents(year: 2026, month: 12, day: 22, hour: 9)))
        for (days, words, isLate) in [(-4, "Entro il 18 dicembre, in ritardo di 4 giorni", true), (-1, "Entro il 21 dicembre, in ritardo di un giorno", true),
                                      (0, "Entro oggi", false), (3, "Entro il 25 dicembre", false), (14, "Entro il 5 gennaio 2027", false)] {
            let date = try XCTUnwrap(calendar.date(byAdding: .day, value: days, to: now.addingTimeInterval(8 * 3600)))
            let due = try XCTUnwrap(MobileVisitSection.Row(id: "a", version: 1, text: "Controllo", date: date).due(at: now, calendar: calendar))
            XCTAssertEqual(due.text, words)
            XCTAssertEqual(due.isLate, isLate, words)
        }
        XCTAssertNil(MobileVisitSection.Row(id: "a", version: 1, text: "Controllo").due(at: now))
    }

    private func date(_ text: String) throws -> Date { try XCTUnwrap(HomeBaseDateCoding.parseISO8601(text)) }

    func testCanonicalAdapterFailsOnRevokedPairingMissingSectionOrArchiveReplacement() async throws {
        for mode in ["revoked", "missing-therapy", "replaced", "wrong-patient", "wrong-scope", "no-write-permission"] {
            let wire = VisitWireFixture(mode: mode)
            let adapter = wireAdapter(wire)
            do {
                _ = try await adapter.acquire(patientID: "synthetic-patient", forImport: true)
                XCTFail("Expected denial for \(mode)")
            } catch { }
            XCTAssertTrue(wire.requests.allSatisfy { $0.httpMethod == "GET" })
        }
    }

    func testCanonicalAdapterStopsAfterAuthorityInvalidationInsteadOfReadingAnotherSection() async throws {
        let wire = VisitWireFixture(mode: "invalidate-after-entry")
        let adapter = wireAdapter(wire)
        do {
            _ = try await adapter.acquire(patientID: "synthetic-patient", forImport: false)
            XCTFail("Expected invalidation")
        } catch { XCTAssertEqual(error as? MobileVisitError, .locked) }
        XCTAssertFalse(wire.requests.contains { $0.url?.path.hasSuffix("/therapies") == true })
    }
}

private final class VisitWireFixture: @unchecked Sendable {
    private let lock = NSLock()
    private var recorded: [URLRequest] = []
    private var valid = true
    private var profileReads = 0
    let mode: String
    let allergies: String?
    let diagnoses: String?
    let contacts: [String: Any]
    init(mode: String = "normal", allergies: String? = nil, diagnoses: String? = nil, contacts: [String: Any] = [:]) {
        self.mode = mode
        self.contacts = contacts
        self.allergies = allergies
        self.diagnoses = diagnoses
    }
    var requests: [URLRequest] { lock.lock(); defer { lock.unlock() }; return recorded }
    var isValid: Bool { lock.lock(); defer { lock.unlock() }; return valid }

    func response(_ request: URLRequest) throws -> (HTTPURLResponse, Data) {
        lock.lock()
        defer { lock.unlock() }
        recorded.append(request)
        let path = request.url!.path
        let missing = ["missing-therapy": "/therapies", "missing-observations": "/observations", "missing-checkups": "/checkups"][mode]
        let status = mode == "revoked" ? 403 : missing.map(path.hasSuffix) == true ? 503 : 200
        var object: Any = ["error": "synthetic denial"]
        if path == "/api/auth/profile" {
            profileReads += 1
            object = ["operation": "account-profile.read.v1", "contractVersion": 1, "userId": "operator-a", "username": "synthetic",
                      "displayName": NSNull(), "ambulatoryName": NSNull(), "profileVersion": "v1",
                      "archiveGeneration": mode == "replaced" && profileReads > 1 ? "archive-b" : "archive-a"] as [String: Any]
        } else if path.hasSuffix("/identity") {
            object = ["identityModel": "paired-device-plus-node-credentials", "pairingBoundary": "separate", "credentialState": "session-bound",
                      "loginMode": "explicit", "operator": ["userId": "operator-a", "role": "admin", "authChannel": "paired-native"],
                      "scope": ["policy": "session-context", "effectiveAmbulatoryId": mode == "wrong-scope" ? "scope-b" : "scope-a", "source": "session-context"],
                      "audit": ["actorType": "user", "actorBinding": "session-user"], "limitations": []] as [String: Any]
        } else if path.hasSuffix("/capabilities") {
            object = ["nodeId": "node-a", "operatingMode": "network-home-base", "protocolVersion": "1",
                      "capabilities": (["network.replica.readonly-patients", "network.replica.write-clinical-diary"]
                          + (mode == "old-mac" ? [] : ["network.replica.readonly-observations", "network.replica.readonly-checkups"])).map {
                          ["key": $0, "status": mode == "no-write-permission" && $0.contains("write") ? "unavailable" : "available",
                           "requiresPairing": true, "description": "synthetic"] as [String: Any]
                      }] as [String: Any]
        } else if mode == "limit", path.hasSuffix("/entries") || path.hasSuffix("/therapies") {
            let timestamp = "2026-10-25T09:00:00.000Z"
            object = (0..<100).map { index -> [String: Any] in
                var row: [String: Any] = ["id": "row-\(index)", "patientId": "synthetic-patient", "version": 1,
                    "date": timestamp, "type": "note", "title": "Visita", "content": "Sintetico", "startDate": timestamp,
                    "drugName": "Farmaco", "dosage": "Dose", "status": index < 3 ? ["sperimentale", "unverified", "suspended"][index] : "completed"]
                if index == 99 { row["deletedAt"] = timestamp }
                return row
            }
        } else if path.hasSuffix("/entries") {
            if mode == "invalidate-after-entry" { valid = false }
            object = [["id": "entry-a", "patientId": "synthetic-patient", "type": "note", "title": "Diario sintetico",
                       "content": "ENC:invalid:unreadable", "date": "2026-10-25T09:00:00.000Z", "version": 3]] as [[String: Any]]
        } else if path.hasSuffix("/therapies") {
            object = [["id": "therapy-a", "patientId": "synthetic-patient", "drugName": "Farmaco sintetico", "dosage": "Dose sintetica",
                       "status": "active", "startDate": "2026-10-25T09:00:00.000Z", "version": 7]] as [[String: Any]]
        } else if path.hasSuffix("/observations") {
            func observation(_ id: String, _ display: String, _ value: String, _ unit: String, _ day: String, version: Int = 1) -> [String: Any] {
                ["id": id, "patientId": "synthetic-patient", "codeSystem": "http://loinc.org", "code": display, "display": display,
                 "unitSystem": "http://unitsofmeasure.org", "unitCode": unit, "value": value, "observedAt": "\(day)T09:00:00.000Z", "version": version]
            }
            var removed = observation("weight-c", "Peso", "99", "kg", "2026-10-26")
            removed["deletedAt"] = "2026-10-26T10:00:00.000Z"
            object = [removed, observation("weight-b", "Peso", mode == "new-weight" ? "63.0" : "61.9", "kg", "2026-10-25", version: 2),
                      observation("weight-a", "Peso", "62.4", "kg", "2026-10-08"),
                      observation("pressure-a", "Pressione sistolica", "130", "mm[Hg]", "2026-10-08")]
        } else if path.hasSuffix("/checkups") {
            func checkup(_ id: String, _ title: String, _ day: String, status: String = "pending", notes: Any = NSNull()) -> [String: Any] {
                ["id": id, "patientId": "synthetic-patient", "title": title, "date": "\(day)T09:00:00.000Z", "status": status, "notes": notes, "version": 1]
            }
            object = [checkup("checkup-next", "Medicazione", "2027-01-05", notes: "ENC:invalid:unreadable"),
                      checkup("checkup-late", "Creatinina e potassio", mode == "new-weight" ? "2026-10-30" : "2026-10-18", notes: "A digiuno"),
                      checkup("checkup-done", "Prelievo", "2026-10-10", status: "completed"),
                      checkup("checkup-off", "Ecografia", "2026-10-09", status: "cancelled")]
        } else if path.hasSuffix("/synthetic-patient") {
            var patient = ["id": mode == "wrong-patient" ? "patient-b" : "synthetic-patient", "firstName": "Paziente", "lastName": "Sintetico",
                      "taxCode": "SYNTHETIC", "allergies": allergies as Any, "diagnoses": diagnoses as Any, "version": 2, "ambulatoryId": "scope-a"] as [String: Any]
            patient.merge(contacts) { _, contact in contact }
            if mode == "missing-allergies" || (mode == "omit-second" && profileReads == 2) { patient["allergies"] = nil }
            if mode == "vary-allergies" && profileReads == 2 { patient["allergies"] = #"[{"substance":"A"}]"# }
            object = patient
        }
        let response = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
        return (response, try JSONSerialization.data(withJSONObject: object))
    }
}

private final class VisitWireProtocol: URLProtocol {
    static var fixture: VisitWireFixture?
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        do {
            guard let fixture = Self.fixture else { throw MobileVisitError.denied }
            let (response, data) = try fixture.response(request)
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: data)
            client?.urlProtocolDidFinishLoading(self)
        } catch { client?.urlProtocol(self, didFailWithError: error) }
    }
    override func stopLoading() {}
}
