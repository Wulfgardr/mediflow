import Foundation
import MediFlowCore

enum MobileVisitState: Equatable, Sendable {
    case awaitingReceipt
    case registered(Date?)
    case editedAfterRegistration
    case notRegistered
    case expired
    case ready(until: Date)

    func words(at now: Date, calendar: Calendar = .current) -> String {
        switch self {
        case .awaitingReceipt: return MobileVisitNoteStatus.awaitingReceipt.title
        case .editedAfterRegistration: return MobileVisitNoteStatus.editedAfterRegistration.title
        case .notRegistered: return MobileVisitNoteStatus.notRegistered.title
        case .registered(let date):
            let title = MobileVisitNoteStatus.registered.title
            return date.map { "\(title) \(ClinicalDatePresentation.moment($0, now: now, calendar: calendar))" } ?? title
        case .expired: return "Copia scaduta"
        case .ready(let limit):
            let time = ClinicalDatePresentation.time.string(from: limit)
            return calendar.isDate(limit, inSameDayAs: now) ? "Pronta fino alle \(time)" : "Pronta fino alle \(time) di domani"
        }
    }
}

enum MobileVisitCommand: String, CaseIterable, Sendable {
    case write, edit, reopen, confirmDate, review, signInToVerify, verify, retry, prepareAgain

    var title: String {
        switch self {
        case .write: return "Scrivi l’appunto"
        case .edit, .reopen: return "Correggi l’appunto"
        case .confirmDate: return "Conferma la data"
        case .review: return "Rivedi e registra"
        case .signInToVerify: return "Accedi e verifica l’esito"
        case .verify: return "Verifica l’esito dell’invio"
        case .retry: return "Registra di nuovo"
        case .prepareAgain: return "Prepara di nuovo"
        }
    }

    var opensWriting: Bool { self == .write || self == .edit || self == .reopen }
}

extension MobileVisitRetainedNote {
    var state: MobileVisitState {
        switch status {
        case .awaitingReceipt: return .awaitingReceipt
        case .registered: return .registered(registrations.last { $0.phase == .registered }?.confirmedAt)
        case .editedAfterRegistration: return .editedAfterRegistration
        case .notRegistered: return .notRegistered
        case .empty: return dossierExpired ? .expired : .ready(until: expiresAt)
        }
    }

    var needsVisitDate: Bool { !submitted && visitDate == nil && !preview.isEmpty }

    func identity(at now: Date) -> String {
        [label, person?.ageText(at: now)].compactMap { $0 }.joined(separator: ", ")
    }

    func isHomonym(of other: Self) -> Bool {
        context.patientID != other.context.patientID
            && label.compare(other.label, options: [.caseInsensitive, .diacriticInsensitive]) == .orderedSame
    }

    func decisionLines(among others: [Self], at now: Date) -> [String] {
        let birth = others.contains(where: isHomonym) ? person?.birthText.map { "Nascita \($0)" } : nil
        return [identity(at: now), birth, dateLine].compactMap { $0 }
    }

    func commands(online: Bool, canRetry: Bool) -> [MobileVisitCommand] {
        if status == .awaitingReceipt {
            let verification: MobileVisitCommand = canRetry ? .retry : online ? .verify : .signInToVerify
            return legacySubmission ? [verification] : [verification, .reopen]
        }
        if legacySubmission { return [] }
        if needsVisitDate { return [.confirmDate] }
        switch status {
        case .registered: return [.reopen]
        case .empty: return online && dossierExpired ? [.write, .prepareAgain] : [.write]
        default: return online ? [.review, .edit] : [.edit, .review]
        }
    }

    func belongs(to now: Date, calendar: Calendar = .current) -> Bool {
        guard status == .empty else {
            return calendar.isDate(visitDate ?? updatedAt, inSameDayAs: now) || calendar.isDate(updatedAt, inSameDayAs: now)
        }
        return expiresAt > calendar.startOfDay(for: now) && acquiredAt <= now
    }
}

struct TodayVisits: Equatable {
    let done: [MobileVisitRetainedNote]
    let next: MobileVisitRetainedNote?
    let following: [MobileVisitRetainedNote]
    let earlier: [MobileVisitRetainedNote]
    private let waiting: [MobileVisitNoteStatus]

    init(_ visits: [MobileVisitRetainedNote], now: Date, calendar: Calendar = .current) {
        let today = visits.filter { $0.belongs(to: now, calendar: calendar) }
        let waiting = today.filter { $0.status == .empty }.sorted {
            $0.dossierExpired == $1.dossierExpired ? $0.acquiredAt < $1.acquiredAt : $1.dossierExpired
        }
        done = today.filter { $0.status != .empty }.sorted { ($0.visitDate ?? $0.updatedAt) < ($1.visitDate ?? $1.updatedAt) }
        next = waiting.first
        following = Array(waiting.dropFirst())
        earlier = visits.filter { !$0.belongs(to: now, calendar: calendar) }
            .sorted { ($0.visitDate ?? $0.updatedAt) > ($1.visitDate ?? $1.updatedAt) }
        self.waiting = visits.map(\.status).filter(\.needsDecision)
    }

    var isEmpty: Bool { done.isEmpty && next == nil }
    var needsDecision: Bool { !waiting.isEmpty }

    var summary: String {
        let left = following.count + (next == nil ? 0 : 1)
        return [done.isEmpty ? nil : doneText, left == 0 ? nil : "\(left) da fare"]
            .compactMap { $0 }.joined(separator: ", ")
    }

    var doneText: String { done.count == 1 ? "1 fatta" : "\(done.count) fatte" }

    var opening: String { done.isEmpty ? "Si comincia da" : "Adesso" }

    var closing: String {
        let uncertain = waiting.count { $0 == .awaitingReceipt }
        let unregistered = waiting.count - uncertain
        let left = [
            unregistered == 0 ? nil : unregistered == 1 ? "1 appunto da registrare" : "\(unregistered) appunti da registrare",
            uncertain == 0 ? nil : uncertain == 1 ? "1 invio da verificare" : "\(uncertain) invii da verificare",
        ].compactMap { $0 }
        guard !left.isEmpty else { return "Giro finito.\nTutto registrato." }
        return "Giro finito.\n\(waiting.count == 1 ? "Resta" : "Restano") \(left.joined(separator: " e "))."
    }

    func homonym(of visit: MobileVisitRetainedNote) -> MobileVisitRetainedNote? {
        (done + [next].compactMap { $0 } + following).first(where: visit.isHomonym)
    }

    func homonymWarning(for visit: MobileVisitRetainedNote, at now: Date) -> String? {
        guard let other = homonym(of: visit) else { return nil }
        let age = other.person?.ageText(at: now)
        let detail = age == visit.person?.ageText(at: now) ? other.person?.birthText.map { "nascita \($0)" } : age
        return "Oggi anche \([other.label, detail].compactMap { $0 }.joined(separator: ", "))"
    }
}
