import XCTest
@testable import MediFlowCore
@testable import MediFlowAppleShared

@MainActor final class PairedPatientsWorkspaceSessionExpiryTests: XCTestCase {
    func testCurrentEntry401ClearsLoadedChartAndDraftsWithoutRemoteLogout() async throws {
        let h = try LockReadHarness(test: self)
        seedDrafts(h.model)
        let started = h.transport.hold(LockReadFixture.patient + "/entries")
        let reading = Task { await h.model.loadSelectedPatientEntries() }
        await fulfillment(of: [started], timeout: 5)
        XCTAssertNotNil(h.model.selectedPatient)
        XCTAssertFalse(h.model.newEntryEditorDocument.isEffectivelyEmpty)
        try h.transport.release(LockReadFixture.patient + "/entries", status: 401)
        await reading.value
        assertRevoked(h.model)
        XCTAssertFalse(h.transport.requestPaths.contains(LockReadFixture.logout))
    }

    func testCurrentPatientReload401UsesSameRevocationThroughReloadFailure() async throws {
        let h = try LockReadHarness(test: self)
        seedDrafts(h.model)
        let started = h.transport.hold(LockReadFixture.patient)
        let reading = Task { await h.model.reloadAfterConflict() }
        await fulfillment(of: [started], timeout: 5)
        XCTAssertNotNil(h.model.selectedPatient, "Reload must retain the existing chart until its response")
        try h.transport.release(LockReadFixture.patient, status: 401)
        await reading.value
        assertRevoked(h.model)
        XCTAssertFalse(h.transport.requestPaths.contains(LockReadFixture.logout))
    }

    func testCurrentSecondaryScope401RevokesBeforeItsOwnClearInvalidatesFailureEpoch() async throws {
        let h = try LockReadHarness(test: self)
        let diary = GlobalDiaryWorkspaceModel(connectionProvider: { h.model.clinicalWorkspaceConnection },
            invalidations: h.model.clinicalWorkspaceInvalidations)
        await diary.load()
        XCTAssertFalse(diary.rows.isEmpty)
        let globalPath = "/api/v1/network/entries"
        let globalStarted = h.transport.hold(globalPath)
        let lateGlobal = Task { await diary.load() }
        await fulfillment(of: [globalStarted], timeout: 5)

        let scopePath = "/api/v1/network/ambulatories"
        let scopeStarted = h.transport.hold(scopePath)
        let reading = Task { await h.model.loadPatients() }
        await fulfillment(of: [scopeStarted], timeout: 5)
        XCTAssertFalse(h.model.patients.isEmpty, "The first list read succeeded before the secondary 401")
        XCTAssertNotNil(h.model.clinicalWorkspaceConnection?.masterKey)
        try h.transport.release(scopePath, status: 401)
        await reading.value
        assertRevoked(h.model)
        try h.transport.release(globalPath)
        await lateGlobal.value
        XCTAssertTrue(diary.rows.isEmpty)
        XCTAssertNotEqual(diary.state, .loaded)
        let requestCount = h.transport.requestPaths.count
        await h.model.loadPatients()
        XCTAssertEqual(h.transport.requestPaths.count, requestCount, "The revoked cookie cannot start another clinical read")
        XCTAssertFalse(h.transport.requestPaths.contains(LockReadFixture.logout))
    }

    func testLate401CannotRevokeANewerAuthenticatedSession() async throws {
        let h = try LockReadHarness(test: self)
        let path = LockReadFixture.patient + "/entries"
        let started = h.transport.hold(path)
        let reading = Task { await h.model.loadSelectedPatientEntries() }
        await fulfillment(of: [started], timeout: 5)
        await h.model.lockSessionNow()
        h.model.password = LockReadFixture.pin
        await h.model.login()
        await h.model.loadPatients()
        XCTAssertEqual(h.model.operatorIdentity?.userId, "new-operator-fixture")
        XCTAssertFalse(h.model.patients.isEmpty)
        let patients = h.model.patients
        let status = h.model.statusMessage
        try h.transport.release(path, status: 401)
        await reading.value
        XCTAssertEqual(h.model.operatorIdentity?.userId, "new-operator-fixture")
        XCTAssertEqual(h.model.patients, patients)
        XCTAssertEqual(h.model.connectionState, .pairedOnline)
        XCTAssertEqual(h.model.statusMessage, status)
        XCTAssertNil(h.model.errorMessage)
        await h.model.loadPatient(OfflineCacheFixture.summary())
        XCTAssertNotNil(h.model.selectedPatient)
    }

    func testCurrent403KeepsTheExistingSessionSemantics() async throws {
        let h = try LockReadHarness(test: self)
        let path = LockReadFixture.patient + "/entries"
        let started = h.transport.hold(path)
        let reading = Task { await h.model.loadSelectedPatientEntries() }
        await fulfillment(of: [started], timeout: 5)
        try h.transport.release(path, status: 403)
        await reading.value
        XCTAssertEqual(h.model.connectionState, .pairedOnline)
        XCTAssertNotNil(h.model.clinicalWorkspaceConnection?.masterKey)
        XCTAssertNotNil(h.model.selectedPatient)
        XCTAssertNotNil(h.model.errorMessage)
        XCTAssertTrue(h.model.statusMessage?.contains("non autorizzata") == true)
        XCTAssertFalse(h.transport.requestPaths.contains(LockReadFixture.logout))
    }

    func testCurrent401RevokesSharedSessionAcrossClinicalPanels() async throws {
        for surface in Surface.allCases {
            let h = try LockReadHarness(test: self)
            let panel = surface.panel(h)
            await panel.load()
            XCTAssertEqual(panel.state(), .loaded)
            XCTAssertTrue(h.model.isFieldCryptoUnlocked)
            XCTAssertNotNil(h.model.selectedPatient)
            XCTAssertFalse(h.model.patients.isEmpty)
            let held = h.transport.hold(surface.route)
            let loading = Task { await panel.load() }
            await fulfillment(of: [held], timeout: 5)
            try h.transport.release(surface.route, status: 401)
            await loading.value

            XCTAssertNil(h.model.clinicalWorkspaceConnection, "\(surface)")
            XCTAssertNil(h.model.selectedPatient, "\(surface)")
            XCTAssertTrue(h.model.patients.isEmpty, "\(surface)")
            XCTAssertFalse(h.model.isFieldCryptoUnlocked, "\(surface)")
        }
    }

    func testLate401DoesNotRevokeFreshLoginAcrossClinicalPanels() async throws {
        for surface in Surface.allCases {
            let h = try LockReadHarness(test: self)
            let panel = surface.panel(h)
            let held = h.transport.hold(surface.route)
            let old = Task { await panel.load() }
            await fulfillment(of: [held], timeout: 5)
            await h.model.lockSessionNow()
            h.model.password = LockReadFixture.pin
            await h.model.login()
            await h.model.loadPatients()
            let current = try XCTUnwrap(h.model.clinicalWorkspaceConnection?.identity)
            XCTAssertEqual(h.model.operatorIdentity?.userId, "new-operator-fixture")

            try h.transport.release(surface.route, status: 401)
            await old.value
            XCTAssertEqual(h.model.clinicalWorkspaceConnection?.identity, current)
            await panel.load()
            XCTAssertEqual(panel.state(), .loaded)
        }
    }

    private struct Panel {
        let load: () async -> Void
        let state: () -> ClinicalWorkspaceLoadState
    }

    private enum Surface: CaseIterable {
        case agenda, diary, analytics, scales

        var route: String {
            switch self {
            case .agenda: "/api/v1/network/checkups"
            case .diary: "/api/v1/network/entries"
            case .analytics, .scales: LockReadFixture.patients
            }
        }

        @MainActor func panel(_ h: LockReadHarness) -> Panel {
            let invalidations = h.model.clinicalWorkspaceInvalidations
            switch self {
            case .agenda:
                let model = AgendaWorkspaceModel(connectionProvider: { h.model.clinicalWorkspaceConnection },
                                                 invalidations: invalidations)
                return Panel(load: { await model.load() }, state: { model.state })
            case .diary:
                let model = GlobalDiaryWorkspaceModel(connectionProvider: { h.model.clinicalWorkspaceConnection },
                                                       invalidations: invalidations)
                return Panel(load: { await model.load() }, state: { model.state })
            case .analytics:
                let model = PopulationAnalyticsWorkspaceModel(connectionProvider: { h.model.clinicalWorkspaceConnection },
                                                              invalidations: invalidations)
                return Panel(load: { await model.load() }, state: { model.state })
            case .scales:
                let model = ClinicalScalesCatalogModel(connectionProvider: { h.model.clinicalWorkspaceConnection },
                                                       invalidations: invalidations)
                return Panel(load: { await model.load() }, state: { model.state })
            }
        }
    }

    func testHeldEntryStartsNoMoreChartReadsAfterLock() async throws {
        let h = try LockReadHarness(test: self)
        let path = LockReadFixture.patient + "/entries"
        let marker = "Titolo sintetico dopo blocco"
        let ciphertext = try XCTUnwrap(CryptoService.encryptField(
            String(decoding: JSONEncoder().encode(marker), as: UTF8.self),
            masterKey: OfflineCacheFixture.key))
        let encoded = try JSONSerialization.jsonObject(with: LockReadFixture.data(for: path))
        var rows = try XCTUnwrap(encoded as? [[String: Any]])
        XCTAssertEqual(rows.count, 1)
        rows[0]["title"] = ciphertext
        let response = try JSONSerialization.data(withJSONObject: rows)
        XCTAssertTrue(h.model.isFieldCryptoUnlocked)

        let held = h.transport.hold(path)
        let loading = Task { await h.model.loadPatient(OfflineCacheFixture.summary()) }
        await fulfillment(of: [held], timeout: 5)
        await h.model.lockSessionNow()
        XCTAssertFalse(h.model.isFieldCryptoUnlocked)
        let beforeResponse = h.transport.requestPaths.count
        try h.transport.release(path, data: response)
        await loading.value

        let afterLock = Array(h.transport.requestPaths.dropFirst(beforeResponse))
        XCTAssertNil(h.model.clinicalWorkspaceConnection)
        XCTAssertTrue(h.model.patients.isEmpty)
        XCTAssertNil(h.model.selectedPatient)
        XCTAssertTrue(h.model.entries.isEmpty)
        XCTAssertTrue(afterLock.isEmpty, "No request may start after lock for the old chart")
    }

    func testMobileVisitOnline401RevokesTheSharedSession() async throws {
        let h = try LockReadHarness(test: self)
        let path = "/api/auth/profile"
        let reader = try h.model.mobileVisitReader()
        let started = h.transport.hold(path)
        let reading = Task { try await reader.acquire(patientID: "p1", forImport: false) }
        await fulfillment(of: [started], timeout: 5)
        try h.transport.release(path, status: 401)
        do {
            _ = try await reading.value
            XCTFail("The acquisition must fail when the profile returns 401")
        } catch HomeBaseClientError.httpStatus(401, _) {
            assertRevoked(h.model)
        }
    }

    func testMobileVisitOnlineLate401DoesNotRevokeFreshLogin() async throws {
        let h = try LockReadHarness(test: self)
        let path = "/api/auth/profile"
        let reader = try h.model.mobileVisitReader()
        let started = h.transport.hold(path)
        let reading = Task { try await reader.acquire(patientID: "p1", forImport: false) }
        await fulfillment(of: [started], timeout: 5)
        await h.model.lockSessionNow()
        h.model.password = LockReadFixture.pin
        await h.model.login()
        await h.model.loadPatients()
        let current = try XCTUnwrap(h.model.clinicalWorkspaceConnection?.identity)
        try h.transport.release(path, status: 401)
        do {
            _ = try await reading.value
            XCTFail("The obsolete acquisition must fail")
        } catch HomeBaseClientError.httpStatus(401, _) {
            XCTAssertEqual(h.model.clinicalWorkspaceConnection?.identity, current)
            XCTAssertFalse(h.model.patients.isEmpty)
        }
    }

    private func seedDrafts(_ model: PairedPatientsWorkspaceModel) {
        model.newEntryTitle = "Bozza sintetica"
        model.newEntryEditorDocument = ClinicalRichTextEditorDocument.load(html: "<p>Testo sintetico</p>")
        model.newEntryVisitTranscript = "Trascrizione sintetica"
        model.newEntryVisitDraftReviewed = true
        model.startEditingEntry(LockReadFixture.entry)
        model.startEditingPatient()
        model.editPatientNotes = "Modifica sintetica"
        model.newTherapyDosage = "Dose sintetica"
    }

    private func assertRevoked(_ model: PairedPatientsWorkspaceModel, file: StaticString = #filePath, line: UInt = #line) {
        XCTAssertEqual(model.connectionState, .sessionExpired, file: file, line: line)
        XCTAssertNil(model.clinicalWorkspaceConnection, file: file, line: line)
        XCTAssertNil(model.operatorIdentity, file: file, line: line)
        XCTAssertNil(model.selectedPatient, file: file, line: line)
        XCTAssertNil(model.selectedPatientID, file: file, line: line)
        XCTAssertTrue(model.patients.isEmpty && model.entries.isEmpty && model.attachments.isEmpty, file: file, line: line)
        XCTAssertNil(model.cachedPatientProfile, file: file, line: line)
        XCTAssertNil(model.cacheMetadata, file: file, line: line)
        XCTAssertTrue(model.newEntryEditorDocument.isEffectivelyEmpty && model.editEntryEditorDocument.isEffectivelyEmpty, file: file, line: line)
        XCTAssertEqual(model.newEntryTitle, "", file: file, line: line)
        XCTAssertEqual(model.newEntryVisitTranscript, "", file: file, line: line)
        XCTAssertFalse(model.newEntryVisitDraftReviewed, file: file, line: line)
        XCTAssertNil(model.editingEntryId, file: file, line: line)
        XCTAssertFalse(model.isEditingPatient, file: file, line: line)
        XCTAssertEqual(model.editPatientNotes, "", file: file, line: line)
        XCTAssertEqual(model.newTherapyDosage, "", file: file, line: line)
        XCTAssertFalse(model.canCreateEntry || model.canUpdateEditingEntry || model.canComputeVisitDraft, file: file, line: line)
        XCTAssertNotNil(model.errorMessage, "The active 401 remains an error, not a cancelled read", file: file, line: line)
        XCTAssertTrue(model.statusMessage?.contains("Sessione operatore scaduta") == true, file: file, line: line)
    }
}
