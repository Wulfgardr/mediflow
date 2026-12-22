import XCTest

final class MobileVisitProductUITests: XCTestCase {
    override func setUpWithError() throws {
        continueAfterFailure = false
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
        // XCUITest can drop a tap on a SwiftUI Menu item (run 40966198006: menu still open,
        // item hittable, no selection). One more tap is allowed only while the same menu is
        // still presented, which proves the first tap was not delivered to the app.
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
        app.terminate()
        app.launchEnvironment["MEDIFLOW_APPLE_UITEST_VISIT_OFFLINE"] = "1"
        openOfflineDossier(app)
        XCTAssertEqual(allergies.label, "Sostanza sintetica · Orticaria · Grave")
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
