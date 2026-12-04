import XCTest

extension XCUIApplication {
    var clinicalTabLabels: [String] { ["Pazienti", "Agenda", "Diario", "Strumenti", "Impostazioni"] }

    func clinicalTabButtons() -> [XCUIElement] {
        let bar = tabBars.firstMatch
        let labels = clinicalTabLabels
        let sideQueries = labels.map { toolbars.buttons.matching(NSPredicate(format: "label == %@", $0)) }
        let ready = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            bar.exists || sideQueries.allSatisfy { $0.firstMatch.exists }
        }, object: nil)
        _ = XCTWaiter.wait(for: [ready], timeout: 5)
        if bar.exists { return bar.buttons.allElementsBoundByIndex }
        return sideQueries.flatMap(\.allElementsBoundByIndex).sorted { $0.frame.midY < $1.frame.midY }
    }

    func worklistReadingFrame() -> CGRect {
        let window = windows.firstMatch.frame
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

    var navigationBarOverflowButton: XCUIElement {
        buttons.matching(NSPredicate(format: "identifier ENDSWITH %@", "OverflowBarButtonItem")).firstMatch
    }
}

extension XCTestCase {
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
