import SwiftUI
import MediFlowCore

/* Native inline text selection; the same document is rendered before sealing. */
struct ClinicalRichTextEditorView: View {
    @Binding var document: ClinicalRichTextEditorDocument
    let accessibilityPrefix: String
    var minimumTextHeight: CGFloat = 44
    var writingSurface: WritingSurface?
    @StateObject private var inlineEditor = ClinicalInlineEditorController()

    struct WritingSurface {
        static let textInset: CGFloat = 8
        let prompt: String
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if document.blocks.isEmpty {
                Text("Nessun contenuto. Aggiungi un blocco dalla barra sotto.")
                    .lumeRole(.recordMeta, mac: .caption2)
                    .foregroundStyle(.recordSecondary)
                    .accessibilityIdentifier("\(accessibilityPrefix)-empty-state")
            } else {
                ForEach(document.blocks) { block in
                    if let kind = block.editableKind {
                        editableBlockRow(block, kind: kind)
                    } else {
                        preservedBlockRow(block)
                    }
                }
            }
            addBlockToolbar
        }
    }

    private func preservedBlockRow(_ block: ClinicalRichTextEditorBlock) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(alignment: .firstTextBaseline) {
                Label("Contenuto preservato", systemImage: "lock.doc")
                    .lumeRole(.recordLabel, mac: .caption2.weight(.semibold))
                    .foregroundStyle(LumePalette.warning)
                Spacer(minLength: 8)
                Button(role: .destructive) {
                    document.removeBlock(id: block.id)
                } label: {
                    Image(systemName: "trash").frame(minWidth: 44, minHeight: 44)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Rimuovi blocco preservato")
                .accessibilityIdentifier("\(accessibilityPrefix)-preserved-remove-\(block.id.uuidString)")
            }
            Text(block.preservedPreviewText ?? "")
                .lumeRole(.recordMeta, mac: .caption)
                .foregroundStyle(.recordSecondary)
                .textSelection(.enabled)
            Text("Struttura non modificabile qui: resta invariata finché non la rimuovi.")
                .lumeRole(.recordMeta, mac: .caption2)
                .foregroundStyle(.recordSecondary)
        }
        .padding(8)
        .background(PlatformColors.cardBackground, in: RoundedRectangle(cornerRadius: ClinicalChartMetrics.fieldRadius))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("\(accessibilityPrefix)-preserved-block")
    }

    private func editableBlockRow(
        _ block: ClinicalRichTextEditorBlock, kind: ClinicalRichTextEditorBlock.EditableKind
    ) -> some View {
        let isFocused = inlineEditor.focusedBlockID == block.id
        return VStack(alignment: .leading, spacing: 4) {
            if isFocused, writingSurface == nil { formatToolbar(block, kind: kind) }
            inlineText(block)
            if isFocused, writingSurface != nil { formatToolbar(block, kind: kind) }
        }
        .padding(writingSurface == nil ? 10 : 0)
        .padding(.leading, CGFloat(min(block.containers.filter {
            switch $0 { case .blockquote, .list: true; case .listItem: false }
        }.count, 5)) * 12)
        .background {
            if writingSurface == nil {
                RoundedRectangle(cornerRadius: ClinicalChartMetrics.fieldRadius, style: .continuous)
                    .fill(PlatformColors.cardBackground)
            }
        }
        .overlay {
            if writingSurface == nil {
                RoundedRectangle(cornerRadius: ClinicalChartMetrics.fieldRadius, style: .continuous)
                    .strokeBorder(PlatformColors.strongSeparator, lineWidth: 1)
            }
        }
        .overlay {
            if isFocused, writingSurface == nil {
                RoundedRectangle(cornerRadius: ClinicalChartMetrics.fieldRadius + 3, style: .continuous)
                    .stroke(PlatformColors.freshInk, lineWidth: 2)
                    .padding(-3)
                    .allowsHitTesting(false)
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("\(accessibilityPrefix)-block-\(block.id.uuidString)")
    }

    private func formatToolbar(
        _ block: ClinicalRichTextEditorBlock, kind: ClinicalRichTextEditorBlock.EditableKind
    ) -> some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                kindMenu(block: block, currentKind: kind)
                styleToggle(.bold, symbol: "bold", label: "Grassetto", block: block)
                styleToggle(.italic, symbol: "italic", label: "Corsivo", block: block)
                styleToggle(.underline, symbol: "underline", label: "Sottolineato", block: block)
                styleToggle(.strikethrough, symbol: "strikethrough", label: "Barrato", block: block)
                indentButton(increase: false, block: block)
                indentButton(increase: true, block: block)
                Button(role: .destructive) {
                    document.removeBlock(id: block.id)
                } label: {
                    Image(systemName: "trash").frame(minWidth: 44, minHeight: 44)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Rimuovi blocco")
                .accessibilityIdentifier("\(accessibilityPrefix)-remove-\(block.id.uuidString)")
            }
            .fixedSize(horizontal: true, vertical: false)
        }
        .accessibilityIdentifier("\(accessibilityPrefix)-format-toolbar")
    }

    private func inlineText(_ block: ClinicalRichTextEditorBlock) -> some View {
        let isFirst = block.id == document.blocks.first?.id
        let minimumHeight = isFirst ? minimumTextHeight : 44
        #if os(iOS)
        let text = ClinicalInlineTextView(
            document: $document, blockID: block.id, controller: inlineEditor,
            identifier: "\(accessibilityPrefix)-text-\(block.id.uuidString)",
            minimumHeight: minimumHeight, usesWritingSurfaceInsets: writingSurface != nil,
            takesFocusWhenShown: writingSurface != nil && isFirst
        )
        #else
        let text = ClinicalInlineTextView(
            document: $document, blockID: block.id, controller: inlineEditor,
            identifier: "\(accessibilityPrefix)-text-\(block.id.uuidString)",
            minimumHeight: minimumHeight
        )
        #endif
        return text
            .frame(minHeight: minimumHeight, alignment: .top)
            .background {
                if writingSurface != nil {
                    Color.clear.contentShape(Rectangle()).onTapGesture { inlineEditor.focus(block.id) }
                        .accessibilityHidden(true)
                }
            }
            .overlay(alignment: .topLeading) {
                if let writingSurface, isFirst, document.isEffectivelyEmpty, document.blocks.count == 1 {
                    Text(writingSurface.prompt)
                        .lumeRole(.recordText, mac: .body)
                        .foregroundStyle(PlatformColors.secondaryInk)
                        .padding(.top, WritingSurface.textInset)
                        .allowsHitTesting(false)
                        .accessibilityHidden(true)
                }
            }
    }

    // Kept for existing callers/tests. Every access resolves the current UUID;
    // the native attributed editor uses the same rule through its session.
    func textBinding(for blockID: UUID) -> Binding<String> {
        Binding(
            get: {
                guard let runs = document.blocks.first(where: { $0.id == blockID })?.runs else { return "" }
                return ClinicalInlineEditing.plainText(runs)
            },
            set: { document.updateText(id: blockID, text: $0) }
        )
    }

    private func kindMenu(block: ClinicalRichTextEditorBlock, currentKind: ClinicalRichTextEditorBlock.EditableKind) -> some View {
        Menu {
            ForEach(ClinicalRichTextEditorBlock.EditableKind.allCases, id: \.self) { kind in
                Button(Self.label(for: kind)) { document.setKind(id: block.id, kind: kind) }
            }
        } label: {
            Label(Self.label(for: currentKind), systemImage: "textformat")
                .lumeRole(.recordMeta, mac: .caption)
                .frame(minWidth: 44, minHeight: 44)
        }
        .accessibilityIdentifier("\(accessibilityPrefix)-kind-\(block.id.uuidString)")
    }

    private func styleToggle(_ style: ClinicalInlineStyle, symbol: String, label: String, block: ClinicalRichTextEditorBlock) -> some View {
        Button { inlineEditor.toggle(style) } label: {
            Image(systemName: symbol)
                .foregroundStyle(inlineEditor.styles.contains(style) ? PlatformColors.freshInk : PlatformColors.secondaryInk)
                .frame(minWidth: 44, minHeight: 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label)
        .accessibilityValue(inlineEditor.styles.contains(style) ? "Attivo" : "Non uniforme o disattivo")
        .accessibilityHint("Applica alla selezione o al testo che scriverai.")
        .accessibilityIdentifier("\(accessibilityPrefix)-\(style.rawValue)-\(block.id.uuidString)")
    }

    func changeIndent(for blockID: UUID, increase: Bool) {
        if increase { document.increaseIndent(id: blockID) }
        else { document.decreaseIndent(id: blockID) }
    }

    private func indentButton(increase: Bool, block: ClinicalRichTextEditorBlock) -> some View {
        Button {
            changeIndent(for: block.id, increase: increase)
        } label: {
            Image(systemName: increase ? "increase.indent" : "decrease.indent")
                .frame(minWidth: 44, minHeight: 44)
        }
        .buttonStyle(.plain)
        .disabled(increase ? !document.canIncreaseIndent(id: block.id) : !document.canDecreaseIndent(id: block.id))
        .accessibilityLabel(increase ? "Aumenta rientro" : "Riduci rientro")
        .accessibilityHint("Applica al blocco corrente e alle sue eventuali sottovoci.")
        .accessibilityIdentifier("\(accessibilityPrefix)-\(increase ? "indent" : "outdent")-\(block.id.uuidString)")
    }

    private var addBlockToolbar: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                addBlockButton(kind: .paragraph, label: "Paragrafo", systemImage: "paragraphsign")
                addBlockButton(kind: .heading2, label: "H2", systemImage: "textformat.size.larger")
                addBlockButton(kind: .heading3, label: "H3", systemImage: "textformat.size")
                addBlockButton(kind: .bulletItem, label: "Elenco", systemImage: "list.bullet")
                addBlockButton(kind: .numberedItem, label: "Numerato", systemImage: "list.number")
                addBlockButton(kind: .blockquote, label: "Citazione", systemImage: "quote.opening")
            }
            .fixedSize(horizontal: true, vertical: false)
            .padding(.vertical, 2)
        }
        .lumeRole(.recordMeta, mac: .caption)
    }

    private func addBlockButton(kind: ClinicalRichTextEditorBlock.EditableKind, label: String, systemImage: String) -> some View {
        Button { document.appendNewBlock(kind: kind) } label: {
            Label(label, systemImage: systemImage)
                .lineLimit(1)
                .fixedSize(horizontal: true, vertical: false)
                .frame(minHeight: 44)
        }
        #if os(iOS)
        .buttonStyle(LumeSecondaryButtonStyle())
        #else
        .buttonStyle(.bordered)
        #endif
        .accessibilityIdentifier("\(accessibilityPrefix)-add-\(Self.identifierSuffix(for: kind))")
    }

    private static func label(for kind: ClinicalRichTextEditorBlock.EditableKind) -> String {
        switch kind {
        case .paragraph: "Paragrafo"
        case .heading2: "Titolo (H2)"
        case .heading3: "Sottotitolo (H3)"
        case .bulletItem: "Elenco puntato"
        case .numberedItem: "Elenco numerato"
        case .blockquote: "Citazione"
        }
    }

    private static func identifierSuffix(for kind: ClinicalRichTextEditorBlock.EditableKind) -> String {
        switch kind {
        case .paragraph: "paragraph"
        case .heading2: "heading2"
        case .heading3: "heading3"
        case .bulletItem: "bullet-item"
        case .numberedItem: "numbered-item"
        case .blockquote: "blockquote"
        }
    }
}

// MARK: - Attachment references picker (D4, ADR 0076 Classe B)

struct EntryAttachmentReferencePicker: View {
    let attachments: [HomeBaseAttachmentSummary]
    @Binding var selectedIds: Set<String>
    let accessibilityPrefix: String

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .firstTextBaseline) {
                Label("Allegati", systemImage: "paperclip")
                    .lumeRole(.recordLabel, mac: .caption.weight(.semibold))
                Spacer(minLength: 8)
                if !selectedIds.isEmpty {
                    Button("Rimuovi tutti") { selectedIds = [] }
                        .lumeRole(.recordMeta, mac: .caption2)
                        .accessibilityIdentifier("\(accessibilityPrefix)-clear")
                }
            }
            if attachments.isEmpty {
                Text("Nessun documento caricato per questo paziente da referenziare. Apri la sezione Documenti per caricarne uno.")
                    .lumeRole(.recordMeta, mac: .caption2)
                    .foregroundStyle(.recordSecondary)
                    .accessibilityIdentifier("\(accessibilityPrefix)-empty-state")
            } else {
                ForEach(attachments) { attachment in
                    Toggle(isOn: Binding(
                        get: { selectedIds.contains(attachment.id) },
                        set: { isOn in
                            if isOn { selectedIds.insert(attachment.id) } else { selectedIds.remove(attachment.id) }
                        }
                    )) {
                        VStack(alignment: .leading, spacing: 1) {
                            Text(attachment.name.isEmpty ? "Documento senza nome" : attachment.name)
                                .lumeRole(.recordMeta, mac: .caption)
                            Text(attachment.type)
                                .lumeRole(.recordMeta, mac: .caption2)
                                .foregroundStyle(.recordSecondary)
                        }
                    }
                    .accessibilityIdentifier("\(accessibilityPrefix)-toggle-\(attachment.id)")
                }
            }
        }
    }
}

// MARK: - Visit draft composer (D5, ADR 0076 Classe E)

struct VisitDraftComposerView: View {
    @ObservedObject var model: PairedPatientsWorkspaceModel

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Label("Bozza da trascrizione", systemImage: "waveform")
                .lumeRole(.recordLabel, mac: .caption.weight(.semibold))
            TextEditor(text: $model.newEntryVisitTranscript)
                .inkRegister()
                .scrollContentBackground(.hidden)
                .frame(minHeight: 70)
                // A TextEditor is not a TextField, so the style applied at the
                // workspace root does not reach it: left alone it drew an
                // 8-point rectangle beside inputs that are fully round.
                .clinicalMultilineFieldShape()
                .accessibilityIdentifier("visit-draft-transcript-field")
            HStack {
                Text("\(model.newEntryVisitTranscript.count)/\(PairedPatientsWorkspaceModel.maxVisitDraftTranscriptChars)")
                    .lumeRole(.recordMeta, mac: .caption2)
                    .foregroundStyle(isTranscriptWithinLimits ? .recordSecondary : AnyShapeStyle(LumePalette.critical))
                Spacer(minLength: 8)
                Button {
                    Task { await model.computeVisitDraftForNewEntry() }
                } label: {
                    Label("Elabora bozza", systemImage: "wand.and.stars")
                }
                .lumeRole(.recordMeta, mac: .caption)
                .disabled(!model.canComputeVisitDraft || !isTranscriptWithinLimits)
                .accessibilityIdentifier("visit-draft-compute-button")
            }

            if let draft = model.newEntryVisitDraftResponse {
                Divider()
                draftReview(draft)
            }
        }
    }

    private var isTranscriptWithinLimits: Bool {
        model.newEntryVisitTranscript.count <= PairedPatientsWorkspaceModel.maxVisitDraftTranscriptChars
            && model.newEntryVisitTranscript.utf8.count <= PairedPatientsWorkspaceModel.maxVisitDraftTranscriptUTF8Bytes
    }



    private func draftReview(_ draft: HomeBaseVisitDraftResponse) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Label("Proposta da rivedere", systemImage: "circle")
                .lumeRole(.recordLabel, mac: .caption.weight(.semibold))
                .foregroundStyle(PlatformColors.pencil)
                .accessibilityIdentifier("visit-draft-review-heading")

            sectionPreview("S", draft.sections.subjective)
            sectionPreview("O", draft.sections.objective)
            sectionPreview("A", draft.sections.assessment)
            sectionPreview("P", draft.sections.plan)

            if !draft.medications.isEmpty {
                Text("Farmaci candidati (\(draft.medications.count))")
                    .lumeRole(.recordLabel, mac: .caption2.weight(.semibold))
                ForEach(Array(draft.medications.enumerated()), id: \.offset) { _, medication in
                    Text(medicationLine(medication))
                        .lumeRole(.recordMeta, mac: .caption2)
                        .foregroundStyle(PlatformColors.pencil)
                }
            }

            if draft.safety.reviewRequired {
                Text("Rivedi la bozza prima di inserirla nella voce.")
                    .lumeRole(.recordMeta, mac: .caption2)
                    .foregroundStyle(LumePalette.warning)
            }

            Toggle("Ho rivisto la bozza ed è clinicamente corretta", isOn: $model.newEntryVisitDraftReviewed)
                .lumeRole(.recordMeta, mac: .caption)
                .accessibilityIdentifier("visit-draft-review-toggle")

            HStack {
                Button("Scarta") {
                    model.discardVisitDraft()
                }
                .lumeRole(.recordMeta, mac: .caption)
                .accessibilityIdentifier("visit-draft-discard-button")
                Spacer(minLength: 8)
                Button {
                    model.insertVisitDraftIntoNewEntry()
                } label: {
                    Label("Inserisci nella voce", systemImage: "text.insert")
                }
                .lumeRole(.recordMeta, mac: .caption)
                .disabled(!model.canInsertVisitDraftIntoNewEntry)
                .accessibilityIdentifier("visit-draft-insert-button")
            }
        }
    }

    private func medicationLine(_ medication: HomeBaseVisitDraftResponse.MedicationCandidate) -> String {
        var line = "\(medication.drugMention) (\(medication.confidence))"
        if !medication.canApply {
            line += ", bloccato: \(medication.blockedReason)"
        }
        return line
    }

    @ViewBuilder
    private func sectionPreview(_ label: String, _ lines: [String]) -> some View {
        let nonEmpty = lines.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
        if !nonEmpty.isEmpty {
            VStack(alignment: .leading, spacing: 2) {
                Text(label).lumeRole(.recordLabel, mac: .caption2.weight(.semibold))
                ForEach(Array(nonEmpty.enumerated()), id: \.offset) { _, line in
                    Text(line).lumeRole(.recordMeta, mac: .caption2)
                }
            }
            .foregroundStyle(PlatformColors.pencil)
        }
    }
}
