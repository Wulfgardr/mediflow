import XCTest
import CryptoKit
@testable import MediFlowAppleShared

// G1 (ADR 0071 parity): the patient-list row now derives an age from the summary
// birthDate. Lock the boundary logic of the age helper.
final class PatientSummaryPresentationTests: XCTestCase {
    func testDiaryRegistrationPreservesAuthorAndRegistrationTime() {
        let date = ISO8601DateFormatter().date(from: "2026-11-07T09:05:00Z")!
        let zone = TimeZone(secondsFromGMT: 3600)!
        for (author, expected) in [("  Qax Sintetica  ", "Registrata da Qax Sintetica"), (nil, "Registrata"), (" ", "Registrata")] as [(String?, String)] {
            XCTAssertEqual(PairedPatientsWorkspaceSupport.diaryRegistration(recordedBy: author, createdAt: date, timeZone: zone), expected + " il 07 novembre 2026 alle 10:05")
            XCTAssertEqual(PairedPatientsWorkspaceSupport.diaryRegistration(recordedBy: author, createdAt: nil, timeZone: zone), expected)
        }
    }

    func testChartReadingAnchorsAreScopedToPatient() {
        var state = PatientChartReturnState()
        let first = PatientChartReadingAnchor(id: "patient-summary-scales", windowY: 183.5)
        let second = PatientChartReadingAnchor(id: "patient-summary-diary", windowY: 92)
        state.leave(patientID: "patient-a", category: .scales, anchor: first)
        state.leave(patientID: "patient-b", category: .diary, anchor: second)
        XCTAssertEqual(state.position(patientID: "patient-a"), first)
        XCTAssertEqual(state.position(patientID: "patient-b"), second)
        XCTAssertNil(state.position(patientID: "patient-c"))
    }

    func testReadingAnchorKeepsRowDistanceAfterReloadChangesGeometry() {
        let anchor = PatientChartReadingAnchor(id: "patient-summary-scales", windowY: 233)
        for newContentY in [CGFloat(933), 1133, 733] {
            for viewportTop in [CGFloat(0), 58, 100] {
                let currentOffset: CGFloat = 600
                let visibleY = viewportTop + newContentY - currentOffset
                let offset = anchor.restoredOffset(currentOffset: currentOffset, currentWindowY: visibleY)
                XCTAssertEqual(viewportTop + newContentY - offset, 233, accuracy: 0.01)
            }
        }
    }

    func testDisclosureExpansionSurvivesReturnAndIsScopedToPatient() {
        var state = PatientChartReturnState()
        for disclosure in PatientChartDisclosure.allCases {
            XCTAssertFalse(state.isExpanded(disclosure, patientID: "patient-a"))
            state.setExpanded(true, disclosure: disclosure, patientID: "patient-a")
            state.leave(patientID: "patient-a", category: .scales, anchor: PatientChartReadingAnchor(id: "patient-summary-scales", windowY: 200))
            _ = state.returnToChart(patientID: "patient-a")
            XCTAssertTrue(state.isExpanded(disclosure, patientID: "patient-a"))
            XCTAssertFalse(state.isExpanded(disclosure, patientID: "patient-b"))
            state.setExpanded(false, disclosure: disclosure, patientID: "patient-a")
            XCTAssertFalse(state.isExpanded(disclosure, patientID: "patient-a"))
        }
    }

    func testSummaryReturnFocusIsScopedToPatientAndConsumedOnce() {
        var state = PatientChartReturnState()
        state.leave(patientID: "patient-a", category: .scales, anchor: PatientChartReadingAnchor(id: "patient-summary-scales", windowY: 200))
        state.leave(patientID: "patient-b", category: .measures, anchor: PatientChartReadingAnchor(id: "patient-summary-measures", windowY: 100))
        XCTAssertNil(state.returnToChart(patientID: "patient-c"))
        XCTAssertEqual(state.returnToChart(patientID: "patient-a"),
                       PatientChartSummaryReturn(patientID: "patient-a", category: .scales))
        XCTAssertNil(state.returnToChart(patientID: "patient-a"))
        XCTAssertEqual(state.returnToChart(patientID: "patient-b")?.category, .measures)
    }

    func testSummaryReturnConsumesItsReadingAnchor() {
        var state = PatientChartReturnState()
        state.leave(patientID: "patient-a", category: .scales, anchor: PatientChartReadingAnchor(id: "patient-summary-scales", windowY: 200))
        XCTAssertNotNil(state.position(patientID: "patient-a"))
        XCTAssertNotNil(state.returnToChart(patientID: "patient-a"))
        XCTAssertNil(state.position(patientID: "patient-a"))
        XCTAssertNil(state.returnToChart(patientID: "patient-a"))
    }

    func testDiscardedReturnKeepsPatientDisclosuresWithinSession() {
        var state = PatientChartReturnState()
        state.setExpanded(true, disclosure: .aiTools, patientID: "patient-a")
        state.leave(patientID: "patient-a", category: .scales,
                    anchor: PatientChartReadingAnchor(id: "patient-summary-scales", windowY: 200))
        state.discardReturns()
        XCTAssertNil(state.position(patientID: "patient-a"))
        XCTAssertNil(state.returnToChart(patientID: "patient-a"))
        XCTAssertTrue(state.isExpanded(.aiTools, patientID: "patient-a"))
        XCTAssertFalse(state.isExpanded(.aiTools, patientID: "patient-b"))
    }

    @MainActor func testSessionClosureDiscardsReturnSynchronously() throws {
        let h = try LockReadHarness(test: self)
        var state = PatientChartReturnState()
        state.leave(patientID: "patient-a", category: .scales,
                    anchor: PatientChartReadingAnchor(id: "patient-summary-scales", windowY: 200))
        state.setExpanded(true, disclosure: .aiTools, patientID: "patient-a")
        let observation = h.model.clinicalSessionInvalidationEvents.sink { _ in state.discardReturns(endingSession: true) }
        h.model.cancelMobileVisitAuthentication()
        XCTAssertNil(state.position(patientID: "patient-a"))
        XCTAssertNil(state.returnToChart(patientID: "patient-a"))
        XCTAssertFalse(state.isExpanded(.aiTools, patientID: "patient-a"))
        withExtendedLifetime(observation) {}
    }

    @MainActor func testSessionLockDiscardsReturnBeforeRemoteLogoutResponds() async throws {
        let h = try LockReadHarness(test: self)
        var state = PatientChartReturnState()
        state.leave(patientID: "patient-a", category: .scales,
                    anchor: PatientChartReadingAnchor(id: "patient-summary-scales", windowY: 200))
        let observation = h.model.clinicalSessionInvalidationEvents.sink { _ in state.discardReturns(endingSession: true) }
        let started = h.transport.hold(LockReadFixture.logout)
        let locking = Task { await h.model.lockSessionNow() }
        await fulfillment(of: [started], timeout: 5)
        XCTAssertNil(state.position(patientID: "patient-a"))
        XCTAssertNil(state.returnToChart(patientID: "patient-a"))
        try h.transport.release(LockReadFixture.logout, status: 204)
        await locking.value
        withExtendedLifetime(observation) {}
    }

    func testChartSummaryContainsEachExternalCategoryOnce() {
        let categories = PatientChartSummaryCategory.allCases
        XCTAssertEqual(categories.map(\.title), ["Terapie attive", "Parametri", "Diario", "Scale"])
        XCTAssertEqual(Set(categories.map(\.id)).count, 4)
        XCTAssertFalse(categories.contains { $0.destination == .overview })
    }

    func testChartSummaryRoutesToExistingPatientSections() {
        XCTAssertEqual(PatientChartSummaryCategory.allCases.map(\.destination),
                       [.therapies, .clinical, .diary, .scales])
    }

    func testChartSummaryAccessibleNamesPreserveCountBounds() {
        XCTAssertEqual(PatientChartSummaryCategory.therapies.accessibilityLabel(count: .exact(1)), "Apri Terapie attive, 1")
        XCTAssertEqual(PatientChartSummaryCategory.measures.accessibilityLabel(count: .init(count: 200, atCap: true)), "Apri Parametri, 200+")
        XCTAssertEqual(PatientChartSummaryCategory.scales.accessibilityLabel(count: .exact(0)), "Apri Scale, 0")
    }

    func testRelativeDatesUseGregorianCalendar() throws {
        let date = try XCTUnwrap(HomeBaseDateCoding.parseISO8601("2025-10-29T12:00:00Z"))
        let now = try XCTUnwrap(HomeBaseDateCoding.parseISO8601("2026-10-29T12:00:00Z"))
        for identifier in [Calendar.Identifier.gregorian, .buddhist, .japanese, .islamic] {
            let formatter = ClinicalDatePresentation.makeRelativeFormatter(calendar: Calendar(identifier: identifier))
            XCTAssertEqual(formatter.calendar.identifier, .gregorian)
            XCTAssertEqual(formatter.localizedString(for: date, relativeTo: now), "1 anno fa")
        }
    }

    func testPatientHeaderMetadataKeepsBirthAgeAndCompactCode() throws {
        let birth = try XCTUnwrap(HomeBaseDateCoding.parseISO8601("1951-07-20T00:00:00Z"))
        let now = try XCTUnwrap(HomeBaseDateCoding.parseISO8601("2026-10-29T12:00:00Z"))
        XCTAssertEqual(PairedPatientsWorkspaceSupport.patientMetadata(birthDate: birth, taxCode: "DEMO00000R0000X", at: now),
                       "75 anni · nascita 20 lug 1951 · CF …R0000X")
        XCTAssertEqual(PairedPatientsWorkspaceSupport.patientMetadata(birthDate: nil, taxCode: ""), "")
    }

    func testHiddenPatientHeaderSurvivesDefaultSiblingPreferences() {
        var hidden = PatientChartHeaderHiddenKey.defaultValue
        PatientChartHeaderHiddenKey.reduce(value: &hidden) { true }
        PatientChartHeaderHiddenKey.reduce(value: &hidden) { false }
        XCTAssertTrue(hidden)
        var visible = PatientChartHeaderHiddenKey.defaultValue
        PatientChartHeaderHiddenKey.reduce(value: &visible) { false }
        XCTAssertFalse(visible)
    }

    func testEntryDateIsItalianRegardlessOfDeviceLanguage() {
        let formatter = PairedPatientsWorkspaceSupport.entryDateFormatter
        XCTAssertEqual(formatter.locale.identifier, "it_IT")
        let copy = formatter.copy() as! DateFormatter
        copy.timeZone = TimeZone(secondsFromGMT: 0)
        let date = Date(timeIntervalSince1970: 1750007160)
        XCTAssertEqual(copy.string(from: date), "15 giu 2025, 17:06")
    }

    func testClinicalFieldProtectionTakesPrecedenceOverValueAndAbsence() {
        XCTAssertEqual(PatientChartFieldValue.make("synthetic protected value", isProtected: true), .protected)
        XCTAssertEqual(PatientChartFieldValue.make(nil, isProtected: true), .protected)
    }

    func testClinicalFieldDistinguishesMissingFromRecordedContent() {
        XCTAssertEqual(PatientChartFieldValue.make(nil), .missing)
        XCTAssertEqual(PatientChartFieldValue.make("  \n"), .missing)
        XCTAssertEqual(PatientChartFieldValue.make("  Via sintetica 1  "), .recorded("Via sintetica 1"))
    }

    func testValidKeyWithInvalidDiagnosisSchemaDoesNotClaimAbsence() throws {
        let key = SymmetricKey(data: Data(repeating: 17, count: 32))
        let raw = #"[{"code":"I10","description":7}]"#
        let encrypted = try XCTUnwrap(CryptoService.encryptField(raw, masterKey: key))
        let resolved = PatientFieldCrypto.resolveStructuredField(encrypted, masterKey: key)
        XCTAssertFalse(resolved.isLocked)
        guard case .plaintext(let opened) = resolved else { return XCTFail("Synthetic field must decrypt") }
        XCTAssertEqual(opened, raw)
        let read = PatientStructuredFields.diagnoses(opened)
        XCTAssertTrue(read.isUnreadable)
        XCTAssertNil(read.count)
        XCTAssertEqual(PatientStructuredFields.unreadableMessage("Diagnosi"), "Diagnosi presenti ma non leggibili su questo dispositivo.")
    }

    func testStructuredFieldsKeepAbsencePresenceAndUnreadableDistinct() {
        XCTAssertEqual(DiagnosesCodec.decodeResult(nil).count, 0)
        XCTAssertEqual(DiagnosesCodec.decodeResult("[]").count, 0)
        XCTAssertEqual(DiagnosesCodec.decodeResult(#"[{"code":"I10","description":"Test"}]"#).count, 1)
        XCTAssertNil(DiagnosesCodec.decodeResult("[{}]").count)
        XCTAssertNil(ExemptionCodesCodec.decodeResult(#"[{"code":7}]"#).count)
        XCTAssertEqual(ExemptionCodesCodec.decodeResult("048,C01").count, 2)
        XCTAssertEqual(ExemptionCodesCodec.decodeResult("[]").count, 0)
        XCTAssertNil(DocumentInsightsCodec.decodeResult(#"[{"id":"doc","fileName":7}]"#).count)
        XCTAssertNil(DocumentInsightsCodec.decodeResult("[{}]").count)
        XCTAssertEqual(DocumentInsightsCodec.decodeResult("[]").count, 0)
        XCTAssertNil(HomeBaseEntryAttachmentReferencesCodec.decodeResult("[7]").count)
        XCTAssertEqual(HomeBaseEntryAttachmentReferencesCodec.decodeResult("[]").count, 0)
        XCTAssertEqual(HomeBaseEntryAttachmentReferencesCodec.decodeResult("[\"synthetic-id\"]").count, 1)
    }

    func testBirthDateSurfacesStayOnCivilDayInLosAngeles() throws {
        let previous = NSTimeZone.default
        let previousDayZone = ClinicalDatePresentation.day.timeZone
        NSTimeZone.default = try XCTUnwrap(TimeZone(identifier: "America/Los_Angeles"))
        ClinicalDatePresentation.day.timeZone = NSTimeZone.default
        defer { NSTimeZone.default = previous; ClinicalDatePresentation.day.timeZone = previousDayZone }
        let birth = try XCTUnwrap(HomeBaseDateCoding.parseISO8601("1980-01-01T00:00:00.000Z"))
        XCTAssertEqual(ClinicalDatePresentation.birthDate.string(from: birth), "1 gen 1980", "Scheda and cached profile")
        XCTAssertEqual(PairedPatientsWorkspaceSupport.birthDateFormatter.string(from: birth), "1 gen 1980", "wide and compact headers")
        XCTAssertEqual(PairedPatientsWorkspaceSupport.birthYearText(from: birth), "1980")
    }

    #if os(macOS)
    func testMacTimestampUsesItalianNamedMonthAndFullYear() {
        let formatter = ClinicalDatePresentation.timestamp.copy() as! DateFormatter
        formatter.timeZone = TimeZone(secondsFromGMT: 0)
        XCTAssertEqual(formatter.string(from: Date(timeIntervalSince1970: 1750007160)), "15 giu 2025, 17:06")
    }
    #endif

    func testPatientAgeUsesCivilDaysForTheAstraCaseAcrossTimeZones() throws {
        let birth = try XCTUnwrap(HomeBaseDateCoding.parseISO8601("1986-10-28T20:00:00Z"))
        let now = try XCTUnwrap(HomeBaseDateCoding.parseISO8601("2026-10-28T19:00:00Z"))
        for zone in ["Europe/Rome", "America/Los_Angeles", "Pacific/Kiritimati"] {
            var calendar = Calendar(identifier: .gregorian)
            calendar.timeZone = try XCTUnwrap(TimeZone(identifier: zone))
            XCTAssertEqual(PairedPatientsWorkspaceSupport.age(from: birth, at: now, calendar: calendar), 40, zone)
        }
    }

    func testAgeIsNilWhenBirthDateAbsent() {
        XCTAssertNil(PairedPatientsWorkspaceView.age(from: nil))
    }

    func testPatientAgeRemainsVisibleWithNonGregorianDeviceCalendars() throws {
        let birth = try XCTUnwrap(HomeBaseDateCoding.parseISO8601("1986-10-28T20:00:00Z"))
        let now = try XCTUnwrap(HomeBaseDateCoding.parseISO8601("2026-10-28T19:00:00Z"))
        for identifier in [Calendar.Identifier.buddhist, .japanese, .islamic] {
            for zone in ["Europe/Rome", "America/Los_Angeles", "Pacific/Kiritimati"] {
                var preferred = Calendar(identifier: identifier)
                preferred.timeZone = try XCTUnwrap(TimeZone(identifier: zone))
                XCTAssertEqual(PairedPatientsWorkspaceSupport.age(from: birth, at: now, calendar: preferred), 40,
                    "Lista e testata: \(identifier), \(zone)")
                XCTAssertEqual(PairedPatientsWorkspaceSupport.birthYearText(from: birth), "1986")
            }
        }
    }

    func testAgeFromBirthDateFortyYearsAgo() {
        let birth = HomeBaseDateCoding.parseISO8601("1986-10-28T20:00:00Z")
        let now = HomeBaseDateCoding.parseISO8601("2026-10-28T19:00:00Z")!
        XCTAssertEqual(PairedPatientsWorkspaceSupport.age(from: birth, at: now), 40)
    }

    func testAgeFromBirthDateToday() {
        let now = HomeBaseDateCoding.parseISO8601("2026-10-28T19:00:00Z")!
        let today = Calendar(identifier: .gregorian).dateComponents([.year, .month, .day], from: now)
        var birthCalendar = Calendar(identifier: .gregorian)
        birthCalendar.timeZone = TimeZone(secondsFromGMT: 0)!
        let birth = birthCalendar.date(from: DateComponents(year: today.year, month: today.month, day: today.day, hour: 20))
        XCTAssertEqual(PairedPatientsWorkspaceSupport.age(from: birth, at: now), 0)
    }

    func testAgeIsNilForFutureBirthDate() {
        let future = Calendar.current.date(byAdding: .year, value: 3, to: Date())
        XCTAssertNil(PairedPatientsWorkspaceView.age(from: future))
    }

    func testAgeIsNilForImplausiblyOldBirthDate() {
        let ancient = Calendar.current.date(byAdding: .year, value: -200, to: Date())
        XCTAssertNil(PairedPatientsWorkspaceView.age(from: ancient))
    }

    /* @Codex */
    func testCompactTaxCodeKeepsOnlyLastSixCharacters() {
        XCTAssertEqual(PairedPatientsWorkspaceSupport.compactTaxCode(demoIdentifier(1)), "…" + String(demoIdentifier(1).suffix(6)))
    }

    /* @Codex */
    func testIdentifierCarriesItsName() {
        XCTAssertEqual(PairedPatientsWorkspaceSupport.labeledCompactTaxCode(demoIdentifier(1)), "CF …1X251C")
        XCTAssertEqual(PairedPatientsWorkspaceSupport.labeledCompactTaxCode(demoIdentifier(169)), "STP …000169")
        XCTAssertEqual(PairedPatientsWorkspaceSupport.labeledCompactTaxCode(demoIdentifier(170).lowercased()), "ENI …000170")
        XCTAssertEqual(PairedPatientsWorkspaceSupport.labeledCompactTaxCode("  "), "")
        XCTAssertEqual(PairedPatientsWorkspaceSupport.identifierLabel(demoIdentifier(34)), "CF")
        XCTAssertEqual(PairedPatientsWorkspaceSupport.identifierLabel(demoIdentifier(37)), "CF")
    }

    /// The declared type wins over the prefix (ADR 0179): a passport number that
    /// happens to look like an STP code is still a document, and a patient with
    /// no identifier shows none instead of an empty "CF".
    func testDeclaredIdentifierTypeWinsOverPrefix() {
        XCTAssertEqual(PairedPatientsWorkspaceSupport.labeledCompactTaxCode(demoIdentifier(169), type: "passport"), "Documento …000169")
        XCTAssertEqual(PairedPatientsWorkspaceSupport.labeledCompactTaxCode("AB1234567", type: "other"), "Identificativo …234567")
        XCTAssertEqual(PairedPatientsWorkspaceSupport.labeledCompactTaxCode(demoIdentifier(169), type: "stp"), "STP …000169")
        XCTAssertEqual(PairedPatientsWorkspaceSupport.labeledCompactTaxCode("", type: "none"), "")
        XCTAssertEqual(PairedPatientsWorkspaceSupport.identifierTitle(demoIdentifier(1)), "Codice fiscale")
        XCTAssertEqual(PairedPatientsWorkspaceSupport.identifierTitle(demoIdentifier(170), type: "eni"), "Codice ENI")
        XCTAssertEqual(PairedPatientsWorkspaceSupport.identifierTitle("X", type: "passport"), "Documento")
    }

    /// An estimated birth year is shown as an estimate, never as an exact age
    /// or as "no data".
    func testEstimatedBirthYearIsShownAsEstimate() throws {
        let now = try XCTUnwrap(Calendar(identifier: .gregorian).date(from: DateComponents(year: 2026, month: 11, day: 5)))
        XCTAssertEqual(PairedPatientsWorkspaceSupport.ageText(birthDate: nil, precision: "estimated", birthYear: 1982, at: now), "circa 44 anni")
        XCTAssertEqual(PairedPatientsWorkspaceSupport.birthText(birthDate: nil, precision: "estimated", birthYear: 1982), "anno stimato 1982")
        XCTAssertNil(PairedPatientsWorkspaceSupport.ageText(birthDate: nil, precision: "unknown", birthYear: nil, at: now))
        XCTAssertEqual(
            PairedPatientsWorkspaceSupport.patientMetadata(birthDate: nil, taxCode: "", identifierType: "none",
                                                           birthDatePrecision: "estimated", birthYear: 1982, at: now),
            "circa 44 anni · nascita anno stimato 1982")
    }

    /// The identity rows of the chart name the identifier truthfully: the
    /// on-screen check found "Codice fiscale DOC_TEST_2" for a passport.
    func testIdentityRowsNameTheIdentifierAndTheEstimatedYear() {
        typealias Row = PairedPatientsWorkspaceSupport.IdentityRow
        XCTAssertEqual(
            PairedPatientsWorkspaceSupport.identityRows(taxCode: "DOC_TEST_2", identifierType: "passport", birthDate: nil,
                                                        birthDatePrecision: "estimated", birthYear: 1968),
            [Row(label: "Documento", value: "DOC_TEST_2", isCode: true),
             Row(label: "Anno di nascita stimato", value: "1968", isCode: false)])
        XCTAssertEqual(
            PairedPatientsWorkspaceSupport.identityRows(taxCode: "", identifierType: "none", birthDate: nil,
                                                        birthDatePrecision: "unknown", birthYear: nil),
            [Row(label: "Identificativo", value: "Non ancora disponibile", isCode: false)])
        XCTAssertEqual(
            PairedPatientsWorkspaceSupport.identityRows(taxCode: demoIdentifier(91), identifierType: nil, birthDate: nil,
                                                        birthDatePrecision: nil, birthYear: nil),
            [Row(label: "Codice fiscale", value: demoIdentifier(91), isCode: true)])
    }

    func testCompactTaxCodeDoesNotExpandShortValues() {
        XCTAssertEqual(PairedPatientsWorkspaceSupport.compactTaxCode("ABC123"), "ABC123")
    }

    /* @Codex */
    func testBirthYearTextIsVerbatimWithoutGroupingSeparator() {
        var components = DateComponents()
        components.calendar = Calendar(identifier: .gregorian)
        components.timeZone = TimeZone(secondsFromGMT: 0)
        components.year = 1980
        components.month = 1
        components.day = 1

        let birthDate = try! XCTUnwrap(components.date)
        let birthYear = PairedPatientsWorkspaceSupport.birthYearText(from: birthDate)

        XCTAssertEqual(birthYear, "1980")
        XCTAssertNotEqual(birthYear, "1.980")
    }

    // G3 (observations sparkline): only scalar numeric values feed the chart.
    func testParseObservationValueAcceptsNumbersAndComma() {
        XCTAssertEqual(PairedPatientsWorkspaceView.parseObservationValue("120"), 120)
        XCTAssertEqual(PairedPatientsWorkspaceView.parseObservationValue(" 98.6 "), 98.6)
        XCTAssertEqual(PairedPatientsWorkspaceView.parseObservationValue("36,5"), 36.5)
    }

    func testParseObservationValueRejectsNonScalar() {
        XCTAssertNil(PairedPatientsWorkspaceView.parseObservationValue("120/80"))
        XCTAssertNil(PairedPatientsWorkspaceView.parseObservationValue("positivo"))
        XCTAssertNil(PairedPatientsWorkspaceView.parseObservationValue(""))
    }
}
