import XCTest
import notify

private final class SyntheticMacGate {
    let name = "mediflow.uitest.mac.\(UUID().uuidString)"
    private var token: Int32 = 0

    init() { XCTAssertEqual(notify_register_check(name, &token), UInt32(NOTIFY_STATUS_OK)) }
    deinit { notify_set_state(token, 0); notify_cancel(token) }

    func hold() { set(1) }
    func release() { set(0) }

    private func set(_ state: UInt64) { XCTAssertEqual(notify_set_state(token, state), UInt32(NOTIFY_STATUS_OK)) }
}

final class MobileVisitProductUITests: XCTestCase {
    override func setUpWithError() throws {
        continueAfterFailure = false
        setTestPosture()
    }

    private func sendToBackground(_ app: XCUIApplication) {
        XCUIDevice.shared.press(.home)
        let background = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            app.state == .runningBackground || app.state == .runningBackgroundSuspended
        }, object: app)
        XCTAssertEqual(XCTWaiter.wait(for: [background], timeout: 30), .completed)
    }

    private func onlineApp() -> XCUIApplication {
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
            }
        }
    }

    func testReturnTwiceToList() { checkReturns(fromChart: false) }
    func testReturnTwiceToChart() { checkReturns(fromChart: true) }

    func testOfflineTypingKeepsEditorAboveKeyboard() { checkTyping(typeSize: nil, shortest: 100) }
    func testOfflineTypingKeepsAllergiesAndStateAtAX5() { checkTyping(typeSize: "accessibility5", shortest: 50) }

    private func checkTyping(typeSize: String?, shortest: CGFloat) {
        let app = XCUIApplication()
        app.launchEnvironment = ["MEDIFLOW_APPLE_UITEST_PATIENTS": "1", "MEDIFLOW_APPLE_UITEST_VISIT": UUID().uuidString,
                                 "MEDIFLOW_APPLE_UITEST_VISIT_OFFLINE": "1", "MEDIFLOW_APPLE_UITEST_SAVED_RECEIPT": "day"]
        app.launchEnvironment["MEDIFLOW_APPLE_UITEST_DYNAMIC_TYPE_SIZE"] = typeSize
        app.launch()
        openVisit(app)
        press("mobile-visit-unlock", in: app)
        press("today-open-visit", in: app)
        let note = startWriting(in: app)
        XCTAssertFalse(app.buttons["mobile-visit-done"].firstMatch.isEnabled, "Senza testo non c’è niente da finire")
        note.typeText("Uno\nDue\nTre\nQuattro\nCinque")
        assertTyped("Uno\nDue\nTre\nQuattro\nCinque", in: note)
        capture(app, "visita-scrive-\(typeSize ?? "normale")")
        let window = app.windows.firstMatch.frame
        let keyboard = app.keyboards.firstMatch
        let limit = keyboard.exists ? keyboard.frame.minY : window.maxY
        let state = element("mobile-visit-state", in: app)
        XCTAssertEqual(state.label, "Appunto non registrato")
        let allergies = app.staticTexts["mobile-visit-allergies"].firstMatch
        XCTAssertTrue(allergies.label.contains("Penicillina") && allergies.label.contains("Mezzo di contrasto iodato"), allergies.label)
        for part in [element("mobile-visit-person", in: app), allergies, note, state] {
            XCTAssertTrue(part.isHittable, "\(part)")
            XCTAssertGreaterThanOrEqual(part.frame.minY, window.minY, "\(part)")
            XCTAssertLessThanOrEqual(part.frame.maxY, limit + 1, "\(part.frame) / \(limit)")
        }
        XCTAssertGreaterThanOrEqual(note.frame.height, shortest)
        XCTAssertLessThanOrEqual(allergies.frame.maxY, note.frame.minY + 1, "Le allergie restano sopra il testo")
        XCTAssertTrue(app.buttons["mobile-visit-done"].firstMatch.isHittable)
    }

    private func checkTouch(_ elements: [XCUIElement], file: StaticString = #filePath, line: UInt = #line) {
        for element in elements where element.exists {
            XCTAssertGreaterThanOrEqual(element.frame.height + 0.5, 44, "\(element)", file: file, line: line)
            XCTAssertGreaterThanOrEqual(element.frame.width + 0.5, 44, "\(element)", file: file, line: line)
        }
    }

    func testVisitCommandsAreLargeEnoughAndSpeakItalian() {
        let app = peopleApp(["MEDIFLOW_APPLE_UITEST_SAVED_RECEIPT": "doubts"])
        app.launch()
        XCTAssertTrue(app.buttons["patient-cell-visit-synthetic-patient"].firstMatch.waitForExistence(timeout: 20))
        checkTouch([app.buttons["patient-cell-visit-synthetic-patient"].firstMatch])
        openVisit(app)
        press("mobile-visit-unlock", in: app)
        let prepare = app.buttons["today-prepare"].firstMatch
        XCTAssertTrue(prepare.waitForExistence(timeout: 5))
        checkTouch([prepare])
        press("mobile-visit-open-note", in: app)
        if !app.buttons["mobile-visit-doubt-yes"].firstMatch.waitForExistence(timeout: 3) { startWriting(in: app) }
        let settle = app.buttons["mobile-visit-doubt-yes"].firstMatch
        let correct = app.buttons["mobile-visit-doubt-correct"].firstMatch
        if settle.waitForExistence(timeout: 3) {
            checkTouch([settle, correct])
            XCTAssertEqual(correct.label, "Correggi l’appunto")
        }
        if app.textViews["mobile-visit-note"].exists { leaveWriting(in: app) }
        let review = app.buttons["mobile-visit-review"].firstMatch
        XCTAssertTrue(review.waitForExistence(timeout: 5))
        XCTAssertEqual(review.label, "Rivedi e registra")
        XCTAssertFalse(app.buttons.matching(NSPredicate(format: "label IN %@", ["More", "Close", "Back", "Cancel"])).firstMatch.exists)
        press("mobile-visit-review", in: app)
        let cancel = app.buttons["mobile-visit-cancel-access"].firstMatch
        XCTAssertTrue(cancel.waitForExistence(timeout: 10))
        checkTouch([cancel, app.textFields["mobile-visit-username"], app.secureTextFields["mobile-visit-password"]])
    }

    func testDecisionsTellHomonymsApart() {
        let app = peopleApp(["MEDIFLOW_APPLE_UITEST_SAVED_RECEIPT": "day", "MEDIFLOW_APPLE_UITEST_VISIT_OFFLINE": "1"])
        app.launch()
        XCTAssertNotNil(app.clinicalTabButtons().first { $0.label == "Da decidere" })
        app.clinicalTabButtons().first { $0.label == "Da decidere" }?.tap()
        let unlock = app.buttons["decisions-unlock"].firstMatch
        waitForUIReady(unlock, in: app)
        XCTAssertEqual(unlock.label, "Apri le visite")
        unlock.tap()
        let row = app.buttons.matching(identifier: "decisions-note")
            .matching(NSPredicate(format: "label CONTAINS %@", "Zrecord Zexampleb Xlog, ")).firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 5))
        XCTAssertTrue(row.label.contains("anni") && row.label.contains("Appunto non registrato"), row.label)
        XCTAssertFalse(row.label.contains("…"), "Niente testo clinico tagliato")
    }

    func testTodaySaysWhichCheckupsAreLateAndHowManyItHides() {
        let app = XCUIApplication()
        app.launchEnvironment = ["MEDIFLOW_APPLE_DEMO": "1", "MEDIFLOW_APPLE_DEV_SKIP_KEYCHAIN": "1"]
        app.launch()
        openToday(app)
        let more = app.buttons["today-more-checkups"].firstMatch
        let rows = app.descendants(matching: .any).matching(identifier: "today-checkup")
        XCTAssertTrue(rows.firstMatch.waitForExistence(timeout: 10))
        scrollTo(more, in: app)
        XCTAssertTrue(more.label.contains("Altri 2 controlli, 1 in ritardo"), more.label)
        let labels = rows.allElementsBoundByIndex.map(\.label)
        XCTAssertTrue(labels.contains { $0.contains("In ritardo di 2 giorni") && $0.contains("anni") }, "\(labels)")
        XCTAssertTrue(labels.contains { $0.contains("Oggi") }, "\(labels)")
        XCTAssertFalse(labels.contains { $0.contains("Pianificato") || $0.contains("Scaduto") }, "\(labels)")
        capture(app, "oggi-controlli")
    }

    func testAScrolledChartKeepsPersonAndAllergiesInView() {
        let app = XCUIApplication()
        app.launchEnvironment = ["MEDIFLOW_APPLE_UITEST_PATIENTS": "1", "MEDIFLOW_APPLE_DEV_SKIP_KEYCHAIN": "1",
                                 "MEDIFLOW_APPLE_UITEST_SINGLE_PATIENT": "1", "MEDIFLOW_APPLE_UITEST_PATIENT_ALLERGIES": "recorded"]
        app.launch()
        let row = app.buttons["patient-cell-uitest-1"]
        waitForUIReady(row, in: app)
        row.tap()
        XCTAssertTrue(app.staticTexts["patient-detail-name"].waitForExistence(timeout: 10))
        let allergies = app.staticTexts["patient-pinned-allergies"]
        XCTAssertFalse(allergies.exists)
        let chart = app.scrollViews["patient-chart-scroll-view"]
        for _ in 0..<6 where !allergies.exists { chart.swipeUp(velocity: .slow) }
        XCTAssertTrue(allergies.waitForExistence(timeout: 5))
        XCTAssertTrue(allergies.label.contains("Amoxicillina"), allergies.label)
        let name = app.staticTexts["patient-pinned-name"]
        waitForUIReady(name, in: app, timeout: 5)
        XCTAssertTrue(name.label.hasPrefix("Zcase Xdemo"), name.label)
        let sections = element("patient-section-navigation", in: app)
        XCTAssertGreaterThanOrEqual(allergies.frame.minY, sections.frame.maxY - 5)
        XCTAssertTrue(allergies.isHittable)
        let diary = app.buttons["patient-section-diary"].firstMatch
        XCTAssertTrue(diary.isHittable)
        capture(app, "scheda-scorsa")
        for _ in 0..<8 where allergies.exists { chart.swipeDown() }
        XCTAssertFalse(allergies.exists)
        XCTAssertTrue(app.staticTexts["patient-detail-name"].isHittable)
    }

    func testManyAllergiesLeaveRoomToWrite() { checkManyAllergies(typeSize: nil) }
    func testManyAllergiesLeaveRoomToWriteAtAX1() { checkManyAllergies(typeSize: "accessibility1") }
    func testManyAllergiesLeaveRoomToWriteAtAX5() { checkManyAllergies(typeSize: "accessibility5") }

    private func checkManyAllergies(typeSize: String?) {
        let names = ["Penicillina", "Mezzo di contrasto iodato", "Acido acetilsalicilico", "Lattice", "Sulfametoxazolo", "Ceftriaxone"]
        let app = peopleApp(["MEDIFLOW_APPLE_UITEST_VISIT_OFFLINE": "1", "MEDIFLOW_APPLE_UITEST_SAVED_RECEIPT": "day",
                             "MEDIFLOW_APPLE_UITEST_VISIT_ALLERGIES": names.map { "\($0) · Orticaria · Grave" }.joined(separator: "\n")])
        app.launchEnvironment["MEDIFLOW_APPLE_UITEST_DYNAMIC_TYPE_SIZE"] = typeSize
        app.launch()
        openVisit(app)
        press("mobile-visit-unlock", in: app)
        press("today-open-visit", in: app)
        let note = startWriting(in: app)
        note.typeText("Uno\nDue\nTre\nQuattro")
        capture(app, "sei-allergie-\(typeSize ?? "normale")")
        assertTyped("Uno\nDue\nTre\nQuattro", in: note)
        let allergies = element("mobile-visit-allergies", in: app)
        for name in names { XCTAssertTrue(allergies.label.contains(name), allergies.label) }
        let keyboard = app.keyboards.firstMatch
        let limit = keyboard.exists ? keyboard.frame.minY : app.windows.firstMatch.frame.maxY
        XCTAssertGreaterThanOrEqual(note.frame.height, 44)
        XCTAssertLessThanOrEqual(note.frame.maxY, limit + 1)
        XCTAssertLessThanOrEqual(allergies.frame.maxY, note.frame.minY + 1)
        XCTAssertGreaterThanOrEqual(allergies.frame.height, 40)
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
        let actions = app.buttons["therapy-status-filter"].firstMatch
        scrollTo(actions, in: app)
        checkTouch([actions])
        actions.tap()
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
        assertTyped("Bozza sintetica", in: field)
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
        let scales = app.buttons["patient-section-scales"].firstMatch
        let sections = app.descendants(matching: .any)["patient-section-navigation"].firstMatch
        XCTAssertTrue(sections.waitForExistence(timeout: 10))
        for _ in 0..<8 where !scales.exists || scales.frame.maxX > sections.frame.maxX { sections.swipeLeft(velocity: .slow) }
        waitForUIReady(scales, in: app)
        scales.tap()
        let scale = app.buttons["scale-library-row-adl"].firstMatch
        XCTAssertTrue(scale.waitForExistence(timeout: 10))
        scrollTo(scale, in: app)
        scale.tap()
        let cancel = app.buttons["cancel-scale-button"].firstMatch
        waitForUIReady(cancel, in: app)
        XCTAssertFalse(app.alerts.firstMatch.exists)
        cancel.tap()
        XCTAssertTrue(write.waitForExistence(timeout: 10))
        for _ in 0..<4 where !write.isHittable { app.swipeDown() }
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
            let back = app.buttons["BackButton"].firstMatch
            if back.exists { back.tap() } else { XCTAssertTrue(row.isHittable) }
            openWorklistTools(in: app)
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
                openWorklistTools(in: app)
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

    func testARefusedRestoreSaysWhyInTheList() {
        for size in ["", "accessibility5"] {
            let app = onlineApp()
            app.launchEnvironment["MEDIFLOW_APPLE_UITEST_TRASH_REFUSED"] = "1"
            app.launchEnvironment["MEDIFLOW_APPLE_UITEST_DYNAMIC_TYPE_SIZE"] = size
            app.launch()
            waitForUIReady(app.buttons["patient-cell-visit-synthetic-patient"].firstMatch, in: app)
            openWorklistTools(in: app)
            let trash = app.buttons["Cestino"].firstMatch
            waitForUIReady(trash, in: app)
            trash.tap()
            let restore = app.buttons["Ripristina"].firstMatch
            XCTAssertTrue(restore.waitForExistence(timeout: 10))
            scrollTo(restore, in: app)
            restore.tap()
            let status = app.descendants(matching: .any)["mobile-paired-status"].firstMatch
            XCTAssertTrue(status.waitForExistence(timeout: 10), size)
            let reason = status.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "ha già questo identificativo")).firstMatch
            XCTAssertTrue(reason.exists, size)
            XCTAssertTrue(app.frame.intersects(reason.frame), size)
            XCTAssertTrue(restore.exists)
            let shot = XCTAttachment(screenshot: app.screenshot())
            shot.name = "ripristino-rifiutato-\(size)"; shot.lifetime = .keepAlways
            add(shot)
            app.terminate()
        }
    }

    func testTrashingTheOpenPatientReturnsToTheList() {
        let app = onlineApp()
        app.launch()
        let row = app.buttons["patient-cell-visit-synthetic-patient"].firstMatch
        waitForUIReady(row, in: app)
        row.tap()
        XCTAssertTrue(app.buttons["homebase-open-new-entry-button"].firstMatch.waitForExistence(timeout: 10))
        let ownMenu = app.buttons["patient-actions-overflow"].firstMatch
        let menu = ownMenu.exists ? ownMenu : app.navigationBarOverflowButton
        waitForUIReady(menu, in: app)
        menu.tap()
        let identified = app.buttons["soft-delete-patient-button"].firstMatch
        let trash = identified.waitForExistence(timeout: 3) ? identified : app.collectionViews.buttons["Elimina"].firstMatch
        waitForUIReady(trash, in: app, timeout: 5)
        trash.tap()
        let confirm = app.buttons["patient-delete-confirm-button"].firstMatch
        waitForUIReady(confirm, in: app, timeout: 10)
        confirm.tap()
        XCTAssertTrue(confirm.waitForNonExistence(timeout: 10))
        waitForUIReady(row, in: app, timeout: 10)
        XCTAssertFalse(app.buttons["BackButton"].firstMatch.exists)
    }

    func testCoveredPatientSheetRequiresConfirmationBeforeLeaving() {
        let app = XCUIApplication()
        app.launchEnvironment = ["MEDIFLOW_APPLE_UITEST_PATIENTS": "1", "MEDIFLOW_APPLE_UITEST_VISIT": UUID().uuidString,
            "MEDIFLOW_APPLE_UITEST_SILENT_MAC": "1", "MEDIFLOW_APPLE_UITEST_SAVED_RECEIPT": "edited",
            "MEDIFLOW_APPLE_UITEST_DIARY": "1"]
        app.launch()
        let row = app.buttons["patient-cell-visit-synthetic-patient"].firstMatch
        waitForUIReady(row, in: app, timeout: 15)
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
        waitForUIReady(field, in: app)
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

    func testAreaLinksOpenTheirSurfaceInTheOpenSession() {
        let app = onlineApp()
        app.launch()
        let row = app.buttons["patient-cell-visit-synthetic-patient"].firstMatch
        waitForUIReady(row, in: app)
        func open(_ area: String) { XCUIDevice.shared.system.open(URL(string: "mediflow://navigate?area=\(area)")!) }
        func surface(_ identifier: String) -> XCUIElement { app.descendants(matching: .any)[identifier].firstMatch }
        for area in ["diary", "analytics", "agenda", "settings"] {
            open(area)
            XCTAssertTrue(surface("clinical-workspace-\(area)-view").waitForExistence(timeout: 15), area)
        }
        open("scales")
        waitForUIReady(row, in: app)
        row.tap()
        XCTAssertTrue(surface("patient-detail-name").waitForExistence(timeout: 15))
        open("scales")
        let scales = app.buttons["patient-section-scales"].firstMatch
        XCTAssertTrue(scales.waitForExistence(timeout: 15))
        XCTAssertTrue(scales.isSelected, "Con un paziente aperto le scale sono le sue")
    }

    func testSilentMacWithoutLocalVisitsOffersOnlySessionControls() {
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
        let app = XCUIApplication()
        app.launchEnvironment = ["MEDIFLOW_APPLE_UITEST_PATIENTS": "1", "MEDIFLOW_APPLE_UITEST_VISIT": UUID().uuidString,
                                 "MEDIFLOW_APPLE_UITEST_SILENT_MAC": "1"]
        prepareDossier(app)
        let note = startWriting(in: app)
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
        XCTAssertTrue(visible(app.staticTexts["mobile-visit-allergies"].firstMatch), "Lo sblocco riapre la visita che era aperta")
        print("Riapertura-scheda: \(ProcessInfo.processInfo.systemUptime - start) s")
        XCTAssertEqual(readNote(in: app), "Appunto prima del blocco")
        XCTAssertFalse(app.buttons["today-prepare"].exists)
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
        XCTAssertFalse(row.exists && row.isHittable)
        app.clinicalTabButtons().first { $0.label == "Pazienti" }?.tap()
        waitForUIReady(row, in: app, timeout: 10)
        XCTAssertTrue(readingFrame.contains(row.frame))
        row.tap()
        XCTAssertTrue(app.descendants(matching: .any)
            .matching(identifier: "patient-detail-name").firstMatch.waitForExistence(timeout: 10))
    }

    func testRealAppVisitPreparationOfflineRestartAndRegistration() {
        let app = XCUIApplication()
        let run = UUID().uuidString
        app.launchEnvironment = ["MEDIFLOW_APPLE_UITEST_PATIENTS": "1", "MEDIFLOW_APPLE_UITEST_VISIT": run]
        prepareDossier(app)
        app.terminate()
        app.launchEnvironment["MEDIFLOW_APPLE_UITEST_VISIT_OFFLINE"] = "1"
        openOfflineDossier(app)
        XCTAssertEqual(app.staticTexts["mobile-visit-allergies"].firstMatch.label,
                       "Allergie. Sostanza sintetica, Riferito, paziente, Orticaria, Grave")
        let start = floor(Date().timeIntervalSince1970)
        startWriting(in: app).typeText("Appunto solo sintetico conservato senza rete.")
        let end = Date().timeIntervalSince1970
        app.terminate()
        openOfflineDossier(app)
        XCTAssertTrue(element("mobile-visit-date", in: app).waitForExistence(timeout: 5))
        XCTAssertEqual(readNote(in: app), "Appunto solo sintetico conservato senza rete.")
        capture(app, "visita-senza-rete")
        app.terminate()
        app.launchEnvironment["MEDIFLOW_APPLE_UITEST_VISIT_OFFLINE"] = nil
        app.launchEnvironment["MEDIFLOW_APPLE_UITEST_VISIT_LOST_ACK"] = "1"
        app.launchEnvironment["MEDIFLOW_APPLE_UITEST_VISIT_STARTED"] = String(start)
        app.launchEnvironment["MEDIFLOW_APPLE_UITEST_VISIT_ENDED"] = String(end)
        openOfflineDossier(app)
        review(in: app)
        readToTheEnd(in: app)
        capture(app, "visita-prima-di-registrare")
        press("mobile-visit-register", in: app)
        let receipt = app.staticTexts["mobile-visit-receipt"].firstMatch
        XCTAssertTrue(receipt.waitForExistence(timeout: 15))
        XCTAssertEqual(receipt.label, "Manca la conferma del Mac.")
        XCTAssertEqual(element("mobile-visit-state", in: app).label, "Invio da verificare")
        XCTAssertFalse(app.buttons["mobile-visit-register"].exists, "Un esito incerto non si reinvia da qui")
        app.terminate()
        app.launch()
        openVisit(app)
        press("mobile-visit-unlock", in: app)
        let row = app.buttons["mobile-visit-open-note"].firstMatch
        waitForUIReady(row, in: app)
        XCTAssertTrue(row.label.contains("Invio da verificare"), row.label)
        row.tap()
        signIn(from: "mobile-visit-review", in: app)
        XCTAssertTrue(receipt.waitForExistence(timeout: 15))
        let confirmed = XCTNSPredicateExpectation(predicate: NSPredicate(format: "label == %@", "Nel diario, confermata dal Mac."), object: receipt)
        XCTAssertEqual(XCTWaiter.wait(for: [confirmed], timeout: 15), .completed, receipt.label)
        XCTAssertTrue(element("mobile-visit-state", in: app).label.hasPrefix("Registrata alle "))
        capture(app, "visita-confermata")
    }

    func testRegisterWaitsUntilTheNoteWasReadToTheEnd() {
        let app = XCUIApplication()
        app.launchEnvironment = ["MEDIFLOW_APPLE_UITEST_PATIENTS": "1", "MEDIFLOW_APPLE_UITEST_VISIT": UUID().uuidString]
        prepareDossier(app)
        let text = (1...30).map { "Riga \($0) dell’appunto sintetico" }.joined(separator: "\n")
        startWriting(in: app).typeText(text)
        leaveWriting(in: app)
        review(in: app)
        let register = app.buttons["mobile-visit-register"].firstMatch
        waitForUIReady(app.buttons["mobile-visit-read-on"].firstMatch, in: app)
        XCTAssertFalse(register.exists, "Registra non compare prima della fine dell’appunto")
        capture(app, "visita-da-leggere")
        readToTheEnd(in: app)
        XCTAssertFalse(app.buttons["mobile-visit-read-on"].exists)
        press("mobile-visit-correct", in: app)
        let note = app.textViews["mobile-visit-note"]
        XCTAssertTrue(note.waitForExistence(timeout: 5))
        note.typeText("\nUltima riga corretta")
        leaveWriting(in: app)
        review(in: app)
        XCTAssertFalse(register.exists, "Una correzione va riletta")
        readToTheEnd(in: app)
        register.tap()
        let receipt = app.staticTexts["mobile-visit-receipt"].firstMatch
        XCTAssertTrue(receipt.waitForExistence(timeout: 15))
        XCTAssertEqual(receipt.label, "Nel diario, confermata dal Mac.")
        XCTAssertTrue(readNote(in: app).hasSuffix("Ultima riga corretta"))
        XCTAssertTrue(app.buttons["mobile-visit-reopen"].firstMatch.exists)
    }

    func testDoubtfulWordsAreListedAndSettledOneByOne() {
        let app = savedReceipt("doubts")
        XCTAssertEqual(element("mobile-visit-state", in: app).label, "Appunto non registrato")
        if !element("mobile-visit-doubts", in: app).exists { startWriting(in: app) }
        let doubt = app.buttons["mobile-visit-doubt-yes"].firstMatch
        waitForUIReady(doubt, in: app)
        XCTAssertEqual(doubt.label, "Sì, 61,9 kg è giusto")
        capture(app, "visita-dubbio")
        doubt.tap()
        XCTAssertTrue(element("mobile-visit-doubts", in: app).waitForNonExistence(timeout: 5))
        XCTAssertEqual(readNote(in: app), "Peso 61,9 kg, pressione 130 su 75")
    }

    func testTodayPutsTheNextPreparedPersonFirst() {
        let app = XCUIApplication()
        app.launchEnvironment = ["MEDIFLOW_APPLE_UITEST_PATIENTS": "1", "MEDIFLOW_APPLE_UITEST_VISIT": UUID().uuidString,
                                 "MEDIFLOW_APPLE_UITEST_VISIT_PEOPLE": "1"]
        app.launch()
        XCTAssertTrue(app.buttons["patient-cell-visit-synthetic-patient"].firstMatch.waitForExistence(timeout: 20))
        openToday(app)
        XCTAssertTrue(app.staticTexts["today-no-visits"].waitForExistence(timeout: 10))
        press("today-prepare", in: app)
        prepare("1947", in: app)
        prepare("1962", in: app)
        press("mobile-visit-close", in: app)
        let person = app.staticTexts["today-next-person"]
        XCTAssertTrue(person.waitForExistence(timeout: 10))
        XCTAssertTrue(person.label.hasPrefix("Si comincia da\nSintetico Paziente, "), person.label)
        let first = person.label
        XCTAssertEqual(app.staticTexts["today-summary"].label, "2 da fare")
        XCTAssertTrue(app.staticTexts["today-homonym"].label.hasPrefix("Oggi anche Sintetico Paziente, "))
        XCTAssertTrue(app.buttons["today-directions"].exists)
        capture(app, "oggi-prima")
        press("today-call", in: app)
        XCTAssertTrue(app.alerts.buttons["Persona di riferimento, 300 000 0102"].waitForExistence(timeout: 5))
        app.alerts.buttons["Annulla"].firstMatch.tap()
        press("today-open-visit", in: app)
        let due = element("mobile-visit-due", in: app).staticTexts
        XCTAssertTrue(due["Creatinina e potassio"].waitForExistence(timeout: 5))
        XCTAssertTrue(due.matching(NSPredicate(format: "label BEGINSWITH %@", "Entro il 18 ottobre")).firstMatch.exists)
        XCTAssertTrue(due["A digiuno"].exists)
        scrollTo(element("mobile-visit-values", in: app), in: app)
        XCTAssertTrue(app.staticTexts["62.4 kg"].exists)
        startWriting(in: app).typeText("Controllo sintetico concluso")
        press("mobile-visit-done", in: app)
        if !person.waitForExistence(timeout: 3) { press("mobile-visit-close", in: app) }
        XCTAssertTrue(person.waitForExistence(timeout: 10))
        XCTAssertTrue(person.label.hasPrefix("Adesso\nSintetico Paziente, "), person.label)
        XCTAssertNotEqual(first.split(separator: "\n").last, person.label.split(separator: "\n").last)
        XCTAssertFalse(app.buttons["today-call"].exists || app.buttons["today-directions"].exists, "Senza contatti non ci sono pulsanti")
        let done = app.buttons["mobile-visit-open-note"].firstMatch
        XCTAssertTrue(done.label.contains("Appunto non registrato"), done.label)
        XCTAssertEqual(app.staticTexts["today-summary"].label, "1 fatta, 1 da fare")
        capture(app, "oggi-seconda")
    }

    private func peopleApp(_ extra: [String: String] = [:]) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchEnvironment = ["MEDIFLOW_APPLE_UITEST_PATIENTS": "1", "MEDIFLOW_APPLE_UITEST_VISIT": UUID().uuidString,
                                 "MEDIFLOW_APPLE_UITEST_VISIT_PEOPLE": "1"].merging(extra) { _, new in new }
        return app
    }

    func testASlowMacNeverReplacesTheOpenPerson() {
        let mac = SyntheticMacGate()
        let app = peopleApp(["MEDIFLOW_APPLE_UITEST_MAC_GATE": mac.name])
        app.launch()
        openVisit(app)
        press("today-prepare", in: app)
        prepare("1947", in: app)
        app.buttons.matching(identifier: "mobile-visit-prepare")
            .matching(NSPredicate(format: "label CONTAINS %@", "1947")).firstMatch.tap()
        let person = element("mobile-visit-person", in: app)
        XCTAssertTrue(person.waitForExistence(timeout: 10))
        let first = person.label
        startWriting(in: app).typeText("Appunto della prima")
        leaveWriting(in: app)
        if !app.buttons["today-prepare"].firstMatch.waitForExistence(timeout: 3) { press("mobile-visit-close", in: app) }
        press("today-prepare", in: app)
        let other = app.buttons.matching(identifier: "mobile-visit-prepare")
            .matching(NSPredicate(format: "label CONTAINS %@", "1962")).firstMatch
        waitForUIReady(other, in: app)
        other.tap()
        mac.hold()
        press("mobile-visit-consent", in: app)
        let waiting = element("mobile-visit-preparing", in: app)
        XCTAssertTrue(waiting.waitForExistence(timeout: 5))
        XCTAssertTrue(waiting.label.contains("Sintetico Paziente, ") || app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "copia di Sintetico Paziente, ")).firstMatch.exists, waiting.label)
        capture(app, "attesa-preparazione")
        press("mobile-visit-close", in: app)
        press("mobile-visit-open-note", in: app)
        XCTAssertEqual(person.label, first)
        mac.release()
        let changed = XCTNSPredicateExpectation(predicate: NSPredicate(format: "label != %@", first), object: person)
        changed.isInverted = true
        XCTAssertEqual(XCTWaiter.wait(for: [changed], timeout: 12), .completed, "La persona aperta non cambia da sola")
        mac.hold()
        signIn(from: "mobile-visit-review", in: app)
        XCTAssertTrue(person.waitForExistence(timeout: 5), "Durante la lettura resta aperta la visita chiesta")
        XCTAssertEqual(person.label, first)
        XCTAssertTrue(element("mobile-visit-working", in: app).waitForExistence(timeout: 5))
        capture(app, "attesa-revisione")
        press("mobile-visit-close", in: app)
        XCTAssertTrue(person.waitForNonExistence(timeout: 5))
        mac.release()
        let register = app.buttons["mobile-visit-correct"].firstMatch
        XCTAssertFalse(register.waitForExistence(timeout: 12), "La revisione lasciata non torna in primo piano")
        XCTAssertFalse(person.exists)
    }

    func testOfflineExitFromPreparationShowsTheVisitsToUnlock() {
        let app = peopleApp(["MEDIFLOW_APPLE_UITEST_SAVED_RECEIPT": "day", "MEDIFLOW_APPLE_UITEST_SILENT_MAC": "1"])
        app.launch()
        openVisit(app)
        press("mobile-visit-unlock", in: app)
        press("today-prepare", in: app)
        XCTAssertTrue(app.buttons["mobile-visit-prepare"].firstMatch.waitForExistence(timeout: 10))
        sendToBackground(app)
        app.activate()
        press("privacy-shield-visits", in: app)
        XCTAssertTrue(app.buttons["mobile-visit-unlock"].firstMatch.waitForExistence(timeout: 10))
        XCTAssertFalse(element("mobile-visit-needs-mac", in: app).exists)
        press("mobile-visit-unlock", in: app)
        XCTAssertTrue(app.staticTexts["today-next-person"].waitForExistence(timeout: 10))
    }

    func testPreparingAnotherPersonLeavesTheOpenChartReadable() {
        let app = peopleApp()
        app.launch()
        let row = app.buttons["patient-cell-visit-synthetic-patient"].firstMatch
        waitForUIReady(row, in: app)
        row.tap()
        let metadata = app.staticTexts["patient-detail-metadata"]
        XCTAssertTrue(metadata.waitForExistence(timeout: 10))
        let open = metadata.label
        openToday(app)
        press("today-prepare", in: app)
        prepare("1962", in: app)
        press("mobile-visit-close", in: app)
        app.clinicalTabButtons().first { $0.label == "Pazienti" }?.tap()
        XCTAssertTrue(metadata.waitForExistence(timeout: 10), "La scheda lasciata aperta si ricarica da sola")
        XCTAssertEqual(metadata.label, open)
        XCTAssertFalse(element("patient-detail-pending", in: app).exists)
    }

    func testAnExpiringCopyDisappearsWhileTodayStaysOpen() {
        let app = peopleApp(["MEDIFLOW_APPLE_UITEST_VISIT_OFFLINE": "1", "MEDIFLOW_APPLE_UITEST_SAVED_RECEIPT": "day",
                             "MEDIFLOW_APPLE_UITEST_VISIT_EXPIRES": "35"])
        app.launch()
        openToday(app)
        press("mobile-visit-unlock", in: app)
        let address = app.staticTexts["Via Test Demo 018"].firstMatch
        XCTAssertTrue(address.waitForExistence(timeout: 10))
        XCTAssertTrue(address.waitForNonExistence(timeout: 45), "Alla scadenza l’indirizzo non resta sullo schermo")
        XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "Copia scaduta")).firstMatch.exists
            || app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "Copia scaduta")).firstMatch.exists)
    }

    private func savedReceipt(_ mode: String) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchEnvironment = ["MEDIFLOW_APPLE_UITEST_PATIENTS": "1", "MEDIFLOW_APPLE_UITEST_VISIT": UUID().uuidString,
                                 "MEDIFLOW_APPLE_UITEST_VISIT_OFFLINE": "1", "MEDIFLOW_APPLE_UITEST_SAVED_RECEIPT": mode]
        openOfflineDossier(app)
        return app
    }

    func testTwoVisitsShowTimeAndCurrentStateInList() {
        let app = XCUIApplication()
        app.launchEnvironment = ["MEDIFLOW_APPLE_UITEST_PATIENTS": "1", "MEDIFLOW_APPLE_UITEST_VISIT": UUID().uuidString,
                                 "MEDIFLOW_APPLE_UITEST_VISIT_OFFLINE": "1", "MEDIFLOW_APPLE_UITEST_SAVED_RECEIPT": "two"]
        app.launch()
        openVisit(app)
        press("mobile-visit-unlock", in: app)
        let rows = app.buttons.matching(identifier: "mobile-visit-open-note")
        XCTAssertTrue(rows.element(boundBy: 1).waitForExistence(timeout: 5))
        let labels = rows.allElementsBoundByIndex.map(\.label)
        XCTAssertEqual(labels.count, 2)
        XCTAssertTrue(labels.allSatisfy { $0.contains("Sintetico Paziente") }, "\(labels)")
        XCTAssertTrue(labels[0].contains("Registrata alle "), "\(labels)")
        XCTAssertTrue(labels[1].contains("Appunto non registrato"), "\(labels)")
        XCTAssertEqual(app.staticTexts["today-closing"].label, "Giro finito.\nResta 1 appunto da registrare.")
        capture(app, "visita-elenco")
    }

    func testEditedNoteDoesNotShowOldReceiptAsCurrent() {
        let app = savedReceipt("edited")
        let receipt = app.staticTexts["mobile-visit-receipt"].firstMatch
        XCTAssertTrue(receipt.label.contains("modifiche successive non sono registrate"), receipt.label)
        press("mobile-visit-close", in: app)
        let row = app.buttons["mobile-visit-open-note"].firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 5))
        XCTAssertTrue(row.label.contains("Modificata dopo la registrazione"), row.label)
    }

    func testLegacySubmittedNoteExplainsReadOnlyAndOffersReturn() {
        let app = savedReceipt("legacy")
        XCTAssertTrue(app.staticTexts["mobile-visit-legacy-submitted"].waitForExistence(timeout: 4))
        XCTAssertFalse(app.textViews["mobile-visit-note"].exists)
        XCTAssertFalse(app.buttons["mobile-visit-write"].exists || app.buttons["mobile-visit-reopen"].exists)
        XCTAssertEqual(app.staticTexts.matching(identifier: "mobile-visit-receipt").count, 1)
        XCTAssertEqual(app.staticTexts["mobile-visit-receipt"].label, "Nel diario, confermata dal Mac.")
        press("mobile-visit-close", in: app)
        XCTAssertTrue(app.buttons["mobile-visit-open-note"].firstMatch.waitForExistence(timeout: 5))
    }

    func testVisitWarningsIncludeDeletedRowsAndUnknownTherapiesRemainVisible() {
        let app = XCUIApplication()
        app.launchEnvironment = ["MEDIFLOW_APPLE_UITEST_PATIENTS": "1", "MEDIFLOW_APPLE_UITEST_VISIT": UUID().uuidString,
                                 "MEDIFLOW_APPLE_UITEST_VISIT_LONG": "limit"]
        prepareDossier(app)
        XCTAssertTrue(app.staticTexts["Possono mancare altre terapie, anche in corso"].exists)
        let therapies = element("mobile-visit-therapies", in: app)
        XCTAssertTrue(therapies.staticTexts["Farmaco 3"].exists)
        XCTAssertTrue(therapies.staticTexts["sperimentale"].exists)
        XCTAssertEqual(therapies.staticTexts.matching(NSPredicate(format: "label BEGINSWITH %@", "Farmaco ")).count, 96)
        XCTAssertEqual(app.buttons["mobile-visit-past-therapies"].label, "Sospese e concluse (3)")
        XCTAssertTrue(app.staticTexts["Possono mancare voci più vecchie"].exists)
    }

    func testLongDossierKeepsEveryCurrentTherapyAndHTMLDiaryReadable() {
        let app = XCUIApplication()
        app.launchArguments = ["-mediflow.apple.appearance.theme", "light"]
        app.launchEnvironment = ["MEDIFLOW_APPLE_UITEST_PATIENTS": "1", "MEDIFLOW_APPLE_UITEST_VISIT": UUID().uuidString,
                                 "MEDIFLOW_APPLE_UITEST_VISIT_LONG": "1"]
        prepareDossier(app)
        XCTAssertTrue(app.staticTexts["Nessuna diagnosi registrata"].exists)
        XCTAssertFalse(app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "<p>")).firstMatch.exists)
        let normalHeight = app.staticTexts["Nessuna diagnosi registrata"].firstMatch.frame.height
        let latest = app.textViews.matching(NSPredicate(format: "value CONTAINS %@", "Paragrafo 1")).firstMatch
        XCTAssertTrue(latest.waitForExistence(timeout: 10))
        XCTAssertTrue((latest.value as? String)?.contains("Seconda voce") == true)
        let fourth = app.staticTexts.matching(NSPredicate(format: "label ENDSWITH %@", "Visita 4")).firstMatch
        XCTAssertFalse(fourth.exists)
        XCTAssertTrue(app.staticTexts["Possono mancare voci più vecchie"].exists)
        let drugs = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH %@", "Farmaco "))
        XCTAssertEqual(drugs.count, 18, "Le terapie in corso si vedono tutte")
        capture(app, "visita-lunga-chiaro")
        let stopped = app.buttons["mobile-visit-past-therapies"].firstMatch
        XCTAssertEqual(stopped.label, "Sospese e concluse (2)")
        scrollTo(stopped, in: app)
        XCTAssertEqual(stopped.value as? String, "Compresso")
        stopped.tap()
        XCTAssertEqual(stopped.value as? String, "Espanso")
        XCTAssertEqual(drugs.count, 20)
        XCTAssertEqual(app.staticTexts.matching(NSPredicate(format: "label == %@", "Sospesa")).count, 2)
        capture(app, "visita-sospese")
        let more = app.buttons["mobile-visit-more-diary"].firstMatch
        XCTAssertEqual(more.label, "Leggi altre 98 voci")
        for _ in 0..<12 where !more.isHittable { app.swipeDown() }
        more.tap()
        XCTAssertTrue(fourth.waitForExistence(timeout: 5))
        XCTAssertEqual(more.label, "Mostra solo l’ultima")
        let note = startWriting(in: app)
        note.typeText("Testo <p> letterale")
        assertTyped("Testo <p> letterale", in: note)
        app.terminate()
        app.launchArguments = ["-mediflow.apple.appearance.theme", "dark", "-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityL"]
        app.launchEnvironment["MEDIFLOW_APPLE_UITEST_VISIT_OFFLINE"] = "1"
        app.launchEnvironment["MEDIFLOW_APPLE_UITEST_DYNAMIC_TYPE_SIZE"] = "accessibility2"
        openOfflineDossier(app)
        capture(app, "visita-lunga-scuro")
        XCTAssertGreaterThan(app.staticTexts["Nessuna diagnosi registrata"].firstMatch.frame.height, normalHeight)
        XCTAssertEqual(readNote(in: app), "Testo <p> letterale")
        scrollTo(stopped, in: app)
        capture(app, "visita-terapie-scuro")
    }

    private func capture(_ app: XCUIApplication, _ name: String) {
        let attachment = XCTAttachment(screenshot: app.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }

    private func element(_ identifier: String, in app: XCUIApplication) -> XCUIElement {
        app.descendants(matching: .any)[identifier].firstMatch
    }

    private func press(_ identifier: String, in app: XCUIApplication) {
        let button = app.buttons[identifier].firstMatch
        XCTAssertTrue(button.waitForExistence(timeout: 15), identifier)
        scrollTo(button, in: app)
        waitForUIReady(button, in: app)
        button.tap()
    }

    private func openToday(_ app: XCUIApplication) {
        let tab = app.clinicalTabButtons().first { $0.label == "Oggi" }
        XCTAssertNotNil(tab)
        tab?.tap()
    }

    @discardableResult
    private func startWriting(in app: XCUIApplication) -> XCUIElement {
        press("mobile-visit-write", in: app)
        let note = app.textViews["mobile-visit-note"]
        XCTAssertTrue(note.waitForExistence(timeout: 5))
        waitForUIReady(note, in: app)
        return note
    }

    private func leaveWriting(in app: XCUIApplication) {
        let note = app.textViews["mobile-visit-note"]
        press(app.frame.width > 600 ? "mobile-visit-done" : "mobile-visit-close", in: app)
        XCTAssertTrue(note.waitForNonExistence(timeout: 5))
    }

    private func readNote(in app: XCUIApplication) -> String {
        let text = app.staticTexts["mobile-visit-note-text"].firstMatch
        let note = app.textViews["mobile-visit-note"]
        let shown = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in note.exists || text.exists }, object: nil)
        XCTAssertEqual(XCTWaiter.wait(for: [shown], timeout: 5), .completed)
        return note.exists ? note.value as? String ?? "" : text.label
    }

    private func prepare(_ birth: String, in app: XCUIApplication) {
        let row = app.buttons.matching(identifier: "mobile-visit-prepare")
            .matching(NSPredicate(format: "label CONTAINS %@", birth)).firstMatch
        waitForUIReady(row, in: app)
        row.tap()
        let consent = app.buttons["mobile-visit-consent"].firstMatch
        waitForUIReady(consent, in: app)
        consent.tap()
        let ready = XCTNSPredicateExpectation(predicate: NSPredicate(format: "label CONTAINS %@", "Pronta fino alle"), object: row)
        XCTAssertEqual(XCTWaiter.wait(for: [ready], timeout: 15), .completed, row.label)
        waitForUIReady(row, in: app)
    }

    private func prepareDossier(_ app: XCUIApplication) {
        app.launch()
        openVisit(app)
        press("today-prepare", in: app)
        prepare("Sintetico Paziente", in: app)
        press("mobile-visit-prepare", in: app)
        XCTAssertTrue(app.staticTexts["mobile-visit-allergies"].firstMatch.waitForExistence(timeout: 10))
    }

    private func openOfflineDossier(_ app: XCUIApplication) {
        app.launch()
        openVisit(app)
        press("mobile-visit-unlock", in: app)
        let next = app.buttons["today-open-visit"].firstMatch
        let row = app.buttons["mobile-visit-open-note"].firstMatch
        let ready = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in next.exists || row.exists }, object: nil)
        XCTAssertEqual(XCTWaiter.wait(for: [ready], timeout: 10), .completed, app.debugDescription)
        press(next.exists ? "today-open-visit" : "mobile-visit-open-note", in: app)
        XCTAssertTrue(app.staticTexts["mobile-visit-allergies"].firstMatch.waitForExistence(timeout: 10))
        XCTAssertFalse(app.buttons["today-prepare"].exists)
    }

    private func signIn(from command: String, in app: XCUIApplication) {
        press(command, in: app)
        let password = app.secureTextFields["mobile-visit-password"]
        XCTAssertTrue(password.waitForExistence(timeout: 10))
        password.tap()
        password.typeText(String(Int.random(in: 1000...9999)))
        press("mobile-visit-authenticate", in: app)
        XCTAssertTrue(password.waitForNonExistence(timeout: 15))
    }

    private func review(in app: XCUIApplication) {
        signIn(from: "mobile-visit-review", in: app)
        XCTAssertTrue(app.buttons["mobile-visit-correct"].firstMatch.waitForExistence(timeout: 15))
    }

    private func readToTheEnd(in app: XCUIApplication) {
        let register = app.buttons["mobile-visit-register"].firstMatch
        let readOn = app.buttons["mobile-visit-read-on"].firstMatch
        for _ in 0..<4 where !register.waitForExistence(timeout: 2) {
            if readOn.exists, readOn.isHittable { readOn.tap() }
        }
        waitForUIReady(register, in: app)
    }

    private func openVisit(_ app: XCUIApplication) { openTodayVisits(in: app) }

    private func scrollTo(_ element: XCUIElement, in app: XCUIApplication) {
        for _ in 0..<12 {
            if element.exists && element.isHittable { return }
            app.swipeUp()
        }
    }
}
