import SwiftUI
import XCTest
#if os(macOS)
import AppKit
#endif
@testable import MediFlowAppleShared

/* Native text storage + actual document binding; no app, DB or simulator. */
@MainActor
final class ClinicalInlineEditorSessionTests: XCTestCase {
    #if os(macOS)
    func testMacDraftNativeTextUsesNewsreader17AndFreshInk() throws {
        let attributes = ClinicalInlineAttributedText.attributes(.init(text: "Bozza sintetica"), kind: .paragraph)
        let font = try XCTUnwrap(attributes[.font] as? NSFont)
        XCTAssertEqual(font.pointSize, 17)
        XCTAssertTrue(font.fontName.contains("Newsreader"))
        let ink = try XCTUnwrap(attributes[.foregroundColor] as? NSColor)
        for (name, palette) in [(NSAppearance.Name.aqua, LumePalette.giorno), (.darkAqua, LumePalette.grafite)] {
            try XCTUnwrap(NSAppearance(named: name)).performAsCurrentDrawingAppearance {
                let actual = ink.usingColorSpace(.sRGB)!
                let expected = NSColor(palette.minerale).usingColorSpace(.sRGB)!
                XCTAssertEqual(actual.redComponent, expected.redComponent, accuracy: 0.001)
                XCTAssertEqual(actual.greenComponent, expected.greenComponent, accuracy: 0.001)
                XCTAssertEqual(actual.blueComponent, expected.blueComponent, accuracy: 0.001)
            }
        }
    }

    func testNativeSelectedWordFormattingAndUndoRestoreOriginalHTML() throws {
        let box = Box("<p>Prima parola dopo</p>")
        let controller = ClinicalInlineEditorController()
        let id = try XCTUnwrap(box.document.blocks.first?.id)
        let session = ClinicalInlineEditorSession(document: box.binding, blockID: id, controller: controller)
        let native = ClinicalNativeTextView(frame: .zero)
        session.attach(native)
        native.selection = NSRange(location: 6, length: 6)
        session.activate()
        native.inlineUndoManager.groupsByEvent = false
        native.inlineUndoManager.beginUndoGrouping()
        controller.toggle(.bold)
        native.inlineUndoManager.endUndoGrouping()
        XCTAssertEqual(box.document.renderedHTML, "<p>Prima <strong>parola</strong> dopo</p>")
        XCTAssertEqual(native.attributedContent.string, "Prima parola dopo")
        XCTAssertEqual(native.selection, NSRange(location: 6, length: 6))
        XCTAssertTrue(controller.styles.contains(.bold))
        XCTAssertEqual(ClinicalInlineAttributedText.runs(native.attributedContent), box.document.blocks[0].runs)
        native.inlineUndoManager.undo()
        XCTAssertEqual(box.document.renderedHTML, "<p>Prima parola dopo</p>")
        native.inlineUndoManager.redo()
        XCTAssertEqual(box.document.renderedHTML, "<p>Prima <strong>parola</strong> dopo</p>")
        session.detach()
    }

    func testCaretStyleChangesOnlySubsequentNativeInput() throws {
        let box = Box("<p>Alpha</p>")
        let controller = ClinicalInlineEditorController()
        let id = try XCTUnwrap(box.document.blocks.first?.id)
        let session = ClinicalInlineEditorSession(document: box.binding, blockID: id, controller: controller)
        let native = ClinicalNativeTextView(frame: .zero)
        session.attach(native)
        native.selection = NSRange(location: 5, length: 0)
        session.activate()
        controller.toggle(.italic)
        XCTAssertEqual(box.document.renderedHTML, "<p>Alpha</p>", "A caret toggle does not restyle existing text")
        native.textStorage?.append(NSAttributedString(string: " beta", attributes: native.typingStyle))
        native.selection = NSRange(location: 10, length: 0)
        session.textChanged()
        XCTAssertEqual(box.document.renderedHTML, "<p>Alpha<em> beta</em></p>")
        session.detach()
    }

    func testStyleAfterPauseFollowsTheNewBlockKind() throws {
        let box = Box("<p>Oggi</p>")
        let id = try XCTUnwrap(box.document.blocks.first?.id)
        let session = ClinicalInlineEditorSession(document: box.binding, blockID: id, controller: .init())
        let surface = CompositionSurface()
        session.attach(surface)
        defer { session.detach() }
        surface.selection = NSRange(location: 2, length: 0)
        session.synchronize(document: box.binding, enabled: false)
        box.document.setKind(id: id, kind: .heading2)
        session.synchronize(document: box.binding, enabled: false)
        let headingFont = try XCTUnwrap(ClinicalInlineAttributedText.attributes(.init(text: "Oggi"), kind: .heading2)[.font] as? NSFont)
        XCTAssertEqual(surface.typingStyle[.font] as? NSFont, headingFont)
        surface.insert("X")
        session.textChanged()
        session.synchronize(document: box.binding, enabled: true)
        surface.insert("!")
        session.textChanged()
        XCTAssertEqual(surface.attributedContent.string, "Og!gi")
        XCTAssertEqual(surface.attributedContent.attribute(.font, at: 2, effectiveRange: nil) as? NSFont, headingFont)
    }

    func testMacUndoAndRedoAreReflectedInTheBoundDiaryBeforeRelocking() throws {
        let box = Box("<p>Oggi</p>")
        let id = try XCTUnwrap(box.document.blocks.first?.id)
        let editor = ClinicalInlineTextView(document: box.binding, blockID: id, controller: .init(), identifier: "diary-undo")
        let frame = NSRect(x: 0, y: 0, width: 300, height: 100)
        let host = NSHostingView(rootView: editor)
        let window = NSWindow(contentRect: frame, styleMask: [.titled], backing: .buffered, defer: true)
        window.isReleasedWhenClosed = false
        defer { window.close() }
        window.contentView = host
        host.frame = frame
        host.layoutSubtreeIfNeeded()
        func editorField(_ view: NSView) -> ClinicalNativeTextView? {
            if let field = view as? ClinicalNativeTextView { return field }
            for child in view.subviews { if let field = editorField(child) { return field } }
            return nil
        }
        let field = try XCTUnwrap(editorField(host))
        let session = try XCTUnwrap((field.delegate as? ClinicalInlineTextView.Coordinator)?.session)
        window.makeFirstResponder(field)
        field.selection = NSRange(location: 4, length: 0)
        let manager = field.inlineUndoManager
        manager.groupsByEvent = false
        manager.beginUndoGrouping()
        field.insertText(" bene", replacementRange: NSRange(location: NSNotFound, length: 0))
        field.breakUndoCoalescing()
        manager.endUndoGrouping()
        XCTAssertEqual(box.document.renderedHTML, "<p>Oggi bene</p>")
        XCTAssertTrue(manager.canUndo)
        manager.undo()
        XCTAssertEqual(field.string, "Oggi")
        XCTAssertEqual(box.document.renderedHTML, "<p>Oggi</p>")
        session.synchronize(document: box.binding, enabled: false)
        session.synchronize(document: box.binding, enabled: true)
        XCTAssertEqual(field.string, "Oggi")
        XCTAssertTrue(manager.canRedo)
        manager.redo()
        XCTAssertEqual(field.string, "Oggi bene")
        XCTAssertEqual(box.document.renderedHTML, "<p>Oggi bene</p>")
    }

    func testMacMarkedTextRejectedAtLockReopensAtTheOriginalInsertionPoint() throws {
        for (offset, length, expected) in [(2, 0, "Og!gi"), (4, 0, "Oggi!"), (1, 2, "O!i")] {
            let box = Box("<p>Oggi</p>")
            let id = try XCTUnwrap(box.document.blocks.first?.id)
            let coordinator = ClinicalInlineTextView.Coordinator(document: box.binding, blockID: id, controller: ClinicalInlineEditorController())
            let frame = NSRect(x: 0, y: 0, width: 300, height: 100)
            let field = ClinicalNativeTextView(frame: frame)
            field.isRichText = true
            field.delegate = coordinator
            let window = NSWindow(contentRect: frame, styleMask: [.titled], backing: .buffered, defer: true)
            window.isReleasedWhenClosed = false
            window.contentView = field
            let session = coordinator.session
            session.attach(field)
            defer { session.detach(); window.close() }
            window.makeFirstResponder(field)
            field.selection = NSRange(location: offset, length: length)
            let here = NSRange(location: NSNotFound, length: 0)
            field.setMarkedText("´", selectedRange: NSRange(location: 1, length: 0), replacementRange: here)
            XCTAssertTrue(field.isComposing)
            session.synchronize(document: box.binding, enabled: false)
            field.insertText("é", replacementRange: here)
            field.unmarkText()
            XCTAssertEqual(box.document.renderedHTML, "<p>Oggi</p>")
            XCTAssertEqual(field.string, "Oggi")
            session.synchronize(document: box.binding, enabled: true)
            field.insertText("!", replacementRange: here)
            XCTAssertEqual(field.string, expected)
            XCTAssertEqual(box.document.renderedHTML, "<p>\(expected)</p>")
        }
    }

    func testRetainedNativeDelegateCannotOverwriteExternalUpdateOrReplacementUUID() throws {
        let box = Box("<p>Prima</p>")
        let controller = ClinicalInlineEditorController()
        let id = try XCTUnwrap(box.document.blocks.first?.id)
        let session = ClinicalInlineEditorSession(document: box.binding, blockID: id, controller: controller)
        let native = ClinicalNativeTextView(frame: .zero)
        session.attach(native)
        box.document.updateText(id: id, text: "Corrente")
        native.attributedContent = NSAttributedString(string: "Callback vecchia")
        session.textChanged()
        XCTAssertEqual(box.document.renderedHTML, "<p>Corrente</p>")
        XCTAssertEqual(native.attributedContent.string, "Corrente")
        box.document = .load(html: "<p>Altra voce</p>")
        native.attributedContent = NSAttributedString(string: "Non deve ricomparire")
        session.textChanged()
        XCTAssertEqual(box.document.renderedHTML, "<p>Altra voce</p>")
        XCTAssertEqual(native.attributedContent.string, "")
        XCTAssertFalse(native.isEditable)
        session.detach()
    }
    #endif

    func testFocusedEditorDefersDisablingAndChecksTheLatestState() async throws {
        let box = Box("<p>Inizio</p>")
        let id = try XCTUnwrap(box.document.blocks.first?.id)
        let session = ClinicalInlineEditorSession(document: box.binding, blockID: id, controller: ClinicalInlineEditorController())
        let surface = CompositionSurface()
        session.attach(surface)
        for reenable in [true, false] {
            surface.isEditorFocused = true
            session.synchronize(document: box.binding, enabled: false)
            XCTAssertTrue(surface.isEditorFocused)
            XCTAssertTrue(surface.isEditable)
            surface.attributedContent = NSAttributedString(string: "Tardivo")
            session.textChanged()
            XCTAssertEqual(box.document.renderedHTML, "<p>Inizio</p>")
            XCTAssertEqual(surface.attributedContent.string, "Inizio")
            session.synchronize(document: box.binding, enabled: reenable)
            await withCheckedContinuation { continuation in
                DispatchQueue.main.async { continuation.resume() }
            }
            XCTAssertEqual(surface.isEditable, reenable)
            XCTAssertEqual(surface.isEditorFocused, reenable)
            XCTAssertEqual(surface.attributedContent.string, "Inizio")
        }
        session.synchronize(document: box.binding, enabled: true)
        surface.isEditorFocused = true
        box.document = .init()
        session.synchronize(document: box.binding, enabled: true)
        XCTAssertTrue(surface.isEditorFocused)
        XCTAssertTrue(surface.isEditable)
        XCTAssertEqual(surface.attributedContent.string, "")
        surface.attributedContent = NSAttributedString(string: "Modifica della scheda precedente")
        session.textChanged()
        XCTAssertEqual(surface.attributedContent.string, "")
        await withCheckedContinuation { continuation in DispatchQueue.main.async { continuation.resume() } }
        XCTAssertFalse(surface.isEditable)
    }

    func testNextEditDoesNotBringBackTextRejectedWhileDisabled() throws {
        let box = Box("<p><strong>Oggi</strong></p>")
        let id = try XCTUnwrap(box.document.blocks.first?.id)
        let session = ClinicalInlineEditorSession(document: box.binding, blockID: id, controller: ClinicalInlineEditorController())
        let surface = CompositionSurface()
        session.attach(surface)
        surface.isEditorFocused = true
        session.synchronize(document: box.binding, enabled: false)
        surface.isComposing = true
        surface.attributedContent = NSAttributedString(string: "Tardivo")
        surface.selection = NSRange(location: 7, length: 0)
        session.textChanged()
        XCTAssertFalse(surface.isComposing)
        XCTAssertEqual(surface.selection, NSRange(location: 0, length: 0))
        session.synchronize(document: box.binding, enabled: true)
        surface.attributedContent = NSAttributedString(string: surface.attributedContent.string + "!", attributes: surface.typingStyle)
        session.textChanged()
        XCTAssertEqual(box.document.renderedHTML, "<p><strong>Oggi!</strong></p>")
        session.detach()
    }

    func testRejectedKeysPreserveSelectionAndTypingStyleUntilTheEditorIsEnabledAgain() throws {
        for (range, expected) in [
            (NSRange(location: 4, length: 0), "Oggi!"),
            (NSRange(location: 2, length: 0), "Og!gi"),
            (NSRange(location: 1, length: 2), "O!i")
        ] {
            let box = Box("<p><strong>Titolo</strong> Oggi</p>")
            let id = try XCTUnwrap(box.document.blocks.first?.id)
            let session = ClinicalInlineEditorSession(document: box.binding, blockID: id, controller: ClinicalInlineEditorController())
            let surface = CompositionSurface()
            session.attach(surface)
            surface.isEditorFocused = true
            surface.selection = NSRange(location: 7 + range.location, length: range.length)
            surface.typingStyle = surface.attributedContent.attributes(at: 7, effectiveRange: nil)
            session.synchronize(document: box.binding, enabled: false)
            for key in ["X", "Y"] {
                surface.insert(key)
                session.textChanged()
                XCTAssertEqual(surface.attributedContent.string, "Titolo Oggi")
                XCTAssertEqual(box.document.renderedHTML, "<p><strong>Titolo</strong> Oggi</p>")
            }
            session.synchronize(document: box.binding, enabled: true)
            surface.insert("!")
            session.textChanged()
            XCTAssertEqual(box.document.renderedHTML, "<p><strong>Titolo</strong> \(expected)</p>")
            session.detach()
        }
    }

    func testTextEnteredWhilePausedIsDiscardedEvenIfTheDelegateFiresAfterResume() throws {
        let box = Box("<p>Oggi</p>")
        let id = try XCTUnwrap(box.document.blocks.first?.id)
        let session = ClinicalInlineEditorSession(document: box.binding, blockID: id, controller: ClinicalInlineEditorController())
        let surface = CompositionSurface()
        session.attach(surface)
        surface.isEditorFocused = true
        surface.selection = NSRange(location: 2, length: 0)
        session.synchronize(document: box.binding, enabled: false)
        surface.insert("X")
        session.synchronize(document: box.binding, enabled: true)
        session.textChanged()
        surface.insert("!")
        session.textChanged()
        XCTAssertEqual(box.document.renderedHTML, "<p>Og!gi</p>")
        session.detach()
    }

    func testExternalUpdateUsesTheSelectionBeforeAnUnreportedKeyDuringPause() throws {
        let box = Box("<p>Oggi</p>")
        let id = try XCTUnwrap(box.document.blocks.first?.id)
        let session = ClinicalInlineEditorSession(document: box.binding, blockID: id, controller: .init())
        let surface = CompositionSurface()
        session.attach(surface)
        surface.selection = NSRange(location: 2, length: 0)
        session.synchronize(document: box.binding, enabled: false)
        surface.insert("X")
        XCTAssertTrue(box.document.updateRuns(id: id, runs: [.init(text: "Oggi sera")]))
        session.synchronize(document: box.binding, enabled: true)
        surface.insert("!")
        session.textChanged()
        XCTAssertEqual(box.document.renderedHTML, "<p>Og!gi sera</p>")
        session.detach()
    }

    func testNestedCallbackBeforeOrAfterBindingWritePreservesTheLastKey() throws {
        let box = Box("<p>A</p>")
        let id = try XCTUnwrap(box.document.blocks.first?.id)
        let session = ClinicalInlineEditorSession(document: box.binding, blockID: id, controller: ClinicalInlineEditorController())
        let surface = CompositionSurface()
        session.attach(surface)
        surface.selection = NSRange(location: 1, length: 0)
        box.beforeWrite = { box.beforeWrite = nil; session.textChanged() }
        box.afterWrite = { box.afterWrite = nil; surface.insert("C"); session.textChanged() }
        surface.insert("B")
        session.textChanged()
        XCTAssertEqual(surface.attributedContent.string, "ABC")
        XCTAssertEqual(box.document.renderedHTML, "<p>ABC</p>")
        session.detach()
    }

    func testPublishingInputCannotReenterWithThePreviousDraftAndEraseNativeText() throws {
        let box = Box("<p></p>")
        let id = try XCTUnwrap(box.document.blocks.first?.id)
        let session = ClinicalInlineEditorSession(document: box.binding, blockID: id,
                                                 controller: ClinicalInlineEditorController())
        let surface = CompositionSurface()
        session.attach(surface)
        box.beforeWrite = { session.synchronize(document: box.binding, enabled: true) }
        let expected = String(repeating: "Testo sintetico da conservare nel diario. ", count: 20)
        var typed = ""
        for character in expected {
            typed.append(character)
            surface.attributedContent = NSAttributedString(string: typed, attributes: surface.typingStyle)
            let writes = surface.storageWrites
            session.textChanged()
            XCTAssertEqual(box.document.renderedHTML, "<p>\(typed)</p>")
            XCTAssertEqual(surface.attributedContent.string, typed)
            XCTAssertEqual(surface.storageWrites, writes, "Publishing must not rewrite the native text storage")
        }
        box.beforeWrite = nil
        session.detach()
    }

    func testCompositionEchoDoesNotReplaceNativeStorageAndDisabledInputCannotPublish() throws {
        let box = Box("<p>A</p>")
        let id = try XCTUnwrap(box.document.blocks.first?.id)
        let controller = ClinicalInlineEditorController()
        let session = ClinicalInlineEditorSession(document: box.binding, blockID: id, controller: controller)
        let surface = CompositionSurface()
        session.attach(surface)
        surface.isComposing = true
        surface.attributedContent = NSAttributedString(string: "Aé", attributes: surface.typingStyle)
        session.textChanged()
        let writes = surface.storageWrites
        session.synchronize(document: box.binding, enabled: true)
        XCTAssertEqual(surface.storageWrites, writes, "SwiftUI echo must leave marked text in its native storage")
        XCTAssertTrue(surface.isComposing)
        XCTAssertEqual(box.document.renderedHTML, "<p>Aé</p>")
        session.synchronize(document: box.binding, enabled: false)
        surface.attributedContent = NSAttributedString(string: "Tentativo disabilitato")
        session.textChanged()
        XCTAssertEqual(box.document.renderedHTML, "<p>Aé</p>")
        XCTAssertEqual(surface.attributedContent.string, "Aé")
        session.detach()
    }

    func testQuickUnlockKeepsTheMarkedCharacterUntilItIsReplaced() throws {
        let box = Box("<p>Oggi</p>")
        let id = try XCTUnwrap(box.document.blocks.first?.id)
        let session = ClinicalInlineEditorSession(document: box.binding, blockID: id, controller: .init())
        let surface = CompositionSurface()
        session.attach(surface)
        defer { session.detach() }
        surface.selection = NSRange(location: 4, length: 0)
        surface.isEditorFocused = true
        surface.isComposing = true
        surface.composingRange = NSRange(location: 4, length: 1)
        surface.insert("´")
        session.textChanged()
        XCTAssertEqual(box.document.renderedHTML, "<p>Oggi´</p>")
        session.synchronize(document: box.binding, enabled: false)
        session.synchronize(document: box.binding, enabled: true)
        if surface.isComposing { surface.selection = try XCTUnwrap(surface.composingRange) }
        surface.insert("é")
        surface.finishComposition()
        session.textChanged()
        XCTAssertEqual(box.document.renderedHTML, "<p>Oggié</p>")
    }

    func testInputBeforeTheLockSurvivesButTextEnteredDuringTheLockDoesNot() throws {
        for immediate in [false, true] {
            for typedBefore in [false, true] {
                let box = Box("<p>A</p>")
                let id = try XCTUnwrap(box.document.blocks.first?.id)
                let session = ClinicalInlineEditorSession(document: box.binding, blockID: id, controller: .init())
                let surface = CompositionSurface()
                session.attach(surface)
                defer { session.detach() }
                surface.selection = NSRange(location: 1, length: 0)
                box.afterWrite = {
                    box.afterWrite = nil
                    if typedBefore { surface.insert("C"); session.textChanged() }
                    session.synchronize(document: box.binding, enabled: false)
                    surface.insert("X")
                    session.textChanged()
                    if immediate { session.synchronize(document: box.binding, enabled: true) }
                }
                surface.insert("B")
                session.textChanged()
                let expected = typedBefore ? "ABC" : "AB"
                XCTAssertEqual(surface.attributedContent.string, expected)
                XCTAssertEqual(box.document.renderedHTML, "<p>\(expected)</p>")
                session.synchronize(document: box.binding, enabled: true)
                surface.insert("!")
                session.textChanged()
                XCTAssertEqual(box.document.renderedHTML, "<p>\(expected)!</p>")
            }
        }
    }

    func testLockArrivingDuringBindingWriteRejectsTheNextKey() throws {
        let box = Box("<p>A</p>")
        let id = try XCTUnwrap(box.document.blocks.first?.id)
        let session = ClinicalInlineEditorSession(document: box.binding, blockID: id, controller: .init())
        let surface = CompositionSurface()
        session.attach(surface)
        defer { session.detach() }
        surface.selection = NSRange(location: 1, length: 0)
        box.afterWrite = { box.afterWrite = nil; session.synchronize(document: box.binding, enabled: false) }
        for key in ["B", "C"] { surface.insert(key); session.textChanged() }
        XCTAssertEqual(box.document.renderedHTML, "<p>AB</p>")
        XCTAssertEqual(surface.attributedContent.string, "AB")
    }

    func testInputDuringStyleChangeRetainsBothTheStyleAndTheKey() throws {
        let box = Box("<p>A</p>")
        let id = try XCTUnwrap(box.document.blocks.first?.id)
        let session = ClinicalInlineEditorSession(document: box.binding, blockID: id, controller: .init())
        let surface = CompositionSurface()
        session.attach(surface)
        defer { session.detach() }
        surface.selection = NSRange(location: 0, length: 1)
        box.afterWrite = {
            box.afterWrite = nil
            surface.selection = NSRange(location: 1, length: 0)
            surface.insert("C")
            session.textChanged()
        }
        session.toggle(.bold)
        XCTAssertEqual(surface.attributedContent.string, "AC")
        XCTAssertEqual(box.document.renderedHTML, "<p><strong>A</strong>C</p>")
        XCTAssertEqual(ClinicalInlineAttributedText.runs(surface.attributedContent), box.document.blocks[0].runs)
    }

    func testPlainTextBindingPreservesMixedStylesOutsideReplacedRange() throws {
        let box = Box("<p><strong>Uno</strong> due <em>tre</em></p>")
        let id = try XCTUnwrap(box.document.blocks.first?.id)
        let editor = ClinicalRichTextEditorView(document: box.binding, accessibilityPrefix: "inline-binding")
        let binding = editor.textBinding(for: id)
        binding.wrappedValue = "Uno DUE tre"
        XCTAssertEqual(binding.wrappedValue, "Uno DUE tre")
        XCTAssertEqual(box.document.renderedHTML, "<p><strong>Uno</strong> DUE <em>tre</em></p>")
    }

    @MainActor private final class Box {
        var document: ClinicalRichTextEditorDocument
        var beforeWrite: (() -> Void)?
        var afterWrite: (() -> Void)?
        init(_ html: String) { document = .load(html: html) }
        var binding: Binding<ClinicalRichTextEditorDocument> {
            Binding(get: { self.document }, set: { self.beforeWrite?(); self.document = $0; self.afterWrite?() })
        }
    }

    private final class CompositionSurface: ClinicalInlineEditingSurface {
        var storageWrites = 0
        var attributedContent = NSAttributedString(string: "") { didSet { storageWrites += 1 } }
        var selection = NSRange(location: 0, length: 0)
        var typingStyle: [NSAttributedString.Key: Any] = [:]
        func insert(_ text: String) {
            let next = NSMutableAttributedString(attributedString: attributedContent)
            next.replaceCharacters(in: selection, with: NSAttributedString(string: text, attributes: typingStyle))
            selection = NSRange(location: selection.location + text.utf16.count, length: 0)
            attributedContent = next
        }
        var isEditable = true {
            willSet { if !newValue { XCTAssertFalse(isEditorFocused) } }
        }
        var isEditorFocused = false
        func releaseEditorFocus() { isEditorFocused = false }
        var isComposing = false
        var composingRange: NSRange?
        let inlineUndoManager = UndoManager()
        func focusEditor() {}
        func finishComposition() { isComposing = false }
        func invalidateEditorSize() {}
    }
}
