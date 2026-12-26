import Foundation
import XCTest
@testable import MediFlowAppleShared

final class TodayVisitsTests: XCTestCase {
    private let calendar: Calendar = {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "Europe/Rome")!
        return calendar
    }()

    private func instant(_ hour: Int, _ minute: Int = 0, day: Int = 22) -> Date {
        calendar.date(from: DateComponents(year: 2026, month: 12, day: day, hour: hour, minute: minute))!
    }

    private func visit(_ name: String = "Sintetico Paziente", patient: String? = nil, status: MobileVisitNoteStatus = .empty,
                       acquired: Date? = nil, visited: Date? = nil, updated: Date? = nil, expired: Bool = false,
                       submitted: Bool = false, person: MobileVisitPerson? = nil) -> MobileVisitRetainedNote {
        let acquired = acquired ?? instant(8)
        let context = MobileVisitContext(serverURL: "https://localhost:3443/api/v1", tlsPin: "pin-a", pairedClientID: "device-a",
            pairedTokenDigest: Data(repeating: 1, count: 32), archiveGeneration: "archive-a", operatorID: "operator-a",
            scopeID: "scope-a", patientID: patient ?? UUID().uuidString)
        let receipt = MobileVisitRegistration(entryID: UUID().uuidString, noteRevision: 1, phase: .registered, confirmedAt: visited)
        return MobileVisitRetainedNote(id: UUID(), label: name, preview: status == .empty ? "" : "Appunto", status: status,
            context: context, revision: status == .empty ? 0 : 1, updatedAt: updated ?? visited ?? acquired, visitDate: visited,
            dossierExpired: expired, registrations: status == .registered || submitted ? [receipt] : [], acquiredAt: acquired,
            expiresAt: acquired.addingTimeInterval(86_400), person: person, allergies: .noneRecorded, doubts: [])
    }

    func testEveryStateHasItsOwnWords() {
        let now = instant(12)
        let cases: [(MobileVisitState, String)] = [
            (.awaitingReceipt, "Invio da verificare"), (.registered(instant(9, 41)), "Registrata alle 09:41"),
            (.registered(instant(9, 41, day: 21)), "Registrata il 21 dicembre alle 09:41"), (.registered(nil), "Registrata"),
            (.editedAfterRegistration, "Modificata dopo la registrazione"), (.notRegistered, "Appunto non registrato"),
            (.expired, "Copia scaduta"), (.ready(until: instant(18, 30)), "Pronta fino alle 18:30"),
            (.ready(until: instant(8, 5, day: 23)), "Pronta fino alle 08:05 di domani"),
        ]
        for (state, words) in cases { XCTAssertEqual(state.words(at: now, calendar: calendar), words) }
        XCTAssertEqual(Set(cases.map(\.1)).count, cases.count)
    }

    func testAnExpiredCopyNeverHidesTheStateOfTheNote() {
        XCTAssertEqual(visit(expired: true).state, .expired)
        XCTAssertEqual(visit(status: .notRegistered, visited: instant(9), expired: true).state, .notRegistered)
        XCTAssertEqual(visit(status: .awaitingReceipt, visited: instant(9), expired: true).state, .awaitingReceipt)
        XCTAssertEqual(visit(status: .registered, visited: instant(9), expired: true).state, .registered(instant(9)))
        XCTAssertEqual(visit(status: .editedAfterRegistration, visited: instant(9), expired: true).state, .editedAfterRegistration)
    }

    func testADecisionNamesThePersonAndTellsHomonymsApart() {
        func born(_ year: Int) -> MobileVisitPerson { .init(birthDate: calendar.date(from: DateComponents(year: year, month: 3, day: 14, hour: 12))) }
        let note = visit("Zcase Xdema", status: .notRegistered, visited: instant(9), person: born(1947))
        let homonym = visit("zcase xdema", status: .notRegistered, visited: instant(9), person: born(1947))
        let other = visit("Zsample Xone", status: .notRegistered, visited: instant(10), person: born(1950))
        XCTAssertEqual(note.decisionLines(among: [note, other], at: instant(12)), ["Zcase Xdema, 79 anni", note.dateLine])
        XCTAssertEqual(note.decisionLines(among: [note, homonym, other], at: instant(12)),
                       ["Zcase Xdema, 79 anni", "Nascita 14/03/1947", note.dateLine])
    }

    func testTheChartReminderCountsAllergiesBeforeNamingThem() {
        XCTAssertEqual(MobileVisitAllergies.shortText([], isUnavailable: true), "Allergie: dato non disponibile")
        XCTAssertEqual(MobileVisitAllergies.shortText([], isUnavailable: false), "Nessuna allergia registrata")
        XCTAssertEqual(MobileVisitAllergies.shortText(["Lattice"], isUnavailable: false), "Allergia: Lattice")
        XCTAssertEqual(MobileVisitAllergies.shortText(["Lattice", "Penicillina"], isUnavailable: false), "2 allergie: Lattice, Penicillina")
    }

    func testOneActionAlwaysHasOneName() {
        XCTAssertEqual(MobileVisitCommand.edit.title, MobileVisitCommand.reopen.title)
        XCTAssertEqual(MobileVisitCommand.review.title, "Rivedi e registra")
    }

    func testEachStateOffersOneMainActionThatDoesSomething() {
        let written = visit(status: .notRegistered, visited: instant(9))
        XCTAssertEqual(visit().commands(online: true, canRetry: false), [.write])
        XCTAssertEqual(visit(expired: true).commands(online: false, canRetry: false), [.write])
        XCTAssertEqual(visit(expired: true).commands(online: true, canRetry: false), [.write, .prepareAgain])
        XCTAssertEqual(written.commands(online: true, canRetry: false), [.review, .edit])
        XCTAssertEqual(written.commands(online: false, canRetry: false), [.edit, .review])
        XCTAssertEqual(visit(status: .registered, visited: instant(9)).commands(online: true, canRetry: false), [.reopen])
        let waiting = visit(status: .awaitingReceipt, visited: instant(9))
        XCTAssertEqual(waiting.commands(online: false, canRetry: false), [.signInToVerify, .reopen])
        XCTAssertEqual(waiting.commands(online: true, canRetry: false), [.verify, .reopen])
        XCTAssertEqual(waiting.commands(online: true, canRetry: true), [.retry, .reopen])
        XCTAssertEqual(visit(status: .notRegistered).commands(online: true, canRetry: false), [.confirmDate])
        XCTAssertEqual(visit(status: .registered, submitted: true).commands(online: true, canRetry: false), [])
    }

    func testTheDayPutsTheNextVisitBetweenDoneAndFollowing() {
        let first = visit("Primo", status: .registered, visited: instant(9))
        let second = visit("Secondo", status: .notRegistered, visited: instant(10))
        let next = visit("Terzo", acquired: instant(7))
        let last = visit("Quarto", acquired: instant(7, 30))
        let expired = visit("Quinto", acquired: instant(11, day: 21), expired: true)
        let day = TodayVisits([last, second, expired, next, first], now: instant(12), calendar: calendar)
        XCTAssertEqual(day.done.map(\.label), ["Primo", "Secondo"])
        XCTAssertEqual(day.next?.label, "Terzo")
        XCTAssertEqual(day.following.map(\.label), ["Quarto", "Quinto"], "Una copia che si apre viene prima di una scaduta")
        XCTAssertEqual(day.summary, "2 fatte, 3 da fare")
        XCTAssertEqual(day.opening, "Adesso")
        XCTAssertEqual(TodayVisits([next], now: instant(8), calendar: calendar).opening, "Si comincia da")
        XCTAssertTrue(day.earlier.isEmpty)
    }

    func testTheDayWithoutVisitsAndTheFinishedDay() {
        let nothing = TodayVisits([], now: instant(12), calendar: calendar)
        XCTAssertTrue(nothing.isEmpty)
        XCTAssertFalse(nothing.needsDecision)
        XCTAssertEqual(nothing.summary, "")

        let registered = visit(status: .registered, visited: instant(9))
        let written = visit(status: .notRegistered, visited: instant(10))
        let edited = visit(status: .editedAfterRegistration, visited: instant(11))
        let sent = visit(status: .awaitingReceipt, visited: instant(11, 30))
        func closing(_ visits: [MobileVisitRetainedNote]) -> String { TodayVisits(visits, now: instant(18), calendar: calendar).closing }
        XCTAssertEqual(closing([registered]), "Giro finito.\nTutto registrato.")
        XCTAssertEqual(closing([registered, written]), "Giro finito.\nResta 1 appunto da registrare.")
        XCTAssertEqual(closing([sent]), "Giro finito.\nResta 1 invio da verificare.")
        XCTAssertEqual(closing([registered, written, edited, sent]), "Giro finito.\nRestano 2 appunti da registrare e 1 invio da verificare.")
    }

    func testMidnightMovesTheDayWithoutLosingWhatIsWaiting() {
        let written = visit("Sera", status: .notRegistered, acquired: instant(18), visited: instant(23, 50))
        let prepared = visit("Preparata", acquired: instant(18))
        let before = TodayVisits([written, prepared], now: instant(23, 59), calendar: calendar)
        XCTAssertEqual(before.done.map(\.label), ["Sera"])
        XCTAssertEqual(before.next?.label, "Preparata")
        let after = TodayVisits([written, prepared], now: instant(0, 1, day: 23), calendar: calendar)
        XCTAssertTrue(after.done.isEmpty)
        XCTAssertEqual(after.earlier.map(\.label), ["Sera"])
        XCTAssertEqual(after.next?.label, "Preparata", "Preparata la sera per il giorno dopo")
        XCTAssertTrue(after.needsDecision)
        let later = TodayVisits([written, prepared], now: instant(9, day: 24), calendar: calendar)
        XCTAssertNil(later.next)
        XCTAssertEqual(later.earlier.count, 2)
        let corrected = visit("Sera", status: .editedAfterRegistration, visited: instant(23, 50), updated: instant(8, day: 23))
        XCTAssertEqual(TodayVisits([corrected], now: instant(9, day: 23), calendar: calendar).done.count, 1)
    }

    func testHomonymsAreToldApartByAgeOrBirthDate() {
        func born(_ year: Int, _ month: Int = 3) -> MobileVisitPerson {
            var utc = Calendar(identifier: .gregorian)
            utc.timeZone = TimeZone(secondsFromGMT: 0)!
            return MobileVisitPerson(birthDate: utc.date(from: DateComponents(year: year, month: month, day: 14)))
        }
        let now = instant(12)
        let older = visit("Zcase Xdema", patient: "a", person: born(1947))
        let younger = visit("zcase xdema", patient: "b", acquired: instant(9), person: born(1962))
        let day = TodayVisits([older, younger], now: now, calendar: calendar)
        XCTAssertEqual(day.homonymWarning(for: older, at: now), "Oggi anche zcase xdema, 64 anni")
        XCTAssertEqual(day.homonymWarning(for: younger, at: now), "Oggi anche Zcase Xdema, 79 anni")
        let twin = visit("Zcase Xdema", patient: "c", acquired: instant(9), person: born(1947, 5))
        XCTAssertEqual(TodayVisits([older, twin], now: now, calendar: calendar).homonymWarning(for: older, at: now),
                       "Oggi anche Zcase Xdema, nascita 14/05/1947")
        let again = visit("Zcase Xdema", patient: "a", status: .registered, visited: instant(9), person: born(1947))
        XCTAssertNil(TodayVisits([older, again], now: now, calendar: calendar).homonymWarning(for: older, at: now),
                     "La stessa persona due volte non è un’omonima")
        XCTAssertNil(TodayVisits([older], now: now, calendar: calendar).homonym(of: older))
    }
}
