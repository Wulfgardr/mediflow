// @Codex
import XCTest

final class MobilePairedStatusOverrideUITests: XCTestCase {
    private let app = XCUIApplication()

    override func setUp() {
        setTestPosture()
    }

    func testDebugOverrideMountsEveryPairedStatusPresentation() {
        let expectedTitles = [
            "outdated": "Dati non ancora aggiornati",
            "cached": "Cache locale",
            "offline": "Offline, sola lettura",
            "sessionExpired": "Sessione scaduta",
            "error": "Aggiornamento non riuscito",
        ]

        let actions = ["outdated": "Aggiorna", "cached": "Aggiorna", "offline": "Riprova", "sessionExpired": "Accedi", "error": "Riprova"]

        for (state, title) in expectedTitles { for size in ["", "accessibility5"] {
            app.terminate()
            app.launchEnvironment = [
                "MEDIFLOW_APPLE_UITEST_PATIENTS": "1",
                "MEDIFLOW_APPLE_UITEST_PAIRED_STATUS": state,
                "MEDIFLOW_APPLE_UITEST_DYNAMIC_TYPE_SIZE": size,
            ]
            app.launch()

            XCTAssertTrue(app.otherElements["mobile-paired-status"].waitForExistence(timeout: 10))
            XCTAssertTrue(
                app.staticTexts[title].waitForExistence(timeout: 5),
                "Expected the \(state) presentation to mount."
            )
            let action = app.otherElements["mobile-paired-status"].buttons[actions[state]!]
            XCTAssertTrue(action.isHittable, "\(state) \(size)")
            XCTAssertLessThanOrEqual(action.frame.maxX, app.frame.maxX)
            if !size.isEmpty { XCTAssertGreaterThan(action.frame.height, 44, "Il comando cresce con il testo") }
            let shot = XCTAttachment(screenshot: app.screenshot())
            shot.name = "stato-\(state)-\(size)"; shot.lifetime = .keepAlways
            add(shot)
        } }
    }

    func testATrashThatWasNotReadNeverLooksEmpty() {
        for size in ["", "accessibility5"] {
            app.terminate()
            app.launchEnvironment = ["MEDIFLOW_APPLE_UITEST_PATIENTS": "1", "MEDIFLOW_APPLE_UITEST_DYNAMIC_TYPE_SIZE": size]
            app.launch()
            openWorklistTools(in: app)
            let trash = app.buttons["Cestino"].firstMatch
            waitForUIReady(trash, in: app)
            trash.tap()
            XCTAssertTrue(app.staticTexts["Cestino non letto."].waitForExistence(timeout: 10), size)
            XCTAssertTrue(app.staticTexts["Esegui prima la login operatore."].firstMatch.exists, size)
            XCTAssertFalse(app.staticTexts["Nessun paziente nel cestino."].exists, size)
            XCTAssertFalse(app.staticTexts["0 pazienti"].exists, size)
            let shot = XCTAttachment(screenshot: app.screenshot())
            shot.name = "cestino-non-letto-\(size)"; shot.lifetime = .keepAlways
            add(shot)
        }
    }

    func testAWorkingConnectionLeavesTheListRightUnderTheSearch() {
        for state in ["online", "loading"] {
            app.terminate()
            app.launchEnvironment = ["MEDIFLOW_APPLE_UITEST_PATIENTS": "1", "MEDIFLOW_APPLE_UITEST_PAIRED_STATUS": state]
            app.launch()
            let row = app.buttons["patient-cell-uitest-1"]
            waitForUIReady(row, in: app)
            XCTAssertFalse(app.descendants(matching: .any)["mobile-paired-status"].exists, state)
            let search = app.searchFields["Nome o codice fiscale"]
            if search.exists { XCTAssertLessThan(row.frame.minY - search.frame.maxY, 60, state) }
        }
    }

    func testOpenChartSaysWhenItsDataAreNotCurrent() {
        for (state, expected) in [("outdated", true), ("online", false)] {
            app.terminate()
            app.launchEnvironment = [
                "MEDIFLOW_APPLE_UITEST_PATIENTS": "1",
                "MEDIFLOW_APPLE_UITEST_PAIRED_STATUS": state,
                "MEDIFLOW_APPLE_UITEST_PATIENT_ALLERGIES": "recorded",
            ]
            app.launch()
            let row = app.buttons["patient-cell-uitest-1"]
            XCTAssertTrue(row.waitForExistence(timeout: 20))
            row.tap()
            XCTAssertTrue(app.descendants(matching: .any)["patient-detail-name"].firstMatch.waitForExistence(timeout: 20))
            XCTAssertEqual(app.descendants(matching: .any)["patient-data-pending"].firstMatch.waitForExistence(timeout: 2), expected)
            let shot = XCTAttachment(screenshot: app.screenshot())
            shot.name = "scheda-\(state)"; shot.lifetime = .keepAlways
            add(shot)
        }
    }
}
