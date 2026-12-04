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
        XCTAssertEqual(MobileWorkspaceTab.allCases.map(\.title), ["Pazienti", "Agenda", "Diario", "Strumenti", "Impostazioni"])
        XCTAssertEqual(ClinicalWorkspaceSection.toolSections, [.analytics, .scales])
        for section in ClinicalWorkspaceSection.clinicalSections + ClinicalWorkspaceSection.settingsSections {
            let tab = MobileWorkspaceTab(showing: section)
            XCTAssertEqual(tab == .tools, ClinicalWorkspaceSection.toolSections.contains(section))
            if let root = tab.rootSection { XCTAssertEqual(root, section) }
        }
    }

    func testSettingsSectionUsesDedicatedNavigationMetadata() {
        XCTAssertEqual(ClinicalWorkspaceSection.settings.title, "Impostazioni")
        XCTAssertEqual(ClinicalWorkspaceSection.settings.symbolName, "gearshape")
        XCTAssertEqual(ClinicalWorkspaceSection.settingsSections, [.settings])
    }
}
