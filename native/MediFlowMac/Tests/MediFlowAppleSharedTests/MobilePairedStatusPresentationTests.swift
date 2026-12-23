import XCTest
@testable import MediFlowAppleShared

final class MobilePairedStatusPresentationTests: XCTestCase {
    func testLoadingAndErrorTakePrecedenceOverConnectionState() {
        let loading = MobilePairedStatusPresentation.make(
            connectionState: .pairedOnline,
            isWorking: true,
            errorMessage: "errore sintetico",
            reconciliationLine: "online"
        )
        XCTAssertEqual(loading.phase, .loading)

        let error = MobilePairedStatusPresentation.make(
            connectionState: .pairedOnline,
            isWorking: false,
            errorMessage: "errore sintetico",
            reconciliationLine: "online"
        )
        XCTAssertEqual(error.phase, .error)
        XCTAssertEqual(error.actionTitle, "Riprova")
    }

    func testOfflineIsExplicitlyReadOnly() {
        let presentation = MobilePairedStatusPresentation.make(
            connectionState: .pairedOfflineDegraded,
            isWorking: false,
            errorMessage: nil,
            reconciliationLine: "Nessuna scrittura mobile disponibile."
        )
        XCTAssertEqual(presentation.phase, .offline)
        XCTAssertTrue(presentation.title.contains("sola lettura"))
        XCTAssertTrue(presentation.detail.contains("Nessuna scrittura"))
    }

    func testExpiryAndSessionBoundaryAreNotHiddenByRefreshErrors() {
        let expired = MobilePairedStatusPresentation.make(connectionState: .pairedOfflineDegraded,
            isWorking: false, errorMessage: "errore sintetico", reconciliationLine: "Acquisita ieri; scaduta oggi.", cacheIsStale: true)
        XCTAssertEqual(expired.phase, .stale)
        XCTAssertEqual(expired.detail, "Acquisita ieri; scaduta oggi.")
        let locked = MobilePairedStatusPresentation.make(connectionState: .sessionExpired,
            isWorking: false, errorMessage: "errore sintetico", reconciliationLine: "Cache precedente", cacheIsStale: true)
        XCTAssertEqual(locked.phase, .sessionExpired)
        XCTAssertEqual(locked.actionTitle, "Accedi")
    }

    func testPairedDeviceAsksForAccessInsteadOfANewPairing() {
        func presentation(paired: Bool) -> MobilePairedStatusPresentation {
            .make(connectionState: .notLoaded, isWorking: false, errorMessage: nil, reconciliationLine: "", hasPairing: paired)
        }
        XCTAssertEqual(presentation(paired: true).title, "Accesso richiesto")
        XCTAssertEqual(presentation(paired: true).actionTitle, "Accedi")
        XCTAssertEqual(presentation(paired: false).title, "Computer non configurato")
        XCTAssertEqual(presentation(paired: false).actionTitle, "Configura")
    }

    func testOnlineDataAwaitingAnUpdateAreNotShownAsCurrent() {
        func presentation(_ awaits: Bool, _ state: PairedPatientsConnectionState = .pairedOnline) -> MobilePairedStatusPresentation {
            .make(connectionState: state, isWorking: false, errorMessage: nil, reconciliationLine: "", awaitsPatientData: awaits)
        }
        XCTAssertEqual(presentation(true).phase, .outdated)
        XCTAssertEqual(presentation(true).title, "Dati non ancora aggiornati")
        XCTAssertEqual(presentation(true).actionTitle, "Aggiorna")
        XCTAssertEqual(presentation(false).phase, .online)
        XCTAssertEqual(presentation(true, .pairedOfflineDegraded).phase, .offline)
    }

    func testStaleCacheOverridesGenericCachedState() {
        let presentation = MobilePairedStatusPresentation.make(
            connectionState: .cached,
            isWorking: false,
            errorMessage: nil,
            reconciliationLine: "Snapshot locale.",
            cacheIsStale: true
        )
        XCTAssertEqual(presentation.phase, .stale)
        XCTAssertEqual(presentation.actionTitle, "Ricollega")
    }
}
