import SwiftUI

/// What the patient diary says under its controls. A diary that has not been
/// read yet and a diary with no entries are different facts about the chart:
/// "caricata" used to cover both, so the first looked like the second.
enum PairedPatientDiaryListContent: Equatable {
    case message(String)
    case rows

    init(isRead: Bool, hasEntries: Bool, hasFilteredEntries: Bool) {
        if hasEntries {
            self = hasFilteredEntries ? .rows : .message("Nessuna voce per questo filtro.")
        } else {
            self = .message(isRead ? "Nessuna voce di diario." : "Diario non ancora letto.")
        }
    }
}

struct PairedPatientDiarySection: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @ScaledMetric(relativeTo: .body) private var proseWidth: CGFloat = 480

    private var usesDiaryMargin: Bool {
        #if os(macOS)
        !dynamicTypeSize.isAccessibilitySize
        #else
        false
        #endif
    }
    @ObservedObject var model: PairedPatientsWorkspaceModel
    @ObservedObject var capabilities: ClinicalWorkspaceCapabilitiesStore
    @Binding var entryTypeFilter: EntryTypeFilter
    @Binding var showsDeletedDiaryEntries: Bool
    @Binding var confirmsReplacingEntryTemplate: Bool
    @Binding var isCreatingEntry: Bool
    @Binding var entryDeletionCandidate: HomeBaseEntrySummary?
    @Binding var presentingScale: ClinicalScaleDraft?
    @Binding var attachmentDetailCandidate: HomeBaseAttachmentSummary?
    var writingHeight: CGFloat?

    /* the final layout keeps labels visible at narrow and AX widths. */
    @ViewBuilder
    private var diaryHeader: some View {
        if dynamicTypeSize.isAccessibilitySize {
            VStack(alignment: .leading, spacing: 12) {
                diaryHeaderTitle
                diaryRefreshButton
                diaryScaleMenu
                diaryTypeFilter
                diaryDeletedToggle
            }
        } else {
            ViewThatFits(in: .horizontal) {
                HStack(alignment: .firstTextBaseline, spacing: 12) {
                    diaryHeaderTitle
                    Spacer(minLength: 8)
                    diaryHeaderControls
                }
                VStack(alignment: .leading, spacing: 12) {
                    diaryHeaderTitle
                    ViewThatFits(in: .horizontal) {
                        HStack(spacing: 12) {
                            diaryScaleMenu
                            diaryTypeFilter
                            diaryOverflowMenu
                        }
                        .fixedSize(horizontal: true, vertical: false)
                        VStack(alignment: .leading, spacing: 8) {
                            diaryScaleMenu
                            diaryTypeFilter
                            diaryOverflowMenu
                        }
                    }
                    if showsDeletedDiaryEntries {
                        Text("Incluse le voci eliminate")
                            .lumeRole(.recordMeta, mac: .footnote)
                            .foregroundStyle(.recordSecondary)
                    }
                }
            }
        }
    }

    @ViewBuilder
    private var diaryHeaderTitle: some View {
        let recent = Text("Ultime \(PairedPatientsWorkspaceSupport.clinicalPreviewCap) voci").chartMetadata()
            .fixedSize(horizontal: false, vertical: true)
        #if os(iOS)
        if model.entries.count >= PairedPatientsWorkspaceSupport.clinicalPreviewCap { recent }
        #else
        VStack(alignment: .leading, spacing: 2) {
            ClinicalSectionTitle("Diario clinico", systemImage: "list.bullet.clipboard", accent: .diario)
            recent
        }
        .fixedSize(horizontal: false, vertical: true)
        #endif
    }

    @ViewBuilder
    private var diaryHeaderControls: some View {
        HStack(spacing: 8) {
            diaryRefreshButton
            diaryScaleMenu
            diaryTypeFilter
            diaryDeletedToggle
        }
        .fixedSize(horizontal: true, vertical: false)
    }

    // Refresh and deleted visibility remain view actions; scales stay visible.
    private var diaryOverflowMenu: some View {
        Menu {
            diaryRefreshButton
            diaryDeletedToggle
        } label: {
            Label("Azioni diario", systemImage: "ellipsis.circle")
                .lumeRole(.recordData, mac: .subheadline)
                .modifier(PairedDiaryControlLabel())
        }
        .labelStyle(.iconOnly)
        .accessibilityLabel("Azioni diario")
        .accessibilityIdentifier("diary-actions-overflow")
    }

    private var diaryRefreshButton: some View {
        Button {
            Task { await model.loadSelectedPatientEntries() }
        } label: {
            Label("Aggiorna", systemImage: "arrow.clockwise")
                .modifier(PairedDiaryControlLabel())
        }
        .lumeRole(.recordData, mac: .subheadline)
        // The ordinary refresh closes the editor. Conflict recovery uses
        // the dedicated comparison action in the composer, preserving its draft.
        .disabled(model.isWorking || model.selectedPatient == nil || model.isEditingEntry)
        .accessibilityIdentifier("homebase-refresh-entries-button")
    }

    private var diaryScaleMenu: some View {
        Menu {
            ForEach(ClinicalScales.all) { scale in
                Button {
                    presentingScale = model.makeScaleDraft(scale)
                } label: {
                    Text("\(scale.title) (\(scale.questions.count) domande)")
                }
                .accessibilityIdentifier("new-scale-option-\(scale.id)")
            }
        } label: {
            Label("Valutazione", systemImage: "checklist")
                .lumeRole(.recordData, mac: .subheadline)
                .modifier(PairedDiaryControlLabel())
        }
        .disabled(model.selectedPatient == nil)
        .accessibilityIdentifier("new-scale-button")
    }

    /// Stays visible at every width: it states which entries the list below is
    /// showing, which is not something to hide behind a button.
    private var diaryTypeFilter: some View {
        Menu {
            Picker("Tipo voce", selection: $entryTypeFilter) {
                ForEach(EntryTypeFilter.allCases) { option in
                    Text(option.title).tag(option)
                }
            }
        } label: {
            Label(entryTypeFilter.title, systemImage: "line.3.horizontal.decrease.circle")
                .lumeRole(.recordData, mac: .subheadline)
                .modifier(PairedDiaryControlLabel())
        }
        .accessibilityIdentifier("entry-type-filter")
    }

    private var diaryDeletedToggle: some View {
        Toggle("Mostra eliminate", isOn: $showsDeletedDiaryEntries)
            .lumeRole(.recordData, mac: .subheadline)
            .disabled(model.entries.allSatisfy { $0.deletedAt == nil })
            .accessibilityIdentifier("show-deleted-entries-toggle")
    }

    private var listContent: PairedPatientDiaryListContent {
        PairedPatientDiaryListContent(
            isRead: model.selectedPatientEntriesRead,
            hasEntries: !model.entries.isEmpty,
            hasFilteredEntries: !filteredDiaryEntries.isEmpty
        )
    }

    var body: some View {
        VStack(alignment: .leading, spacing: ClinicalChartMetrics.groupSpacing) {
            #if os(iOS)
            if !isCreatingEntry { diaryHeader }
            #else
            diaryHeader
            #endif

            if isCreatingEntry || model.isEditingEntry || model.isWorking {
                PairedDiaryComposerView(
                    model: model,
                    capabilities: capabilities,
                    confirmsReplacingEntryTemplate: $confirmsReplacingEntryTemplate,
                    isCreatingEntry: $isCreatingEntry,
                    writingHeight: writingHeight
                )
            }
            #if os(iOS)
            if isCreatingEntry { diaryHeader }
            #endif

            if case .message(let message) = listContent {
                Text(message)
                    .lumeRole(.recordText, mac: .body)
                    .foregroundStyle(.recordSecondary)
                    .accessibilityIdentifier("patient-diary-list-message")
            } else {
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(filteredDiaryEntries) { entry in
                    let rowLayout = usesDiaryMargin
                        ? AnyLayout(HStackLayout(alignment: .top, spacing: 16))
                        : AnyLayout(VStackLayout(alignment: .leading, spacing: 12))
                    rowLayout {
                        entryChronology(entry)
                        VStack(alignment: .leading, spacing: 8) {
                        VStack(alignment: .leading, spacing: 6) {
                            if entry.lockedFields.contains(.title) {
                                Label("Titolo non leggibile", systemImage: "lock")
                                    .chartRowTitle()
                                    .foregroundStyle(.recordSecondary)
                            } else {
                                Text(entry.title)
                                    .chartRowTitle()
                                    .strikethrough(entry.deletedAt != nil, color: .secondary)
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                            let metadataLayout = dynamicTypeSize.isAccessibilitySize
                                ? AnyLayout(VStackLayout(alignment: .leading, spacing: 6))
                                : AnyLayout(HStackLayout(spacing: 8))
                            metadataLayout {
                                if let type = visibleEntryType(entry) {
                                    #if os(iOS)
                                    Text(type.title).lumeRole(.recordMeta).foregroundStyle(.recordSecondary)
                                    #else
                                    Text(type.title).inkRegister(weight: .semibold)
                                    #endif
                                }
                                if let setting = entry.setting?.trimmingCharacters(in: .whitespacesAndNewlines), !setting.isEmpty {
                                    Text(setting).lumeRole(.recordMeta, mac: .caption).foregroundStyle(.recordSecondary)
                                }
                                if entry.deletedAt != nil {
                                    PairedPatientFlagChip("Eliminata", tone: .attention)
                                }
                            }
                        }
                        if entry.lockedFields.contains(.content) {
                            // Says what is true: the note exists on the host, this
                            // device cannot read it. A blank line here reads as a
                            // visit with nothing written down.
                            Text("Contenuto cifrato non leggibile con la chiave di questa sessione. La voce esiste sul computer.")
                                .lumeRole(.recordText, mac: .callout)
                                .foregroundStyle(.recordSecondary)
                                .fixedSize(horizontal: false, vertical: true)
                                .accessibilityIdentifier("entry-content-locked-\(entry.id)")
                        } else {
                            ClinicalContentText(entry.content, foregroundStyle: entry.deletedAt == nil && !isCreatingEntry ? .primary : .secondary)
                                #if os(macOS)
                                .inkVoice(17, relativeTo: .body)
                                .lineSpacing(5)
                                #endif
                                .fixedSize(horizontal: false, vertical: true)
                                .frame(minWidth: 0, maxWidth: proseWidth, alignment: .leading)
                                .accessibilityIdentifier("entry-prose-\(entry.id)")
                        }
                        // S7 (D4): resolves the entry's referenced attachment ids
                        // against the loaded patient attachment list (S6), same
                        // pairing as the web timeline-entry-card. An id that does
                        // not resolve (Documenti section not loaded yet, or the
                        // attachment is gone) is simply omitted, never shown raw.
                        let entryAttachments = model.referencedAttachments(for: entry)
                        if !entryAttachments.isEmpty {
                            VStack(alignment: .leading, spacing: 6) {
                                ForEach(entryAttachments) { attachment in
                                    Button {
                                        attachmentDetailCandidate = attachment
                                        Task { await model.openAttachmentDetail(attachment) }
                                    } label: {
                                        Label("\(attachment.name.isEmpty ? "Documento" : attachment.name) (\(attachment.type))", systemImage: "paperclip")
                                            .lumeRole(.recordData, mac: .subheadline)
                                            .fixedSize(horizontal: false, vertical: true)
                                            .modifier(PairedDiaryControlLabel())
                                    }
                                    .accessibilityIdentifier("entry-row-attachment-\(entry.id)-\(attachment.id)")
                                }
                            }
                            .accessibilityIdentifier("entry-row-attachments-\(entry.id)")
                        }
                        HStack(spacing: 6) {
                            Label(registrationCaption(entry), systemImage: "circle.fill")
                        }
                        .lumeRole(.recordMeta, mac: .caption)
                        #if os(iOS)
                        .foregroundStyle(PlatformColors.secondaryInk)
                        #else
                        .foregroundStyle(PlatformColors.ink)
                        #endif
                        .accessibilityElement(children: .combine)
                        .accessibilityIdentifier("entry-registration-\(entry.id)")
                        if let deletedAt = entry.deletedAt {
                            VStack(alignment: .leading, spacing: 3) {
                                Text("Eliminata il \(PairedPatientsWorkspaceSupport.entryDateFormatter.string(from: deletedAt))")
                                    .lumeRole(.recordLabel, mac: .footnote.weight(.semibold))
                                    .registro()
                                    .foregroundStyle(LumePalette.warning)
                                    .fixedSize(horizontal: false, vertical: true)
                                if let reason = entry.deletionReason?.trimmedOrNil {
                                    Text("Motivo: \(reason)")
                                        .lumeRole(.recordText, mac: .callout)
                                        .foregroundStyle(.recordSecondary)
                                        .fixedSize(horizontal: false, vertical: true)
                                }
                            }
                            if model.canRestoreEntry(entry) {
                                Button {
                                    Task { await model.restoreEntry(id: entry.id) }
                                } label: {
                                    Label("Ripristina", systemImage: "arrow.uturn.backward.circle")
                                        .modifier(PairedDiaryControlLabel())
                                }
                                .lumeRole(.recordData, mac: .subheadline)
                                .accessibilityIdentifier("homebase-restore-entry-button-\(entry.id)")
                            }
                        } else if model.canMutateEntry(entry) {
                            PairedDiaryActions {
                                Button {
                                    model.startEditingEntry(entry)
                                } label: {
                                    Label("Modifica", systemImage: "pencil")
                                        .modifier(PairedDiaryControlLabel())
                                }
                                .lumeRole(.recordData, mac: .subheadline)
                                .accessibilityIdentifier("homebase-edit-entry-button-\(entry.id)")

                                Button(role: .destructive) {
                                    entryDeletionCandidate = entry
                                } label: {
                                    Label("Elimina", systemImage: "trash")
                                        .modifier(PairedDiaryControlLabel())
                                }
                                .lumeRole(.recordData, mac: .subheadline)
                                .accessibilityIdentifier("homebase-delete-entry-button-\(entry.id)")
                            }
                        }
                        }
                        .frame(minWidth: 0, maxWidth: .infinity, alignment: .leading)
                    }
                        #if os(iOS)
                        .padding(.vertical, 14)
                        .padding(.horizontal, 14)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .overlay(alignment: .bottom) {
                            if entry.id != filteredDiaryEntries.last?.id { Divider() }
                        }
                        #else
                        .padding(.vertical, 10)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .modifier(LumeRigaListaModifier(isSelected: false))
                        .overlay(alignment: .bottom) { Divider() }
                        #endif
                        .accessibilityElement(children: .contain)
                        .accessibilityIdentifier("entry-row-\(entry.id)")
                    }
                }
                #if os(iOS)
                .mobileChartIsland()
                #endif
            }
        }
    }

    private func visibleEntryType(_ entry: HomeBaseEntrySummary) -> PairedDiaryEntryType? {
        let type = PairedDiaryEntryType(rawValue: entry.type)
        #if os(iOS)
        guard let type else { return nil }
        guard !entry.lockedFields.contains(.title) else { return type }
        let words = entry.title.split { !$0.isLetter && !$0.isNumber }
        if words.contains(where: { String($0).caseInsensitiveCompare(type.title) == .orderedSame }) { return nil }
        if type == .phone && words.contains(where: { $0.lowercased().hasPrefix("telefon") }) { return nil }
        #endif
        return type
    }

    private func registrationCaption(_ entry: HomeBaseEntrySummary) -> String {
        #if os(iOS)
        let distinctRegistration = entry.createdAt.flatMap { date -> Date? in
            Calendar.current.isDate(date, equalTo: entry.date, toGranularity: .minute) ? nil : date
        }
        return PairedPatientsWorkspaceSupport.diaryRegistration(recordedBy: entry.recordedBy, createdAt: distinctRegistration)
        #else
        return PairedPatientsWorkspaceSupport.diaryRegistration(recordedBy: entry.recordedBy, createdAt: entry.createdAt)
        #endif
    }

    private func entryChronology(_ entry: HomeBaseEntrySummary) -> some View {
        Group {
            #if os(iOS)
            Text(ClinicalDatePresentation.timestamp.string(from: entry.date))
            #else
            VStack(alignment: .leading, spacing: 4) {
                Text(entry.date, format: .dateTime.day().month(.abbreviated).year())
                Text(entry.date, format: .dateTime.hour().minute())
            }
            .frame(width: usesDiaryMargin ? 84 : nil, alignment: .leading)
            #endif
        }
        .lumeRole(.recordMeta, mac: .caption)
        .monospacedDigit()
        .foregroundStyle(.recordSecondary)
        .accessibilityIdentifier("entry-date-\(entry.id)")
    }

    private var filteredDiaryEntries: [HomeBaseEntrySummary] {
        EntryFiltering.apply(
            model.entries,
            filter: entryTypeFilter,
            includeDeleted: showsDeletedDiaryEntries
        )
    }
}

#if os(iOS)
struct MobileNewDiaryEntryButton: View {
    @ObservedObject var model: PairedPatientsWorkspaceModel
    var onOpenPatient: (() -> Void)?
    @State private var confirmsDiscard = false
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        let palette = MobileChartV2Palette(scheme: scheme)
        let shape = RoundedRectangle(cornerRadius: LumeGeometry.controlRadius, style: .continuous)
        let failed = model.canRetryDiaryDraft
        let resume = model.hasNewEntryDraft || model.hasStoredDiaryDraft
        Button {
            onOpenPatient?()
            let patient = model.selectedPatientID
            Task {
                guard patient == model.selectedPatientID, await model.resumeDiaryDraft(),
                      patient == model.selectedPatientID else { return }
                if model.newEntryEditorDocument.blocks.isEmpty {
                    model.newEntryEditorDocument.appendNewBlock(kind: .paragraph)
                }
                model.activePatientSection = .diary
                model.isDiaryComposerOpen = true
            }
        } label: {
            HStack(spacing: 10) {
                Image(systemName: "square.and.pencil")
                    .lumeRole(.recordRow)
                    .foregroundStyle(palette.accent)
                    .accessibilityHidden(true)
                Text(failed ? "Riprova" : resume ? "Riprendi la bozza" : "Scrivi la visita…")
                    .lumeRole(.recordText)
                    .foregroundStyle(resume ? palette.ink : palette.secondary)
                    .multilineTextAlignment(.leading)
                    .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 10)
            .frame(maxWidth: .infinity, minHeight: 48, alignment: .leading)
            .background(palette.liftedIsland, in: shape)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(failed ? "Riprova" : resume ? "Riprendi la bozza" : "Scrivi la visita")
        .disabled(model.isWorking)
        .accessibilityIdentifier("homebase-open-new-entry-button")
                        if model.canDiscardUnreadableDraft {
            Button("Scarta la bozza", role: .destructive) { confirmsDiscard = true }
                .buttonStyle(LumeSecondaryButtonStyle())
                .disabled(model.isWorking)
                .accessibilityIdentifier("discard-unreadable-diary-draft")
                .alert("Scartare la bozza sul dispositivo?", isPresented: $confirmsDiscard) {
                    Button("Scarta la bozza", role: .destructive) { model.discardResumedDiaryDraft() }
                    Button("Annulla", role: .cancel) {}
                } message: {
                    Text(PairedPatientsWorkspaceModel.discardDiaryWarning)
                }
        }
    }
}
#endif

struct PairedPatientScalesSection: View {
    @ObservedObject var model: PairedPatientsWorkspaceModel
    @Binding var presentingScale: ClinicalScaleDraft?

    var body: some View {
        PairedScalesSection(
            entries: model.entries,
            isWorking: model.isWorking,
            hasSelectedPatient: model.selectedPatient != nil,
            onRefresh: {
                Task { await model.loadSelectedPatientEntries() }
            },
            onStartScale: { scale in
                presentingScale = model.makeScaleDraft(scale)
            }
        )
    }

}
