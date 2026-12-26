#if os(iOS)
import SwiftUI

struct VisitDay: View {
    @ObservedObject var vault: MobileVisitModel
    let canPrepare: Bool
    let open: (MobileVisitRetainedNote) -> Void
    let prepare: () -> Void
    let unlock: () -> Void
    var decide: (() -> Void)?

    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var showsAllDone = false
    @State private var showsEarlier = false

    var body: some View {
        TimelineView(.everyMinute) { context in
            if vault.hasStoredVisits, !vault.isUnlocked {
                locked
            } else {
                let now = max(context.date, Date())
                let day = TodayVisits(vault.retainedNotes, now: now)
                VStack(alignment: .leading, spacing: 0) {
                    if day.isEmpty { empty } else { visits(day, now: now) }
                    earlier(day, now: now)
                }
            }
        }
    }

    private var locked: some View {
        card {
            Text("Visite chiuse.").lumeRole(.recordPerson)
            VisitMainAction("Apri le visite", symbol: "faceid", action: unlock)
                .disabled(vault.isBusy)
                .accessibilityIdentifier("mobile-visit-unlock")
        }
    }

    private var empty: some View {
        card {
            Text("Oggi nessuna visita.").lumeRole(.recordPerson).accessibilityIdentifier("today-no-visits")
            if canPrepare {
                VisitMainAction("Prepara una visita", symbol: MobileVisitCommand.prepareAgain.symbol, action: prepare)
                    .accessibilityIdentifier("today-prepare")
            } else {
                Text("Si prepara con il Mac.").lumeRole(.recordData).foregroundStyle(PlatformColors.secondaryInk)
            }
        }
    }

    private func card(@ViewBuilder _ content: () -> some View) -> some View {
        VStack(alignment: .leading, spacing: VisitMetrics.inner, content: content)
            .foregroundStyle(PlatformColors.ink)
            .padding(VisitMetrics.inner)
            .frame(maxWidth: .infinity, alignment: .leading)
            .onVisitField()
            .padding(.vertical, 6)
    }

    @ViewBuilder
    private func visits(_ day: TodayVisits, now: Date) -> some View {
        let hidden = showsAllDone ? 0 : typeSize.isAccessibilitySize && day.next != nil ? day.done.count : day.done.count > 2 ? day.done.count - 1 : 0
        HStack(alignment: .firstTextBaseline) {
            Text(day.summary).lumeRole(.recordData).foregroundStyle(PlatformColors.secondaryInk).accessibilityIdentifier("today-summary")
            Spacer(minLength: VisitMetrics.step)
            if canPrepare {
                Button(action: prepare) { Text("Prepara una visita") }
                    .buttonStyle(LumeSecondaryButtonStyle())
                    .fixedSize()
                    .accessibilityShowsLargeContentViewer()
                    .accessibilityIdentifier("today-prepare")
            }
        }
        .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
        .frame(minHeight: LumeGeometry.rowHeight)
        if hidden > 0 {
            Button { withAnimation(.snappy) { showsAllDone = true } } label: {
                VisitMoment(time: "", isFirst: true) {
                    Text(hidden == day.done.count ? day.doneText : hidden == 1 ? "Un’altra fatta" : "Altre \(hidden) fatte")
                        .lumeRole(.recordData).foregroundStyle(PlatformColors.freshInk)
                }
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("today-more-done")
        }
        ForEach(Array(day.done.dropFirst(hidden).enumerated()), id: \.element.id) { index, visit in
            row(visit, in: day, now: now, isFirst: hidden == 0 && index == 0, isDone: true)
        }
        if let next = day.next {
            NextVisit(visit: next, opening: day.opening, warning: day.homonymWarning(for: next, at: now), now: now,
                      isFirst: day.done.isEmpty, isLast: day.following.isEmpty) { open(next) }
                .id(next.id)
        } else {
            card {
                Text(day.closing).lumeRole(.recordPerson).fixedSize(horizontal: false, vertical: true).accessibilityIdentifier("today-closing")
                if let decide, day.needsDecision {
                    VisitMainAction("Vai a Da decidere", symbol: MobileWorkspaceTab.decisions.symbolName, action: decide)
                        .accessibilityIdentifier("today-decide")
                }
            }
        }
        ForEach(day.following) { visit in
            row(visit, in: day, now: now, isLast: visit.id == day.following.last?.id)
        }
    }

    @ViewBuilder
    private func earlier(_ day: TodayVisits, now: Date) -> some View {
        if !day.earlier.isEmpty {
            Button { withAnimation(.snappy) { showsEarlier.toggle() } } label: {
                Label(day.earlier.count == 1 ? "Una visita dei giorni scorsi" : "\(day.earlier.count) visite dei giorni scorsi",
                      systemImage: showsEarlier ? "chevron.up" : "chevron.down")
                    .mobileChartRole(.action).foregroundStyle(PlatformColors.freshInk)
                    .frame(minHeight: LumeGeometry.rowHeight).contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("today-earlier")
            if showsEarlier {
                ForEach(day.earlier) { visit in
                    row(visit, in: day, now: now, isFirst: visit.id == day.earlier.first?.id, isLast: visit.id == day.earlier.last?.id,
                        isEarlier: true)
                }
            }
        }
    }

    private func row(_ visit: MobileVisitRetainedNote, in day: TodayVisits, now: Date, isFirst: Bool = false, isLast: Bool = false,
                     isDone: Bool = false, isEarlier: Bool = false) -> some View {
        Button { open(visit) } label: {
            VisitMoment(time: time(visit, isDone: isDone, isEarlier: isEarlier), ink: visit.state.ink, isFirst: isFirst, isLast: isLast) {
                Text(isDone && day.homonym(of: visit) == nil ? visit.label : visit.identity(at: now))
                    .lumeRole(isDone ? .recordData : .recordRow).foregroundStyle(PlatformColors.ink)
                    .multilineTextAlignment(.leading)
                VisitStateLabel(state: visit.state, now: now, showsInk: false).lumeRole(isDone ? .recordMeta : .recordData)
            }
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("mobile-visit-open-note")
    }

    private func time(_ visit: MobileVisitRetainedNote, isDone: Bool, isEarlier: Bool) -> String {
        let date = visit.visitDate ?? visit.updatedAt
        return isEarlier ? ClinicalDatePresentation.shortDayAndMonth.string(from: date) : isDone ? ClinicalDatePresentation.time.string(from: date) : ""
    }
}

private struct NextVisit: View {
    let visit: MobileVisitRetainedNote
    let opening: String
    let warning: String?
    let now: Date
    let isFirst: Bool
    let isLast: Bool
    let open: () -> Void

    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var contact: VisitContactRequest?
    @State private var isBroad = false

    var body: some View {
        let layout = isBroad && !typeSize.isAccessibilitySize
            ? AnyLayout(HStackLayout(alignment: .bottom, spacing: VisitMetrics.margin))
            : AnyLayout(VStackLayout(alignment: .leading, spacing: 14))
        layout {
            facts.frame(maxWidth: .infinity, alignment: .leading)
            commands.frame(maxWidth: isBroad && !typeSize.isAccessibilitySize ? 190 : .infinity)
        }
        .padding(VisitMetrics.inner)
        .frame(maxWidth: .infinity, alignment: .leading)
        .onVisitField()
        .onGeometryChange(for: Bool.self) { $0.size.width > 480 } action: { isBroad = $0 }
        .contentShape(.rect)
        .onTapGesture(perform: open)
        .padding(.vertical, 6)
        .background { VisitThreadBehind(above: !isFirst, below: !isLast) }
        .visitContacts($contact, for: visit)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("today-next")
    }

    private var facts: some View {
        VStack(alignment: .leading, spacing: 10) {
            VStack(alignment: .leading, spacing: 4) {
                (Text("\(opening)\n").foregroundStyle(PlatformColors.secondaryInk)
                    + Text(visit.identity(at: now)).foregroundStyle(PlatformColors.ink))
                    .lumeRole(.recordPerson)
                    .fixedSize(horizontal: false, vertical: true)
                    .dynamicTypeSize(...DynamicTypeSize.accessibility1)
                    .accessibilityIdentifier("today-next-person")
                if let warning {
                    Text(warning).lumeRole(.recordMeta).foregroundStyle(PlatformColors.signal(.attention))
                        .accessibilityIdentifier("today-homonym")
                }
            }
            if let address = visit.person?.address {
                Text(address).lumeRole(.recordIsland).fixedSize(horizontal: false, vertical: true)
            }
            VisitAllergyText(allergies: visit.allergies, namesOnly: typeSize.isAccessibilitySize)
                .lumeRole(.recordData)
                .fontWeight(typeSize.isAccessibilitySize ? .semibold : .regular)
            VisitStateLabel(state: visit.state, now: now).lumeRole(.recordMeta)
        }
        .foregroundStyle(PlatformColors.ink)
    }

    private var commands: some View {
        VStack(spacing: 10) {
            if typeSize.isAccessibilitySize { main }
            if hasContacts {
                Group {
                    if isBroad || typeSize.isAccessibilitySize {
                        VStack(spacing: 10) { contacts(showsSymbol: true) }
                    } else {
                        ViewThatFits(in: .horizontal) {
                            HStack(spacing: 10) { contacts(showsSymbol: true) }
                            HStack(spacing: 10) { contacts(showsSymbol: false) }
                            VStack(spacing: 10) { contacts(showsSymbol: true) }
                        }
                    }
                }
                .buttonStyle(LumeSecondaryButtonStyle())
                .dynamicTypeSize(...DynamicTypeSize.accessibility2)
            }
            if !typeSize.isAccessibilitySize { main }
        }
    }

    private var hasContacts: Bool { visit.person?.directions != nil || visit.person?.canCall == true }

    private var main: some View {
        VisitMainAction("Apri la visita", symbol: "door.left.hand.open", action: open).accessibilityIdentifier("today-open-visit")
    }

    @ViewBuilder
    private func contacts(showsSymbol: Bool) -> some View {
        if visit.person?.directions != nil {
            contactButton("Indicazioni", symbol: showsSymbol ? "arrow.triangle.turn.up.right.diamond" : nil) { contact = .directions }
                .accessibilityIdentifier("today-directions")
        }
        if visit.person?.canCall == true {
            contactButton("Chiama", symbol: showsSymbol ? "phone" : nil) { contact = .call }.accessibilityIdentifier("today-call")
        }
    }

    private func contactButton(_ title: String, symbol: String?, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 6) {
                if let symbol { Image(systemName: symbol) }
                Text(title).lineLimit(1)
            }
            .fixedSize()
            .frame(maxWidth: .infinity)
        }
        .accessibilityLabel(title)
    }
}
#endif
