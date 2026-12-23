// @Codex
import XCTest

final class MobilePairedStatusOverrideUITests: XCTestCase {
    private let app = XCUIApplication()

    func testDebugOverrideMountsEveryPairedStatusPresentation() {
        let expectedTitles = [
            "online": "Computer collegato",
            "outdated": "Dati non ancora aggiornati",
            "cached": "Cache locale",
            "offline": "Offline, sola lettura",
            "sessionExpired": "Sessione scaduta",
            "error": "Aggiornamento non riuscito",
            "loading": "Aggiornamento in corso",
        ]

        for (state, title) in expectedTitles {
            app.terminate()
            app.launchEnvironment = [
                "MEDIFLOW_APPLE_UITEST_PATIENTS": "1",
                "MEDIFLOW_APPLE_UITEST_PAIRED_STATUS": state,
            ]
            app.launch()

            XCTAssertTrue(app.otherElements["mobile-paired-status"].waitForExistence(timeout: 10))
            XCTAssertTrue(
                app.staticTexts[title].waitForExistence(timeout: 5),
                "Expected the \(state) presentation to mount."
            )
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
