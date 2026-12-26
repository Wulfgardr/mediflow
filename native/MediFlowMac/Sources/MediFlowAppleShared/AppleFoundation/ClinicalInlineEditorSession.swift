import SwiftUI
import MediFlowCore
#if os(macOS)
import AppKit
#else
import UIKit
#endif

/* The coordinator owns selection/typing only. The bound document owns text. */
@MainActor
final class ClinicalInlineEditorController: ObservableObject {
    @Published private(set) var focusedBlockID: UUID?
    @Published private(set) var styles: Set<ClinicalInlineStyle> = []
    private var action: ((ClinicalInlineStyle) -> Void)?
    private var focusActions: [UUID: () -> Void] = [:]

    func register(id: UUID, focus: @escaping () -> Void) { focusActions[id] = focus }
    func unregister(id: UUID) { focusActions[id] = nil }
    func focus(_ id: UUID) { focusActions[id]?() }

    func activate(id: UUID, action: @escaping (ClinicalInlineStyle) -> Void) {
        if focusedBlockID != id { focusedBlockID = id }
        self.action = action
    }

    func update(id: UUID, styles: Set<ClinicalInlineStyle>) {
        if focusedBlockID == id, self.styles != styles { self.styles = styles }
    }

    func detach(id: UUID) {
        guard focusedBlockID == id else { return }
        focusedBlockID = nil
        styles = []
        action = nil
    }

    func toggle(_ style: ClinicalInlineStyle) { action?(style) }
}

@MainActor
protocol ClinicalInlineEditingSurface: AnyObject {
    var attributedContent: NSAttributedString { get set }
    var selection: NSRange { get set }
    var typingStyle: [NSAttributedString.Key: Any] { get set }
    var isEditable: Bool { get set }
    var isComposing: Bool { get }
    var composingRange: NSRange? { get }
    var inlineUndoManager: UndoManager { get }
    func focusEditor()
    var isEditorFocused: Bool { get }
    func releaseEditorFocus()
    func finishComposition()
    func invalidateEditorSize()
}

@MainActor
enum ClinicalInlineAttributedText {
    private static func key(_ style: ClinicalInlineStyle) -> NSAttributedString.Key {
        NSAttributedString.Key("MediFlow.inline." + style.rawValue)
    }

    static func attributes(
        _ run: ClinicalRichTextTextRun, kind: ClinicalRichTextEditorBlock.EditableKind
    ) -> [NSAttributedString.Key: Any] {
        #if os(macOS)
        let size: CGFloat = kind == .heading2 ? 26 : kind == .heading3 ? 22 : 17
        _ = LumeTypography.voice(size)
        let base = NSFont(name: "Newsreader16pt-Regular", size: size) ?? NSFont.systemFont(ofSize: size)
        var traits = base.fontDescriptor.symbolicTraits
        if run.isBold { traits.insert(.bold) }
        if run.isItalic { traits.insert(.italic) }
        let font = NSFont(descriptor: base.fontDescriptor.withSymbolicTraits(traits), size: size) ?? base
        let color = NSColor(PlatformColors.freshInk)
        #else
        let size: CGFloat = kind == .heading2 ? 26 : kind == .heading3 ? 22 : 17
        let base = UIFontMetrics(forTextStyle: .body).scaledFont(for: .systemFont(ofSize: size))
        var traits = base.fontDescriptor.symbolicTraits
        if run.isBold { traits.insert(.traitBold) }
        if run.isItalic { traits.insert(.traitItalic) }
        let font = UIFont(descriptor: base.fontDescriptor.withSymbolicTraits(traits) ?? base.fontDescriptor, size: 0)
        let color = UIColor.label
        #endif
        var attributes: [NSAttributedString.Key: Any] = [
            .font: font, .foregroundColor: color,
            .underlineStyle: run.isUnderlined ? NSUnderlineStyle.single.rawValue : 0,
            .strikethroughStyle: run.isStruckThrough ? NSUnderlineStyle.single.rawValue : 0
        ]
        for style in ClinicalInlineStyle.allCases { attributes[key(style)] = style.isApplied(to: run) }
        return attributes
    }

    static func string(
        _ runs: [ClinicalRichTextTextRun], kind: ClinicalRichTextEditorBlock.EditableKind
    ) -> NSAttributedString {
        let result = NSMutableAttributedString(string: "")
        for run in runs { result.append(NSAttributedString(string: run.text, attributes: attributes(run, kind: kind))) }
        return result
    }

    static func run(text: String, attributes: [NSAttributedString.Key: Any]) -> ClinicalRichTextTextRun {
        #if os(macOS)
        let traits = (attributes[.font] as? NSFont)?.fontDescriptor.symbolicTraits
        let bold = traits?.contains(.bold) ?? false
        let italic = traits?.contains(.italic) ?? false
        #else
        let traits = (attributes[.font] as? UIFont)?.fontDescriptor.symbolicTraits
        let bold = traits?.contains(.traitBold) ?? false
        let italic = traits?.contains(.traitItalic) ?? false
        #endif
        return ClinicalRichTextTextRun(
            text: text,
            isBold: attributes[key(.bold)] as? Bool ?? bold,
            isItalic: attributes[key(.italic)] as? Bool ?? italic,
            isUnderlined: attributes[key(.underline)] as? Bool ?? ((attributes[.underlineStyle] as? Int ?? 0) != 0),
            isStruckThrough: attributes[key(.strikethrough)] as? Bool ?? ((attributes[.strikethroughStyle] as? Int ?? 0) != 0)
        )
    }

    static func runs(_ string: NSAttributedString) -> [ClinicalRichTextTextRun] {
        var result: [ClinicalRichTextTextRun] = []
        string.enumerateAttributes(in: NSRange(location: 0, length: string.length)) { attributes, range, _ in
            result.append(run(text: (string.string as NSString).substring(with: range), attributes: attributes))
        }
        return ClinicalInlineEditing.coalesced(result)
    }
}

@MainActor
final class ClinicalInlineEditorSession {
    private var document: Binding<ClinicalRichTextEditorDocument>
    let blockID: UUID
    private let controller: ClinicalInlineEditorController
    private weak var surface: (any ClinicalInlineEditingSurface)?
    private var snapshot: [ClinicalRichTextTextRun]?
    private var kind: ClinicalRichTextEditorBlock.EditableKind = .paragraph
    private var applying = false
    private var publishing = false
    private var inputDuringPublish: [ClinicalRichTextTextRun]?
    private var paused: (selection: NSRange, style: [NSAttributedString.Key: Any])?
    private var editingEnabled: Bool { paused == nil }
    private var disabling = false

    private func setEditing(_ enabled: Bool, on surface: any ClinicalInlineEditingSurface) {
        if enabled { paused = nil }
        else if editingEnabled {
            var selection = surface.selection
            if let marked = surface.composingRange, let snapshot = inputDuringPublish ?? snapshot {
                let original = ClinicalInlineEditing.plainText(snapshot)
                let content = surface.attributedContent
                if content.string != original {
                    selection = NSRange(location: marked.location, length: max(0, original.utf16.count + marked.length - content.length))
                }
            }
            paused = (selection, surface.typingStyle)
        }
        guard surface.isEditable != enabled else { return }
        if !enabled, disabling || surface.isEditorFocused {
            guard !disabling else { return }
            disabling = true
            DispatchQueue.main.async { [weak self, weak surface] in
                guard let self else { return }
                defer { self.disabling = false }
                guard !self.editingEnabled, let surface, self.surface === surface else { return }
                surface.releaseEditorFocus()
                guard !self.editingEnabled, self.surface === surface else { return }
                surface.isEditable = false
            }
        } else {
            surface.isEditable = enabled
        }
    }

    init(document: Binding<ClinicalRichTextEditorDocument>, blockID: UUID, controller: ClinicalInlineEditorController) {
        self.document = document
        self.blockID = blockID
        self.controller = controller
    }

    func attach(_ surface: any ClinicalInlineEditingSurface) {
        self.surface = surface
        controller.register(id: blockID) { [weak surface] in surface?.focusEditor() }
        synchronize(document: document, enabled: true)
    }

    func synchronize(document: Binding<ClinicalRichTextEditorDocument>, enabled: Bool) {
        guard let surface else { self.document = document; return }
        if publishing, let accepted = inputDuringPublish ?? snapshot {
            display(accepted, changed: false, enabled: enabled, on: surface)
            return
        }
        self.document = document
        guard let block = document.wrappedValue.blocks.first(where: { $0.id == blockID }),
              let blockRuns = block.runs, let currentKind = block.editableKind else {
            applying = true
            setEditing(false, on: surface)
            surface.finishComposition()
            surface.attributedContent = NSAttributedString(string: "")
            surface.inlineUndoManager.removeAllActions()
            applying = false
            snapshot = nil
            return
        }
        let current = ClinicalInlineEditing.coalesced(blockRuns)
        let changed = current != snapshot || kind != currentKind
        snapshot = current
        kind = currentKind
        display(current, changed: changed, enabled: enabled, on: surface)
    }

    private func display(_ current: [ClinicalRichTextTextRun], changed: Bool, enabled: Bool, on surface: any ClinicalInlineEditingSurface) {
        let resume = changed ? nil : paused
        setEditing(enabled, on: surface)
        if changed || (resume != nil && ClinicalInlineAttributedText.runs(surface.attributedContent) != current) {
            applying = true
            let range = resume?.selection ?? surface.selection
            surface.finishComposition()
            surface.attributedContent = ClinicalInlineAttributedText.string(current, kind: kind)
            surface.selection = ClinicalInlineEditing.valid(range, in: current) ? range : NSRange(location: 0, length: 0)
            surface.typingStyle = resume?.style ?? ClinicalInlineAttributedText.attributes(current.first ?? ClinicalRichTextTextRun(text: ""), kind: kind)
            if !enabled { paused = (surface.selection, surface.typingStyle) }
            surface.inlineUndoManager.removeAllActions()
            surface.invalidateEditorSize()
            applying = false
        }
    }

    func activate() {
        guard currentRuns() != nil else { return }
        controller.activate(id: blockID) { [weak self] style in self?.toggle(style) }
        selectionChanged()
    }

    func selectionChanged() {
        guard !applying, let surface, let current = currentRuns() else { return }
        let runs = surface.selection.length == 0
            ? [ClinicalInlineAttributedText.run(text: "", attributes: surface.typingStyle)]
            : ClinicalInlineEditing.slice(current, range: surface.selection)
        let styles = Set(ClinicalInlineStyle.allCases.filter { style in
            !runs.isEmpty && runs.allSatisfy { style.isApplied(to: $0) }
        })
        controller.update(id: blockID, styles: styles)
    }

    func textChanged() {
        guard !applying, let surface else { return }
        guard editingEnabled, surface.isEditable else {
            synchronize(document: document, enabled: false)
            return
        }
        let runs = ClinicalInlineAttributedText.runs(surface.attributedContent)
        if publishing { inputDuringPublish = runs; return }
        // A removed/replaced document or external edit wins over a retained delegate.
        guard publish(runs) else { synchronize(document: document, enabled: editingEnabled); return }
        // Publishing marked text does not rewrite the native text storage. Echo
        // updates see the same snapshot, preserving IME/dictation composition.
        surface.invalidateEditorSize()
        selectionChanged()
    }

    func toggle(_ style: ClinicalInlineStyle) {
        guard editingEnabled, !applying, let surface, surface.isEditable, !surface.isComposing,
              let current = currentRuns(), current == snapshot,
              ClinicalInlineEditing.valid(surface.selection, in: current) else { return }
        if surface.selection.length == 0 {
            var typing = ClinicalInlineAttributedText.run(text: "", attributes: surface.typingStyle)
            style.apply(!style.isApplied(to: typing), to: &typing)
            surface.focusEditor()
            surface.typingStyle = ClinicalInlineAttributedText.attributes(typing, kind: kind)
            selectionChanged()
            return
        }
        guard let edited = ClinicalInlineEditing.toggling(style, in: current, range: surface.selection) else { return }
        replace(edited, undo: current, selection: surface.selection)
        surface.focusEditor()
    }

    private func replace(_ runs: [ClinicalRichTextTextRun], undo: [ClinicalRichTextTextRun], selection: NSRange) {
        guard let surface, publish(runs, selection: selection) else { return }
        surface.inlineUndoManager.registerUndo(withTarget: self) { target in
            MainActor.assumeIsolated {
                guard target.currentRuns() == ClinicalInlineEditing.coalesced(runs) else { return }
                target.replace(undo, undo: runs, selection: selection)
            }
        }
        selectionChanged()
    }

    private func currentRuns() -> [ClinicalRichTextTextRun]? {
        document.wrappedValue.blocks.first(where: { $0.id == blockID })?.runs.map(ClinicalInlineEditing.coalesced)
    }

    private func publish(_ runs: [ClinicalRichTextTextRun], selection: NSRange? = nil) -> Bool {
        guard editingEnabled, !publishing, let snapshot, let surface else { return false }
        var current = document.wrappedValue
        guard current.updateRuns(id: blockID, runs: runs, expecting: snapshot) else { return false }
        if let selection {
            applying = true
            surface.attributedContent = ClinicalInlineAttributedText.string(runs, kind: kind)
            surface.selection = selection
            surface.invalidateEditorSize()
            applying = false
        }
        self.snapshot = ClinicalInlineEditing.coalesced(runs)
        publishing = true
        defer { publishing = false; inputDuringPublish = nil }
        while true {
            inputDuringPublish = nil
            document.wrappedValue = current
            guard let accepted = inputDuringPublish, accepted != self.snapshot else { return true }
            current = document.wrappedValue
            guard self.surface === surface, current.updateRuns(id: blockID, runs: accepted, expecting: self.snapshot) else { return false }
            self.snapshot = accepted
        }
    }

    func detach() {
        surface?.inlineUndoManager.removeAllActions()
        surface = nil
        controller.unregister(id: blockID)
        controller.detach(id: blockID)
    }
}
