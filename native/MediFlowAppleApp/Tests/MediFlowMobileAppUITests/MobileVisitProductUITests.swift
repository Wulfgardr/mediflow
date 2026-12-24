import XCTest

final class MobileVisitProductUITests: XCTestCase {
    override func setUpWithError() throws {
        continueAfterFailure = false
    }

    private func sendToBackground(_ app: XCUIApplication) {
        XCUIApplication(bundleIdentifier: "com.apple.Preferences").activate()
        let background = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            app.state == .runningBackground || app.state == .runningBackgroundSuspended
        }, object: app)
        XCTAssertEqual(XCTWaiter.wait(for: [background], timeout: 5), .completed)
    }

    private func setTestPosture() {
        #if compiler(>=6.4.2)
        if let hinge = XCUIDevice.shared.hinge {
            let expected: Double = ProcessInfo.processInfo.environment["MF_TEST_ANGLE"] == "180" ? .pi : 0
            if abs(hinge.angle - expected) >= 0.01 { hinge.angle = expected }
            let reached = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
                abs(hinge.angle - expected) < 0.01
            }, object: hinge)
            XCTAssertEqual(XCTWaiter.wait(for: [reached], timeout: 5), .completed)
            print("Hinge: \(hinge.angle)")
        }
        #endif
    }

    private func onlineApp() -> XCUIApplication {
        setTestPosture()
        let app = XCUIApplication()
        app.launchEnvironment = ["MEDIFLOW_APPLE_UITEST_PATIENTS": "1",
                                 "MEDIFLOW_APPLE_UITEST_VISIT": UUID().uuidString,
                                 "MEDIFLOW_APPLE_UITEST_DIARY": "1",
                                 "MEDIFLOW_APPLE_UITEST_SAVED_RECEIPT": "edited"]
        return app
    }

    private func checkReturns(fromChart: Bool) {
        let app = onlineApp()
        app.launch()
        let row = app.buttons["patient-cell-visit-synthetic-patient"].firstMatch
        waitForUIReady(row, in: app)
        let name = app.descendants(matching: .any)["patient-detail-name"].firstMatch
        let write = app.buttons["homebase-open-new-entry-button"].firstMatch
        let compact = app.windows.firstMatch.frame.width < 600
        if fromChart { row.tap() }
        let visible = fromChart ? name : row
        waitForUIReady(visible, in: app)
        let original = visible.frame
        for _ in 0..<2 {
            sendToBackground(app)
            app.activate()
            waitForUIReady(visible, in: app, timeout: 12)
            let bounds = app.windows.firstMatch.frame
            XCTAssertTrue(bounds.insetBy(dx: -1, dy: -1).contains(visible.frame), "\(visible.frame) in \(bounds)")
            XCTAssertEqual(visible.frame.minX, original.minX, accuracy: 2)
            XCTAssertEqual(visible.frame.width, original.width, accuracy: 2)
            if fromChart {
                XCTAssertTrue(write.exists)
                let allergy = app.descendants(matching: .any)["patient-allergy-pill"].firstMatch
                XCTAssertTrue(allergy.waitForExistence(timeout: 5))
                XCTAssertGreaterThanOrEqual(allergy.frame.minX, bounds.minX)
                XCTAssertLessThanOrEqual(allergy.frame.maxX, bounds.maxX)
            } else if compact {
                XCTAssertFalse(name.exists)
                XCTAssertFalse(write.exists)
                XCTAssertFalse(app.buttons["patient-spread-open-chart"].exists)
            }
        }
    }

    func testReturnTwiceToList() { checkReturns(fromChart: false) }
    func testReturnTwiceToChart() { checkReturns(fromChart: true) }

    func testPreviewDoesNotSelectPatientOnNarrowScreen() throws {
        #if compiler(>=6.4.2)
        guard let hinge = XCUIDevice.shared.hinge else { throw XCTSkip("Richiede il Duo") }
        let app = onlineApp()
        hinge.angle = .pi
        app.launch()
        waitForUIReady(app.buttons["patient-spread-open-chart"], in: app)
        XCTAssertTrue(app.buttons["homebase-open-new-entry-button"].firstMatch.waitForExistence(timeout: 10))
        hinge.angle = 0
        XCTAssertTrue(app.buttons["patient-spread-open-chart"].waitForNonExistence(timeout: 8))
        XCTAssertLessThan(app.frame.width, 600)
        let row = app.buttons["patient-cell-visit-synthetic-patient"].firstMatch
        XCTAssertFalse(app.buttons["homebase-open-new-entry-button"].firstMatch.exists)
        XCTAssertFalse(app.descendants(matching: .any)["patient-detail-name"].firstMatch.exists)
        waitForUIReady(row, in: app)
        row.tap()
        waitForUIReady(app.buttons["homebase-open-new-entry-button"].firstMatch, in: app)
        #else
        throw XCTSkip("Richiede il Duo e Xcode 27")
        #endif
    }

    func testOfflineTypingKeepsEditorAboveKeyboard() {
        setTestPosture()
        let app = savedReceipt("edited")
        let note = app.textViews["mobile-visit-note"]
        scrollTo(note, in: app)
        note.tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5))
        note.typeText("\nDue\nTre\nQuattro\nCinque")
        XCTAssertTrue((note.value as? String)?.contains("Cinque") == true)
        let toolbar = app.buttons["Appunto"].firstMatch
        XCTAssertTrue(toolbar.waitForExistence(timeout: 5))
        XCTAssertGreaterThanOrEqual(note.frame.height, 120)
        XCTAssertGreaterThanOrEqual(note.frame.minY, app.frame.minY)
        XCTAssertLessThanOrEqual(note.frame.maxY, toolbar.frame.minY + 1, "\(note.frame) / \(toolbar.frame)")
    }

    func testLockDismissesTherapySharing() { checkShareExit("lock") }
    func testExpiryDismissesTherapySharing() { checkShareExit("expired") }
    func testOfflineExitDismissesTherapySharing() { checkShareExit("visits") }

    private func checkShareExit(_ exit: String) {
        let app = onlineApp()
        app.launchEnvironment["MEDIFLOW_APPLE_UITEST_SILENT_MAC"] = "1"
        app.launchEnvironment["MEDIFLOW_APPLE_UITEST_REVOKE"] = exit == "expired" ? "1" : "0"
        app.launchEnvironment["MEDIFLOW_APPLE_UITEST_SHARE"] = "1"
        app.launch()
        let row = app.buttons["patient-cell-visit-synthetic-patient"].firstMatch
        waitForUIReady(row, in: app)
        row.tap()
        let therapies = app.buttons["patient-section-therapies"].firstMatch
        XCTAssertTrue(therapies.waitForExistence(timeout: 8))
        let navigation = app.descendants(matching: .any)["patient-section-navigation"].firstMatch
        for _ in 0..<5 where !therapies.isHittable { navigation.swipeLeft(velocity: .slow) }
        therapies.tap()
        let overflow = app.buttons["therapy-actions-overflow"].firstMatch
        if overflow.exists {
            scrollTo(overflow, in: app)
            overflow.tap()
        }
        let export = app.buttons["export-therapy-plan-button"].firstMatch
        scrollTo(export, in: app)
        waitForUIReady(export, in: app)
        export.tap()
        let copy = app.descendants(matching: .any).matching(NSPredicate(format: "label IN %@", ["Copy", "Copia"])).firstMatch
        XCTAssertTrue(copy.waitForExistence(timeout: 8))
        sendToBackground(app)
        app.activate()
        if exit != "expired" {
            let action = app.buttons[exit == "lock" ? "privacy-shield-lock" : "privacy-shield-visits"]
            waitForUIReady(action, in: app)
            action.tap()
        }
        let target = app.buttons[exit == "visits" ? "mobile-visit-unlock" : "Accedi"].firstMatch
        XCTAssertTrue(target.waitForExistence(timeout: 10))
        if copy.exists { XCTAssertFalse(copy.isHittable) }
        XCTAssertTrue(copy.waitForNonExistence(timeout: 2))
        XCTAssertTrue(target.isHittable)
    }

    func testFailedResumeRequiresConfirmationToDiscard() { focusedDiary(exit: "discard") }
    func testFocusedDiaryOffline() { focusedDiary(exit: "visits") }
    func testFocusedDiaryOfflineAfterBackgroundWait() { focusedDiary(exit: "visits", waitForSuspension: true) }
    func testFocusedDiaryStorageFailure() { focusedDiary(exit: "failure", waitForSuspension: true) }
    func testFocusedDiaryCancelledUnlock() { focusedDiary(exit: "cancel") }
    func testFocusedDiaryLock() { focusedDiary(exit: "lock") }
    func testFocusedDiaryExpired() { focusedDiary(exit: "expired") }

    private func focusedDiary(exit: String, waitForSuspension: Bool = false) {
        let app = XCUIApplication()
        app.launchEnvironment = ["MEDIFLOW_APPLE_UITEST_PATIENTS": "1", "MEDIFLOW_APPLE_UITEST_VISIT": UUID().uuidString,
            "MEDIFLOW_APPLE_UITEST_SILENT_MAC": "1", "MEDIFLOW_APPLE_UITEST_SAVED_RECEIPT": "edited",
            "MEDIFLOW_APPLE_UITEST_DIARY": "1", "MEDIFLOW_APPLE_UITEST_REVOKE": exit == "expired" ? "1" : "0"]
        if exit == "failure" { app.launchEnvironment["MEDIFLOW_APPLE_UITEST_DRAFT_STORAGE_FAILURE"] = "1" }
        if exit == "cancel" { app.launchEnvironment["MEDIFLOW_APPLE_UITEST_CANCEL_UNLOCK"] = "1" }
        setTestPosture()
        app.launch()
        let row = app.buttons["patient-cell-visit-synthetic-patient"].firstMatch
        waitForUIReady(row, in: app)
        row.tap()
        let write = app.buttons["homebase-open-new-entry-button"].firstMatch
        XCTAssertTrue(write.waitForExistence(timeout: 10))
        scrollTo(write, in: app)
        write.tap()
        let field = app.textViews.matching(NSPredicate(format: "identifier BEGINSWITH %@", "homebase-new-entry-content-text-")).firstMatch
        waitForUIReady(field, in: app)
        field.tap()
        field.typeText("Bozza sintetica")
        XCTAssertTrue((field.value as? String)?.contains("Bozza sintetica") == true)
        sendToBackground(app)
        if waitForSuspension {
            let suspended = app.wait(for: .runningBackgroundSuspended, timeout: 4)
            XCTAssertTrue(suspended || app.state == .runningBackground)
        }
        app.activate()
        if exit != "expired" {
            let button = app.buttons[exit == "lock" ? "privacy-shield-lock" : "privacy-shield-visits"]
            waitForUIReady(button, in: app, timeout: 4)
            button.tap()
        }
        if exit == "lock" {
            let visits = app.buttons["privacy-shield-visits"]
            waitForUIReady(visits, in: app, timeout: 5)
            visits.tap()
        }
        if exit == "failure" {
            let warning = app.staticTexts["La bozza del diario non è conservata. Se vai alle visite si perde."]
            XCTAssertTrue(warning.waitForExistence(timeout: 5))
            XCTAssertFalse(field.exists)
            XCTAssertFalse(row.exists)
            app.buttons["Resta qui"].tap()
            waitForUIReady(app.buttons["privacy-shield-visits"], in: app, timeout: 5)
            app.buttons["privacy-shield-visits"].tap()
            XCTAssertTrue(warning.waitForExistence(timeout: 5))
            app.buttons["Vai alle visite"].tap()
        }
        if exit == "cancel" {
            XCTAssertTrue(app.staticTexts["Archivio delle visite non aperto. La bozza è ancora nel diario."].waitForExistence(timeout: 5))
            XCTAssertTrue(app.buttons["privacy-shield-visits"].isHittable)
            XCTAssertFalse(app.buttons["mobile-visit-unlock"].exists)
        } else {
            let destination = exit == "expired" ? app.buttons["Accedi"].firstMatch : app.buttons["mobile-visit-unlock"]
            waitForUIReady(destination, in: app, timeout: 10)
        }
        XCTAssertFalse(field.exists)
        XCTAssertFalse(row.exists)
        guard exit == "visits" || exit == "lock" || exit == "discard" else { return }
        app.terminate()
        if exit == "discard" { app.launchEnvironment["MEDIFLOW_APPLE_UITEST_MISSING_VISIT_KEY"] = "1" }
        app.launch()
        waitForUIReady(row, in: app)
        row.tap()
        XCTAssertTrue(write.waitForExistence(timeout: 10))
        if exit == "lock" {
            XCTAssertEqual(write.label, "Scrivi la visita")
            return
        }
        XCTAssertEqual(write.label, "Riprendi la bozza")
        scrollTo(write, in: app)
        write.tap()
        if exit == "discard" {
            let discard = app.buttons["discard-unreadable-diary-draft"].firstMatch
            waitForUIReady(discard, in: app)
            XCTAssertEqual(write.label, "Riprova")
            write.tap()
            waitForUIReady(discard, in: app)
            discard.tap()
            let alert = app.alerts.firstMatch
            XCTAssertTrue(alert.waitForExistence(timeout: 5))
            XCTAssertTrue(alert.staticTexts["Questo testo non è mai stato registrato nel diario. Se scarti la bozza, lo perdi."].exists)
            alert.buttons["Annulla"].firstMatch.tap()
            XCTAssertTrue(alert.waitForNonExistence(timeout: 5))
            XCTAssertEqual(write.label, "Riprova")
            discard.tap()
            XCTAssertTrue(alert.waitForExistence(timeout: 5))
            alert.buttons["Scarta la bozza"].firstMatch.tap()
            XCTAssertTrue(discard.waitForNonExistence(timeout: 5))
            XCTAssertEqual(write.label, "Scrivi la visita")
            write.tap()
            waitForUIReady(field, in: app)
            XCTAssertFalse((field.value as? String)?.contains("Bozza sintetica") == true)
            return
        }
        waitForUIReady(field, in: app)
        XCTAssertEqual(field.value as? String, "Bozza sintetica")
    }

    private func writeDraft(in app: XCUIApplication) -> (row: XCUIElement, write: XCUIElement, field: XCUIElement) {
        let row = app.buttons["patient-cell-visit-synthetic-patient"].firstMatch
        waitForUIReady(row, in: app)
        row.tap()
        let write = app.buttons["homebase-open-new-entry-button"].firstMatch
        XCTAssertTrue(write.waitForExistence(timeout: 10))
        scrollTo(write, in: app)
        write.tap()
        let field = app.textViews.matching(NSPredicate(format: "identifier BEGINSWITH %@", "homebase-new-entry-content-text-")).firstMatch
        waitForUIReady(field, in: app)
        field.tap()
        field.typeText("Bozza sintetica")
        app.buttons["diary-writing-minimize"].firstMatch.tap()
        return (row, write, field)
    }

    func testAScaleForTheOpenPatientKeepsTheDraft() {
        let app = onlineApp()
        app.launchEnvironment["MEDIFLOW_APPLE_UITEST_SAVED_RECEIPT"] = nil
        app.launch()
        let (_, write, field) = writeDraft(in: app)
        for area in ["Strumenti", "clinical-workspace-section-scales-button"] {
            let button = app.buttons[area].firstMatch
            waitForUIReady(button, in: app)
            button.tap()
        }
        let scale = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "ADL")).firstMatch
        waitForUIReady(scale, in: app)
        scale.tap()
        let patient = app.navigationBars["Seleziona paziente"].firstMatch
        XCTAssertTrue(patient.waitForExistence(timeout: 10))
        let choice = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Paziente Sintetico")).firstMatch
        waitForUIReady(choice, in: app)
        choice.tap()
        let cancel = app.buttons["cancel-scale-button"].firstMatch
        waitForUIReady(cancel, in: app)
        XCTAssertFalse(app.alerts.firstMatch.exists)
        cancel.tap()
        let patients = app.buttons["Pazienti"].firstMatch
        waitForUIReady(patients, in: app)
        patients.tap()
        XCTAssertTrue(write.waitForExistence(timeout: 10))
        XCTAssertEqual(write.label, "Riprendi la bozza")
        write.tap()
        waitForUIReady(field, in: app)
        XCTAssertEqual(field.value as? String, "Bozza sintetica")
    }

    func testLeavingAChartNeverDropsItsDraftInSilence() {
        for stored in [false, true] {
            let app = onlineApp()
            if !stored { app.launchEnvironment["MEDIFLOW_APPLE_UITEST_SAVED_RECEIPT"] = nil }
            app.launch()
            let (row, write, field) = writeDraft(in: app)
            app.buttons["BackButton"].firstMatch.tap()
            let trash = app.buttons["Cestino"].firstMatch
            waitForUIReady(trash, in: app)
            trash.tap()
            let alert = app.alerts["Lasciare la scheda?"].firstMatch
            if !stored {
                XCTAssertTrue(alert.waitForExistence(timeout: 5))
                let shot = XCTAttachment(screenshot: app.screenshot())
                shot.name = "bozza-lasciata"; shot.lifetime = .keepAlways
                add(shot)
                alert.buttons["Resta qui"].firstMatch.tap()
                XCTAssertTrue(alert.waitForNonExistence(timeout: 5))
            } else {
                XCTAssertFalse(alert.waitForExistence(timeout: 2))
                app.buttons["Attivi"].firstMatch.tap()
            }
            waitForUIReady(row, in: app)
            row.tap()
            XCTAssertTrue(write.waitForExistence(timeout: 10))
            XCTAssertEqual(write.label, "Riprendi la bozza")
            write.tap()
            waitForUIReady(field, in: app)
            XCTAssertEqual(field.value as? String, "Bozza sintetica")
            app.terminate()
        }
    }

    func testCoveredPatientSheetRequiresConfirmationBeforeLeaving() {
        let app = XCUIApplication()
        app.launchEnvironment = ["MEDIFLOW_APPLE_UITEST_PATIENTS": "1", "MEDIFLOW_APPLE_UITEST_VISIT": UUID().uuidString,
            "MEDIFLOW_APPLE_UITEST_SILENT_MAC": "1", "MEDIFLOW_APPLE_UITEST_SAVED_RECEIPT": "edited",
            "MEDIFLOW_APPLE_UITEST_DIARY": "1"]
        setTestPosture()
        app.launch()
        let menu = app.buttons["patient-regional-worklist-menu"].firstMatch
        let row = app.buttons["patient-cell-visit-synthetic-patient"].firstMatch
        waitForUIReady(row, in: app, timeout: 15)
        if menu.exists && menu.isHittable { menu.tap() }
        let create = app.buttons["new-patient-button"].firstMatch
        let field: XCUIElement
        if create.exists && create.isHittable {
            create.tap()
            field = app.textFields["new-patient-first-name"].firstMatch
        } else {
            row.tap()
            let edit = app.buttons["edit-patient-button"].firstMatch
            waitForUIReady(edit, in: app, timeout: 10)
            edit.tap()
            field = app.textFields["edit-patient-address"].firstMatch
            scrollTo(field, in: app)
        }
        waitForUIReady(field, in: app, timeout: 5)
        field.tap()
        field.typeText("Solo sintetico")
        sendToBackground(app)
        app.activate()
        let visits = app.buttons["privacy-shield-visits"]
        waitForUIReady(visits, in: app, timeout: 4)
        XCTAssertFalse(field.exists)
        visits.tap()
        let stay = app.buttons["Resta qui"]
        waitForUIReady(stay, in: app, timeout: 4)
        XCTAssertFalse(field.exists)
        stay.tap()
        waitForUIReady(visits, in: app, timeout: 4)
        visits.tap()
        waitForUIReady(app.buttons["Vai alle visite"], in: app, timeout: 4)
        app.buttons["Vai alle visite"].tap()
        waitForUIReady(app.buttons["mobile-visit-unlock"], in: app, timeout: 5)
        XCTAssertFalse(field.exists)
    }

    func testSilentMacWithoutLocalVisitsOffersOnlySessionControls() {
        setTestPosture()
        let app = XCUIApplication()
        app.launchEnvironment = ["MEDIFLOW_APPLE_UITEST_PATIENTS": "1", "MEDIFLOW_APPLE_UITEST_VISIT": UUID().uuidString,
                                 "MEDIFLOW_APPLE_UITEST_SILENT_MAC": "1"]
        app.launch()
        XCTAssertTrue(app.buttons["patient-cell-visit-synthetic-patient"].firstMatch.waitForExistence(timeout: 12))
        sendToBackground(app)
        app.activate()
        XCTAssertTrue(app.buttons["privacy-shield-lock"].waitForExistence(timeout: 3))
        XCTAssertFalse(app.buttons["privacy-shield-visits"].exists)
        XCTAssertTrue(app.buttons["privacy-shield-retry"].waitForExistence(timeout: 7))
        XCTAssertFalse(app.buttons["privacy-shield-visits"].exists)
    }

    func testBackgroundWithSilentMacOpensOnlyLocalVisit() {
        setTestPosture()
        let app = XCUIApplication()
        app.launchEnvironment = ["MEDIFLOW_APPLE_UITEST_PATIENTS": "1", "MEDIFLOW_APPLE_UITEST_VISIT": UUID().uuidString,
                                 "MEDIFLOW_APPLE_UITEST_SILENT_MAC": "1"]
        prepareDossier(app)
        let note = app.textViews["mobile-visit-note"]
        scrollTo(note, in: app)
        note.tap()
        note.typeText("Appunto prima del blocco")
        sendToBackground(app)
        func visible(_ element: XCUIElement) -> Bool {
            element.exists || element.waitForExistence(timeout: 3)
        }
        let start = ProcessInfo.processInfo.systemUptime
        app.activate()
        let offline = app.buttons["privacy-shield-visits"]
        XCTAssertTrue(visible(app.buttons["privacy-shield-lock"]))
        XCTAssertTrue(visible(offline), "La verifica in corso deve lasciare accessibili le visite")
        waitForUIReady(offline, in: app, timeout: 3)
        XCTAssertFalse(app.buttons["privacy-shield-retry"].exists)
        XCTAssertFalse(note.exists)
        XCTAssertFalse(app.buttons["patient-cell-visit-synthetic-patient"].firstMatch.exists)
        offline.doubleTap()
        let unlock = app.buttons["mobile-visit-unlock"]
        XCTAssertTrue(visible(unlock))
        XCTAssertFalse(note.exists)
        XCTAssertFalse(app.buttons["patient-cell-visit-synthetic-patient"].firstMatch.exists)
        unlock.tap()
        let open = app.buttons["mobile-visit-open-note"].firstMatch
        XCTAssertTrue(visible(open))
        open.tap()
        XCTAssertTrue(visible(app.staticTexts["mobile-visit-allergies"]))
        print("Riapertura-scheda: \(ProcessInfo.processInfo.systemUptime - start) s")
        XCTAssertEqual(note.value as? String, "Appunto prima del blocco")
        XCTAssertFalse(app.buttons["mobile-visit-choose-patient"].exists)
    }

    func testVisitEntryKeepsFirstPatientVisibleAtAX5() throws {
        try XCTSkipUnless(UIDevice.current.userInterfaceIdiom == .phone, "compact-only layout contract")
        let app = XCUIApplication()
        app.launchEnvironment = [
            "MEDIFLOW_APPLE_UITEST_PATIENTS": "1",
            "MEDIFLOW_APPLE_UITEST_VISIT": UUID().uuidString,
            "MEDIFLOW_APPLE_UITEST_DYNAMIC_TYPE_SIZE": "accessibility5"
        ]
        app.launch()
        let row = app.buttons["patient-cell-visit-synthetic-patient"]
        XCTAssertTrue(row.waitForExistence(timeout: 15))
        let readingFrame = app.worklistReadingFrame()
        XCTAssertTrue(row.isHittable)
        XCTAssertTrue(readingFrame.contains(row.frame))

        openVisit(app)
        let close = app.buttons["mobile-visit-close"]
        XCTAssertTrue(close.waitForExistence(timeout: 5))
        close.tap()
        XCTAssertTrue(close.waitForNonExistence(timeout: 5))
        XCTAssertTrue(row.isHittable)
        XCTAssertTrue(readingFrame.contains(row.frame))
        row.tap()
        XCTAssertTrue(app.descendants(matching: .any)
            .matching(identifier: "patient-detail-name").firstMatch.waitForExistence(timeout: 10))
    }

    func testRealAppVisitPreparationOfflineRestartAndOrdinaryRegistration() {
        let app = XCUIApplication()
        let run = UUID().uuidString
        app.launchEnvironment = ["MEDIFLOW_APPLE_UITEST_PATIENTS": "1", "MEDIFLOW_APPLE_UITEST_VISIT": run]
        prepareDossier(app)
        let allergies = app.staticTexts["mobile-visit-allergies"]
        app.terminate()
        app.launchEnvironment["MEDIFLOW_APPLE_UITEST_VISIT_OFFLINE"] = "1"
        openOfflineDossier(app)
        XCTAssertEqual(allergies.label, "Sostanza sintetica · Riferito · paziente · Orticaria · Grave")
        let note = app.textViews["mobile-visit-note"]
        scrollTo(note, in: app)
        waitForUIReady(note, in: app)
        note.tap()
        let start = floor(Date().timeIntervalSince1970)
        note.typeText("Appunto solo sintetico conservato senza rete.")
        let end = Date().timeIntervalSince1970
        app.terminate()
        openOfflineDossier(app)
        XCTAssertTrue(app.descendants(matching: .any)["mobile-visit-date"].firstMatch.waitForExistence(timeout: 5))
        scrollTo(note, in: app)
        XCTAssertEqual(note.value as? String, "Appunto solo sintetico conservato senza rete.")
        let offline = XCTAttachment(screenshot: app.screenshot())
        offline.name = "real-app-synthetic-offline-note"
        offline.lifetime = .keepAlways
        add(offline)
        app.terminate()
        app.launchEnvironment["MEDIFLOW_APPLE_UITEST_VISIT_OFFLINE"] = nil
        app.launchEnvironment["MEDIFLOW_APPLE_UITEST_VISIT_LOST_ACK"] = "1"
        app.launchEnvironment["MEDIFLOW_APPLE_UITEST_VISIT_STARTED"] = String(start)
        app.launchEnvironment["MEDIFLOW_APPLE_UITEST_VISIT_ENDED"] = String(end)
        reviewOnline(app)
        let consent = app.switches["Ho confrontato le fonti aggiornate e rivisto l’appunto"]
        scrollTo(consent, in: app)
        XCTAssertTrue(consent.waitForExistence(timeout: 10))
        consent.tap()
        app.buttons["mobile-visit-import"].tap()
        let diary = app.buttons["patient-section-diary"]
        XCTAssertTrue(diary.waitForExistence(timeout: 10))
        XCTAssertTrue(diary.isSelected, "Import must reveal the ordinary diary, preserving the prepared draft")
        let composer = app.buttons["homebase-open-new-entry-button"]
        scrollTo(composer, in: app)
        XCTAssertTrue(composer.waitForExistence(timeout: 10))
        composer.tap()
        let date = app.staticTexts["mobile-visit-composer-date"]
        XCTAssertTrue(date.waitForExistence(timeout: 5))
        XCTAssertTrue(date.isHittable && date.label.hasPrefix("Visita del "))
        capture(app, "visita-prima-di-registrare")
        let save = app.buttons["homebase-create-entry-button"]
        scrollTo(save, in: app)
        let title = app.textFields["homebase-new-entry-title-field"]
        XCTAssertEqual(title.value as? String, "Appunto visita")
        save.tap()
        let blocked = XCTNSPredicateExpectation(predicate: NSPredicate(format: "enabled == false"), object: save)
        XCTAssertEqual(XCTWaiter.wait(for: [blocked], timeout: 15), .completed)
        XCTAssertEqual(title.value as? String, "Appunto visita")
        app.terminate()
        reviewOnline(app)
        let check = app.buttons["mobile-visit-reconcile"]
        scrollTo(check, in: app)
        waitForUIReady(check, in: app)
        XCTAssertTrue(app.staticTexts["mobile-visit-receipt"].label.contains("Esito incerto"))
        check.tap()
        let receipt = app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "registrato in cartella e confermato")).firstMatch
        scrollTo(receipt, in: app)
        XCTAssertTrue(receipt.waitForExistence(timeout: 10))
        let confirmed = XCTAttachment(screenshot: app.screenshot())
        confirmed.name = "real-app-synthetic-confirmed-receipt"
        confirmed.lifetime = .keepAlways
        add(confirmed)
    }

    private func savedReceipt(_ mode: String) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchEnvironment = ["MEDIFLOW_APPLE_UITEST_PATIENTS": "1", "MEDIFLOW_APPLE_UITEST_VISIT": UUID().uuidString,
                                 "MEDIFLOW_APPLE_UITEST_VISIT_OFFLINE": "1", "MEDIFLOW_APPLE_UITEST_SAVED_RECEIPT": mode]
        openOfflineDossier(app)
        return app
    }

    func testTwoVisitsShowDatePreviewAndCurrentReceiptInList() {
        let app = XCUIApplication()
        app.launchEnvironment = ["MEDIFLOW_APPLE_UITEST_PATIENTS": "1", "MEDIFLOW_APPLE_UITEST_VISIT": UUID().uuidString,
                                 "MEDIFLOW_APPLE_UITEST_VISIT_OFFLINE": "1", "MEDIFLOW_APPLE_UITEST_SAVED_RECEIPT": "two"]
        app.launch()
        openVisit(app)
        waitForUIReady(app.buttons["mobile-visit-unlock"], in: app)
        app.buttons["mobile-visit-unlock"].tap()
        let rows = app.buttons.matching(identifier: "mobile-visit-open-note")
        XCTAssertTrue(rows.element(boundBy: 1).waitForExistence(timeout: 5))
        let labels = rows.allElementsBoundByIndex.map(\.label)
        XCTAssertTrue(labels.allSatisfy { $0.contains("Visita del ") }, "\(labels)")
        XCTAssertTrue(labels.contains { $0.contains("Appunto sintetico") && $0.contains("Registrato") })
        XCTAssertTrue(labels.contains { $0.contains("Controllo successivo") && $0.contains("Non registrato") })
        let reviews = app.buttons.matching(identifier: "mobile-visit-review").allElementsBoundByIndex.map(\.label)
        XCTAssertEqual(Set(reviews).count, 2, "\(reviews)")
        XCTAssertTrue(reviews.allSatisfy { $0.hasPrefix("Rivedi sul Mac, Sintetico Paziente, Visita del ") }, "\(reviews)")
        capture(app, "visita-elenco")
    }

    func testEditedNoteDoesNotShowOldReceiptAsCurrent() {
        let app = savedReceipt("edited")
        let receipt = app.staticTexts["mobile-visit-receipt"]
        XCTAssertTrue(receipt.label.contains("modifiche successive non sono registrate"), receipt.label)
        let back = app.buttons["Torna ai dossier"]
        scrollTo(back, in: app)
        back.tap()
        let row = app.buttons["mobile-visit-open-note"].firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 5))
        XCTAssertTrue(row.label.contains("Modificato dopo la registrazione"), row.label)
    }

    func testLegacySubmittedNoteExplainsReadOnlyAndOffersReturn() {
        let app = savedReceipt("legacy")
        XCTAssertTrue(app.staticTexts["mobile-visit-legacy-submitted"].waitForExistence(timeout: 4))
        XCTAssertFalse(app.textViews["mobile-visit-note"].exists)
        XCTAssertEqual(app.staticTexts.matching(identifier: "mobile-visit-receipt").count, 1)
        XCTAssertTrue(app.staticTexts["mobile-visit-receipt"].label.contains("confermato sul Mac"))
        let back = app.buttons["Torna ai dossier"]
        scrollTo(back, in: app)
        back.tap()
        XCTAssertTrue(app.buttons["mobile-visit-open-note"].firstMatch.waitForExistence(timeout: 5))
    }

    func testVisitWarningsIncludeDeletedRowsAndUnknownTherapiesRemainVisible() {
        let app = XCUIApplication()
        app.launchEnvironment = ["MEDIFLOW_APPLE_UITEST_PATIENTS": "1", "MEDIFLOW_APPLE_UITEST_VISIT": UUID().uuidString,
                                 "MEDIFLOW_APPLE_UITEST_VISIT_LONG": "limit"]
        prepareDossier(app)
        XCTAssertTrue(app.staticTexts["Possono mancare altre terapie, anche in corso"].exists)
        XCTAssertTrue(app.staticTexts["Farmaco 3 · Una compressa · sperimentale"].exists)
        XCTAssertTrue(app.buttons["Mostra tutte le 96 terapie in corso"].exists)
        XCTAssertTrue(app.buttons["Sospese e concluse (3)"].exists)
        XCTAssertTrue(app.staticTexts["Possono mancare voci più vecchie"].exists)
    }

    func testLongDossierKeepsNoteAboveHTMLDiary() {
        let app = XCUIApplication()
        app.launchArguments = ["-mediflow.apple.appearance.theme", "light"]
        app.launchEnvironment = ["MEDIFLOW_APPLE_UITEST_PATIENTS": "1", "MEDIFLOW_APPLE_UITEST_VISIT": UUID().uuidString,
                                 "MEDIFLOW_APPLE_UITEST_VISIT_LONG": "1"]
        prepareDossier(app)
        let note = app.textViews["mobile-visit-note"]
        XCTAssertTrue(note.waitForExistence(timeout: 10))
        let dossier = app.scrollViews.containing(.staticText, identifier: "mobile-visit-allergies").firstMatch
        let diary = dossier.staticTexts["Diario"].firstMatch
        XCTAssertTrue(diary.exists)
        XCTAssertLessThan(note.frame.minY, diary.frame.minY)
        XCTAssertEqual(dossier.staticTexts.matching(NSPredicate(format: "label == %@", "Sintetico Paziente")).count, 1)
        XCTAssertTrue(dossier.staticTexts["Nessuna diagnosi registrata"].exists)
        XCTAssertFalse(dossier.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "<p>")).firstMatch.exists)
        let more = app.buttons["mobile-visit-more-diary"]
        XCTAssertTrue(more.exists)
        XCTAssertEqual(more.label, "Altre 96 voci")
        let normalHeight = app.staticTexts["mobile-visit-allergies"].frame.height
        let ongoing = dossier.buttons["Mostra tutte le 18 terapie in corso"]
        let stopped = dossier.buttons["Sospese e concluse (2)"]
        let drugs = dossier.staticTexts.matching(NSPredicate(format: "label BEGINSWITH %@", "Farmaco "))
        XCTAssertEqual(drugs.count, 8)
        XCTAssertTrue(drugs.allElementsBoundByIndex.allSatisfy { $0.label.hasSuffix("In corso") })
        XCTAssertTrue(ongoing.exists && stopped.exists)
        capture(app, "visita-lunga-chiaro")
        let start = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.75))
        let end = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
        start.press(forDuration: 0.05, thenDragTo: end, withVelocity: .slow, thenHoldForDuration: 0.2)
        waitForUIReady(ongoing, in: app)
        waitForUIReady(stopped, in: app)
        capture(app, "visita-terapie")
        ongoing.tap()
        XCTAssertEqual(drugs.count, 18)
        scrollTo(stopped, in: app)
        XCTAssertEqual(stopped.value as? String, "Compresso")
        stopped.tap()
        XCTAssertEqual(stopped.value as? String, "Espanso")
        XCTAssertEqual(drugs.count, 20)
        XCTAssertTrue(drugs.allElementsBoundByIndex.suffix(2).allSatisfy { $0.label.hasSuffix("Sospesa") })
        scrollTo(note, in: app)
        waitForUIReady(note, in: app)
        capture(app, "visita-sospese")
        note.tap()
        note.typeText("Testo <p> letterale")
        XCTAssertEqual(note.value as? String, "Testo <p> letterale")
        if app.keyboards.firstMatch.exists {
            app.buttons["Allergie"].tap()
            XCTAssertTrue(app.staticTexts["mobile-visit-allergies"].isHittable)
            app.buttons["Appunto"].tap()
            XCTAssertTrue(note.isHittable)
            app.buttons["Fine"].tap()
        }
        scrollTo(more, in: app)
        let first = app.textViews.matching(NSPredicate(format: "value CONTAINS %@", "Paragrafo 1")).firstMatch
        XCTAssertTrue(first.waitForExistence(timeout: 10))
        XCTAssertTrue((first.value as? String)?.contains("Seconda voce") == true)
        XCTAssertFalse(app.staticTexts.matching(NSPredicate(format: "label ENDSWITH %@", "Visita 4")).firstMatch.exists)
        XCTAssertTrue(dossier.staticTexts["Possono mancare voci più vecchie"].exists)
        capture(app, "visita-lunga-diario")
        more.tap()
        XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label ENDSWITH %@", "Visita 4")).firstMatch.waitForExistence(timeout: 5))
        app.terminate()
        app.launchArguments = ["-mediflow.apple.appearance.theme", "dark", "-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityL"]
        app.launchEnvironment["MEDIFLOW_APPLE_UITEST_VISIT_OFFLINE"] = "1"
        app.launchEnvironment["MEDIFLOW_APPLE_UITEST_DYNAMIC_TYPE_SIZE"] = "accessibility2"
        openOfflineDossier(app)
        capture(app, "visita-lunga-scuro")
        XCTAssertGreaterThan(app.staticTexts["mobile-visit-allergies"].frame.height, normalHeight)
        scrollTo(ongoing, in: app)
        capture(app, "visita-terapie-scuro")
        scrollTo(note, in: app)
        XCTAssertTrue(note.isHittable)
        XCTAssertEqual(note.value as? String, "Testo <p> letterale")
        capture(app, "visita-lunga-scuro-appunto")
    }

    private func capture(_ app: XCUIApplication, _ name: String) {
        let attachment = XCTAttachment(screenshot: app.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }

    private func prepareDossier(_ app: XCUIApplication) {
        app.launch()
        openVisit(app)
        waitForUIReady(app.buttons["mobile-visit-choose-patient"], in: app)
        app.buttons["mobile-visit-choose-patient"].tap()
        waitForUIReady(app.buttons["Sintetico Paziente"].firstMatch, in: app)
        let patientOption = app.buttons["Sintetico Paziente"].firstMatch
        var previousFrame: CGRect?
        let stableFrame = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            let frame = patientOption.frame
            defer { previousFrame = frame }
            return !frame.isEmpty && frame == previousFrame
        }, object: patientOption)
        XCTAssertEqual(XCTWaiter.wait(for: [stableFrame], timeout: 10), .completed)
        patientOption.tap()
        let selectedPatient = app.staticTexts["Paziente scelto: Sintetico Paziente"]
        var patientSelected = selectedPatient.waitForExistence(timeout: 10)
        if !patientSelected, patientOption.exists, patientOption.isHittable {
            attachUIReadinessDiagnostics(in: app, named: "Menu paziente ancora aperto dopo il primo tap")
            patientOption.tap()
            patientSelected = selectedPatient.waitForExistence(timeout: 20)
        }
        if !patientSelected {
            attachUIReadinessDiagnostics(in: app, named: "Paziente non scelto dopo il tap")
        }
        XCTAssertTrue(patientSelected, "La scelta deve confermare il paziente prima di preparare la visita")
        waitForUIReady(app.buttons["mobile-visit-prepare"], in: app)
        app.buttons["mobile-visit-prepare"].tap()
        waitForUIReady(app.buttons["Acconsento e preparo il dossier"], in: app)
        app.buttons["Acconsento e preparo il dossier"].tap()
        let allergies = app.staticTexts["mobile-visit-allergies"]
        XCTAssertTrue(allergies.waitForExistence(timeout: 10))
    }

    private func openOfflineDossier(_ app: XCUIApplication) {
        app.launch()
        openVisit(app)
        waitForUIReady(app.buttons["mobile-visit-unlock"], in: app)
        app.buttons["mobile-visit-unlock"].tap()
        let open = app.buttons["mobile-visit-open-note"].firstMatch
        waitForUIReady(open, in: app)
        open.tap()
        XCTAssertTrue(app.staticTexts["mobile-visit-allergies"].waitForExistence(timeout: 10))
        XCTAssertFalse(app.buttons["mobile-visit-choose-patient"].exists)
    }

    private func reviewOnline(_ app: XCUIApplication) {
        app.launch()
        openVisit(app)
        waitForUIReady(app.buttons["mobile-visit-unlock"], in: app)
        app.buttons["mobile-visit-unlock"].tap()
        XCTAssertTrue(app.buttons["mobile-visit-find-mac"].firstMatch.waitForExistence(timeout: 5))
        let review = app.buttons["mobile-visit-review"].firstMatch
        scrollTo(review, in: app)
        review.tap()
        app.secureTextFields["mobile-visit-password"].tap()
        app.secureTextFields["mobile-visit-password"].typeText(String(Int.random(in: 1000...9999)))
        app.buttons["mobile-visit-authenticate"].tap()
        XCTAssertTrue(app.staticTexts["mobile-visit-allergies"].waitForExistence(timeout: 15))
    }

    private func openVisit(_ app: XCUIApplication) {
        XCTAssertTrue(app.descendants(matching: .any)
            .matching(identifier: "clinical-workspace-patients-view").firstMatch.waitForExistence(timeout: 15))
        let entry = app.buttons["mobile-visit-entry"]
        if !entry.isHittable {
            let tools = app.buttons["patient-worklist-tools-menu"]
            if tools.isHittable {
                tools.tap()
            } else {
                let overflow = app.navigationBarOverflowButton
                XCTAssertTrue(overflow.waitForExistence(timeout: 5))
                overflow.tap()
                let menu = tools.isHittable ? tools : app.buttons["Elenco"]
                XCTAssertTrue(menu.waitForExistence(timeout: 5))
                menu.tap()
            }
        }
        XCTAssertTrue(entry.waitForExistence(timeout: 5))
        XCTAssertTrue(entry.isHittable)
        entry.tap()
    }

    private func scrollTo(_ element: XCUIElement, in app: XCUIApplication) {
        for _ in 0..<12 {
            if element.exists && element.isHittable { return }
            app.swipeUp()
        }
    }
}
