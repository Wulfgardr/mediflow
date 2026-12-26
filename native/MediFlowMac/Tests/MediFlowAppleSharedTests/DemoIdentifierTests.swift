import Foundation
import XCTest
@testable import MediFlowAppleShared

private struct Example: Decodable, Sendable {
    let sample: Int
    let kind: String?
    let width: Int?
    let initials: String?
    let date: String?
    let place: Int?
    let offset: Int?
    let partial: Bool?
    let variant: Bool?
}

private let samples: [Example?] = {
    let file = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
        .appendingPathComponent("../../../../lib/fixtures/demo-identifier-cases.json")
    do {
        return try JSONDecoder().decode([Example?].self, from: Data(contentsOf: file))
    } catch {
        preconditionFailure("Missing demonstration cases: \(error)")
    }
}()

func demoIdentifier(_ index: Int) -> String {
    guard let item = samples[index - 1] else { preconditionFailure("Missing demonstration case") }
    if let kind = item.kind, let width = item.width {
        return kind + String(format: "%0*d", width, item.sample)
    }
    let place = item.place ?? (item.sample + 250)
    var body = (item.initials ?? "ZZZXXX") + (item.date ?? "80A01") + String(format: "X%03d", place)
    if item.variant == true {
        body.removeLast()
        body.append(Array("LMNPQRSTUV")[place % 10])
    }
    if item.partial == true { return body }
    let weights = Array("BAFHJNPRTVCESULDGIMOQKWZYX".utf8)
    var check = item.offset ?? 0
    for (i, byte) in body.utf8.enumerated() {
        let value = Int(byte) - (byte <= 57 ? 48 : 65)
        check += i.isMultiple(of: 2) ? Int(weights[value]) - 65 : value
    }
    return body + String(UnicodeScalar(65 + check % 26)!)
}

final class DemoIdentifierTests: XCTestCase {
    @MainActor
    func testValidAndInvalidCheckCharactersRemainDistinct() {
        XCTAssertNil(PatientIdentityForm.identifierError(type: "cf", value: demoIdentifier(1)))
        XCTAssertNotNil(PatientIdentityForm.identifierError(type: "cf", value: demoIdentifier(2)))
        XCTAssertNil(PatientIdentityForm.identifierError(type: "cf", value: demoIdentifier(3)))
        XCTAssertEqual(demoIdentifier(1).dropLast(), demoIdentifier(2).dropLast())
        XCTAssertNotEqual(demoIdentifier(1), demoIdentifier(3))
    }
}
