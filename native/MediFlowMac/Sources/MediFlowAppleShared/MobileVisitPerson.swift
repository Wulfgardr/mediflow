import Foundation
import MediFlowCore

struct MobileVisitPerson: Codable, Equatable, Sendable {
    enum Contact: String, Codable, Sendable { case address, phone, caregiver }

    var birthDate: Date? = nil
    var birthDatePrecision: String? = nil
    var birthYear: Int? = nil
    var address: String? = nil
    var phone: String? = nil
    var caregiver: String? = nil
    var unreadable: [Contact]? = nil

    var identity: Self { .init(birthDate: birthDate, birthDatePrecision: birthDatePrecision, birthYear: birthYear) }

    func ageText(at now: Date) -> String? {
        PairedPatientsWorkspaceSupport.ageText(birthDate: birthDate, precision: birthDatePrecision, birthYear: birthYear, at: now)
    }

    var birthText: String? {
        if birthDatePrecision != "estimated", let birthDate {
            return ClinicalDatePresentation.recordBirthDate.string(from: birthDate)
        }
        return PairedPatientsWorkspaceSupport.birthText(birthDate: birthDate, precision: birthDatePrecision, birthYear: birthYear)
    }

    func isUnreadable(_ contact: Contact) -> Bool { unreadable?.contains(contact) == true }

    var directions: URL? {
        guard let address = address?.trimmedOrNil,
              let destination = address.addingPercentEncoding(withAllowedCharacters: .alphanumerics) else { return nil }
        return URL(string: "https://maps.apple.com/?daddr=\(destination)")
    }

    var phoneNumbers: [MobileVisitPhoneNumber] { MobileVisitPhoneNumber.read(in: phone) }
    var caregiverNumbers: [MobileVisitPhoneNumber] { MobileVisitPhoneNumber.read(in: caregiver) }
    var canCall: Bool { !phoneNumbers.isEmpty || !caregiverNumbers.isEmpty }
}

extension HomeBasePatientSummary {
    var identityLine: String { identityLine(at: Date()) }

    func identityLine(at now: Date) -> String {
        ["\(lastName) \(firstName)", PairedPatientsWorkspaceSupport.ageText(birthDate: birthDate, precision: birthDatePrecision, birthYear: birthYear, at: now)]
            .compactMap { $0 }.joined(separator: ", ")
    }

    var birthLine: String? {
        PairedPatientsWorkspaceSupport.birthText(birthDate: birthDate, precision: birthDatePrecision, birthYear: birthYear)
    }
}

struct MobileVisitPhoneNumber: Hashable, Sendable {
    let written: String
    let url: URL

    static func read(in text: String?) -> [Self] {
        guard let text else { return [] }
        let allowed = CharacterSet(charactersIn: "+0123456789 .()/-")
        var seen: Set<URL> = []
        return text.components(separatedBy: allowed.inverted)
            .flatMap { $0.components(separatedBy: " - ") }
            .flatMap(slashSeparated)
            .compactMap(number)
            .filter { seen.insert($0.url).inserted }
    }

    private static func slashSeparated(_ run: String) -> [String] {
        let parts = run.components(separatedBy: "/")
        guard let first = parts.first, digits(first).count < 6 else { return parts }
        return [run]
    }

    private static func digits(_ text: String) -> String { text.filter { ("0"..."9").contains($0) } }

    private static func number(_ text: String) -> Self? {
        let written = text.trimmingCharacters(in: CharacterSet(charactersIn: " .()-/"))
        let digits = digits(written)
        let prefix = written.hasPrefix("+") ? "+" : ""
        guard (6...13).contains(digits.count), !prefix.isEmpty || "038".contains(digits.prefix(1)),
              let url = URL(string: "tel:\(prefix)\(digits)") else { return nil }
        return .init(written: written, url: url)
    }
}

enum MobileVisitAllergies: Equatable, Sendable {
    struct Item: Equatable, Sendable {
        let substance: String
        let detail: String?
    }

    case list([Item])
    case noneRecorded
    case unknown(String)

    static let noneText = "Nessuna allergia registrata nella scheda"
    static let unreadableText = "Allergie presenti ma non leggibili"
    static let notReceivedText = "Allergie non ricevute dal Mac"
    static let missingText = "Questa copia non include le allergie."
    static let expiredText = "Allergie da rileggere: la copia è scaduta."

    init(_ section: MobileVisitSection?) {
        let text = section?.rows.first?.text.trimmedOrNil
        switch text {
        case nil: self = .unknown(Self.missingText)
        case Self.noneText: self = .noneRecorded
        case Self.unreadableText, Self.notReceivedText: self = .unknown(text ?? Self.missingText)
        case let text?:
            self = .list(text.split(separator: "\n").map { line in
                let parts = line.components(separatedBy: " · ")
                return Item(substance: parts[0], detail: parts.dropFirst().joined(separator: ", ").trimmedOrNil)
            })
        }
    }

    var names: String {
        switch self {
        case .list(let items): return items.map(\.substance).joined(separator: ", ")
        case .noneRecorded: return Self.noneText
        case .unknown(let text): return text
        }
    }

    static func shortText(_ names: [String], isUnavailable: Bool) -> String {
        if isUnavailable { return "Allergie: dato non disponibile" }
        guard let first = names.first else { return "Nessuna allergia registrata" }
        return names.count == 1 ? "Allergia: \(first)" : "\(names.count) allergie: \(names.joined(separator: ", "))"
    }

    var countText: String? {
        guard case .list(let items) = self else { return nil }
        return items.count == 1 ? "1 allergia" : "\(items.count) allergie"
    }

    var spoken: String {
        guard case .list(let items) = self else { return names }
        return "Allergie. " + items.map { [$0.substance, $0.detail].compactMap { $0 }.joined(separator: ", ") }.joined(separator: ". ")
    }
}
