import Foundation

/* @Codex */
public enum AgendaPill: String, Equatable, Sendable {
    case coral
    case yellow
    case blue
    case green
    case muted
}

/* @Codex */
public struct AgendaPillPresentation: Equatable, Sendable {
    public let pill: AgendaPill
    public let label: String

    public init(pill: AgendaPill, label: String) {
        self.pill = pill
        self.label = label
    }
}

/* @Codex */
public struct AgendaCheckup: Identifiable, Equatable, Sendable {
    public let id: String
    public let patientId: String
    public let date: Date
    public let status: String?

    public init(id: String, patientId: String, date: Date, status: String?) {
        self.id = id
        self.patientId = patientId
        self.date = date
        self.status = status
    }
}

public struct AgendaShortList: Equatable, Sendable {
    public let shown: Range<Int>
    public let hidden: Int
    public let hiddenOverdue: Int

    public var moreText: String? {
        guard hidden > 0 else { return nil }
        let count = hidden == 1 ? "Un altro controllo" : "Altri \(hidden) controlli"
        guard hiddenOverdue > 0 else { return count }
        return hidden == 1 ? "\(count), in ritardo" : "\(count), \(hiddenOverdue) in ritardo"
    }
}

/* @Codex */
public enum AgendaPresentation {
    public static func classifyCheckupPill(
        date: Date,
        status: String?,
        now: Date,
        calendar: Calendar = .current
    ) -> AgendaPillPresentation {
        switch status ?? "pending" {
        case "completed": return AgendaPillPresentation(pill: .green, label: "Completato")
        case "cancelled": return AgendaPillPresentation(pill: .muted, label: "Annullato")
        default: break
        }

        if date < now && !calendar.isDate(date, inSameDayAs: now) {
            return AgendaPillPresentation(pill: .coral, label: "Scaduto")
        }
        if calendar.isDate(date, inSameDayAs: now) {
            return AgendaPillPresentation(pill: .yellow, label: "Oggi")
        }
        return AgendaPillPresentation(pill: .blue, label: "Pianificato")
    }

    public static func countTodayCheckups(
        _ checkups: [AgendaCheckup],
        now: Date,
        calendar: Calendar = .current
    ) -> Int {
        checkups.count { checkup in
            isActive(checkup) && calendar.isDate(checkup.date, inSameDayAs: now)
        }
    }

    public static func countPlannedCheckups(
        _ checkups: [AgendaCheckup],
        now: Date,
        calendar: Calendar = .current
    ) -> Int {
        let startOfToday = calendar.startOfDay(for: now)
        return checkups.count { isActive($0) && $0.date >= startOfToday }
    }

    public static func agendaCandidates(
        from checkups: [AgendaCheckup],
        now: Date,
        includingOverdue: Bool = false,
        limit: Int = 6,
        calendar: Calendar = .current
    ) -> [AgendaCheckup] {
        let startOfToday = calendar.startOfDay(for: now)
        return checkups.enumerated()
            .filter { isActive($0.element) && (includingOverdue || $0.element.date >= startOfToday) }
            .sorted { left, right in
                left.element.date == right.element.date ? left.offset < right.offset : left.element.date < right.element.date
            }
            .prefix(limit)
            .map(\.element)
    }

    public static func overdueText(_ date: Date, now: Date, calendar: Calendar = .current) -> String? {
        let days = calendar.dateComponents([.day], from: calendar.startOfDay(for: date), to: calendar.startOfDay(for: now)).day ?? 0
        guard days > 0 else { return nil }
        return "in ritardo di \(days == 1 ? "un giorno" : "\(days) giorni")"
    }

    public static func shortList(
        _ dates: [Date],
        now: Date,
        limit: Int = 8,
        overdueShare: Int = 3,
        calendar: Calendar = .current
    ) -> AgendaShortList {
        let overdue = dates.count { $0 < calendar.startOfDay(for: now) }
        let upcoming = dates.count - overdue
        let shownOverdue = min(overdue, max(overdueShare, limit - upcoming))
        let shownUpcoming = min(upcoming, limit - shownOverdue)
        return AgendaShortList(shown: (overdue - shownOverdue)..<(overdue + shownUpcoming),
                               hidden: dates.count - shownOverdue - shownUpcoming, hiddenOverdue: overdue - shownOverdue)
    }

    private static func isActive(_ checkup: AgendaCheckup) -> Bool {
        checkup.status != "cancelled" && checkup.status != "completed"
    }
}
