#if os(iOS)
import SwiftUI

enum VisitMetrics {
    static let margin: CGFloat = 20
    static let inner: CGFloat = 16
    static let step: CGFloat = 8
    static let readableWidth: CGFloat = 640
    static let sideBySideWidth: CGFloat = 700
}

struct VisitInk: View {
    enum Kind { case waiting, fresh, dry }

    let kind: Kind

    var body: some View {
        switch kind {
        case .waiting: Capsule().fill(PlatformColors.pencil).frame(width: 10, height: 2)
        case .fresh: Circle().fill(PlatformColors.freshInk).frame(width: 11, height: 11)
        case .dry: Circle().fill(PlatformColors.ink).frame(width: 8, height: 8)
        }
    }
}

extension MobileVisitState {
    var ink: VisitInk.Kind {
        switch self {
        case .notRegistered: .fresh
        case .registered: .dry
        case .awaitingReceipt, .editedAfterRegistration, .expired, .ready: .waiting
        }
    }

    var color: Color {
        switch self {
        case .expired, .awaitingReceipt, .editedAfterRegistration: PlatformColors.signal(.attention)
        case .registered: PlatformColors.signal(.positive)
        case .notRegistered: PlatformColors.freshInk
        case .ready: PlatformColors.secondaryInk
        }
    }
}

struct VisitStateLabel: View {
    let state: MobileVisitState
    var now = Date()
    var showsInk = true

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
            if showsInk, state.ink != .waiting {
                VisitInk(kind: state.ink).alignmentGuide(.firstTextBaseline) { $0[.bottom] }
            }
            Text(state.words(at: now)).monospacedDigit().fixedSize(horizontal: false, vertical: true)
        }
        .foregroundStyle(state.color)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("mobile-visit-state")
    }
}

private struct VisitThread: View {
    var ink: VisitInk.Kind?
    var isFirst = false
    var isLast = false
    var markHeight: CGFloat

    static let width: CGFloat = 26

    var body: some View {
        ZStack(alignment: .top) {
            VStack(spacing: 0) {
                Rectangle().fill(isFirst ? Color.clear : PlatformColors.strongSeparator).frame(width: 2, height: markHeight)
                Rectangle().fill(isLast ? Color.clear : PlatformColors.strongSeparator).frame(width: 2)
            }
            if let ink {
                VisitInk(kind: ink)
                    .frame(width: Self.width, height: 18)
                    .background { Rectangle().fill(PlatformColors.groupedBackground).frame(width: 6, height: 18) }
                    .offset(y: markHeight - 9)
            }
        }
        .frame(width: Self.width)
        .accessibilityHidden(true)
    }
}

struct VisitMoment<Content: View>: View {
    let time: String
    var ink: VisitInk.Kind?
    var isFirst = false
    var isLast = false
    @ViewBuilder let content: Content

    @Environment(\.dynamicTypeSize) private var typeSize
    @ScaledMetric(relativeTo: .subheadline) private var timeWidth = 46.0
    @ScaledMetric(relativeTo: .subheadline) private var markHeight = 21.0

    var body: some View {
        HStack(alignment: .top, spacing: 0) {
            if !typeSize.isAccessibilitySize {
                timeText.frame(width: timeWidth, alignment: .trailing).padding(.top, 11)
            }
            VisitThread(ink: ink, isFirst: isFirst, isLast: isLast, markHeight: markHeight)
            VStack(alignment: .leading, spacing: 1) {
                if typeSize.isAccessibilitySize, !time.isEmpty { timeText }
                content
            }
            .padding(.vertical, 10)
            .padding(.trailing, VisitMetrics.step)
            .frame(maxWidth: .infinity, minHeight: LumeGeometry.rowHeight, alignment: .leading)
        }
        .fixedSize(horizontal: false, vertical: true)
        .contentShape(.rect)
    }

    private var timeText: some View {
        Text(time).lumeRole(.recordData).monospacedDigit().foregroundStyle(PlatformColors.secondaryInk).fixedSize()
    }
}

struct VisitThreadBehind: View {
    var above = true
    var below = true

    @Environment(\.dynamicTypeSize) private var typeSize
    @ScaledMetric(relativeTo: .subheadline) private var timeWidth = 46.0

    var body: some View {
        VStack(spacing: 0) {
            Rectangle().fill(above ? PlatformColors.strongSeparator : Color.clear)
            Rectangle().fill(below ? PlatformColors.strongSeparator : Color.clear)
        }
        .frame(width: 2)
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.leading, (typeSize.isAccessibilitySize ? 0 : timeWidth) + VisitThread.width / 2 - 1)
        .accessibilityHidden(true)
    }
}

struct VisitAllergyText: View {
    let allergies: MobileVisitAllergies
    var namesOnly = false

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            if case .list = allergies { Image(systemName: "exclamationmark.triangle.fill").imageScale(.small) }
            VStack(alignment: .leading, spacing: 2) {
                if case .list(let items) = allergies, !namesOnly {
                    ForEach(Array(items.enumerated()), id: \.offset) { _, item in
                        if let detail = item.detail {
                            Text("\(Text(item.substance).fontWeight(.semibold)): \(detail)")
                        } else {
                            Text(item.substance).fontWeight(.semibold)
                        }
                    }
                } else {
                    Text(allergies.names)
                }
            }
        }
        .foregroundStyle(color)
        .fixedSize(horizontal: false, vertical: true)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(allergies.spoken)
        .accessibilityAddTraits(.isStaticText)
        .accessibilityIdentifier("mobile-visit-allergies")
    }

    private var color: Color {
        switch allergies {
        case .list: PlatformColors.signal(.critical)
        case .noneRecorded: PlatformColors.ink
        case .unknown: PlatformColors.signal(.attention)
        }
    }
}

struct VisitAllergyStrip: View {
    let allergies: MobileVisitAllergies
    let isShort: Bool
    var limit = CGFloat.infinity
    @Binding var height: CGFloat

    var body: some View {
        Group {
            if height > limit, let count = allergies.countText {
                VStack(alignment: .leading, spacing: 0) {
                    Text(count).lumeRole(.recordLabel).monospacedDigit()
                        .foregroundStyle(PlatformColors.signal(.critical))
                        .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
                        .padding(.horizontal, VisitMetrics.inner)
                        .padding(.top, 6)
                    ScrollView { list }.scrollIndicators(.visible)
                }
                .frame(height: limit)
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(allergies.spoken)
                .accessibilityAddTraits(.isStaticText)
                .accessibilityIdentifier("mobile-visit-allergies")
            } else {
                list
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(field)
    }

    private var list: some View {
        VisitAllergyText(allergies: allergies, namesOnly: isShort)
            .lumeRole(isShort ? .recordRow : .recordText)
            .dynamicTypeSize(...(isShort ? DynamicTypeSize.accessibility2 : .accessibility5))
            .padding(.horizontal, VisitMetrics.inner)
            .padding(.vertical, isShort ? 8 : 10)
            .frame(maxWidth: .infinity, alignment: .leading)
            .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { height = $0 }
    }

    private var field: Color {
        switch allergies {
        case .list: PlatformColors.signalField(.critical)
        case .noneRecorded: PlatformColors.cardBackground
        case .unknown: PlatformColors.signalField(.attention)
        }
    }
}

struct VisitMainAction: View {
    let title: String
    let symbol: String
    let usesGlass: Bool
    let action: () -> Void

    @Environment(\.isEnabled) private var isEnabled
    @Environment(\.dynamicTypeSize) private var typeSize

    init(_ title: String, symbol: String, usesGlass: Bool = false, action: @escaping () -> Void) {
        self.title = title
        self.symbol = symbol
        self.usesGlass = usesGlass
        self.action = action
    }

    var body: some View {
        if usesGlass {
            Button(action: action) {
                Label(title, systemImage: symbol)
                    .lumeRole(.recordRow)
                    .dynamicTypeSize(typeSize)
                    .multilineTextAlignment(.center)
                    .foregroundStyle(isEnabled ? PlatformColors.onFreshInk : PlatformColors.ink)
                    .frame(maxWidth: .infinity, minHeight: 30)
            }
            .buttonStyle(.glassProminent)
            .controlSize(.large)
        } else {
            Button(action: action) {
                Label(title, systemImage: symbol)
                    .dynamicTypeSize(typeSize)
                    .multilineTextAlignment(.center)
                    .frame(maxWidth: .infinity)
            }
            .buttonStyle(LumePrimaryButtonStyle())
        }
    }
}

struct VisitBlock<Content: View>: View {
    let title: String
    var count: Int?
    @ViewBuilder let content: Content

    var body: some View {
        VStack(alignment: .leading, spacing: VisitMetrics.step) {
            HStack(spacing: 6) {
                Text(title).lumeRole(.recordIsland)
                if let count {
                    Text("\(count)").lumeRole(.recordMeta).foregroundStyle(PlatformColors.secondaryInk)
                }
            }
            .accessibilityElement(children: .combine)
            .accessibilityAddTraits(.isHeader)
            content
                .padding(VisitMetrics.inner)
                .frame(maxWidth: .infinity, alignment: .leading)
                .onVisitField()
        }
    }
}

struct VisitRows<Item: Identifiable, Row: View>: View {
    private let items: [Item]
    private let row: (Item) -> Row

    init(_ items: [Item], @ViewBuilder row: @escaping (Item) -> Row) {
        self.items = items
        self.row = row
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            ForEach(items) { item in
                VStack(alignment: .leading, spacing: 2) { row(item) }
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
                if item.id != items.last?.id { Rectangle().fill(PlatformColors.separator).frame(height: 1) }
            }
        }
    }
}

struct VisitFade: View {
    let color: Color

    static let height: CGFloat = 24

    var body: some View {
        LinearGradient(colors: [color.opacity(0), color], startPoint: .top, endPoint: .bottom)
            .frame(height: Self.height)
            .allowsHitTesting(false)
    }
}

struct VisitBarBackground: View {
    var body: some View {
        VStack(spacing: 0) {
            LinearGradient(colors: [PlatformColors.groupedBackground.opacity(0), PlatformColors.groupedBackground],
                           startPoint: .top, endPoint: .bottom).frame(height: 12)
            PlatformColors.groupedBackground
        }
        .padding(.top, -12)
        .ignoresSafeArea(edges: .bottom)
    }
}

extension View {
    func visitTouchArea() -> some View {
        frame(minWidth: 44 - 2 * VisitMetrics.step, minHeight: 32).contentShape(.rect)
    }

    func onVisitField() -> some View {
        background(PlatformColors.cardBackground, in: RoundedRectangle(cornerRadius: LumeGeometry.planeRadius, style: .continuous))
    }

    func visitContacts(_ request: Binding<VisitContactRequest?>, for visit: MobileVisitRetainedNote,
                       actions: any SystemActionsPerforming = SystemActions()) -> some View {
        modifier(VisitContacts(request: request, visit: visit, actions: actions))
    }
}

enum VisitContactRequest: Hashable { case directions, call }

private struct VisitContacts: ViewModifier {
    @Binding var request: VisitContactRequest?
    let visit: MobileVisitRetainedNote
    let actions: any SystemActionsPerforming

    func body(content: Content) -> some View {
        content.alert(title, isPresented: isPresented, presenting: request) { request in
            switch request {
            case .directions:
                if let url = visit.person?.directions { Button("Apri Mappe") { open(url) } }
            case .call:
                ForEach(visit.person?.phoneNumbers ?? [], id: \.self) { number in
                    Button("\(visit.label), \(number.written)") { open(number.url) }
                }
                ForEach(visit.person?.caregiverNumbers ?? [], id: \.self) { number in
                    Button("Persona di riferimento, \(number.written)") { open(number.url) }
                }
            }
            Button("Annulla", role: .cancel) {}
        } message: { request in
            switch request {
            case .directions: Text("Mappe riceve solo l’indirizzo.")
            case .call: if let caregiver = visit.person?.caregiver { Text("Persona di riferimento: \(caregiver)") }
            }
        }
    }

    private var title: String { request == .directions ? visit.person?.address ?? "" : "Chiama" }

    private var isPresented: Binding<Bool> {
        Binding { request != nil } set: { if !$0 { request = nil } }
    }

    private func open(_ url: URL) { Task { _ = await actions.openExternalURL(url) } }
}
#endif
