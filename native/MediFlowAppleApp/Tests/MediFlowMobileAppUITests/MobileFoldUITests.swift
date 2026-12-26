import XCTest

final class MobileFoldUITests: XCTestCase {
    private let app = XCUIApplication()
    private var initialAngle: Double?

    override func setUpWithError() throws {
        continueAfterFailure = false
        initialAngle = XCUIDevice.shared.foldAngle
        try XCTSkipIf(initialAngle == nil, "Richiede il Duo")
        fold(to: .pi)
    }

    override func tearDown() {
        app.terminate()
        if let initialAngle { fold(to: initialAngle) }
        super.tearDown()
    }

    func testListAndChartShareTheOpenDuoAndFoldKeepsTheChart() {
        launchPatients()
        let row = app.buttons["patient-cell-uitest-1"]
        waitForUIReady(row, in: app)
        XCTAssertGreaterThan(app.frame.width, 600)
        row.tap()
        let name = element("patient-detail-name")
        XCTAssertTrue(name.waitForExistence(timeout: 10))
        XCTAssertTrue(row.isHittable, "Il Duo aperto tiene elenco e scheda affiancati")
        XCTAssertLessThanOrEqual(row.frame.maxX, name.frame.minX)
        let patient = name.label
        let therapies = app.buttons["patient-section-therapies"]
        reveal(therapies)
        therapies.tap()
        XCTAssertTrue(therapies.isSelected)
        attachScreen("duo-aperto-terapie")

        fold(to: 0)
        XCTAssertLessThan(app.frame.width, 600)
        waitForUIReady(app.buttons["patient-section-therapies"], in: app)
        XCTAssertTrue(therapies.isSelected, "La piega conserva la sezione aperta")
        XCTAssertFalse(row.isHittable)
        attachScreen("duo-chiuso-terapie")
        let overview = app.buttons["patient-section-overview"]
        reveal(overview)
        overview.tap()
        XCTAssertTrue(name.waitForExistence(timeout: 10))
        XCTAssertEqual(name.label, patient)

        fold(to: .pi)
        waitForUIReady(row, in: app)
        XCTAssertEqual(name.label, patient)
        XCTAssertTrue(row.isSelected)
    }

    func testHalfFoldedDuoKeepsContentOffTheHinge() {
        launchPatients()
        let row = app.buttons["patient-cell-uitest-1"]
        waitForUIReady(row, in: app)
        row.tap()
        let name = element("patient-detail-name")
        XCTAssertTrue(name.waitForExistence(timeout: 10))
        fold(to: .pi / 2)
        waitForUIReady(row, in: app)
        XCTAssertTrue(name.isHittable)
        XCTAssertLessThanOrEqual(row.frame.maxX, name.frame.minX)
        attachScreen("duo-a-meta")
    }

    func testFoldWhileWritingKeepsTheDiaryDraft() {
        launchPatients()
        let row = app.buttons["patient-cell-uitest-1"]
        waitForUIReady(row, in: app)
        row.tap()
        let write = app.buttons["homebase-open-new-entry-button"]
        waitForUIReady(write, in: app)
        write.tap()
        let text = app.textViews.matching(NSPredicate(
            format: "identifier BEGINSWITH %@", "homebase-new-entry-content-text-")).firstMatch
        waitForUIReady(text, in: app)
        text.tap()
        let draft = "Controllo concordato. Nessun nuovo dato registrato."
        text.typeText(draft)
        attachScreen("duo-aperto-bozza")
        for angle in [0, Double.pi] {
            fold(to: angle)
            XCTAssertTrue(text.waitForExistence(timeout: 10))
            XCTAssertEqual(text.value as? String, draft)
            XCTAssertTrue(element("diary-writing-threshold").exists)
            attachScreen(angle == 0 ? "duo-chiuso-bozza" : "duo-riaperto-bozza")
        }
    }

    func testOfflineVisitSurvivesFoldLockAndReturn() {
        app.launchEnvironment = [
            "MEDIFLOW_APPLE_UITEST_PATIENTS": "1", "MEDIFLOW_APPLE_UITEST_VISIT": UUID().uuidString,
            "MEDIFLOW_APPLE_UITEST_SILENT_MAC": "1", "MEDIFLOW_APPLE_UITEST_SAVED_RECEIPT": "edited",
        ]
        app.launch()
        openTodayVisits(in: app)
        let unlock = app.buttons["mobile-visit-unlock"]
        waitForUIReady(unlock, in: app)
        unlock.tap()
        let open = app.buttons["mobile-visit-open-note"].firstMatch
        waitForUIReady(open, in: app)
        open.tap()
        let note = app.textViews["mobile-visit-note"]
        let write = app.buttons["mobile-visit-write"].firstMatch
        waitForUIReady(write, in: app)
        write.tap()
        waitForUIReady(note, in: app)
        note.typeText(" Aggiunta prima della piega.")
        let written = note.value as? String
        XCTAssertTrue(written?.contains("Aggiunta prima della piega.") == true)
        fold(to: 0)
        XCTAssertTrue(note.waitForExistence(timeout: 10))
        XCTAssertEqual(note.value as? String, written)
        attachScreen("visita-piegata")

        XCUIApplication(bundleIdentifier: "com.apple.Preferences").activate()
        XCTAssertTrue(app.wait(for: .runningBackground, timeout: 5) || app.state == .runningBackgroundSuspended)
        app.activate()
        let visits = app.buttons["privacy-shield-visits"]
        waitForUIReady(visits, in: app, timeout: 10)
        XCTAssertFalse(note.exists)
        attachScreen("visita-bloccata")
        visits.tap()
        waitForUIReady(unlock, in: app)
        XCTAssertFalse(note.exists)
        unlock.tap()
        XCTAssertTrue(app.staticTexts["mobile-visit-allergies"].firstMatch.waitForExistence(timeout: 10),
                      "Lo sblocco riapre la visita che era aperta")
        XCTAssertTrue(note.waitForExistence(timeout: 10), "Lo sblocco torna dove si stava scrivendo")
        XCTAssertEqual(note.value as? String, written)
        fold(to: .pi)
        XCTAssertTrue(note.waitForExistence(timeout: 10))
        XCTAssertEqual(note.value as? String, written)
        XCTAssertTrue(element("mobile-visit-copy-date").waitForExistence(timeout: 5), "Aperto, il Duo tiene l’appunto e la scheda insieme")
        attachScreen("visita-riaperta")
        app.buttons["mobile-visit-close"].firstMatch.tap()
        XCTAssertTrue(app.buttons["Accedi"].firstMatch.waitForExistence(timeout: 10))
        openTodayVisits(in: app)
        if unlock.waitForExistence(timeout: 3) { unlock.tap() }
        waitForUIReady(open, in: app)
    }

    func testOpenDuoKeepsOneReadableColumnAtAX5() {
        app.launchEnvironment["MEDIFLOW_APPLE_UITEST_DYNAMIC_TYPE_SIZE"] = "accessibility5"
        app.launchEnvironment["MEDIFLOW_APPLE_UITEST_PATIENT_ALLERGIES"] = "recorded"
        launchPatients()
        let row = app.buttons["patient-cell-uitest-1"]
        waitForUIReady(row, in: app)
        XCTAssertGreaterThan(row.frame.width, app.frame.width * 0.6, "A testo molto grande l'elenco usa tutta la larghezza")
        attachScreen("duo-aperto-ax5-elenco")
        row.tap()
        let overview = app.buttons["patient-section-overview"]
        waitForUIReady(overview, in: app)
        XCTAssertFalse(row.isHittable)
        let pills = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "patient-section-")).allElementsBoundByIndex
        XCTAssertEqual(pills.count, 8)
        XCTAssertEqual(Set(pills.map { ($0.frame.midY * 2).rounded() / 2 }).count, 1)
        let allergy = element("patient-allergy-pill")
        XCTAssertTrue(allergy.waitForExistence(timeout: 5))
        XCTAssertTrue(allergy.label.contains("Amoxicillina"))
        app.scrollViews["patient-chart-scroll-view"].swipeUp()
        XCTAssertTrue(overview.isHittable, "Le sezioni restano raggiungibili scorrendo la scheda")
        attachScreen("duo-aperto-ax5-scheda")
    }

    private func launchPatients() {
        app.launchEnvironment["MEDIFLOW_APPLE_UITEST_PATIENTS"] = "1"
        app.launchEnvironment["MEDIFLOW_APPLE_DEV_SKIP_KEYCHAIN"] = "1"
        app.launch()
    }

    private func element(_ identifier: String) -> XCUIElement {
        app.descendants(matching: .any).matching(identifier: identifier).firstMatch
    }

    private func reveal(_ pill: XCUIElement) {
        let sections = element("patient-section-navigation")
        XCTAssertTrue(sections.waitForExistence(timeout: 10))
        for _ in 0..<8 where !pill.isHittable {
            if pill.frame.midX > sections.frame.midX { sections.swipeLeft(velocity: .slow) }
            else { sections.swipeRight(velocity: .slow) }
        }
        waitForUIReady(pill, in: app)
    }

    private func attachScreen(_ name: String) {
        let attachment = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }
}
