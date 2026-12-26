import XCTest

extension XCUIApplication {
    var clinicalTabLabels: [String] { ["Oggi", "Pazienti", "Da decidere", "Impostazioni"] }

    func clinicalTabButtons() -> [XCUIElement] {
        let bar = tabBars.firstMatch
        let labels = clinicalTabLabels
        let onTop = UIDevice.current.userInterfaceIdiom == .pad
        let sideQueries = labels.map { (onTop ? buttons : toolbars.buttons).matching(NSPredicate(format: "label == %@", $0)) }
        let ready = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            bar.exists || sideQueries.allSatisfy { $0.firstMatch.exists }
        }, object: nil)
        _ = XCTWaiter.wait(for: [ready], timeout: 5)
        if bar.exists { return bar.buttons.allElementsBoundByIndex }
        if onTop { return sideQueries.map(\.firstMatch).filter(\.exists).sorted { $0.frame.midX < $1.frame.midX } }
        return sideQueries.flatMap(\.allElementsBoundByIndex).sorted { $0.frame.midY < $1.frame.midY }
    }

    func worklistReadingFrame() -> CGRect {
        let window = visibleFrame
        let tabBar = tabBars.firstMatch
        if tabBar.exists {
            return window.divided(atDistance: tabBar.frame.minY - window.minY, from: .minYEdge).slice
        }
        let buttons = clinicalTabButtons()
        guard buttons.count == clinicalTabLabels.count, buttons.allSatisfy({ $0.isHittable }) else {
            XCTFail("La barra delle schede deve essere presente in basso o sul lato")
            return .null
        }
        let tabs = buttons.reduce(CGRect.null) { $0.union($1.frame) }
        if tabs.midX >= window.midX {
            return window.divided(atDistance: tabs.minX - window.minX, from: .minXEdge).slice
        }
        return window.divided(atDistance: window.maxX - tabs.maxX, from: .maxXEdge).slice
    }

    var isUnfolded: Bool { (XCUIDevice.shared.foldAngle ?? 0) > 1 }

    var visibleFrame: CGRect {
        isUnfolded ? CGRect(origin: .zero, size: XCUIScreen.main.screenshot().image.size) : frame
    }

    func point(x: CGFloat, y: CGFloat) -> XCUICoordinate {
        guard isUnfolded else {
            return coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: x, dy: y))
        }
        let chart = scrollViews["patient-chart-scroll-view"]
        let anchor = chart.exists ? chart : toolbars.buttons["Pazienti"].firstMatch
        let origin = anchor.frame.origin
        return anchor.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: x - origin.x, dy: y - origin.y))
    }

    var navigationBarOverflowButton: XCUIElement {
        buttons.matching(NSPredicate(format: "identifier ENDSWITH %@", "OverflowBarButtonItem")).firstMatch
    }
}

extension XCUIDevice {
    var foldAngle: Double? {
        get {
            #if compiler(>=6.4.2)
            hinge.map { Double($0.angle) }
            #else
            nil
            #endif
        }
        set {
            #if compiler(>=6.4.2)
            if let newValue { hinge?.angle = newValue }
            #endif
        }
    }
}

extension XCTestCase {
    func fold(to angle: Double) {
        let device = XCUIDevice.shared
        guard let current = device.foldAngle else { return XCTFail("Cerniera assente") }
        if abs(current - angle) >= 0.01 { device.foldAngle = angle }
        let reached = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            device.foldAngle.map { abs($0 - angle) < 0.01 } ?? false
        }, object: device)
        XCTAssertEqual(XCTWaiter.wait(for: [reached], timeout: 8), .completed)
    }

    func setTestPosture() {
        guard XCUIDevice.shared.foldAngle != nil else { return }
        fold(to: ProcessInfo.processInfo.environment["MF_TEST_ANGLE"] == "180" ? .pi : 0)
    }

    func openWorklistTools(in app: XCUIApplication) {
        let tools = app.buttons["patient-worklist-tools-menu"]
        if tools.exists, tools.isHittable { return tools.tap() }
        let overflow = app.navigationBarOverflowButton
        XCTAssertTrue(overflow.waitForExistence(timeout: 5))
        overflow.tap()
        let menu = tools.exists && tools.isHittable ? tools : app.buttons["Elenco"]
        XCTAssertTrue(menu.waitForExistence(timeout: 5))
        menu.tap()
    }

    func openTodayVisits(in app: XCUIApplication) {
        XCTAssertTrue(app.descendants(matching: .any)
            .matching(identifier: "clinical-workspace-patients-view").firstMatch.waitForExistence(timeout: 15))
        guard let today = app.clinicalTabButtons().first(where: { $0.label == "Oggi" }) else { return XCTFail("Manca Oggi") }
        today.tap()
        XCTAssertTrue(app.descendants(matching: .any)
            .matching(identifier: "clinical-workspace-agenda-view").firstMatch.waitForExistence(timeout: 10))
    }

    func waitForUIReady(_ element: XCUIElement, in app: XCUIApplication,
                        timeout: TimeInterval = 30,
                        file: StaticString = #filePath, line: UInt = #line) {
        let ready = XCTNSPredicateExpectation(
            predicate: NSPredicate(format: "exists == true AND hittable == true AND enabled == true"),
            object: element)
        let result = XCTWaiter.wait(for: [ready], timeout: timeout)
        if result != .completed {
            attachUIReadinessDiagnostics(in: app, named: "Controllo non pronto - \(element)")
        }
        XCTAssertEqual(result, .completed,
                       "Il controllo deve essere visibile e abilitato: \(element)", file: file, line: line)
    }

    func assertTyped(_ expected: String, in field: XCUIElement, timeout: TimeInterval = 15,
                     file: StaticString = #filePath, line: UInt = #line) {
        let typed = XCTNSPredicateExpectation(predicate: NSPredicate(format: "value == %@", expected), object: field)
        _ = XCTWaiter.wait(for: [typed], timeout: timeout)
        XCTAssertEqual(field.value as? String, expected, file: file, line: line)
    }

    func attachUIReadinessDiagnostics(in app: XCUIApplication, named name: String) {
        let tree = app.debugDescription
        let accessibilityTree = XCTAttachment(string: tree)
        accessibilityTree.name = "\(name) - albero accessibilità"
        accessibilityTree.lifetime = .keepAlways
        add(accessibilityTree)
        let screenshot = XCTAttachment(screenshot: app.screenshot())
        screenshot.name = "\(name) - schermata"
        screenshot.lifetime = .keepAlways
        add(screenshot)
        print("\(name): \(tree)")
    }
}
