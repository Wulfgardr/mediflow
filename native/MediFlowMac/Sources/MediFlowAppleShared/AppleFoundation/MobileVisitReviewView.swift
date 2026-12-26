#if os(iOS)
import SwiftUI

struct MobileVisitReviewView: View {
    let visit: MobileVisitRetainedNote
    let dossier: MobileVisitDossier?
    let isLive: Bool
    let change: String?
    let message: String?
    let text: String
    let isWide: Bool
    let isWorking: Bool
    let setDate: (Date) -> Void
    let settle: (String) -> Void
    let correct: () -> Void
    let register: (Bool) -> Void

    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var isRead = false
    @State private var noteEnd: CGFloat = .infinity
    @State private var barTop: CGFloat = 0
    @State private var chapter: VisitChapter?

    private static let space = "mobile-visit-review"

    var body: some View {
        ScrollViewReader { reader in
            VisitPages(isWide: isWide) {
                page
                    .safeAreaBar(edge: .bottom, spacing: 0) {
                        bar { withAnimation(.smooth) { reader.scrollTo("note-end", anchor: .bottom) } }
                            .padding(.horizontal, VisitMetrics.margin)
                            .padding(.vertical, VisitMetrics.step)
                            .onGeometryChange(for: CGFloat.self) { $0.frame(in: .named(Self.space)).minY } action: { measure(bar: $0) }
                            .background { VisitBarBackground() }
                    }
                    .coordinateSpace(.named(Self.space))
            } secondary: {
                if let dossier { MobileVisitSheetPage(visit: visit, dossier: dossier, isLive: isLive, chapter: $chapter) }
            }
        }
        .modifier(VisitHeader(visit: visit, allergies: visit.shownAllergies(in: dossier)))
        .prefersVisitToolbar()
        .onChange(of: text) { readAgain() }
        .onChange(of: typeSize) { readAgain() }
    }

    private var page: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: VisitMetrics.margin) {
                if let message { VisitNotice(message) }
                if let change { Text(change).lumeRole(.recordIsland).accessibilityIdentifier("mobile-visit-status") }
                VisitNoteCard(visit: visit, text: text, setDate: setDate)
                    .onGeometryChange(for: CGFloat.self) { $0.frame(in: .named(Self.space)).maxY } action: { measure(note: $0) }
                    .id("note-end")
                if !isWide, let dossier { MobileVisitSheet(visit: visit, dossier: dossier, isLive: isLive) }
            }
            .foregroundStyle(PlatformColors.ink)
            .frame(maxWidth: VisitMetrics.readableWidth)
            .padding(.horizontal, isWide ? VisitMetrics.step : VisitMetrics.margin)
            .padding(.vertical, 12)
            .frame(maxWidth: .infinity)
        }
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { _ in readAgain() }
        .accessibilityIdentifier("mobile-visit-review-page")
    }

    private var allInView: Bool { noteEnd.isFinite && barTop > 0 && noteEnd <= barTop + VisitMetrics.step }

    private func readAgain() {
        isRead = false
        measure()
    }

    private func measure(note: CGFloat? = nil, bar: CGFloat? = nil) {
        if let note { noteEnd = note }
        if let bar { barTop = bar }
        guard !isRead, allInView else { return }
        Task {
            try? await Task.sleep(for: .milliseconds(300))
            if allInView { isRead = true }
        }
    }

    @ViewBuilder
    private func bar(_ readOn: @escaping () -> Void) -> some View {
        if isWorking {
            ProgressView("Registro nel diario").frame(maxWidth: .infinity, minHeight: 50)
                .accessibilityIdentifier("mobile-visit-registering")
        } else if isRead, !visit.doubts.isEmpty {
            VisitDoubts(doubts: visit.doubts, settle: settle, correct: correct)
                .clipShape(RoundedRectangle(cornerRadius: LumeGeometry.planeRadius, style: .continuous))
        } else {
            ViewThatFits(in: .horizontal) {
                HStack(spacing: VisitMetrics.inner) {
                    consequence("Entra nel diario.\nLe terapie non cambiano.").fixedSize()
                    commands(readOn).frame(minWidth: 290)
                }
                VStack(alignment: .leading, spacing: 10) {
                    consequence("Entra nel diario. Le terapie non cambiano.").fixedSize(horizontal: false, vertical: true)
                    commands(readOn)
                }
            }
        }
    }

    private func consequence(_ words: String) -> some View {
        Text(words).lumeRole(.recordData).foregroundStyle(PlatformColors.ink).dynamicTypeSize(...DynamicTypeSize.accessibility2)
    }

    private func commands(_ readOn: @escaping () -> Void) -> some View {
        GlassEffectContainer(spacing: 10) {
            HStack(spacing: 10) {
                Button(action: correct) {
                    Label(MobileVisitCommand.reopen.shortTitle, systemImage: MobileVisitCommand.reopen.symbol)
                        .lumeRole(.recordText).dynamicTypeSize(...DynamicTypeSize.xxxLarge)
                        .foregroundStyle(PlatformColors.freshInk).lineLimit(1).fixedSize().frame(minHeight: 30)
                }
                .buttonStyle(.glass)
                .controlSize(.large)
                .accessibilityLabel(MobileVisitCommand.reopen.title)
                .accessibilityIdentifier("mobile-visit-correct")
                if isRead {
                    VisitMainAction("Registra", symbol: "checkmark", usesGlass: true) { register(isRead) }
                        .accessibilityIdentifier("mobile-visit-register")
                } else {
                    VisitMainAction("Leggi il resto", symbol: "arrow.down", usesGlass: true, action: readOn)
                        .opacity(allInView ? 0 : 1)
                        .accessibilityIdentifier("mobile-visit-read-on")
                }
            }
        }
        .modifier(WordsOnly(isActive: typeSize.isAccessibilitySize))
        .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
    }
}

private struct WordsOnly: ViewModifier {
    let isActive: Bool

    func body(content: Content) -> some View {
        if isActive { content.labelStyle(.titleOnly) } else { content }
    }
}
#endif
