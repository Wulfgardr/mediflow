import XCTest
import SwiftUI
@testable import MediFlowAppleShared

final class PrivacyShieldTests: XCTestCase {
    func testForcedAlwaysRedacts() {
        XCTAssertTrue(PrivacyShield.shouldRedact(scenePhase: .active, forced: true, userEnabled: false))
        XCTAssertTrue(PrivacyShield.shouldRedact(scenePhase: .background, forced: true, userEnabled: false))
    }

    func testActiveAndNotForcedDoesNotRedact() {
        XCTAssertFalse(PrivacyShield.shouldRedact(scenePhase: .active, forced: false, userEnabled: false))
    }

    func testUserPrivacyPreferenceRedactsOnEveryPlatform() {
        XCTAssertTrue(PrivacyShield.shouldRedact(scenePhase: .active, forced: false, userEnabled: true, platform: .iOS))
        XCTAssertTrue(PrivacyShield.shouldRedact(scenePhase: .background, forced: false, userEnabled: true, platform: .macOS))
    }

    func testIOSRedactsWhenItsSceneIsNotActive() {
        XCTAssertTrue(PrivacyShield.shouldRedact(scenePhase: .inactive, forced: false, userEnabled: false, platform: .iOS))
        XCTAssertTrue(PrivacyShield.shouldRedact(scenePhase: .background, forced: false, userEnabled: false, platform: .iOS))
    }

    func testMacOSDoesNotRedactWhenOnlyItsSceneIsInactive() {
        XCTAssertFalse(PrivacyShield.shouldRedact(scenePhase: .inactive, forced: false, userEnabled: false, platform: .macOS))
        XCTAssertFalse(PrivacyShield.shouldRedact(scenePhase: .background, forced: false, userEnabled: false, platform: .macOS))
    }

    func testIOSReturnStaysHiddenWithoutGapUntilTheMacConfirms() {
        var gate = PrivacyShield.ForegroundGate.open
        for phase in [ScenePhase.inactive, .background, .inactive, .active] {
            gate = PrivacyShield.gate(gate, entering: phase, platform: .iOS)
            XCTAssertTrue(PrivacyShield.hidesClinicalInterface(scenePhase: phase, gate: gate, platform: .iOS))
            XCTAssertTrue(PrivacyShield.shouldRedact(
                scenePhase: phase, forced: false, userEnabled: false, gate: gate, platform: .iOS))
        }
        XCTAssertEqual(gate, .awaitingMac)
        XCTAssertTrue(PrivacyShield.coversPresentations(gate: gate, platform: .iOS))
        XCTAssertTrue(PrivacyShield.shouldVerify(scenePhase: .active, gate: gate))
        XCTAssertFalse(PrivacyShield.observesPatientData(scenePhase: .active, gate: gate, platform: .iOS))
    }

    func testSwitchToVisitsStaysCoveredUntilTheLocalViewIsMounted() {
        XCTAssertTrue(PrivacyShield.ForegroundGate.awaitingMac.allowsOfflineVisits)
        XCTAssertTrue(PrivacyShield.ForegroundGate.unlockFailed.allowsOfflineVisits)
        XCTAssertTrue(PrivacyShield.ForegroundGate.failed.allowsOfflineVisits)
        XCTAssertFalse(PrivacyShield.ForegroundGate.open.allowsOfflineVisits)
        let gate = PrivacyShield.ForegroundGate.openingVisits
        XCTAssertFalse(gate.allowsOfflineVisits)
        XCTAssertFalse(PrivacyShield.shouldVerify(scenePhase: .active, gate: gate))
        XCTAssertTrue(PrivacyShield.hidesClinicalInterface(scenePhase: .active, gate: gate, platform: .iOS))
        XCTAssertTrue(PrivacyShield.coversPresentations(gate: gate, platform: .iOS))
        XCTAssertFalse(PrivacyShield.observesPatientData(scenePhase: .active, gate: gate, platform: .iOS))
    }

    func testInactiveSceneNeedsAnOpaqueWindowAboveSheets() {
        for phase in [ScenePhase.inactive, .background] {
            XCTAssertTrue(PrivacyShield.coversPresentations(gate: .open, scenePhase: phase, platform: .iOS))
            XCTAssertFalse(PrivacyShield.coversPresentations(gate: .open, scenePhase: phase, platform: .macOS))
        }
        for gate in [PrivacyShield.ForegroundGate.preservingDiary(UUID()), .confirmDiaryLoss, .confirmProfile, .unlockFailed] {
            XCTAssertTrue(PrivacyShield.coversPresentations(gate: gate, platform: .iOS))
            XCTAssertFalse(PrivacyShield.shouldVerify(scenePhase: .active, gate: gate))
            XCTAssertFalse(PrivacyShield.observesPatientData(scenePhase: .active, gate: gate, platform: .iOS))
            XCTAssertEqual(PrivacyShield.gate(gate, entering: .background, platform: .iOS), .awaitingMac)
        }
    }

    func testIOSInactiveAloneDoesNotAskTheMac() {
        let gate = PrivacyShield.gate(.open, entering: .inactive, platform: .iOS)
        XCTAssertEqual(gate, .open)
        XCTAssertFalse(PrivacyShield.coversPresentations(gate: gate, platform: .iOS))
        XCTAssertFalse(PrivacyShield.hidesClinicalInterface(scenePhase: .active, gate: gate, platform: .iOS))
    }

    func testVerificationWaitsForAnActiveScene() {
        XCTAssertFalse(PrivacyShield.shouldVerify(scenePhase: .background, gate: .awaitingMac))
        XCTAssertFalse(PrivacyShield.shouldVerify(scenePhase: .inactive, gate: .awaitingMac))
        XCTAssertFalse(PrivacyShield.shouldVerify(scenePhase: .active, gate: .open))
        XCTAssertFalse(PrivacyShield.shouldVerify(scenePhase: .active, gate: .failed))
    }

    func testOnlyAPositiveAnswerShowsTheClinicalInterface() {
        XCTAssertEqual(PrivacyShield.gate(afterVerification: true), .open)
        let failed = PrivacyShield.gate(afterVerification: false)
        XCTAssertEqual(failed, .failed)
        XCTAssertTrue(PrivacyShield.hidesClinicalInterface(scenePhase: .active, gate: failed, platform: .iOS))
        XCTAssertTrue(PrivacyShield.coversPresentations(gate: failed, platform: .iOS))
        XCTAssertFalse(PrivacyShield.observesPatientData(scenePhase: .active, gate: failed, platform: .iOS))
    }

    func testFailedGateAsksAgainAfterTheNextBackground() {
        XCTAssertEqual(PrivacyShield.gate(.failed, entering: .background, platform: .iOS), .awaitingMac)
        XCTAssertEqual(PrivacyShield.gate(.failed, entering: .active, platform: .iOS), .failed)
    }

    func testPatientDataObservationNeedsActiveSceneAndOpenGateOnIOS() {
        XCTAssertTrue(PrivacyShield.observesPatientData(scenePhase: .active, gate: .open, platform: .iOS))
        XCTAssertFalse(PrivacyShield.observesPatientData(scenePhase: .inactive, gate: .open, platform: .iOS))
        XCTAssertFalse(PrivacyShield.observesPatientData(scenePhase: .background, gate: .open, platform: .iOS))
        XCTAssertFalse(PrivacyShield.observesPatientData(scenePhase: .active, gate: .open, platform: .macOS))
    }

    func testUserPreferenceStillRedactsAnOpenIOSGate() {
        XCTAssertTrue(PrivacyShield.shouldRedact(
            scenePhase: .active, forced: false, userEnabled: true, gate: .open, platform: .iOS))
    }

    func testMacOSNeverArmsOrAppliesTheForegroundGate() {
        XCTAssertEqual(PrivacyShield.gate(.open, entering: .background, platform: .macOS), .open)
        XCTAssertFalse(PrivacyShield.hidesClinicalInterface(scenePhase: .active, gate: .awaitingMac, platform: .macOS))
        XCTAssertFalse(PrivacyShield.coversPresentations(gate: .failed, platform: .macOS))
        XCTAssertFalse(PrivacyShield.shouldRedact(
            scenePhase: .background, forced: false, userEnabled: false, gate: .failed, platform: .macOS))
    }
}
