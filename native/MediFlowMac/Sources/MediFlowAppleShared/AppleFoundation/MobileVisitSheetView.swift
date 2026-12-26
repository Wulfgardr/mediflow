#if os(iOS)
import SwiftUI
import MediFlowCore

enum VisitChapter: String, CaseIterable, Identifiable {
    case observations, therapies, profile, diary

    var id: Self { self }

    var title: String {
        switch self {
        case .observations: "Valori"
        case .therapies: "Terapie"
        case .profile: "Diagnosi"
        case .diary: "Diario"
        }
    }

    static func available(in dossier: MobileVisitDossier) -> [Self] {
        allCases.filter { chapter in dossier.section(chapter.rawValue)?.rows.isEmpty == false }
    }
}

struct VisitIndex: View {
    let chapters: [VisitChapter]
    var isColumn = false
    let choose: (VisitChapter) -> Void

    var body: some View {
        let layout = isColumn ? AnyLayout(VStackLayout(spacing: 0)) : AnyLayout(HStackLayout(spacing: 0))
        layout {
            ForEach(chapters) { chapter in
                Button { choose(chapter) } label: {
                    Text(chapter.title)
                        .lineLimit(1)
                        .minimumScaleFactor(0.8)
                        .frame(maxWidth: .infinity, minHeight: LumeGeometry.rowHeight, maxHeight: isColumn ? .infinity : LumeGeometry.rowHeight)
                        .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("mobile-visit-chapter-\(chapter.rawValue)")
                .overlay(alignment: .bottom) {
                    if isColumn, chapter != chapters.last {
                        PlatformColors.strongSeparator.frame(height: 1).padding(.horizontal, 12)
                    }
                }
            }
        }
        .mobileChartRole(.action)
        .foregroundStyle(PlatformColors.freshInk)
        .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
        .onVisitField()
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("mobile-visit-index")
    }
}

struct MobileVisitSheetPage: View {
    let visit: MobileVisitRetainedNote
    let dossier: MobileVisitDossier
    var isLive = false
    @Binding var chapter: VisitChapter?

    var body: some View {
        VStack(spacing: VisitMetrics.step) {
            let chapters = VisitChapter.available(in: dossier)
            if !chapters.isEmpty { VisitIndex(chapters: chapters) { chapter = $0 } }
            ScrollViewReader { reader in
                ScrollView {
                    MobileVisitSheet(visit: visit, dossier: dossier, isLive: isLive).padding(.vertical, VisitMetrics.step)
                }
                .scrollEdgeEffectHidden()
                .overlay(alignment: .bottom) { VisitFade(color: PlatformColors.groupedBackground) }
                .task(id: chapter) {
                    guard let wanted = chapter else { return }
                    try? await Task.sleep(for: .milliseconds(60))
                    withAnimation(.smooth) { reader.scrollTo(wanted, anchor: .top) }
                    chapter = nil
                }
            }
        }
    }
}

struct MobileVisitSheet: View {
    let visit: MobileVisitRetainedNote
    let dossier: MobileVisitDossier
    var isLive = false

    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var showsWholeDiary = false
    @State private var showsAllValues = false
    @State private var showsPastTherapies = false

    var body: some View {
        VStack(alignment: .leading, spacing: VisitMetrics.margin) {
            if typeSize.isAccessibilitySize {
                VisitBlock(title: "Allergie") { VisitAllergyText(allergies: .init(dossier.allergies)).lumeRole(.recordText) }
            }
            if let checkups = dossier.section("checkups"), !checkups.rows.isEmpty { dueBlock(checkups) }
            if let diary = dossier.section("diary") { diaryBlock(diary).id(VisitChapter.diary) }
            if let therapies = dossier.section("therapies") {
                currentTherapies(therapies).id(VisitChapter.therapies)
                pastTherapies(therapies)
            }
            if let values = dossier.section("observations"), !values.rows.isEmpty { valuesBlock(values).id(VisitChapter.observations) }
            if let profile = dossier.section("profile")?.rows.first { profileBlock(profile).id(VisitChapter.profile) }
            contacts
            VStack(alignment: .leading, spacing: 4) {
                Text(provenance)
                    .accessibilityIdentifier("mobile-visit-copy-date")
                if let omissions = dossier.omissionText { Text(omissions) }
            }
            .lumeRole(.recordMeta)
            .foregroundStyle(PlatformColors.secondaryInk)
        }
        .foregroundStyle(PlatformColors.ink)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var provenance: String {
        let taken = ClinicalDatePresentation.moment(dossier.acquiredAt, now: Date())
        guard !isLive else { return "Scheda letta dal Mac \(taken)." }
        return "Copia presa \(taken), \(MobileVisitState.ready(until: dossier.expiresAt).words(at: Date()).localizedLowercase)."
    }

    private func dueBlock(_ section: MobileVisitSection) -> some View {
        VisitBlock(title: "Da fare") {
            VStack(alignment: .leading, spacing: 12) {
                limitation(section)
                VisitRows(section.rows) { row in
                    let due = row.due(at: Date())
                    Text(row.titled.title).lumeRole(.recordRow)
                    if let due {
                        Text(due.text).lumeRole(.recordData)
                            .foregroundStyle(due.isLate ? PlatformColors.signal(.attention) : PlatformColors.secondaryInk)
                    }
                    if let notes = row.titled.body { Text(notes).lumeRole(.recordData) }
                }
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("mobile-visit-due")
    }

    private func valuesBlock(_ section: MobileVisitSection) -> some View {
        let short = Array(section.rows.prefix(6))
        let hidden = section.rows.count - short.count
        return VStack(alignment: .leading, spacing: 4) {
            VisitBlock(title: "Valori") {
                VStack(alignment: .leading, spacing: 12) {
                    limitation(section)
                    VisitRows(showsAllValues ? section.rows : short, row: value)
                }
            }
            if hidden > 0 {
                more(showsAllValues ? "Mostra solo gli ultimi" : hidden == 1 ? "Leggi un altro valore" : "Leggi altri \(hidden) valori") {
                    showsAllValues.toggle()
                }
                .accessibilityIdentifier("mobile-visit-more-values")
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("mobile-visit-values")
    }

    @ViewBuilder
    private func value(_ row: MobileVisitSection.Row) -> some View {
        let lines = row.lines
        ViewThatFits(in: .horizontal) {
            HStack(alignment: .firstTextBaseline, spacing: 12) {
                Text(lines[0]).lineLimit(1)
                Spacer(minLength: 0)
                measured(lines).lineLimit(1)
            }
            VStack(alignment: .leading, spacing: 2) {
                Text(lines[0])
                measured(lines)
            }
        }
        Text([row.date.map(ClinicalDatePresentation.recordDay.string), lines.dropFirst(2).first].compactMap { $0 }.joined(separator: " · "))
            .lumeRole(.recordData).foregroundStyle(PlatformColors.secondaryInk)
    }

    private func measured(_ lines: [String]) -> some View {
        Text(lines.dropFirst().first ?? "").lumeRole(.recordRow)
    }

    private func more(_ title: String, _ toggle: @escaping () -> Void) -> some View {
        Button(title) { withAnimation(.snappy, toggle) }
            .lumeRole(.recordData).fontWeight(.semibold)
            .foregroundStyle(PlatformColors.freshInk)
            .frame(minHeight: LumeGeometry.rowHeight)
            .buttonStyle(.plain)
    }

    private func currentTherapies(_ section: MobileVisitSection) -> some View {
        let current = section.rows.filter { !$0.isPastTherapy }
        return VisitBlock(title: "Terapie in corso", count: current.isEmpty ? nil : current.count) {
            VStack(alignment: .leading, spacing: 12) {
                limitation(section)
                if current.isEmpty { Text(section.rows.isEmpty ? "Nessuna terapia nella copia." : "Nessuna terapia in corso nella copia.") }
                VisitRows(current, row: therapy)
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("mobile-visit-therapies")
    }

    @ViewBuilder
    private func pastTherapies(_ section: MobileVisitSection) -> some View {
        let past = section.rows.filter(\.isPastTherapy)
        if !past.isEmpty {
            VStack(alignment: .leading, spacing: VisitMetrics.step) {
                Button { withAnimation(.snappy) { showsPastTherapies.toggle() } } label: {
                    Label("Sospese e concluse (\(past.count))", systemImage: showsPastTherapies ? "chevron.up" : "chevron.down")
                        .mobileChartRole(.action)
                        .frame(minHeight: LumeGeometry.rowHeight)
                        .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .foregroundStyle(PlatformColors.freshInk)
                .accessibilityValue(showsPastTherapies ? "Espanso" : "Compresso")
                .accessibilityIdentifier("mobile-visit-past-therapies")
                if showsPastTherapies {
                    VisitRows(past, row: therapy).padding(VisitMetrics.inner).onVisitField()
                }
            }
        }
    }

    @ViewBuilder
    private func therapy(_ row: MobileVisitSection.Row) -> some View {
        let parts = row.therapyParts
        Text(parts.name).lumeRole(.recordRow)
        if let dosage = parts.dosage { Text(dosage).lumeRole(.recordData) }
        if let status = parts.status { Text(status).lumeRole(.recordMeta).foregroundStyle(PlatformColors.secondaryInk) }
    }

    @ViewBuilder
    private func limitation(_ section: MobileVisitSection) -> some View {
        if let limitation = section.limitation {
            Text(limitation).lumeRole(.recordData).foregroundStyle(PlatformColors.signal(.attention))
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    private func profileBlock(_ row: MobileVisitSection.Row) -> some View {
        VisitBlock(title: "Diagnosi e note") {
            VStack(alignment: .leading, spacing: 8) {
                ForEach(Array(row.text.split(separator: "\n").drop { $0 == dossier.patientName }.enumerated()), id: \.offset) { _, line in
                    Text(line).fixedSize(horizontal: false, vertical: true)
                }
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("mobile-visit-profile")
    }

    private func diaryBlock(_ section: MobileVisitSection) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            VisitBlock(title: "Diario") {
                VStack(alignment: .leading, spacing: 12) {
                    limitation(section)
                    if section.rows.isEmpty { Text("Nessuna voce nella copia.") }
                    VisitRows(showsWholeDiary ? section.rows : Array(section.rows.prefix(1)), row: entry)
                }
            }
            if section.rows.count > 1 {
                more(showsWholeDiary ? "Mostra solo l’ultima" : section.rows.count == 2 ? "Leggi la voce prima" : "Leggi altre \(section.rows.count - 1) voci") {
                    showsWholeDiary.toggle()
                }
                .accessibilityIdentifier("mobile-visit-more-diary")
            }
        }
    }

    @ViewBuilder
    private func entry(_ row: MobileVisitSection.Row) -> some View {
        let parts = row.titled
        Text(parts.title).lumeRole(.recordData).fontWeight(.semibold)
        if let body = parts.body {
            ClinicalContentText(ClinicalRichText.render(document: ClinicalRichText.parse(html: body)))
        }
    }

    @ViewBuilder
    private var contacts: some View {
        if let person = visit.person, !contactRows(person).isEmpty {
            VisitBlock(title: "Contatti") {
                VisitRows(contactRows(person)) { row in
                    Text(row.label).lumeRole(.recordData).foregroundStyle(PlatformColors.secondaryInk)
                    Text(row.value).monospacedDigit().foregroundStyle(row.isReadable ? PlatformColors.ink : PlatformColors.signal(.attention))
                }
            }
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("mobile-visit-contacts")
        }
    }

    private struct ContactRow: Identifiable {
        let id: MobileVisitPerson.Contact
        let label: String
        let value: String
        let isReadable: Bool
    }

    private func contactRows(_ person: MobileVisitPerson) -> [ContactRow] {
        let fields: [(MobileVisitPerson.Contact, String, String?)] = [
            (.address, "Indirizzo", person.address), (.phone, "Telefono", person.phone),
            (.caregiver, "Persona di riferimento", person.caregiver),
        ]
        return fields.compactMap { id, label, value in
            let isReadable = !person.isUnreadable(id)
            return (isReadable ? value : "Non leggibile").map { .init(id: id, label: label, value: $0, isReadable: isReadable) }
        }
    }
}
#endif
