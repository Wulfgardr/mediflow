import XCTest
@testable import MediFlowCore

final class AgendaPresentationTests: XCTestCase {
    private var calendar: Calendar {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "Europe/Rome")!
        return calendar
    }

    private func date(_ year: Int, _ month: Int, _ day: Int, _ hour: Int = 0, _ minute: Int = 0) -> Date {
        calendar.date(from: DateComponents(year: year, month: month, day: day, hour: hour, minute: minute))!
    }

    private func checkup(_ id: String, _ date: Date, status: String? = "pending") -> AgendaCheckup {
        AgendaCheckup(id: id, patientId: "p-\(id)", date: date, status: status)
    }

    func testClassifyCheckupPillGivesStatusPrecedence() {
        let now = date(2026, 7, 9, 12)
        XCTAssertEqual(AgendaPresentation.classifyCheckupPill(date: date(2026, 7, 8), status: "completed", now: now, calendar: calendar), AgendaPillPresentation(pill: .green, label: "Completato"))
        XCTAssertEqual(AgendaPresentation.classifyCheckupPill(date: date(2026, 7, 10), status: "cancelled", now: now, calendar: calendar), AgendaPillPresentation(pill: .muted, label: "Annullato"))
    }

    func testClassifyCheckupPillTreatsEarlierTodayAsToday() {
        let now = date(2026, 7, 9, 12)
        XCTAssertEqual(AgendaPresentation.classifyCheckupPill(date: date(2026, 7, 8, 23, 59), status: "pending", now: now, calendar: calendar).pill, .coral)
        XCTAssertEqual(AgendaPresentation.classifyCheckupPill(date: date(2026, 7, 9, 8), status: "pending", now: now, calendar: calendar).pill, .yellow)
        XCTAssertEqual(AgendaPresentation.classifyCheckupPill(date: date(2026, 7, 10), status: nil, now: now, calendar: calendar).pill, .blue)
    }

    func testCountTodayCheckupsIncludesMidnightAndExcludesInactiveStatuses() {
        let now = date(2026, 7, 9, 12)
        let checkups = [
            checkup("midnight", date(2026, 7, 9)),
            checkup("later", date(2026, 7, 9, 23, 59)),
            checkup("completed", date(2026, 7, 9, 10), status: "completed"),
            checkup("cancelled", date(2026, 7, 9, 10), status: "cancelled"),
            checkup("tomorrow", date(2026, 7, 10))
        ]
        XCTAssertEqual(AgendaPresentation.countTodayCheckups(checkups, now: now, calendar: calendar), 2)
    }

    func testCountPlannedCheckupsUsesStartOfLocalDay() {
        let now = date(2026, 7, 9, 12)
        let checkups = [
            checkup("before", date(2026, 7, 8, 23, 59)),
            checkup("midnight", date(2026, 7, 9)),
            checkup("future", date(2026, 7, 10)),
            checkup("done", date(2026, 7, 10), status: "completed")
        ]
        XCTAssertEqual(AgendaPresentation.countPlannedCheckups(checkups, now: now, calendar: calendar), 2)
    }

    func testAgendaCandidatesFilterSortStablyAndLimitToSix() {
        let now = date(2026, 7, 9, 12)
        let checkups = [
            checkup("old", date(2026, 7, 8, 23, 59)),
            checkup("equal-first", date(2026, 7, 9)),
            checkup("cancelled", date(2026, 7, 9), status: "cancelled"),
            checkup("equal-second", date(2026, 7, 9)),
            checkup("three", date(2026, 7, 9, 1)),
            checkup("four", date(2026, 7, 9, 2)),
            checkup("five", date(2026, 7, 9, 3)),
            checkup("six", date(2026, 7, 9, 4)),
            checkup("seven", date(2026, 7, 9, 5))
        ]
        XCTAssertEqual(AgendaPresentation.agendaCandidates(from: checkups, now: now, calendar: calendar).map(\.id), ["equal-first", "equal-second", "three", "four", "five", "six"])
    }

    func testOverdueCheckupsEnterTheAgendaOnlyWhenAsked() {
        let now = date(2026, 7, 9, 12)
        let checkups = [checkup("late", date(2026, 7, 5)), checkup("closed", date(2026, 7, 4), status: "completed")]
            + (0..<7).map { checkup("next-\($0)", date(2026, 7, 9 + $0)) }
        XCTAssertFalse(AgendaPresentation.agendaCandidates(from: checkups, now: now, calendar: calendar).contains { $0.id == "late" })
        let all = AgendaPresentation.agendaCandidates(from: checkups, now: now, includingOverdue: true, limit: .max, calendar: calendar)
        XCTAssertEqual(all.map(\.id), ["late"] + (0..<7).map { "next-\($0)" })
    }

    func testOverdueWordsCountCalendarDays() {
        let now = date(2026, 7, 9, 0, 5)
        XCTAssertNil(AgendaPresentation.overdueText(date(2026, 7, 9), now: now, calendar: calendar))
        XCTAssertNil(AgendaPresentation.overdueText(date(2026, 7, 10), now: now, calendar: calendar))
        XCTAssertEqual(AgendaPresentation.overdueText(date(2026, 7, 8, 23, 59), now: now, calendar: calendar), "in ritardo di un giorno")
        XCTAssertEqual(AgendaPresentation.overdueText(date(2026, 7, 5), now: now, calendar: calendar), "in ritardo di 4 giorni")
    }

    func testShortListKeepsTodayInViewAndCountsWhatItHides() {
        let now = date(2026, 7, 9, 12)
        func list(late: Int, next: Int) -> AgendaShortList {
            AgendaPresentation.shortList((0..<late).map { date(2026, 6, 1 + $0) } + (0..<next).map { date(2026, 7, 9 + $0) }, now: now, calendar: calendar)
        }
        let crowded = list(late: 12, next: 9)
        XCTAssertEqual(crowded, AgendaShortList(shown: 9..<17, hidden: 13, hiddenOverdue: 9))
        XCTAssertEqual(crowded.moreText, "Altri 13 controlli, 9 in ritardo")
        XCTAssertEqual(list(late: 12, next: 1), AgendaShortList(shown: 5..<13, hidden: 5, hiddenOverdue: 5))
        XCTAssertEqual(list(late: 2, next: 7).moreText, "Un altro controllo")
        XCTAssertEqual(list(late: 9, next: 0).moreText, "Un altro controllo, in ritardo")
        XCTAssertEqual(list(late: 0, next: 0), AgendaShortList(shown: 0..<0, hidden: 0, hiddenOverdue: 0))
        XCTAssertNil(list(late: 3, next: 5).moreText)
    }

    func testAgendaGroupCountsDoNotReplaceFullTotals() {
        let now = date(2026, 11, 12, 12)
        let checkups = (0..<8).map { checkup("synthetic-\($0)", date(2026, 11, 12 + $0)) }
        let visible = AgendaPresentation.agendaCandidates(from: checkups, now: now, calendar: calendar)
        let planned = AgendaPresentation.countPlannedCheckups(checkups, now: now, calendar: calendar)
        XCTAssertEqual(visible.count, 6)
        XCTAssertEqual(planned, 8)
        XCTAssertNotEqual(visible.count, planned)
        print("WUL825_AGENDA: gruppi=\(visible.count), pianificate=\(planned)")
    }

}
