import SwiftUI
#if os(iOS)
import UIKit
#endif

/* presentation only; drafts, validation and writes stay in the model. */
struct PairedDiaryComposerView: View {
    @ObservedObject var model: PairedPatientsWorkspaceModel
    @ObservedObject var capabilities: ClinicalWorkspaceCapabilitiesStore
    @Binding var confirmsReplacingEntryTemplate: Bool
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.lumeGuardia) private var isGuardia
    @Environment(\.colorSchemeContrast) private var contrast
    @Binding var isCreatingEntry: Bool
    var writingHeight: CGFloat?
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @State private var confirmsDiscard = false
    @State private var hasOpenedVisitDraft = false
    @FocusState private var focusedTitle: TitleField?

    private enum TitleField: Hashable {
        case newEntry
        case editedEntry
    }

    var body: some View {
        VStack(alignment: .leading, spacing: ClinicalChartMetrics.groupSpacing) {
            if model.isWorking {
                ProgressView("Operazione in corso: attendi prima di modificare la voce.")
                    .accessibilityIdentifier("homebase-diary-operation-progress")
            }
            if model.isEditingEntry {
                editingForm
                Divider()
            }

            if isCreatingEntry {
                if let visit = model.mobileVisitDraft {
                    Text("Visita del \(ClinicalDatePresentation.timestamp.string(from: visit.visitDate))")
                        .lumeRole(.recordIsland, mac: .headline)
                        .accessibilityIdentifier("mobile-visit-composer-date")
                }
                if let date = model.resumedDiaryDate {
                    Text("Bozza del \(ClinicalDatePresentation.timestamp.string(from: date))")
                    Button("Scarta la bozza", role: .destructive) { confirmsDiscard = true }
                        .disabled(model.isWorking)
                        .confirmationDialog("Scartare la bozza sul dispositivo?", isPresented: $confirmsDiscard, titleVisibility: .visible) {
                            Button("Scarta la bozza", role: .destructive) { model.discardResumedDiaryDraft() }
                            Button("Annulla", role: .cancel) {}
                        } message: {
                            Text(PairedPatientsWorkspaceModel.discardDiaryWarning)
                        }
                }
                newEntryForm
            }
        }
        .lumeRole(.recordText, mac: .body)
        .frame(maxWidth: .infinity, alignment: .leading)
        #if os(iOS)
        .buttonStyle(LumeSecondaryButtonStyle())
        #endif
        // Keep the opened form mounted through save/error and while reading.
    }

    private var hasPendingNewEntry: Bool { model.hasNewEntryDraft || hasPendingVisitDraft }

    private var hasPendingVisitDraft: Bool {
        !model.newEntryVisitTranscript.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            || model.newEntryVisitDraftResponse != nil
    }

    private var editingForm: some View {
        VStack(alignment: .leading, spacing: 12) {
            Label("Modifica voce", systemImage: "pencil")
                .lumeRole(.recordIsland, mac: .headline)
                .accessibilityAddTraits(.isHeader)
            if model.editingEntryLockedFields.contains(.title) {
                ProtectedFormField(label: "Titolo", identifier: "homebase-edit-entry-title-field")
            } else {
                TextField("Titolo", text: $model.editEntryTitle)
                    .focused($focusedTitle, equals: .editedEntry)
                    .accessibilityLabel("Titolo")
                    .accessibilityIdentifier("homebase-edit-entry-title-field")
            }
            if let selection = Binding<PairedDiaryEntryType>($model.editEntryType) {
                entryTypePicker(selection: selection, identifier: "homebase-edit-entry-type-picker")
            }
            if model.editingEntryLockedFields.contains(.content) {
                ProtectedFormField(label: "Testo", identifier: "homebase-edit-entry-content-field")
            } else {
                ClinicalRichTextEditorView(
                    document: $model.editEntryEditorDocument,
                    accessibilityPrefix: "homebase-edit-entry-content"
                )
                .accessibilityElement(children: .contain)
                .accessibilityIdentifier("homebase-edit-entry-content-field")
            }
            if capabilities.hasCapability("network.replica.readonly-documents") {
                attachmentReferences(
                    selectedIds: $model.editEntryAttachmentIds,
                    accessibilityPrefix: "homebase-edit-entry-attachments"
                )
            }
            if model.editingEntryRequiresReconciliation {
                reconciliationReview
            }
            PairedDiaryActions {
                Button {
                    model.cancelEditingEntry()
                } label: {
                    Text("Annulla modifica")
                        .modifier(PairedDiaryControlLabel())
                }
                .accessibilityIdentifier("homebase-cancel-edit-entry-button")
                Button {
                    #if os(iOS)
                    UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
                    #endif
                    Task { await model.updateEditingEntry() }
                } label: {
                    Label("Registra modifiche", systemImage: "checkmark")
                        .modifier(PairedDiaryControlLabel())
                }
                .disabled(!model.canUpdateEditingEntry)
                .accessibilityIdentifier("homebase-update-entry-button")
            }
            Text("Disponibile solo online. In caso di conflitto, ricarica e confronta la voce corrente prima di confermare la bozza e salvare.")
                .lumeRole(.recordMeta, mac: .footnote)
                .foregroundStyle(.recordSecondary)
                .fixedSize(horizontal: false, vertical: true)
        }
        .disabled(model.isWorking)
        .onAppear { focusedTitle = .editedEntry }
    }

    // The latest host entry is a read-only comparison; confirmation only
    // adopts its version. The draft and the final Save stay under user control.
    private var reconciliationReview: some View {
        VStack(alignment: .leading, spacing: 12) {
            Label("Confronta prima di salvare", systemImage: "arrow.triangle.branch")
                .lumeRole(.recordIsland, mac: .headline)
                .accessibilityIdentifier("homebase-edit-entry-reconciliation")
            Text("La tua bozza qui sopra è conservata. Rivedi la voce corrente e correggi la bozza, poi conferma il confronto. Nulla viene salvato da questa conferma.")
                .lumeRole(.recordText, mac: .callout)
                .fixedSize(horizontal: false, vertical: true)
            if let latest = model.editingEntryRemoteReview {
                Text("Voce corrente · versione \(latest.version)")
                    .lumeRole(.recordRow, mac: .subheadline.weight(.semibold))
                    .accessibilityIdentifier("homebase-edit-entry-remote-version")
                Text(latest.lockedFields.contains(.title) ? "Titolo non leggibile" : latest.title)
                    .lumeRole(.recordRow, mac: .subheadline.weight(.semibold))
                    .fixedSize(horizontal: false, vertical: true)
                Text(ClinicalDatePresentation.timestamp.string(from: latest.date))
                    .lumeRole(.recordMeta, mac: .footnote)
                    .foregroundStyle(.recordSecondary)
                Text("Tipo: \(PairedDiaryEntryType(rawValue: latest.type)?.title ?? latest.type)")
                    .lumeRole(.recordMeta, mac: .footnote)
                if latest.lockedFields.contains(.content) {
                    Text("Contenuto non leggibile con la chiave corrente.")
                } else {
                    ClinicalContentText(latest.content)
                        .chartProse()
                        .accessibilityIdentifier("homebase-edit-entry-remote-content")
                }
                if let references = latest.attachments {
                    Text(HomeBaseEntryAttachmentReferencesCodec.decodeResult(references).count.map {
                        "Allegati nella voce corrente: \($0)"
                    } ?? "Riferimenti agli allegati presenti ma non leggibili su questo dispositivo.")
                        .lumeRole(.recordMeta, mac: .footnote)
                } else {
                    Text("Riferimenti agli allegati non disponibili nella lettura corrente.")
                        .lumeRole(.recordMeta, mac: .footnote)
                }
                if latest.deletedAt != nil {
                    Text("La voce è stata eliminata. La bozza resta disponibile, ma non può aggiornare questa voce.")
                        .foregroundStyle(.recordSecondary)
                }
                Button {
                    model.confirmEditingEntryReconciliation()
                } label: {
                    Text("Ho confrontato: mantieni la mia bozza")
                        .modifier(PairedDiaryControlLabel())
                }
                .disabled(!model.canConfirmEditingEntryReconciliation)
                .accessibilityIdentifier("homebase-edit-entry-confirm-reconciliation-button")
            } else {
                Text("Ricarica la voce corrente per confrontarla. Se non è disponibile nella lettura, il salvataggio resta sospeso e la bozza rimane qui.")
                    .foregroundStyle(.recordSecondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Button {
                Task { await model.reloadAfterConflict() }
            } label: {
                Label("Ricarica per confrontare", systemImage: "arrow.clockwise")
                    .modifier(PairedDiaryControlLabel())
            }
            .accessibilityIdentifier("homebase-edit-entry-reload-for-review-button")
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color.secondary.opacity(0.08), in: RoundedRectangle(cornerRadius: LumeGeometry.controlRadius))
    }

    private var newEntryMinimumTextHeight: CGFloat {
        #if os(macOS)
        200
        #else
        max(132, (writingHeight ?? 0) - Self.mobileComposerChromeHeight)
        #endif
    }

    #if os(iOS)
    private static let mobileComposerChromeHeight: CGFloat = 10

    private var newEntryForm: some View {
        let palette = MobileChartV2Palette(scheme: colorScheme)
        let heading = dynamicTypeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: 0))
            : AnyLayout(HStackLayout(spacing: 8))
        return VStack(alignment: .leading, spacing: 0) {
            ClinicalRichTextEditorView(
                document: $model.newEntryEditorDocument,
                accessibilityPrefix: "homebase-new-entry-content",
                minimumTextHeight: newEntryMinimumTextHeight,
                writingSurface: .init(prompt: "Scrivi la visita…")
            )
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("homebase-new-entry-content-field")
            .disabled(model.isWorking)
            .padding(.vertical, 6)
            Divider()
            heading {
                TextField("Titolo (opzionale)", text: $model.newEntryTitle)
                    .textFieldStyle(.plain)
                    .frame(minHeight: 44)
                    .disabled(model.isWorking)
                    .accessibilityLabel("Titolo (opzionale)")
                    .accessibilityIdentifier("homebase-new-entry-title-field")
                entryTypePicker(selection: $model.newEntryType, identifier: "homebase-new-entry-type-picker")
                    .mobileChartRole(.action)
                    .frame(minHeight: 44)
                    .fixedSize(horizontal: true, vertical: false)
                    .disabled(model.isWorking)
            }
            Divider()
            VStack(alignment: .leading, spacing: 4) {
                Button {
                    if model.newEntryEditorDocument.isEffectivelyEmpty {
                        model.insertNewEntrySOAPTemplate()
                    } else {
                        confirmsReplacingEntryTemplate = true
                    }
                } label: {
                    Label("Template S/O/A/P", systemImage: "doc.text")
                        .modifier(PairedDiaryControlLabel())
                }
                .disabled(model.isWorking)
                .accessibilityIdentifier("homebase-new-entry-soap-template-button")
                newEntryTools
            }
            .buttonStyle(.borderless)
            .tint(palette.accent)
            .padding(.vertical, 8)
        }
        .padding(.horizontal, 14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .mobileChartIsland()
    }
    #else
    private var newEntryForm: some View {
        VStack(alignment: .leading, spacing: 12) {
            Label("Bozza non registrata", systemImage: "circle.fill")
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(PlatformColors.freshInk)
                .accessibilityAddTraits(.isHeader)
            TextField("Titolo (opzionale)", text: $model.newEntryTitle)
                .disabled(model.isWorking)
                .focused($focusedTitle, equals: .newEntry)
                .accessibilityLabel("Titolo (opzionale)")
                .accessibilityIdentifier("homebase-new-entry-title-field")
            entryTypePicker(selection: $model.newEntryType, identifier: "homebase-new-entry-type-picker")
                .disabled(model.isWorking)
            Button {
                if model.newEntryEditorDocument.isEffectivelyEmpty {
                    model.insertNewEntrySOAPTemplate()
                } else {
                    confirmsReplacingEntryTemplate = true
                }
            } label: {
                Label("Template S/O/A/P", systemImage: "doc.text")
                    .modifier(PairedDiaryControlLabel())
            }
            .disabled(model.isWorking)
            .accessibilityIdentifier("homebase-new-entry-soap-template-button")
            ClinicalRichTextEditorView(
                document: $model.newEntryEditorDocument,
                accessibilityPrefix: "homebase-new-entry-content",
                minimumTextHeight: newEntryMinimumTextHeight
            )
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("homebase-new-entry-content-field")
            .disabled(model.isWorking)
            newEntryTools
        }
        .padding(16)
        .background(
            LumePalette.palette(for: colorScheme, isGuardia: isGuardia).writing,
            in: RoundedRectangle(cornerRadius: LumeGeometry.writingRadius, style: .continuous)
        )
        .overlay {
            let palette = LumePalette.palette(for: colorScheme, isGuardia: isGuardia)
            RoundedRectangle(cornerRadius: LumeGeometry.writingRadius, style: .continuous)
                .strokeBorder(contrast == .increased ? palette.strongRule : palette.draftRule, lineWidth: 1)
                .allowsHitTesting(false)
        }
        .onAppear { focusedTitle = .newEntry }
    }
    #endif

    @ViewBuilder
    private var newEntryTools: some View {
        if capabilities.hasCapability("network.replica.readonly-documents") {
            #if os(macOS)
            Divider()
            #endif
            attachmentReferences(
                selectedIds: $model.newEntryAttachmentIds,
                accessibilityPrefix: "homebase-new-entry-attachments"
            )
            .disabled(model.isWorking)
        }
        if capabilities.hasCapability("network.replica.write-documents"),
           capabilities.hasCapability("network.replica.readonly-documents") {
            PairedDiaryAttachmentUploadView(model: model)
        }
        if capabilities.hasCapability("network.compute.visit-draft") {
            #if os(macOS)
            Divider()
            #endif
            if hasOpenedVisitDraft {
                VisitDraftComposerView(model: model)
            } else {
                Button {
                    hasOpenedVisitDraft = true
                } label: {
                    Label(hasPendingVisitDraft ? "Riprendi bozza da trascrizione" : "Bozza da trascrizione", systemImage: "waveform")
                        .modifier(PairedDiaryControlLabel())
                }
                .disabled(model.isWorking)
                .accessibilityIdentifier("homebase-open-visit-draft-button")
            }
        } else if let message = capabilities.unavailableMessage(for: "network.compute.visit-draft") {
            Text(message)
                .lumeRole(.recordMeta, mac: .footnote)
                .foregroundStyle(.recordSecondary)
                .fixedSize(horizontal: false, vertical: true)
        }
        Text("Disponibile solo online: se il Mac non risponde, la voce non viene accodata.")
            .lumeRole(.recordMeta, mac: .footnote)
            .foregroundStyle(.recordSecondary)
            .fixedSize(horizontal: false, vertical: true)
    }

    /* disclosure changes visibility only; the selected IDs stay model-owned. */
    private func attachmentReferences(selectedIds: Binding<Set<String>>, accessibilityPrefix: String) -> some View {
        DisclosureGroup {
            EntryAttachmentReferencePicker(
                attachments: model.attachments,
                selectedIds: selectedIds,
                accessibilityPrefix: accessibilityPrefix
            )
        } label: {
            let count = selectedIds.wrappedValue.count
            Label("Allegati · \(count) \(count == 1 ? "selezionato" : "selezionati")", systemImage: "paperclip")
                .modifier(PairedDiaryControlLabel())
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("\(accessibilityPrefix)-disclosure")
    }

    private func entryTypePicker(selection: Binding<PairedDiaryEntryType>, identifier: String) -> some View {
        Picker("Tipo", selection: selection) {
            ForEach(PairedDiaryEntryType.allCases) { type in
                Text(type.title).tag(type)
            }
        }
        .pickerStyle(.menu)
        .accessibilityIdentifier(identifier)
    }
}

/* touch targets grow with text; macOS keeps native control density. */
struct PairedDiaryControlLabel: ViewModifier {
    func body(content: Content) -> some View {
        #if os(iOS)
        content
            .lumeRole(.recordText)
            .fixedSize(horizontal: false, vertical: true)
            .padding(.trailing, 16)
            .frame(minWidth: 44, minHeight: 44, alignment: .leading)
            .contentShape(Rectangle())
        #else
        content
            .font(.subheadline)
            .fixedSize(horizontal: false, vertical: true)
        #endif
    }
}

/* controls can stack before accessibility sizes when the column is narrow. */
struct PairedDiaryActions<Content: View>: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    private let content: Content

    init(@ViewBuilder content: () -> Content) {
        self.content = content()
    }

    var body: some View {
        if dynamicTypeSize.isAccessibilitySize {
            VStack(alignment: .leading, spacing: 8) { content }
        } else {
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 12) { content }
                    .fixedSize(horizontal: true, vertical: false)
                VStack(alignment: .leading, spacing: 8) { content }
            }
        }
    }
}
