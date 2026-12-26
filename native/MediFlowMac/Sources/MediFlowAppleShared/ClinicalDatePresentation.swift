import Foundation

enum ClinicalDatePresentation {
    static let locale = Locale(identifier: "it_IT")

    static func makeFormatter(dateStyle: DateFormatter.Style, timeStyle: DateFormatter.Style = .none) -> DateFormatter {
        let formatter = DateFormatter()
        formatter.locale = locale
        formatter.dateStyle = dateStyle
        formatter.timeStyle = timeStyle
        return formatter
    }

    static let day = makeFormatter(dateStyle: .medium)
    static let numericDay = makeFormatter(dateStyle: .short)
    static let recordDay: DateFormatter = {
        let formatter = makeFormatter(dateStyle: .short)
        formatter.dateFormat = "dd/MM/yyyy"
        return formatter
    }()
    static let recordBirthDate: DateFormatter = {
        let formatter = makeFormatter(dateStyle: .short)
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(secondsFromGMT: 0)!
        formatter.calendar = calendar
        formatter.timeZone = calendar.timeZone
        formatter.dateFormat = "dd/MM/yyyy"
        return formatter
    }()
    static let timestamp: DateFormatter = {
        let formatter = makeFormatter(dateStyle: .medium, timeStyle: .short)
        #if os(macOS)
        formatter.dateFormat = "d MMM yyyy, HH:mm"
        #else
        formatter.dateFormat = "dd MMM yyyy, HH:mm"
        #endif
        return formatter
    }()
    static let time: DateFormatter = {
        let formatter = makeFormatter(dateStyle: .none, timeStyle: .short)
        formatter.dateFormat = "HH:mm"
        return formatter
    }()
    static let dayAndMonth: DateFormatter = {
        let formatter = makeFormatter(dateStyle: .medium)
        formatter.dateFormat = "d MMMM"
        return formatter
    }()
    static let shortDayAndMonth: DateFormatter = {
        let formatter = makeFormatter(dateStyle: .medium)
        formatter.dateFormat = "d MMM"
        return formatter
    }()
    static func moment(_ date: Date, now: Date, calendar: Calendar = .current) -> String {
        let hour = "alle \(time.string(from: date))"
        return calendar.isDate(date, inSameDayAs: now) ? hour : "il \(dayAndMonth.string(from: date)) \(hour)"
    }
    static let birthDate: DateFormatter = {
        let formatter = makeFormatter(dateStyle: .medium)
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(secondsFromGMT: 0)!
        formatter.calendar = calendar
        formatter.timeZone = calendar.timeZone
        return formatter
    }()
    static let fileDay: DateFormatter = {
        let formatter = makeFormatter(dateStyle: .short)
        formatter.calendar = Calendar(identifier: .gregorian)
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.dateFormat = "yyyy-MM-dd"
        return formatter
    }()
    static func makeRelativeFormatter(calendar: Calendar = .current) -> RelativeDateTimeFormatter {
        let formatter = RelativeDateTimeFormatter()
        formatter.locale = locale
        formatter.unitsStyle = .short
        var gregorian = Calendar(identifier: .gregorian)
        gregorian.timeZone = calendar.timeZone
        formatter.calendar = gregorian
        return formatter
    }
    static let relative = makeRelativeFormatter()
}
