#if os(iOS)
import SwiftUI

struct MobileVisitActions {
    var isOnline = false
    var canRetry = false
    var isWorking = false
    var message: String?
    let perform: (MobileVisitCommand) -> Void
}

extension MobileVisitCommand {
    var symbol: String {
        switch self {
        case .write, .edit, .reopen: "square.and.pencil"
        case .confirmDate, .retry: "checkmark"
        case .review: "text.badge.checkmark"
        case .signInToVerify, .verify: "arrow.clockwise"
        case .prepareAgain: "arrow.down.to.line"
        }
    }

    var shortTitle: String {
        switch self {
        case .write: "Scrivi"
        case .edit, .reopen: "Correggi"
        case .verify, .signInToVerify: "Verifica l’esito"
        case .confirmDate, .review, .retry, .prepareAgain: title
        }
    }

    var identifier: String {
        switch self {
        case .write, .edit: "mobile-visit-write"
        case .reopen: "mobile-visit-reopen"
        case .confirmDate: "mobile-visit-confirm-date"
        case .review, .signInToVerify: "mobile-visit-review"
        case .verify: "mobile-visit-reconcile"
        case .retry: "mobile-visit-retry"
        case .prepareAgain: "mobile-visit-prepare-again"
        }
    }
}

struct VisitCommandBar: View {
    let visit: MobileVisitRetainedNote
    let actions: MobileVisitActions

    private var commands: [MobileVisitCommand] { visit.commands(online: actions.isOnline, canRetry: actions.canRetry) }

    var body: some View {
        if actions.isWorking {
            ProgressView("Chiedo al Mac").frame(maxWidth: .infinity, minHeight: 50).accessibilityIdentifier("mobile-visit-working")
        } else if !commands.isEmpty {
            GlassEffectContainer(spacing: 10) {
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: 10) { buttons(short: false, inRow: true) }
                    HStack(spacing: 10) { buttons(short: true, inRow: true) }
                    VStack(spacing: 10) { buttons(short: false, inRow: false) }
                    VStack(spacing: 10) { buttons(short: true, inRow: false) }.labelStyle(.titleOnly).fixedSize(horizontal: false, vertical: true)
                }
            }
            .dynamicTypeSize(...DynamicTypeSize.accessibility3)
        }
    }

    private func buttons(short: Bool, inRow: Bool) -> some View {
        ForEach(commands, id: \.self) { command in
            if command == commands.first, !command.opensWriting {
                VisitMainAction(short ? command.shortTitle : command.title, symbol: command.symbol, usesGlass: true) { actions.perform(command) }
                    .accessibilityLabel(command.title)
                    .accessibilityIdentifier(command.identifier)
            } else {
                Button { actions.perform(command) } label: {
                    Label(short ? command.shortTitle : command.title, systemImage: command.symbol)
                        .lumeRole(.recordRow)
                        .foregroundStyle(PlatformColors.ink)
                        .frame(maxWidth: .infinity, minHeight: 50, alignment: command == commands.first ? .leading : .center)
                        .padding(.horizontal, 18)
                        .contentShape(.capsule)
                }
                .buttonStyle(.plain)
                .fixedSize(horizontal: inRow && command != commands.first, vertical: false)
                .glassEffect(.regular.interactive(), in: .capsule)
                .accessibilityLabel(command.title)
                .accessibilityIdentifier(command.identifier)
            }
        }
    }
}

struct VisitHeader: ViewModifier {
    let visit: MobileVisitRetainedNote
    var allergies: MobileVisitAllergies?
    var status: VisitWritingStatus?

    @Environment(\.dynamicTypeSize) private var typeSize

    func body(content: Content) -> some View {
        content
            .safeAreaBar(edge: .top, spacing: 0) {
                VStack(alignment: .leading, spacing: 6) {
                    if let status {
                        let state = status.lumeRole(.recordData)
                        ViewThatFits(in: .horizontal) {
                            HStack(alignment: .firstTextBaseline, spacing: VisitMetrics.inner) {
                                identity.fixedSize()
                                Spacer(minLength: 0)
                                state.fixedSize().dynamicTypeSize(...DynamicTypeSize.accessibility2)
                            }
                            HStack(alignment: .firstTextBaseline, spacing: VisitMetrics.inner) {
                                titled { name.fixedSize() }
                                Spacer(minLength: 0)
                                state.fixedSize().dynamicTypeSize(...DynamicTypeSize.xxxLarge)
                            }
                            VStack(alignment: .leading, spacing: 2) {
                                identity
                                state.dynamicTypeSize(...DynamicTypeSize.accessibility2)
                            }
                        }
                    } else {
                        identity
                    }
                    if let allergies {
                        VisitAllergyText(allergies: allergies, namesOnly: typeSize.isAccessibilitySize).lumeRole(.recordText)
                            .dynamicTypeSize(...DynamicTypeSize.accessibility2)
                    }
                }
                .padding(.horizontal, VisitMetrics.margin)
                .padding(.top, status == nil ? 4 : 0)
                .padding(.bottom, status == nil ? 8 : 4)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background { PlatformColors.groupedBackground.ignoresSafeArea(edges: .top) }
            }
            .scrollEdgeEffectHidden()
            .navigationTitle(visit.identity(at: Date()))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar(removing: .title)
            .background { PlatformColors.groupedBackground.ignoresSafeArea() }
    }

    private var identity: some View {
        titled {
            ViewThatFits(in: .horizontal) {
                HStack(alignment: .firstTextBaseline, spacing: 10) {
                    name
                    birth
                }
                .lineLimit(1)
                VStack(alignment: .leading, spacing: 0) {
                    name.fixedSize(horizontal: false, vertical: true)
                    if status == nil { birth }
                }
            }
        }
    }

    private func titled(@ViewBuilder _ content: () -> some View) -> some View {
        content()
            .dynamicTypeSize(...DynamicTypeSize.accessibility1)
            .accessibilityElement(children: .combine)
            .accessibilityAddTraits(.isHeader)
            .accessibilityIdentifier("mobile-visit-person")
    }

    private var name: some View {
        Text(visit.identity(at: Date())).lumeRole(.recordPerson).foregroundStyle(PlatformColors.ink)
    }

    @ViewBuilder
    private var birth: some View {
        if let birth = visit.person?.birthText {
            Text(birth).lumeRole(.recordData).foregroundStyle(PlatformColors.secondaryInk)
        }
    }
}

struct VisitDoubts: View {
    let doubts: [String]
    let settle: (String) -> Void
    let correct: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(doubts.count == 1 ? "Si sentiva male. È giusto?" : "Si sentivano male. Sono giusti?")
                .lumeRole(.recordRow)
                .fixedSize(horizontal: false, vertical: true)
            ForEach(doubts, id: \.self) { doubt in
                HStack(spacing: 12) {
                    Text(doubt).lumeRole(.recordRow).monospacedDigit()
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    Button { settle(doubt) } label: { words("Sì") }
                        .accessibilityLabel("Sì, \(doubt) è giusto")
                        .accessibilityIdentifier("mobile-visit-doubt-yes")
                }
            }
            Button(action: correct) { words(MobileVisitCommand.reopen.shortTitle) }
                .accessibilityLabel(MobileVisitCommand.reopen.title)
                .accessibilityIdentifier("mobile-visit-doubt-correct")
        }
        .buttonStyle(LumeSecondaryButtonStyle())
        .foregroundStyle(PlatformColors.signal(.attention))
        .padding(VisitMetrics.inner)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(PlatformColors.signalField(.attention))
        .dynamicTypeSize(...DynamicTypeSize.accessibility1)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("mobile-visit-doubts")
    }

    private func words(_ title: String) -> some View {
        Text(title).lumeRole(.recordText).dynamicTypeSize(...DynamicTypeSize.accessibility1).visitTouchArea()
    }
}

struct VisitNoteText: View {
    let text: String
    var doubts: [String] = []

    var body: some View {
        Text(composed)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
            .accessibilityIdentifier("mobile-visit-note-text")
    }

    private var composed: AttributedString {
        var note = AttributedString(text)
        note.foregroundColor = PlatformColors.ink
        for doubt in doubts {
            guard let range = note.range(of: doubt) else { continue }
            note[range].foregroundColor = PlatformColors.signal(.attention)
            note[range].backgroundColor = PlatformColors.signalField(.attention)
            note[range].inlinePresentationIntent = .stronglyEmphasized
        }
        return note
    }
}

struct VisitNoteDetails: View {
    let visit: MobileVisitRetainedNote
    let setDate: (Date) -> Void

    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            VisitStateLabel(state: visit.state).mobileChartRole(.action)
            if let receipt {
                Text(receipt).lumeRole(.recordData).fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("mobile-visit-receipt")
            }
            if visit.legacySubmission {
                Text("Appunto già inviato senza una data di visita. Puoi leggerlo e controllare la ricevuta.")
                    .lumeRole(.recordData)
                    .accessibilityIdentifier("mobile-visit-legacy-submitted")
            } else if visit.needsVisitDate {
                Text("Manca la data della visita. Quella proposta è l’ultima modifica.").lumeRole(.recordData)
            }
            if !visit.submitted, !visit.preview.isEmpty {
                if typeSize.isAccessibilitySize {
                    Text("Data della visita").lumeRole(.recordData).accessibilityHidden(true)
                    date.labelsHidden()
                } else {
                    date
                }
            }
        }
        .foregroundStyle(PlatformColors.ink)
    }

    private var date: some View {
        DatePicker("Data della visita", selection: Binding(get: { visit.visitDate ?? visit.updatedAt }, set: setDate), in: ...Date())
            .lumeRole(.recordData)
            .environment(\.locale, ClinicalDatePresentation.locale)
            .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
            .accessibilityIdentifier("mobile-visit-date")
    }

    private var receipt: String? {
        guard let registration = visit.registrations.first(where: \.awaitingReceipt) ?? visit.registrations.last else { return nil }
        switch registration.phase {
        case .draft: return registration.payload == nil ? nil : "La voce non risulta sul Mac."
        case .uncertain: return "Manca la conferma del Mac."
        case .registered:
            return registration.noteRevision == visit.revision
                ? "Nel diario, confermata dal Mac."
                : "Nel diario c’è la versione precedente. Le modifiche successive non sono registrate."
        }
    }
}

struct VisitNoteCard: View {
    let visit: MobileVisitRetainedNote
    let text: String
    let setDate: (Date) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: VisitMetrics.step) {
            Text(title).lumeRole(.recordIsland).accessibilityAddTraits(.isHeader)
            VStack(alignment: .leading, spacing: 10) {
                VisitNoteDetails(visit: visit, setDate: setDate)
                VisitNoteText(text: text, doubts: visit.doubts)
            }
            .padding(VisitMetrics.inner)
            .background(PlatformColors.writing, in: RoundedRectangle(cornerRadius: LumeGeometry.planeRadius, style: .continuous))
            .overlay { RoundedRectangle(cornerRadius: LumeGeometry.planeRadius, style: .continuous).strokeBorder(PlatformColors.draftRule) }
        }
        .foregroundStyle(PlatformColors.ink)
    }

    private var title: String {
        guard let date = visit.visitDate else { return "Appunto" }
        return Calendar.current.isDateInToday(date)
            ? "Appunto delle \(ClinicalDatePresentation.time.string(from: date))"
            : "Appunto del \(ClinicalDatePresentation.dayAndMonth.string(from: date))"
    }
}

struct VisitMissingCopy: View {
    let visit: MobileVisitRetainedNote

    var body: some View {
        Text(visit.dossierExpired
             ? visit.preview.isEmpty
                ? "La copia è scaduta. Terapie e diario si leggono quando la prepari di nuovo. L’appunto si può scrivere lo stesso."
                : "La copia è scaduta. L’appunto resta disponibile."
             : "La copia non è disponibile.")
            .foregroundStyle(PlatformColors.ink)
            .fixedSize(horizontal: false, vertical: true)
            .padding(VisitMetrics.inner)
            .frame(maxWidth: .infinity, alignment: .leading)
            .onVisitField()
            .accessibilityIdentifier("mobile-visit-dossier-expired")
    }
}

struct MobileVisitView: View {
    let visit: MobileVisitRetainedNote
    let dossier: MobileVisitDossier?
    let text: String
    let actions: MobileVisitActions
    let setDate: (Date) -> Void

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: VisitMetrics.margin) {
                if let message = actions.message { VisitNotice(message) }
                if !text.isEmpty || visit.status != .empty { VisitNoteCard(visit: visit, text: text, setDate: setDate) }
                if let dossier { MobileVisitSheet(visit: visit, dossier: dossier) } else { VisitMissingCopy(visit: visit) }
            }
            .frame(maxWidth: VisitMetrics.readableWidth)
            .padding(.horizontal, VisitMetrics.margin)
            .padding(.vertical, 12)
            .frame(maxWidth: .infinity)
        }
        .accessibilityIdentifier("mobile-visit-reading")
        .safeAreaBar(edge: .bottom, spacing: 0) {
            VisitCommandBar(visit: visit, actions: actions)
                .padding(.horizontal, VisitMetrics.margin)
                .padding(.vertical, 8)
                .background { VisitBarBackground() }
        }
        .modifier(VisitHeader(visit: visit, allergies: visit.shownAllergies(in: dossier)))
        .prefersVisitToolbar()
    }
}

struct VisitNotice: View {
    let message: String

    init(_ message: String) { self.message = message }

    var body: some View {
        Text(message)
            .lumeRole(.recordText)
            .foregroundStyle(PlatformColors.signal(.attention))
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
            .accessibilityIdentifier("mobile-visit-message")
    }
}

extension MobileVisitRetainedNote {
    func shownAllergies(in dossier: MobileVisitDossier?) -> MobileVisitAllergies {
        if let dossier { return .init(dossier.allergies) }
        return dossierExpired ? allergies : .unknown("Allergie: dato non disponibile. La copia non si apre.")
    }
}

extension View {
    @ViewBuilder
    func prefersVisitToolbar() -> some View {
        #if compiler(>=6.4.2)
        if #available(iOS 27.1, *) { toolbarVerticalCompressionBehavior(.prefersToolbarItems) } else { self }
        #else
        self
        #endif
    }
}
#endif
