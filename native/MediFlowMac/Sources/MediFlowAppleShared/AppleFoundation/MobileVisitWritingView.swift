#if os(iOS)
import SwiftUI

struct VisitPages<Primary: View, Secondary: View>: View {
    let isWide: Bool
    @ViewBuilder let primary: Primary
    @ViewBuilder let secondary: Secondary

    @State private var width: CGFloat = 0

    var body: some View {
        #if compiler(>=6.4.2)
        if #available(iOS 27.1, *) { arranged } else { paired }
        #else
        paired
        #endif
    }

    #if compiler(>=6.4.2)
    @available(iOS 27.1, *)
    private var arranged: some View {
        ArrangementView {
            primary
                .padding(isWide ? VisitMetrics.step / 2 : 0)
                .splitArrangementLayoutRatio(idealHorizontal: isWide ? 0.46 : nil, idealVertical: isWide ? 0.42 : nil)
        } secondary: {
            Group {
                if isWide { secondary } else { Color.clear }
            }
            .padding(isWide ? VisitMetrics.step / 2 : 0)
            .splitArrangementLayoutSize(minHeight: isWide ? nil : 0, idealHeight: isWide ? nil : 0, maxHeight: isWide ? nil : 0)
        }
        .arrangementViewStyle(.split)
    }
    #endif

    private var paired: some View {
        let layout = width >= VisitMetrics.sideBySideWidth
            ? AnyLayout(HStackLayout(alignment: .top, spacing: VisitMetrics.step))
            : AnyLayout(VStackLayout(spacing: VisitMetrics.step))
        return layout {
            primary.frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
            if isWide { secondary.frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top) }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width = $0 }
    }
}

struct VisitWritingStatus: View {
    let visit: MobileVisitRetainedNote
    let error: String?

    var body: some View {
        if let error {
            Text(error)
                .foregroundStyle(PlatformColors.signal(.critical))
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityIdentifier("mobile-visit-error")
        } else if visit.status != .empty {
            VisitStateLabel(state: visit.state)
        }
    }
}

struct MobileVisitPages: View {
    let visit: MobileVisitRetainedNote
    let dossier: MobileVisitDossier?
    let isWide: Bool
    @ObservedObject var model: MobileVisitModel
    @Binding var isWriting: Bool
    @Binding var correctsDoubt: Bool
    let actions: MobileVisitActions

    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var chapter: VisitChapter?
    @State private var consults = false
    @State private var selection: TextSelection?
    @State private var isWiderThanTall = false
    @State private var height: CGFloat = 0
    @State private var pageHeight: CGFloat = 0
    @State private var allergyHeight: CGFloat = 0
    @State private var line: CGFloat = 22
    @FocusState private var isTyping: Bool

    var body: some View {
        VisitPages(isWide: isWide) {
            let layout = isLandscape
                ? AnyLayout(HStackLayout(alignment: .top, spacing: VisitMetrics.step))
                : AnyLayout(VStackLayout(spacing: VisitMetrics.step))
            layout {
                notePage
                if !isWide, let dossier { besideNote(dossier) }
            }
        } secondary: {
            if let dossier {
                MobileVisitSheetPage(visit: visit, dossier: dossier, chapter: $chapter)
            } else {
                ScrollView { VisitMissingCopy(visit: visit) }
            }
        }
        .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { height = $0 }
        .modifier(VisitPageMargins())
        .padding(.bottom, isLow && isLandscape ? VisitMetrics.step / 2 : VisitMetrics.step)
        .modifier(VisitHeader(visit: visit, status: isLow ? VisitWritingStatus(visit: visit, error: model.errorMessage) : nil))
        .prefersVisitToolbar()
        .onGeometryChange(for: Bool.self) { space in
            let edges = space.safeAreaInsets
            return space.size.width + edges.leading + edges.trailing > space.size.height + edges.top + edges.bottom
        } action: { isWiderThanTall = $0 }
        .task(id: isWriting) {
            isTyping = isWriting && (correctsDoubt || visit.doubts.isEmpty)
        }
        .onChange(of: isTyping) { _, typing in
            guard typing else { return }
            placeCursor()
            withAnimation(.smooth) {
                consults = false
                isWriting = true
            }
        }
        .onChange(of: isWide) { withAnimation(.smooth) { consults = false } }
    }

    private var text: String { model.text(for: visit.id) }
    private var isLandscape: Bool { isWiderThanTall && !isWide }
    private var isCollapsed: Bool { !isWide && !isLandscape && consults }
    private var isLow: Bool { isTyping && isLandscape || typeSize.isAccessibilitySize && (isWriting || isLandscape) }
    private var isShort: Bool { typeSize.isAccessibilitySize || !isWide && (isTyping || isLandscape) }

    private var indexFits: Bool {
        guard isWriting, !isLandscape else { return true }
        return room - allergyHeight >= LumeGeometry.rowHeight + VisitMetrics.step
    }

    private var room: CGFloat {
        (isWide ? pageHeight : height) - 2 * line - 3 * VisitMetrics.step - (isLow ? 0 : line + 20)
    }

    private var allergyLimit: CGFloat {
        guard pageHeight > 0, height > 0 else { return .infinity }
        return max(isWriting ? room : pageHeight / 2, LumeGeometry.rowHeight)
    }

    @ViewBuilder
    private func besideNote(_ dossier: MobileVisitDossier) -> some View {
        if consults {
            MobileVisitSheetPage(visit: visit, dossier: dossier, chapter: $chapter)
        } else if indexFits {
            VisitIndex(chapters: VisitChapter.available(in: dossier), isColumn: isLandscape) { wanted in
                chapter = wanted
                withAnimation(.smooth) { consults = true }
                isTyping = false
            }
            .frame(width: isLandscape ? 118 : nil)
        }
    }

    private var notePage: some View {
        VStack(spacing: 0) {
            VisitAllergyStrip(allergies: visit.shownAllergies(in: dossier), isShort: isShort,
                              limit: isCollapsed ? .infinity : allergyLimit, height: $allergyHeight)
                .dynamicTypeSize(...(isLow && isLandscape ? DynamicTypeSize.xxxLarge : .accessibility5))
            if isCollapsed {
                collapsedNote
            } else {
                if isWriting { editor } else { readOnlyNote }
                if isWriting ? !isTyping : !typeSize.isAccessibilitySize { doubts }
                if isWriting {
                    if !isLow {
                        VisitWritingStatus(visit: visit, error: model.errorMessage)
                            .lumeRole(.recordData)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(.horizontal, VisitMetrics.inner)
                            .padding(.vertical, 10)
                    }
                } else {
                    VisitCommandBar(visit: visit, actions: actions).padding(VisitMetrics.step)
                }
            }
        }
        .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { pageHeight = $0 }
        .background(PlatformColors.writing)
        .clipShape(RoundedRectangle(cornerRadius: LumeGeometry.planeRadius, style: .continuous))
        .frame(maxHeight: isCollapsed ? nil : .infinity, alignment: .top)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("mobile-visit-page")
    }

    @ViewBuilder
    private var doubts: some View {
        if !visit.doubts.isEmpty {
            VisitDoubts(doubts: visit.doubts, settle: { model.settleDoubt($0, for: visit.id) }, correct: correctDoubt)
        }
    }

    private var readOnlyNote: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 10) {
                if let message = actions.message { VisitNotice(message) }
                VisitNoteDetails(visit: visit) { model.setVisitDate($0, for: visit.id) }
                if !text.isEmpty { VisitNoteText(text: text, doubts: visit.doubts) }
                if typeSize.isAccessibilitySize {
                    doubts.clipShape(RoundedRectangle(cornerRadius: LumeGeometry.planeRadius, style: .continuous))
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, VisitMetrics.inner)
            .padding(.top, 12)
            .padding(.bottom, VisitFade.height)
        }
        .scrollEdgeEffectHidden()
        .overlay(alignment: .bottom) { VisitFade(color: PlatformColors.writing) }
        .frame(maxHeight: .infinity)
    }

    private var editor: some View {
        GeometryReader { space in
            TextEditor(text: note, selection: $selection)
                .focused($isTyping)
                .scrollContentBackground(.hidden)
                .scrollDismissesKeyboard(.interactively)
                .autocorrectionDisabled()
                .foregroundStyle(PlatformColors.ink)
                .padding(.horizontal, 11)
                .overlay(alignment: .topLeading) {
                    if text.isEmpty {
                        Text(MobileVisitCommand.write.title)
                            .foregroundStyle(PlatformColors.secondaryInk)
                            .padding(.horizontal, VisitMetrics.inner)
                            .padding(.vertical, VisitMetrics.step)
                            .allowsHitTesting(false)
                            .accessibilityHidden(true)
                    }
                }
                .accessibilityLabel("Appunto")
                .accessibilityIdentifier("mobile-visit-note")
                .frame(height: space.size.height - remainder(in: space.size.height))
                .padding(.top, min(VisitMetrics.step, remainder(in: space.size.height) / 2))
        }
        .background { LineMeasure(line: $line) }
    }

    private var collapsedNote: some View {
        Button { isTyping = true; withAnimation(.smooth) { consults = false } } label: {
            HStack(spacing: 12) {
                Text(lastWords)
                    .lumeRole(.recordText)
                    .foregroundStyle(text.isEmpty ? PlatformColors.secondaryInk : PlatformColors.ink)
                    .lineLimit(2)
                    .multilineTextAlignment(.leading)
                    .frame(maxWidth: .infinity, alignment: .leading)
                Label(MobileVisitCommand.write.shortTitle, systemImage: MobileVisitCommand.write.symbol)
                    .lumeRole(.recordRow).foregroundStyle(PlatformColors.freshInk).fixedSize()
            }
            .padding(.horizontal, VisitMetrics.inner)
            .padding(.vertical, 10)
            .frame(minHeight: LumeGeometry.rowHeight)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .dynamicTypeSize(...DynamicTypeSize.accessibility1)
        .accessibilityIdentifier("mobile-visit-back-to-note")
    }

    private var lastWords: String {
        guard let last = text.split(separator: "\n").last else { return MobileVisitCommand.write.title }
        let limit = typeSize.isAccessibilitySize ? 20 : 48
        var tail: [Substring] = []
        for word in last.split(separator: " ").reversed() {
            guard tail.joined(separator: " ").count + word.count < limit else { return "… " + tail.joined(separator: " ") }
            tail.insert(word, at: 0)
        }
        return tail.joined(separator: " ")
    }

    private var note: Binding<String> {
        Binding { text } set: { wanted in
            model.saveNote(wanted, for: visit.id)
            if text != wanted { selection = nil }
        }
    }

    private func remainder(in space: CGFloat) -> CGFloat {
        let lines = space - VisitMetrics.step
        return isTyping && lines > line ? lines.truncatingRemainder(dividingBy: line) : 0
    }

    private func correctDoubt() {
        correctsDoubt = true
        withAnimation(.smooth) { isWriting = true }
        isTyping = true
    }

    private func placeCursor() {
        Task {
            try? await Task.sleep(for: .milliseconds(80))
            if correctsDoubt, let doubt = visit.doubts.first, let range = text.range(of: doubt) {
                selection = TextSelection(range: range)
                correctsDoubt = false
                return
            }
            if case .selection(let range) = selection?.indices, range.lowerBound != text.startIndex { return }
            selection = TextSelection(insertionPoint: text.endIndex)
        }
    }
}

private struct LineMeasure: View {
    @Binding var line: CGFloat

    @State private var one: CGFloat = 0
    @State private var two: CGFloat = 0

    var body: some View {
        ZStack {
            Text("A").onGeometryChange(for: CGFloat.self) { $0.size.height } action: { one = $0 }
            Text("A\nA").onGeometryChange(for: CGFloat.self) { $0.size.height } action: { two = $0 }
        }
        .fixedSize()
        .hidden()
        .accessibilityHidden(true)
        .onChange(of: two - one) { _, step in if one > 0, step > 0 { line = step } }
    }
}

private struct VisitPageMargins: ViewModifier {
    func body(content: Content) -> some View {
        #if compiler(>=6.4.2)
        if #available(iOS 27.1, *) { content.modifier(FoldAwareMargins()) } else { content.padding(.horizontal, 12) }
        #else
        content.padding(.horizontal, 12)
        #endif
    }
}

#if compiler(>=6.4.2)
@available(iOS 27.1, *)
private struct FoldAwareMargins: ViewModifier {
    @Environment(\.toolbarVerticalEdge) private var toolbar

    func body(content: Content) -> some View {
        content
            .padding(.leading, toolbar == .leading ? 0 : 12)
            .padding(.trailing, toolbar == .trailing ? 0 : 12)
    }
}
#endif
#endif
