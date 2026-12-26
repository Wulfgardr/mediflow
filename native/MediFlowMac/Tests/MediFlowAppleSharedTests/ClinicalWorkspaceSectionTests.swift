import XCTest
@testable import MediFlowAppleShared

final class ClinicalWorkspaceSectionTests: XCTestCase {
    func testDoctorNavigationOffersOnlyClinicalAreasAndSettings() {
        XCTAssertEqual(
            Set(ClinicalWorkspaceSection.allCases.map(\.rawValue)),
            ["patients", "agenda", "diary", "analytics", "scales", "settings", "host", "repertori"]
        )
        let titles = ClinicalWorkspaceSection.allCases.map(\.title) + MobileWorkspaceTab.allCases.map(\.title)
        for retired in ["Progetto", "Tappe", "Panoramica", "Runtime"] {
            XCTAssertFalse(titles.contains(retired), "\(retired) non è un'area del medico")
        }
    }

    func testRolloutPanelsAreNotDeepLinkDestinations() {
        for retired in ["runtime", "overview", "milestones"] {
            XCTAssertNil(ClinicalNavigationArea(rawValue: retired))
            XCTAssertNil(ClinicalNavigationURL.parse(URL(string: "mediflow://navigate?area=\(retired)")!))
        }
    }

    func testCompactTabsReachEveryMobileArea() {
        XCTAssertEqual(MobileWorkspaceTab.allCases.map(\.title), ["Oggi", "Pazienti", "Da decidere", "Impostazioni"])
        let reached: [ClinicalWorkspaceSection: (MobileWorkspaceTab, [ClinicalWorkspaceSection])] = [
            .agenda: (.today, []), .diary: (.today, [.diary]), .patients: (.patients, []), .scales: (.patients, []),
            .settings: (.settings, []), .analytics: (.settings, [.analytics])
        ]
        for section in ClinicalWorkspaceSection.clinicalSections + ClinicalWorkspaceSection.settingsSections {
            let route = MobileWorkspaceRoute(showing: section)
            let (tab, path) = reached[section]!
            XCTAssertEqual(route.tab, tab, section.rawValue)
            XCTAssertEqual(route.today + route.settings, path, section.rawValue)
        }
    }

    func testEachTabKeepsItsOwnPathUntilItsRootIsAskedFor() {
        var route = MobileWorkspaceRoute(showing: .diary)
        route.show(.analytics)
        route.show(.patients)
        XCTAssertEqual(route.today, [.diary])
        XCTAssertEqual(route.settings, [.analytics])
        route.show(.agenda)
        XCTAssertTrue(route.today.isEmpty)
        XCTAssertEqual(route.settings, [.analytics])
        route.show(.settings)
        XCTAssertTrue(route.settings.isEmpty)
    }

    func testSettingsSectionUsesDedicatedNavigationMetadata() {
        XCTAssertEqual(ClinicalWorkspaceSection.settings.title, "Impostazioni")
        XCTAssertEqual(ClinicalWorkspaceSection.settings.symbolName, "gearshape")
        XCTAssertEqual(ClinicalWorkspaceSection.settingsSections, [.settings])
    }
}
