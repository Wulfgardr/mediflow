import XCTest

final class MobilePatientSpreadUITests: XCTestCase {
    func testOpenSpreadExposesConnectionAndSectionsAtAX5() throws {
        try XCTSkipUnless(ProcessInfo.processInfo.environment["SIMULATOR_MODEL_IDENTIFIER"] == "iPhone19,4")
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchEnvironment["MEDIFLOW_APPLE_UITEST_PATIENTS"] = "1"
        app.launchEnvironment["MEDIFLOW_APPLE_DEV_SKIP_KEYCHAIN"] = "1"
        app.launchEnvironment["MEDIFLOW_APPLE_UITEST_DYNAMIC_TYPE_SIZE"] = "accessibility5"
        app.launchEnvironment["MEDIFLOW_APPLE_UITEST_PATIENT_ALLERGIES"] = "recorded"
        app.launch()
        defer { app.terminate() }
        try XCTSkipUnless(elements(app, "patient-spread-worklist").firstMatch.waitForExistence(timeout: 10),
                          "Richiede il simulatore Duo aperto")
        let actions = app.buttons["patient-regional-worklist-menu"]
        XCTAssertTrue(actions.isHittable)
        actions.tap()
        let connection = app.buttons["patient-worklist-connection-button"]
        XCTAssertTrue(connection.waitForExistence(timeout: 5))
        XCTAssertEqual(connection.label, "Collegamento, Home-base non configurato")
        connection.tap()
        let close = app.buttons["homebase-configuration-close-button"]
        XCTAssertTrue(close.waitForExistence(timeout: 5))
        close.tap()
        let row = app.buttons["patient-cell-uitest-1"]
        XCTAssertTrue(row.isHittable)
        row.tap()
        let chart = elements(app, "patient-spread-chart").firstMatch
        let sections = elements(app, "patient-section-navigation").firstMatch
        XCTAssertTrue(sections.waitForExistence(timeout: 10))
        XCTAssertGreaterThanOrEqual(sections.frame.minX, chart.frame.minX - 1)
        let pills = chart.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "patient-section-")).allElementsBoundByIndex
        XCTAssertEqual(pills.count, 8)
        XCTAssertEqual(Set(pills.map { ($0.frame.midY * 2).rounded() / 2 }).count, 1, "Le sezioni restano su una riga anche a testo grande")
        let firstPill = chart.buttons["patient-section-overview"]
        XCTAssertTrue(firstPill.isHittable)
        XCTAssertGreaterThanOrEqual(firstPill.frame.minX, chart.frame.minX)
        XCTAssertLessThanOrEqual(firstPill.frame.maxX, chart.frame.maxX)
        chart.scrollViews["patient-chart-scroll-view"].swipeUp()
        let allergy = elements(app, "patient-allergy-pill").firstMatch
        XCTAssertTrue(allergy.isHittable)
        XCTAssertTrue(allergy.label.contains("Amoxicillina"))
        XCTAssertTrue(firstPill.isHittable, "Le sezioni restano raggiungibili scorrendo la scheda")
    }

    func testOpenSpreadKeepsTheDiaryDraftAcrossClosingAndReopening() throws {
        try XCTSkipUnless(ProcessInfo.processInfo.environment["MEDIFLOW_UITEST_DUO_TRANSITIONS"] == "1",
                          "Run with an open foldable simulator and a host driving the two posture changes")
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchEnvironment["MEDIFLOW_APPLE_DEV_SKIP_KEYCHAIN"] = "1"
        app.launchEnvironment["MEDIFLOW_APPLE_UITEST_PATIENTS"] = "1"
        app.launch()
        defer { app.terminate() }

        let row = app.buttons["patient-cell-uitest-1"]
        let worklistBar = app.navigationBars["Pazienti"]
        let previewBar = app.navigationBars["Anteprima"]
        XCTAssertTrue(row.waitForExistence(timeout: 20))
        XCTAssertTrue(worklistBar.waitForExistence(timeout: 10))
        XCTAssertTrue(previewBar.waitForExistence(timeout: 10))
        XCTAssertEqual(app.navigationBars.matching(identifier: "Pazienti").count, 1)
        XCTAssertEqual(app.navigationBars.matching(identifier: "Anteprima").count, 1)
        assertSeparated(row, previewBar.staticTexts["Anteprima"],
                        leading: elements(app, "patient-spread-worklist").firstMatch,
                        trailing: elements(app, "patient-spread-preview").firstMatch)
        XCTAssertEqual(worklistBar.frame.midY, previewBar.frame.midY, accuracy: 2)

        XCTAssertTrue(elements(app, "patient-preview-last-entry").firstMatch.waitForExistence(timeout: 10))
        XCTAssertTrue(elements(app, "patient-detail-diagnoses").firstMatch.exists)
        XCTAssertTrue(app.staticTexts["Ramipril"].exists)
        XCTAssertTrue(app.buttons["patient-spread-open-chart"].isHittable)
        row.tap()

        let identity = elements(app, "patient-detail-name")
        let chartBar = app.navigationBars["Scheda"]
        let list = elements(app, "patient-spread-worklist").firstMatch
        let chart = elements(app, "patient-spread-chart").firstMatch
        XCTAssertTrue(chartBar.waitForExistence(timeout: 10))
        XCTAssertEqual(worklistBar.frame.midY, chartBar.frame.midY, accuracy: 2)
        assertSeparated(row, identity.firstMatch, leading: list, trailing: chart)
        let compose = app.buttons["homebase-open-new-entry-button"]
        XCTAssertTrue(compose.isHittable)
        XCTAssertTrue(chart.frame.contains(compose.frame))
        XCTAssertLessThan(compose.frame.maxY, chart.staticTexts["patient-overview-heading"].frame.minY)
        app.buttons["patient-actions-overflow"].tap()
        app.buttons["patient-spread-show-diary"].tap()

        let diaryBar = app.navigationBars["Diario clinico"]
        XCTAssertTrue(identity.firstMatch.waitForExistence(timeout: 10))
        XCTAssertTrue(chartBar.waitForExistence(timeout: 10))
        XCTAssertTrue(diaryBar.waitForExistence(timeout: 10))
        XCTAssertEqual(identity.count, 1)
        XCTAssertEqual(app.navigationBars.matching(identifier: "Scheda").count, 1)
        XCTAssertEqual(app.navigationBars.matching(identifier: "Diario clinico").count, 1)
        XCTAssertEqual(chartBar.frame.midY, diaryBar.frame.midY, accuracy: 2)
        let patientName = identity.firstMatch.label
        let leading = elements(app, "patient-spread-chart").firstMatch
        let trailing = elements(app, "patient-spread-diary").firstMatch
        assertSeparated(identity.firstMatch, diaryBar.staticTexts["Diario clinico"], leading: leading, trailing: trailing)
        let dates = trailing.descendants(matching: .any).matching(
            NSPredicate(format: "identifier BEGINSWITH %@ AND label CONTAINS %@", "entry-date-", "giu 2025,")
        )
        XCTAssertGreaterThan(dates.count, 0)
        XCTAssertTrue(leading.staticTexts["patient-overview-heading"].exists)
        let changes = elements(app, "patient-v2-changes").firstMatch
        XCTAssertTrue(changes.exists)
        XCTAssertTrue(trailing.frame.contains(changes.frame.origin))
        XCTAssertTrue(changes.staticTexts["Prima"].exists)
        XCTAssertTrue(changes.staticTexts["Dopo"].exists)
        let sources = changes.descendants(matching: .any).matching(
            NSPredicate(format: "label == %@ AND value == %@", "Fonte", "Inserimento manuale")
        )
        XCTAssertGreaterThan(sources.count, 0)

        let leftTabs = ["patients", "agenda"].map { app.buttons["mobile-spread-tab-\($0)"] }
        let rightTabs = ["diary", "tools", "settings"].map { app.buttons["mobile-spread-tab-\($0)"] }
        let tabs = elements(app, "mobile-spread-tabs").firstMatch
        for button in leftTabs + rightTabs {
            XCTAssertTrue(button.isHittable)
            XCTAssertTrue(tabs.frame.contains(button.frame))
        }
        for left in leftTabs {
            for right in rightTabs {
                assertSeparated(left, right, leading: leading, trailing: trailing)
                XCTAssertEqual(left.frame.midY, right.frame.midY, accuracy: 1)
            }
        }

        let entryID = NSPredicate(format: "identifier BEGINSWITH %@", "entry-registration-")
        let entries = app.descendants(matching: .any).matching(entryID)
        let originalEntries = Set(entries.allElementsBoundByIndex.map(\.identifier))
        XCTAssertFalse(originalEntries.isEmpty)

        let openEntry = app.buttons["homebase-open-new-entry-button"]
        XCTAssertTrue(openEntry.isHittable, "Action \(openEntry.frame), diary \(trailing.frame), window \(app.frame)")
        let diaryActions = app.buttons["diary-actions-overflow"]
        XCTAssertTrue(trailing.frame.contains(openEntry.frame))
        XCTAssertTrue(trailing.frame.contains(diaryActions.frame))
        XCTAssertEqual(openEntry.frame.midY, diaryActions.frame.midY, accuracy: 2)
        openEntry.tap()
        let column = elements(app, "patient-spread-diary").firstMatch
        let scroll = column.scrollViews.firstMatch
        let paragraph = app.textViews.matching(NSPredicate(
            format: "identifier BEGINSWITH %@", "homebase-new-entry-content-text-"
        )).firstMatch
        XCTAssertTrue(paragraph.waitForExistence(timeout: 10))
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5), "La scrittura parte dal testo clinico")
        let draftBody = "Controllo concordato. Nessun nuovo dato registrato."
        paragraph.typeText(draftBody)
        let title = app.textFields["homebase-new-entry-title-field"]
        XCTAssertTrue(reveal(title, in: scroll, below: diaryBar, app: app))
        let draftTitle = "Bozza sintetica Duo"
        title.tap()
        title.typeText(draftTitle)

        XCTContext.runActivity(named: "WUL1001_FOLD_CLOSE") { _ in
            XCTAssertTrue(column.waitForNonExistence(timeout: 30))
            XCTAssertTrue(title.waitForExistence(timeout: 10))
            XCTAssertEqual(title.value as? String, draftTitle)
            XCTAssertEqual(paragraph.value as? String, draftBody)
            XCTAssertTrue(elements(app, "diary-writing-threshold").firstMatch.exists)
            XCTAssertTrue(app.navigationBars[patientName].exists, "La bozza resta intestata al paziente")
        }
        XCTContext.runActivity(named: "WUL1001_FOLD_OPEN") { _ in
            XCTAssertTrue(column.waitForExistence(timeout: 30))
            XCTAssertTrue(title.waitForExistence(timeout: 10))
            XCTAssertEqual(title.value as? String, draftTitle)
            XCTAssertEqual(paragraph.value as? String, draftBody)
            XCTAssertEqual(identity.firstMatch.label, patientName)
            XCTAssertEqual(Set(entries.allElementsBoundByIndex.map(\.identifier)), originalEntries)
            XCTAssertFalse(app.staticTexts[draftTitle].exists)
        }
    }

    private func reveal(_ control: XCUIElement, in scroll: XCUIElement, below bar: XCUIElement,
                        app: XCUIApplication) -> Bool {
        guard control.waitForExistence(timeout: 10), scroll.exists else { return false }
        for _ in 0..<8 {
            let viewport = scroll.frame.intersection(app.frame)
            let keyboard = app.keyboards.firstMatch
            let top = max(viewport.minY, bar.frame.maxY)
            let bottom = keyboard.exists ? min(viewport.maxY, keyboard.frame.minY) : viewport.maxY
            guard bottom > top else { return false }
            let center = control.frame.midY
            if center > top, center < bottom, control.isHittable { return true }
            let inset = min(18, (bottom - top) / 4)
            let startY = center < top ? top + inset : bottom - inset
            let distance = min(86, bottom - top - inset * 2)
            let endY = startY + (center < top ? distance : -distance)
            let origin = scroll.coordinate(withNormalizedOffset: .zero)
            let start = origin.withOffset(CGVector(dx: 12, dy: startY - scroll.frame.minY))
            let end = origin.withOffset(CGVector(dx: 12, dy: endY - scroll.frame.minY))
            start.press(forDuration: 0.05, thenDragTo: end, withVelocity: .slow, thenHoldForDuration: 0.1)
        }
        return false
    }

    private func elements(_ app: XCUIApplication, _ identifier: String) -> XCUIElementQuery {
        app.descendants(matching: .any).matching(identifier: identifier)
    }

    private func assertSeparated(_ left: XCUIElement, _ right: XCUIElement,
                                 leading: XCUIElement, trailing: XCUIElement,
                                 file: StaticString = #filePath, line: UInt = #line) {
        let leftRegion = leading.frame
        let rightRegion = trailing.frame
        XCTAssertGreaterThan(leftRegion.width, 0, file: file, line: line)
        XCTAssertGreaterThan(rightRegion.width, 0, file: file, line: line)
        XCTAssertLessThanOrEqual(leftRegion.maxX, rightRegion.minX + 1, file: file, line: line)
        XCTAssertLessThanOrEqual(left.frame.maxX, rightRegion.minX + 1, file: file, line: line)
        XCTAssertGreaterThanOrEqual(right.frame.minX, leftRegion.maxX - 1, file: file, line: line)
    }

    func testOpenSpreadSplitsListAndChartWhenTheFoldIsNotReported() throws {
        try XCTSkipUnless(ProcessInfo.processInfo.environment["SIMULATOR_MODEL_IDENTIFIER"] == "iPhone19,4")
        continueAfterFailure = false
        var panes: [String: (list: CGRect, chart: CGRect, name: CGRect)] = [:]
        for fold in ["reported", "unreported"] {
            let app = XCUIApplication()
            app.launchEnvironment["MEDIFLOW_APPLE_UITEST_PATIENTS"] = "1"
            app.launchEnvironment["MEDIFLOW_APPLE_DEV_SKIP_KEYCHAIN"] = "1"
            app.launchEnvironment["MEDIFLOW_APPLE_UITEST_UNREPORTED_FOLD"] = fold == "unreported" ? "1" : nil
            app.launch()
            defer { app.terminate() }
            let row = app.buttons["patient-cell-uitest-1"]
            XCTAssertTrue(row.waitForExistence(timeout: 20))
            try XCTSkipUnless(app.frame.width >= 660, "Richiede il simulatore Duo aperto")
            let list = elements(app, "patient-spread-worklist").firstMatch
            XCTAssertTrue(list.waitForExistence(timeout: 10), "Duo aperto, piega \(fold): elenco e scheda restano affiancati")
            row.tap()
            let chart = elements(app, "patient-spread-chart").firstMatch
            XCTAssertTrue(chart.waitForExistence(timeout: 10))
            let identity = elements(app, "patient-detail-name").firstMatch
            XCTAssertTrue(identity.waitForExistence(timeout: 10))
            assertSeparated(row, identity, leading: list, trailing: chart)
            panes[fold] = (row.frame, chart.frame, identity.frame)
        }
        let reported = try XCTUnwrap(panes["reported"])
        let unreported = try XCTUnwrap(panes["unreported"])
        for (assumed, measured, name) in [(unreported.list, reported.list, "riga dell’elenco"),
                                          (unreported.chart, reported.chart, "scheda"),
                                          (unreported.name, reported.name, "nome del paziente")] {
            XCTAssertEqual(assumed.minX, measured.minX, accuracy: 1, "\(name): il ripiego deve cadere dove sta la cerniera")
            XCTAssertEqual(assumed.maxX, measured.maxX, accuracy: 1, "\(name): il ripiego deve cadere dove sta la cerniera")
        }
    }
}
