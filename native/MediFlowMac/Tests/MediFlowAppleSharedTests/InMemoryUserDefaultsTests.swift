import XCTest

final class InMemoryUserDefaults: UserDefaults, @unchecked Sendable {
    private let lock = NSLock()
    private var values: [String: Any] = [:]

    static func make() -> InMemoryUserDefaults {
        InMemoryUserDefaults(suiteName: "MediFlowTests.InMemory")!
    }

    var contents: [String: Any] { lock.withLock { values } }

    func removeAll() {
        lock.withLock { values = [:] }
    }

    override func object(forKey defaultName: String) -> Any? {
        lock.withLock { values[defaultName] }
    }

    override func set(_ value: Any?, forKey defaultName: String) {
        lock.withLock { values[defaultName] = value }
    }

    override func removeObject(forKey defaultName: String) {
        lock.withLock { values[defaultName] = nil }
    }
}

final class InMemoryUserDefaultsTests: XCTestCase {
    func testTypedValuesStayInTheInstance() {
        let defaults = InMemoryUserDefaults.make()
        defaults.set("testo", forKey: "string")
        defaults.set(true, forKey: "bool")
        defaults.set(3, forKey: "integer")
        defaults.set(1.5, forKey: "double")
        defaults.set(Data([1, 2]), forKey: "data")
        defaults.set(["a", "b"], forKey: "strings")
        XCTAssertEqual(defaults.string(forKey: "string"), "testo")
        XCTAssertTrue(defaults.bool(forKey: "bool"))
        XCTAssertEqual(defaults.integer(forKey: "integer"), 3)
        XCTAssertEqual(defaults.double(forKey: "double"), 1.5)
        XCTAssertEqual(defaults.data(forKey: "data"), Data([1, 2]))
        XCTAssertEqual(defaults.stringArray(forKey: "strings"), ["a", "b"])
        XCTAssertEqual(defaults.contents.count, 6)
        XCTAssertTrue(InMemoryUserDefaults.make().contents.isEmpty)
        XCTAssertNil(UserDefaults.standard.persistentDomain(forName: "MediFlowTests.InMemory"))

        defaults.removeObject(forKey: "string")
        XCTAssertNil(defaults.string(forKey: "string"))
        defaults.removeAll()
        XCTAssertTrue(defaults.contents.isEmpty)
    }

    func testNativeTestsNeverOpenASystemPreferenceSuite() throws {
        let tests = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
        let files = try XCTUnwrap(FileManager.default.enumerator(at: tests, includingPropertiesForKeys: nil))
            .compactMap { $0 as? URL }.filter { $0.pathExtension == "swift" }
        XCTAssertGreaterThan(files.count, 50)
        let systemSuite = "(?<![A-Za-z])UserDefaults" + #"(?:\.init)?\(\s*suiteName:"#
        let offenders = try files.filter {
            try String(contentsOf: $0, encoding: .utf8).range(of: systemSuite, options: .regularExpression) != nil
        }.map(\.lastPathComponent)
        XCTAssertEqual(offenders, [], "Usa InMemoryUserDefaults.make(): le suite reali saturano cfprefsd.")
    }
}
