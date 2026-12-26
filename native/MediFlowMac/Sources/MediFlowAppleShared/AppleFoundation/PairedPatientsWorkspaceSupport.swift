import SwiftUI

enum PairedPatientsWorkspaceSupport {
    static func diaryRegistration(recordedBy: String?, createdAt: Date?, timeZone: TimeZone = .current) -> String {
        var text = "Registrata"
        if let author = cleanedPatientWorkspaceValue(recordedBy),
           !PatientFieldCrypto.isLocked(author, masterKey: nil) {
            text += " da \(author)"
        }
        if let createdAt {
            let formatter = DateFormatter()
            formatter.locale = Locale(identifier: "it_IT")
            formatter.timeZone = timeZone
            formatter.dateFormat = "dd MMMM yyyy 'alle' HH:mm"
            text += " il \(formatter.string(from: createdAt))"
        }
        return text
    }

    static let clinicalPreviewCap = HomeBaseClinicalListLimit.boundaryMaximum

    #if os(iOS)
    static let birthDateFormatter = ClinicalDatePresentation.recordBirthDate
    static let recordDateFormatter = ClinicalDatePresentation.recordDay
    private static let therapyDayFormatter = ClinicalDatePresentation.recordDay
    #else
    static let birthDateFormatter = ClinicalDatePresentation.birthDate
    static let recordDateFormatter = ClinicalDatePresentation.timestamp
    private static let therapyDayFormatter = ClinicalDatePresentation.numericDay
    #endif

    static func age(from birthDate: Date?, at now: Date = Date(), calendar: Calendar = Calendar(identifier: .gregorian)) -> Int? {
        guard let birthDate else { return nil }
        let years = PopulationAnalytics.age(at: now, from: birthDate, calendar: calendar)
        guard years >= 0, years < 140 else { return nil }
        return years
    }

    static func birthYear(from birthDate: Date?) -> Int? {
        guard let birthDate else { return nil }
        let year = ClinicalDatePresentation.birthDate.calendar.component(.year, from: birthDate)
        return year > 0 ? year : nil
    }

    static func birthYearText(from birthDate: Date?) -> String? {
        birthYear(from: birthDate).map(String.init)
    }

    static func compactTaxCode(_ taxCode: String) -> String {
        let normalized = taxCode.trimmingCharacters(in: .whitespacesAndNewlines)
        guard normalized.count > 6 else { return normalized }
        return "…\(normalized.suffix(6))"
    }

    /// Nome breve dell'identificativo, da mostrare accanto al valore: un codice
    /// senza etichetta non dice che cosa sia. Il tipo dichiarato dalla home-base
    /// vince; il prefisso serve solo ai record che non lo portano, e STP ed ENI
    /// valgono solo se seguiti da 13 cifre, perché un codice fiscale può iniziare
    /// con le stesse lettere. Stessa regola di `lib/patient-identifier-label.ts`.
    static func identifierLabel(_ taxCode: String, type: String? = nil) -> String {
        switch type {
        case "cf": return "CF"
        case "stp": return "STP"
        case "eni": return "ENI"
        case "passport": return "Documento"
        case "other": return "Identificativo"
        default: break
        }
        let normalized = taxCode.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
        for prefix in ["STP", "ENI"] where normalized.hasPrefix(prefix) {
            let rest = normalized.dropFirst(prefix.count)
            if rest.count == 13, rest.allSatisfy({ $0.isASCII && $0.isNumber }) { return prefix }
        }
        return "CF"
    }

    /// Titolo per esteso della riga dell'identificativo nella testata della scheda.
    static func identifierTitle(_ taxCode: String, type: String? = nil) -> String {
        switch identifierLabel(taxCode, type: type) {
        case "CF": return "Codice fiscale"
        case "STP": return "Codice STP"
        case "ENI": return "Codice ENI"
        case let label: return label
        }
    }

    static func labeledCompactTaxCode(_ taxCode: String, type: String? = nil) -> String {
        guard type != "none", let code = cleanedPatientWorkspaceValue(taxCode) else { return "" }
        return "\(identifierLabel(code, type: type)) \(compactTaxCode(code))"
    }

    struct IdentityRow: Equatable {
        let label: String
        let value: String
        let isCode: Bool
    }

    /// Righe «Identità» della scheda: identificativo con il suo nome vero e
    /// nascita esatta o stimata. Una riga assente vale «non registrato».
    static func identityRows(taxCode: String, identifierType: String?, birthDate: Date?,
                             birthDatePrecision: String?, birthYear: Int?) -> [IdentityRow] {
        var rows: [IdentityRow] = []
        if identifierType == "none" {
            #if os(macOS)
            rows.append(IdentityRow(label: "Identificativo", value: "Non ancora disponibile", isCode: false))
            #else
            rows.append(IdentityRow(label: "Identificativo", value: PatientIdentityForm.label("none"), isCode: false))
            #endif
        } else if let code = cleanedPatientWorkspaceValue(taxCode) {
            rows.append(IdentityRow(label: identifierTitle(code, type: identifierType), value: code, isCode: true))
        }
        if birthDatePrecision == "estimated", let birthYear {
            rows.append(IdentityRow(label: "Anno di nascita stimato", value: String(birthYear), isCode: false))
        } else if let birthDate {
            rows.append(IdentityRow(label: "Data di nascita", value: birthDateFormatter.string(from: birthDate), isCode: false))
        }
        return rows
    }

    /// Età da mostrare. Una data esatta dà l'età; un anno stimato dà «circa»,
    /// perché presentare una stima come dato certo è un errore clinico.
    static func ageText(birthDate: Date?, precision: String? = nil, birthYear: Int? = nil,
                        at now: Date = Date()) -> String? {
        if precision != "estimated", let years = age(from: birthDate, at: now) {
            return "\(years) \(years == 1 ? "anno" : "anni")"
        }
        guard precision == "estimated", let birthYear else { return nil }
        let currentYear = Calendar(identifier: .gregorian).component(.year, from: now)
        guard birthYear <= currentYear, currentYear - birthYear < 140 else { return nil }
        return "circa \(currentYear - birthYear) anni"
    }

    /// Nascita da mostrare: la data esatta, oppure l'anno dichiarato come stima.
    static func birthText(birthDate: Date?, precision: String? = nil, birthYear: Int? = nil) -> String? {
        if precision != "estimated", let birthDate { return birthDateFormatter.string(from: birthDate) }
        guard precision == "estimated", let birthYear else { return nil }
        return "anno stimato \(birthYear)"
    }

    static func patientMetadata(birthDate: Date?, taxCode: String, identifierType: String? = nil,
                                birthDatePrecision: String? = nil, birthYear: Int? = nil,
                                at now: Date = Date()) -> String {
        var parts: [String] = []
        if let age = ageText(birthDate: birthDate, precision: birthDatePrecision, birthYear: birthYear, at: now) {
            parts.append(age)
        }
        if let birth = birthText(birthDate: birthDate, precision: birthDatePrecision, birthYear: birthYear) {
            parts.append("nascita \(birth)")
        }
        let identifier = labeledCompactTaxCode(taxCode, type: identifierType)
        if !identifier.isEmpty { parts.append(identifier) }
        return parts.joined(separator: " · ")
    }

    private static let relativeUpdatedFormatter = ClinicalDatePresentation.relative

    static func relativeUpdated(_ date: Date) -> String {
        relativeUpdatedFormatter.localizedString(for: date, relativeTo: Date())
    }

    static let entryDateFormatter = ClinicalDatePresentation.timestamp

    static func therapyDateLine(for therapy: HomeBaseTherapySummary) -> String {
        guard let date = therapy.startDate else {
            return therapy.endDate.map { "Inizio non noto · Fine \(therapyDayFormatter.string(from: $0))" } ?? "Inizio non noto"
        }
        let start = therapyDayFormatter.string(from: date)
        guard let endDate = therapy.endDate else { return "Dal \(start)" }
        return "Dal \(start) al \(therapyDayFormatter.string(from: endDate))"
    }
}

func cleanedPatientWorkspaceValue(_ value: String?) -> String? {
    value.flatMap { $0.trimmedOrNil }
}

struct PairedPatientFlagChip: View {
    let text: String
    let tone: VetroTone
    /// Same reason as `ClinicalCodePill`: on a selected list row the system
    /// repaints `.primary`-derived text, and a tinted chip on a tinted row loses
    /// its contrast. The caller states it because the environment key that would
    /// answer needs macOS 14.
    let isOnProminentBackground: Bool
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.lumeGuardia) private var isGuardia

    init(_ text: String, tone: VetroTone, isOnProminentBackground: Bool = false) {
        self.text = text
        self.tone = tone
        self.isOnProminentBackground = isOnProminentBackground
    }

    var body: some View {
        let palette = LumePalette.palette(for: colorScheme, isGuardia: isGuardia)
        let toneColor = tone == .info ? palette.inkMuted : LumePalette.tint(for: tone, using: palette)
        HStack(spacing: 4) {
            if tone == .attention { Image(systemName: "exclamationmark.triangle") }
            if tone == .critical { Image(systemName: "xmark") }
            if tone == .positive { Image(systemName: "checkmark") }
            Text(text)
        }
        .lumeRole(.recordLabel, mac: .caption.weight(.semibold))
        .foregroundStyle(isOnProminentBackground ? Color.primary : toneColor)
        .accessibilityElement(children: .combine)
    }

}

/// A clinical code — ICD, LOINC, ATC — set as a token rather than as words.
///
/// Codes were running into their descriptions behind a hyphen: "F03 - Demenza
/// non specificata", the whole string in one register. But the two are read
/// differently. A code is matched at a glance and compared down a column, which
/// wants a monospaced face and a boundary; a description is read as language.
/// Typeset identically, neither job is served, and the row becomes a single
/// grey line the eye slides off.
///
/// Deliberately untinted. A tone would claim the diagnosis is good news or bad,
/// which is not the pill's job: it separates a token from prose, nothing more.
/// The tinted chip is `PairedPatientFlagChip`, and it means something.
struct ClinicalCodePill: View {
    let code: String
    /// True when the pill sits on a tinted, prominent background — a selected
    /// list row. Passed in rather than read from `\.backgroundProminence`, which
    /// would answer this exactly but needs macOS 14 while the package still
    /// targets 13; a caller inside a selectable list knows its own state anyway.
    let isOnProminentBackground: Bool
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.lumeGuardia) private var isGuardia

    init(_ code: String, isOnProminentBackground: Bool = false) {
        self.code = code
        self.isOnProminentBackground = isOnProminentBackground
    }

    var body: some View {
        let palette = LumePalette.palette(for: colorScheme, isGuardia: isGuardia)
        Text(code)
            .codice()
            .foregroundStyle(isOnProminentBackground ? Color.primary : palette.inkMuted)
            .fixedSize()
    }
}

struct PairedPatientSectionHeader: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @ObservedObject var model: PairedPatientsWorkspaceModel
    let title: String
    let subtitle: String
    let systemImage: String
    let refreshIdentifier: String
    var itemCount: Int? = nil // nil means unread, never an invented zero.
    /// Wayfinding hue for this section. See `ClinicalSectionAccent` for why it
    /// tints the glyph and nothing else.
    var accent: ClinicalSectionAccent = .anagrafica
    let action: () -> Void

    var body: some View {
        Group {
            if dynamicTypeSize >= .accessibility1 {
                VStack(alignment: .leading, spacing: 8) {
                    heading
                    refreshButton
                }
            } else {
                HStack(alignment: .firstTextBaseline) {
                    heading
                    Spacer(minLength: 8)
                    refreshButton
                }
            }
        }
    }

    private var heading: some View {
        VStack(alignment: .leading, spacing: 2) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                ClinicalSectionTitle(title, systemImage: systemImage, accent: accent)
                if let itemCount {
                    Text("\(itemCount)")
                        .lumeRole(.recordIsland, mac: .headline)
                        .monospacedDigit()
                        .foregroundStyle(.recordSecondary)
                        .accessibilityLabel("\(title): \(itemCount) nell'elenco caricato")
                        .accessibilityIdentifier("\(refreshIdentifier)-count")
                }
            }
            if !subtitle.isEmpty {
                Text(subtitle)
                    .chartMetadata()
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    private var refreshButton: some View {
        Button(action: action) {
            Label("Aggiorna", systemImage: "arrow.clockwise")
        }
        .lumeRole(.recordData, mac: .caption)
        .disabled(model.isWorking || model.selectedPatient == nil)
        .accessibilityIdentifier(refreshIdentifier)
    }
}

struct PairedPatientFormButtons: View {
    let primaryLabel: String
    let primaryIdentifier: String
    let canSubmit: Bool
    let onCancel: (() -> Void)?
    let onSubmit: () -> Void

    var body: some View {
        HStack(spacing: 8) {
            if let onCancel {
                Button("Annulla") {
                    onCancel()
                }
                .lumeRole(.recordData, mac: .caption)
            }
            Button {
                onSubmit()
            } label: {
                Label(primaryLabel, systemImage: "checkmark.circle")
            }
            .lumeRole(.recordData, mac: .caption)
            .disabled(!canSubmit)
            .accessibilityIdentifier(primaryIdentifier)
        }
    }
}

struct PairedPatientCounterStrip: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    let values: [(String, Int)]
    let identifier: String

    var body: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 20) { counters }
            VStack(alignment: .leading, spacing: 8) { counters }
        }
        .padding(.vertical, 10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .overlay(alignment: .bottom) { Rectangle().fill(PlatformColors.separator).frame(height: 1) }
        .accessibilityIdentifier(identifier)
    }

    @ViewBuilder
    private var counters: some View {
        ForEach(values, id: \.0) { label, value in
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Text("\(value)").inkRegister(weight: .semibold).monospacedDigit()
                Text(label).chartMetadata()
            }
        }
    }
}

enum PatientLifecycleSheet: String, Identifiable {
    case archive
    case unarchive
    case delete

    var id: String { rawValue }
}

enum FseValidationRecordKind: String, CaseIterable, Identifiable {
    case therapy
    case observation

    var id: String { rawValue }

    var title: String {
        switch self {
        case .therapy: return "Terapia"
        case .observation: return "Osservazione"
        }
    }
}
