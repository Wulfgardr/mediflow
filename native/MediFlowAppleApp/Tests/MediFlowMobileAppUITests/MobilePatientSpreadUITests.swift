import XCTest

final class MobilePatientSpreadUITests: XCTestCase {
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
        let preview = elements(app, "patient-spread-preview-header")
        XCTAssertTrue(row.waitForExistence(timeout: 20))
        XCTAssertTrue(preview.firstMatch.waitForExistence(timeout: 10))
        XCTAssertEqual(preview.count, 1)
        XCTAssertEqual(elements(app, "patient-worklist-heading").count, 1)
        assertSeparated(row, preview.firstMatch,
                        leading: elements(app, "patient-spread-worklist").firstMatch,
                        trailing: elements(app, "patient-spread-preview").firstMatch)
        row.tap()
        app.buttons["patient-spread-open-chart"].tap()

        let identity = elements(app, "patient-detail-name")
        let diary = elements(app, "patient-diary-header")
        XCTAssertTrue(identity.firstMatch.waitForExistence(timeout: 10))
        XCTAssertTrue(diary.firstMatch.waitForExistence(timeout: 10))
        XCTAssertEqual(identity.count, 1)
        XCTAssertEqual(diary.count, 1)
        let patientName = identity.firstMatch.label
        let leading = elements(app, "patient-spread-chart").firstMatch
        let trailing = elements(app, "patient-spread-diary").firstMatch
        assertSeparated(identity.firstMatch, diary.firstMatch, leading: leading, trailing: trailing)
        let leftTabs = ["patients", "agenda"].map { app.buttons["mobile-spread-tab-\($0)"] }
        let rightTabs = ["diary", "settings"].map { app.buttons["mobile-spread-tab-\($0)"] }
        for button in leftTabs + rightTabs { XCTAssertTrue(button.isHittable) }
        for (left, right) in zip(leftTabs, rightTabs) {
            assertSeparated(left, right, leading: leading, trailing: trailing)
        }

        let entryID = NSPredicate(format: "identifier BEGINSWITH %@", "entry-registration-")
        let entries = app.descendants(matching: .any).matching(entryID)
        let originalEntries = Set(entries.allElementsBoundByIndex.map(\.identifier))
        XCTAssertFalse(originalEntries.isEmpty)

        let openEntry = app.buttons["homebase-open-new-entry-button"]
        XCTAssertTrue(openEntry.isHittable, "Action \(openEntry.frame), diary \(trailing.frame), window \(app.frame)")
        openEntry.tap()
        let column = elements(app, "patient-spread-diary").firstMatch
        let scroll = column.scrollViews.firstMatch
        let title = app.textFields["homebase-new-entry-title-field"]
        XCTAssertTrue(reveal(title, in: scroll, app: app))
        let draftTitle = "Bozza sintetica Duo"
        title.tap()
        title.typeText(draftTitle)
        let addParagraph = app.buttons["homebase-new-entry-content-add-paragraph"]
        XCTAssertTrue(reveal(addParagraph, in: scroll, app: app))
        addParagraph.tap()
        let paragraph = app.textViews.matching(NSPredicate(
            format: "identifier BEGINSWITH %@", "homebase-new-entry-content-text-"
        )).firstMatch
        XCTAssertTrue(reveal(paragraph, in: scroll, app: app))
        paragraph.tap()
        let draftBody = "Controllo concordato. Nessun nuovo dato registrato."
        paragraph.typeText(draftBody)

        XCTContext.runActivity(named: "WUL1001_FOLD_CLOSE") { _ in
            XCTAssertTrue(column.waitForNonExistence(timeout: 30))
            XCTAssertTrue(title.waitForExistence(timeout: 10))
            XCTAssertEqual(title.value as? String, draftTitle)
            XCTAssertEqual(paragraph.value as? String, draftBody)
            let threshold = elements(app, "diary-writing-threshold").firstMatch
            XCTAssertTrue(threshold.staticTexts["Registra nella scheda di \(patientName)"].exists)
        }
        XCTContext.runActivity(named: "WUL1001_FOLD_OPEN") { _ in
            XCTAssertTrue(column.waitForExistence(timeout: 30))
            XCTAssertTrue(title.waitForExistence(timeout: 10))
            XCTAssertEqual(title.value as? String, draftTitle)
            XCTAssertEqual(paragraph.value as? String, draftBody)
            XCTAssertEqual(identity.firstMatch.label, patientName)
            let diarySection = app.buttons["patient-section-diary"]
            if diarySection.exists {
                XCTAssertTrue(diarySection.isSelected)
            } else {
                XCTAssertEqual(app.buttons["patient-section-picker"].value as? String, "Diario clinico")
            }
            XCTAssertEqual(Set(entries.allElementsBoundByIndex.map(\.identifier)), originalEntries)
            XCTAssertFalse(app.staticTexts[draftTitle].exists)
        }
    }

    private func reveal(_ control: XCUIElement, in scroll: XCUIElement, app: XCUIApplication) -> Bool {
        guard control.waitForExistence(timeout: 10), scroll.exists else { return false }
        for _ in 0..<8 {
            if control.isHittable { return true }
            let viewport = scroll.frame.intersection(app.frame)
            let keyboard = app.keyboards.firstMatch
            let bottom = keyboard.exists ? min(viewport.maxY, keyboard.frame.minY) : viewport.maxY
            guard bottom > viewport.minY else { return false }
            let inset = min(12, (bottom - viewport.minY) / 4)
            let upper = viewport.minY + inset - scroll.frame.minY
            let lower = bottom - inset - scroll.frame.minY
            let movesDown = control.frame.midY < viewport.minY
            let origin = scroll.coordinate(withNormalizedOffset: .zero)
            let start = origin.withOffset(CGVector(dx: 10, dy: movesDown ? upper : lower))
            let end = origin.withOffset(CGVector(dx: 10, dy: movesDown ? lower : upper))
            start.press(forDuration: 0.05, thenDragTo: end)
        }
        return control.isHittable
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
        XCTAssertLessThan(left.frame.maxX, rightRegion.minX, file: file, line: line)
        XCTAssertGreaterThan(right.frame.minX, leftRegion.maxX, file: file, line: line)
    }
}
