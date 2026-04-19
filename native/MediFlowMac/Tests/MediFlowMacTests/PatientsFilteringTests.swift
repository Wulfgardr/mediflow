// @Codex
import XCTest
@testable import MediFlowMac

/* @Codex */
final class PatientsFilteringTests: XCTestCase {
    func testActiveModeExcludesArchivedPatients() {
        let patients = [
            makePatient(id: "p1", firstName: "Xdemo", lastName: "Zcase", taxCode: "ZCSXDM", archived: false),
            makePatient(id: "p2", firstName: "Xdata", lastName: "Zsample", taxCode: "ZSMXDT", archived: true)
        ]

        let result = PatientsFiltering.apply(
            patients: patients,
            query: "",
            viewMode: .active,
            sortMode: .alpha
        )

        XCTAssertEqual(result.map(\.id), ["p1"])
    }

    func testArchivedModeKeepsOnlyArchivedPatients() {
        let patients = [
            makePatient(id: "p1", firstName: "Xdemo", lastName: "Zcase", taxCode: "ZCSXDM", archived: false),
            makePatient(id: "p2", firstName: "Xdata", lastName: "Zsample", taxCode: "ZSMXDT", archived: true)
        ]

        let result = PatientsFiltering.apply(
            patients: patients,
            query: "",
            viewMode: .archived,
            sortMode: .alpha
        )

        XCTAssertEqual(result.map(\.id), ["p2"])
    }

    func testQueryMatchesAcrossNameSurnameAndTaxCode() {
        let patients = [
            makePatient(id: "p1", firstName: "Xprofile", lastName: "Casoy", taxCode: "CF_TEST_00001030", archived: false),
            makePatient(id: "p2", firstName: "Nomex", lastName: "Qaxx", taxCode: "CF_TEST_00001011", archived: false)
        ]

        let result = PatientsFiltering.apply(
            patients: patients,
            query: "verdi f205x",
            viewMode: .active,
            sortMode: .alpha
        )

        XCTAssertEqual(result.map(\.id), ["p1"])
    }

    func testAlphaSortUsesSurnameNameAndTaxCode() {
        let patients = [
            makePatient(id: "p1", firstName: "Xset", lastName: "Zsample", taxCode: "ZZZ", archived: false),
            makePatient(id: "p2", firstName: "Xone", lastName: "Zsample", taxCode: "AAA", archived: false),
            makePatient(id: "p3", firstName: "Nomeg", lastName: "Zcase", taxCode: "CCC", archived: false)
        ]

        let result = PatientsFiltering.apply(
            patients: patients,
            query: "",
            viewMode: .active,
            sortMode: .alpha
        )

        XCTAssertEqual(result.map(\.id), ["p2", "p1", "p3"])
    }

    func testRecentSortPlacesMostRecentlyUpdatedFirst() {
        let now = Date()
        let patients = [
            makePatient(id: "p1", firstName: "Xset", lastName: "Zsample", taxCode: "AAA", archived: false, updatedAt: now.addingTimeInterval(-120)),
            makePatient(id: "p2", firstName: "Xone", lastName: "Casoy", taxCode: "BBB", archived: false, updatedAt: now),
            makePatient(id: "p3", firstName: "Xlist", lastName: "Zcase", taxCode: "CCC", archived: false, updatedAt: nil)
        ]

        let result = PatientsFiltering.apply(
            patients: patients,
            query: "",
            viewMode: .active,
            sortMode: .recent
        )

        XCTAssertEqual(result.map(\.id), ["p2", "p1", "p3"])
    }

    private func makePatient(
        id: String,
        firstName: String,
        lastName: String,
        taxCode: String,
        archived: Bool,
        updatedAt: Date? = nil
    ) -> PatientSummary {
        PatientSummary(
            id: id,
            firstName: firstName,
            lastName: lastName,
            birthDate: nil,
            taxCode: taxCode,
            isAdi: false,
            isArchived: archived,
            version: 1,
            updatedAt: updatedAt
        )
    }
}
