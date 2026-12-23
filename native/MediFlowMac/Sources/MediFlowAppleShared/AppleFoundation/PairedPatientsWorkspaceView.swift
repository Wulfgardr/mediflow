import SwiftUI
import PhotosUI
#if os(macOS)
import AppKit
#endif

struct PairedPatientsWorkspaceView: View {
    struct SearchPresentation {
        var patientQuery = ""
        var icdQuery = ""
        var isPresented = false
    }

    @Binding private var search: SearchPresentation
    #if os(iOS)
    private var allowsPatientSearch: Bool { model.connectionState != .sessionExpired }
    #endif
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    @Environment(\.clinicalPatientNavigation) private var linkedPatient
    @Environment(\.clinicalNavigationInteraction) private var navigationInteraction
    @State private var patientChartHeaderHidden = false
    @State private var summaryReturn: PatientChartSummaryReturn?
    #if os(macOS)
    @State private var macDetailWidth: CGFloat = 0
    #endif
    #if os(iOS)
    @StateObject private var chartScrollMemory = PatientChartScrollMemory()
    #endif
    @State private var navigationInteractionID = UUID()
    @ObservedObject private var model: PairedPatientsWorkspaceModel
    // S6 (D7-bis): gates the new document surfaces on the effective capability
    // matrix returned for this pairing. The server downgrades host-supported but
    // ungranted keys to unavailable, so a legacy pairing gets proactive re-pair
    // guidance before a data-plane call can fail with 403.
    @ObservedObject private var capabilities: ClinicalWorkspaceCapabilitiesStore
    @State private var confirmsClearingPairing = false
    @State private var showsConnectionSetup = false
    @State private var entryDeletionCandidate: HomeBaseEntrySummary?
    @State private var confirmsDeletingTherapy = false
    @State private var therapyDeletionCandidateId: String?
    @State private var confirmsDeletingCheckup = false
    @State private var checkupDeletionCandidateId: String?
    @State private var confirmsDeletingObservation = false
    @State private var observationDeletionCandidateId: String?
    @State private var patientLifecycleSheet: PatientLifecycleSheet?
    @State private var patientViewMode: PatientListViewMode = .active
    @State private var patientSortMode: PatientListSortMode = .recent
    @State private var therapyStatusFilter: TherapyStatusFilter = .all
    @State private var checkupStatusFilter: CheckupStatusFilter = .all
    @State private var entryTypeFilter: EntryTypeFilter = .all
    @State private var showsDeletedDiaryEntries = false
    @State private var confirmsReplacingEntryTemplate = false
    private var isCreatingEntry: Bool {
        get { model.isDiaryComposerOpen }
        nonmutating set { model.isDiaryComposerOpen = newValue }
    }
    @State private var confirmsFHIRExport = false
    @State private var presentingScale: ClinicalScaleDraft?
    // S6 (Wave 5): documents archive, upload, FSE single-record validation.
    @State private var attachmentDetailCandidate: HomeBaseAttachmentSummary?
    @State private var isPickingAttachmentFile = false
    @State private var pickedPhotoItem: PhotosPickerItem?
    @State private var attachmentPickerError: String?
    @State private var fseValidationKind: FseValidationRecordKind = .therapy
    @State private var selectedFseTherapyId: String?
    @State private var selectedFseObservationId: String?
    @State private var expandedInsightId: String?
    @Binding private var showsMeasuresFirst: Bool
    @Binding private var showsAdjacentDiary: Bool
    @State private var isCompactPatientHeaderExpanded = false
    #if os(iOS)
    private struct DraftExit {
        let proceed: () -> Void
        let stay: () -> Void
    }
    @State private var draftExit: DraftExit?
    @State private var writingHeight: CGFloat?
    @State private var preferredPatientColumn: NavigationSplitViewColumn = .sidebar
    @State private var localPatientDestinationID: String?
    @State private var localPatientPreviewID: String?
    private let destinationBinding: Binding<String?>?
    private let previewBinding: Binding<String?>?
    private var spreadPreviewID: String? {
        get { previewBinding?.wrappedValue ?? localPatientPreviewID }
        nonmutating set {
            if let previewBinding { previewBinding.wrappedValue = newValue }
            else { localPatientPreviewID = newValue }
        }
    }
    private var patientDestinationID: String? {
        get { destinationBinding?.wrappedValue ?? localPatientDestinationID }
        nonmutating set {
            if let destinationBinding { destinationBinding.wrappedValue = newValue }
            else { localPatientDestinationID = newValue }
        }
    }
    #if DEBUG
    private var heldSyntheticPatientSelection: HomeBasePatientSummary? {
        guard ProcessInfo.processInfo.environment["MEDIFLOW_APPLE_UITEST_HOLD_PATIENT_SELECTION"] == "1",
              let current = model.selectedPatient, let destination = patientDestinationID,
              current.id != destination else { return nil }
        return model.patients.first { $0.id == destination }
    }
    #endif
    #endif

    init(model: PairedPatientsWorkspaceModel, capabilities: ClinicalWorkspaceCapabilitiesStore,
         search: Binding<SearchPresentation>, patientDestinationID: Binding<String?>? = nil, patientPreviewID: Binding<String?>? = nil,
         showsAdjacentDiary: Binding<Bool> = .constant(false), showsMeasuresFirst: Binding<Bool> = .constant(false)) {
        _showsAdjacentDiary = showsAdjacentDiary
        _showsMeasuresFirst = showsMeasuresFirst
        self.model = model
        self._search = search
        self.capabilities = capabilities
        #if os(iOS)
        self.destinationBinding = patientDestinationID
        self.previewBinding = patientPreviewID
        #endif
    }

    var body: some View {
        deleteDialogWorkspace
    }

    private var platformWorkspace: some View {
        layoutBody
        #if os(macOS)
        .textFieldStyle(.roundedBorder) // Native desktop field geometry.
        // No window-wide background fill: the sidebar material, the toolbar and
        // the scroll-edge effect are drawn by the system, and an opaque
        // windowBackgroundColor painted over the whole workspace is exactly what
        // suppresses them. Clinical content stays opaque through its own Lume
        // surfaces, which is where opacity belongs.
        .toolbar { macOSWorkspaceToolbar }
        // The system search field, in the toolbar where macOS puts it, instead of
        // the magnifying-glass-plus-TextField this column drew by hand. On macOS
        // 26 it also collapses to a toolbar button until used, which gives the
        // worklist back the vertical space the hand-drawn field occupied.
        .searchable(
            text: $search.patientQuery,
            placement: .toolbar,
            prompt: "Cerca per nome o codice fiscale"
        )
        .modifier(MinimizedSearchToolbarBehavior())
        #else
        .clinicalFieldShape()
        .background(mobileCanvasColor)
        #endif
    }

    #if os(iOS)
    @ToolbarContentBuilder
    private func mobileWorklistToolbar(isRegional: Bool) -> some ToolbarContent {
        if isRegional {
            ToolbarItem(placement: .topBarTrailing) { regionalWorklistMenu }
                .patientBarItem()
        } else if horizontalSizeClass == .regular {
            if #available(iOS 26.0, *) {
                ToolbarItem(placement: .primaryAction) { mobileWorklistControlGroup }
                    .sharedBackgroundVisibility(.hidden)
            } else {
                ToolbarItem(placement: .primaryAction) { mobileWorklistControlGroup }
            }
        } else {
            ToolbarItemGroup(placement: .primaryAction) { mobileWorklistControlItems }
        }
    }

    private var regionalWorklistMenu: some View {
        Menu("Azioni elenco", systemImage: "ellipsis") {
            Button("Nuovo paziente", systemImage: "person.badge.plus") { model.startCreatingPatient() }
                .disabled(model.isWorking)
                .accessibilityIdentifier("new-patient-button")
            Picker("Ordina pazienti", selection: $patientSortMode) {
                Text("Recenti").tag(PatientListSortMode.recent)
                Text("Alfabetico").tag(PatientListSortMode.alpha)
            }
            if !model.availableAmbulatories.isEmpty {
                Menu("Ambulatorio") { mobileAmbulatoryActions }
            }
            if dynamicTypeSize.isAccessibilitySize {
                worklistConnectionButton
            }
        }
        .accessibilityIdentifier("patient-regional-worklist-menu")
    }

    private var mobileWorklistControlGroup: some View {
        HStack(spacing: 8) { mobileWorklistControlItems }
            .buttonStyle(.plain)
            .foregroundStyle(PlatformColors.ink)
            .padding(4)
            .background(PlatformColors.chartCardSurface,
                        in: RoundedRectangle(cornerRadius: LumeGeometry.controlRadius))
            .clipShape(RoundedRectangle(cornerRadius: LumeGeometry.controlRadius))
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("patient-worklist-control-group")
    }

    @ViewBuilder
    private var mobileWorklistControlItems: some View {
        if dynamicTypeSize.isAccessibilitySize {
            worklistConnectionButton
        }
        Button {
            model.startCreatingPatient()
        } label: {
            Label("Nuovo paziente", systemImage: "person.badge.plus").labelStyle(.iconOnly)
        }
        .disabled(model.isWorking)
        .accessibilityLabel("Nuovo paziente")
        .accessibilityIdentifier("new-patient-button")

        // Sort is a list-wide setting, not content: as a toolbar menu it
        // states the active order on its own face and stops competing
        // with the patients for first-viewport height.
        Menu {
            Button("Recenti") { patientSortMode = .recent }
            Button("Alfabetico") { patientSortMode = .alpha }
        } label: {
            HStack(spacing: 4) {
                Text(patientSortMode == .recent ? "Recenti" : "Alfabetico")
                Image(systemName: "chevron.down").font(.caption2)
            }
            .foregroundStyle(PlatformColors.ink)
            .padding(8)
        }
        .buttonStyle(.plain)
        .background(horizontalSizeClass == .regular ? PlatformColors.selection : .clear,
                    in: RoundedRectangle(cornerRadius: LumeGeometry.controlRadius))
        .tint(PlatformColors.ink)
        .accessibilityLabel("Ordina pazienti")
        .accessibilityValue(patientSortMode == .recent ? "Recenti" : "Alfabetico")
        .accessibilityIdentifier("patient-sort-menu")

        // Renders only when the host has published ambulatories. Same
        // identifier as before, because it is the same control.
        if !model.availableAmbulatories.isEmpty {
            Menu {
                mobileAmbulatoryActions
            } label: {
                Label(activeAmbulatoryScopeLabel, systemImage: "building.2").labelStyle(.iconOnly)
            }
            .accessibilityLabel("Ambulatorio attivo")
            .accessibilityValue(activeAmbulatoryScopeLabel)
            .accessibilityIdentifier("ambulatory-scope-picker")
            .contentShape(.interaction, Rectangle().inset(by: -4))
        }
    }

    private var worklistConnectionButton: some View {
        Button("Collegamento", systemImage: mobilePairedStatusPresentation.symbolName) { showsConnectionSetup = true }
            .accessibilityLabel("Collegamento, \(mobilePairedStatusPresentation.title)")
            .accessibilityIdentifier("patient-worklist-connection-button")
    }

    private var mobileAmbulatoryActions: some View {
        ForEach(model.availableAmbulatories) { ambulatory in
            Button(ambulatory.name) { model.selectAmbulatory(ambulatory.id) }
        }
    }

    #endif

    private var sheetWorkspace: some View {
        platformWorkspace
        .task {
            await model.performAutomaticActionsIfNeeded()
            #if DEBUG
            if let scaleID = ProcessInfo.processInfo.environment["MEDIFLOW_APPLE_UITEST_PRESENT_SCALE"],
               let scale = ClinicalScales.all.first(where: { $0.id == scaleID }) {
                presentingScale = model.makeScaleDraft(scale)
            }
            #endif
        }
        .sheet(item: $presentingScale) { draft in
            ClinicalScaleFormView(draft: draft) { answers in
                await model.submitScale(draft, answers: answers) ? nil : (model.errorMessage ?? "Punteggio non registrato.")
            }
            .id(draft.id)
            #if DEBUG
            .task {
                if ProcessInfo.processInfo.environment["MEDIFLOW_APPLE_UITEST_SCALE_SWITCH_PATIENT"] == "1",
                   let other = model.patients.first(where: { $0.id != draft.patientID && $0.isArchived != true }) {
                    await model.loadPatient(other)
                }
            }
            #endif
        }
        .sheet(isPresented: $showsConnectionSetup) {
            PairedHomeBaseCredentialsSheet(
                model: model,
                confirmsClearingPairing: $confirmsClearingPairing
            )
        }
        .sheet(isPresented: $model.isCreatingPatient) {
            PairedPatientCreateView(model: model)
        }
        .sheet(item: $entryDeletionCandidate) { entry in
            PairedDiaryDeleteSheet(entry: entry, model: model)
        }
        // The diary and documents share this presenter even when only
        // one clinical section is mounted. Opening a document never saves a draft.
        .sheet(item: attachmentSheetCandidate, onDismiss: {
            if !usesInlineAttachmentPreview { model.dismissAttachmentDetail() }
        }) { summary in
            PairedAttachmentDetailView(model: model, summary: summary, onClose: {
                attachmentDetailCandidate = nil
            })
        }
        .sheet(item: $patientLifecycleSheet) { sheet in
            switch sheet {
            case .archive:
                PairedPatientArchiveSheet(model: model, isArchived: true)
            case .unarchive:
                PairedPatientArchiveSheet(model: model, isArchived: false)
            case .delete:
                PairedPatientDeleteSheet(model: model)
            }
        }
    }

    private var eventWorkspace: some View {
        sheetWorkspace
        // A deep link must not replace the patient behind an existing
        // scale, confirmation or document/setup sheet. Keep their state owners.
        .onAppear {
            navigationInteraction?.register(navigationInteractionID, { navigationPresentationIsOpen })
        }
        .onDisappear {
            navigationInteraction?.unregister(navigationInteractionID)
            #if os(iOS)
            resetChartReturn()
            #endif
        }
        .onReceive(model.clinicalSessionInvalidationEvents) { _ in
            presentingScale = nil
            entryDeletionCandidate = nil
            patientLifecycleSheet = nil
            attachmentDetailCandidate = nil
            isPickingAttachmentFile = false
            pickedPhotoItem = nil
            attachmentPickerError = nil
            confirmsDeletingTherapy = false
            therapyDeletionCandidateId = nil
            confirmsDeletingCheckup = false
            checkupDeletionCandidateId = nil
            confirmsDeletingObservation = false
            observationDeletionCandidateId = nil
            confirmsReplacingEntryTemplate = false
            confirmsFHIRExport = false
            #if os(iOS)
            resetChartReturn(endingSession: true)
            #endif
        }
        #if os(iOS)
        .onChange(of: preferredPatientColumn) { column in
            if column == .sidebar { resetChartReturn() }
        }
        .onChange(of: patientDestinationID) { _ in resetChartReturn() }
        #endif
        #if os(macOS)
        // The split already shows the selected patient. Consume this
        // one-shot intent so returning to the workspace cannot replay it.
        .onAppear { revealLinkedPatient() }
        .onChange(of: linkedPatient?.id) { _ in revealLinkedPatient() }
        #endif
        // The archive summary remains available when Documents is not mounted.
        .task(id: attachmentReadPatientID) {
            guard attachmentReadPatientID != nil, model.attachmentsLoadState == .idle else { return }
            // This shared read belongs to the patient context. Leaving a
            // section must not cancel it; the model rejects stale responses.
            Task { await model.loadSelectedPatientAttachments(reportStatus: false) }
        }
        // A presentation must not outlive its patient context.
        .onChange(of: model.selectedPatient?.id) { patientID in
            if attachmentDetailCandidate?.patientId != patientID {
                attachmentDetailCandidate = nil
            }
        }
        .onChange(of: model.selectedPatientID) { patientID in
            #if os(iOS)
            resetChartReturn()
            #endif
            if patientID == nil {
                #if os(iOS)
                preferredPatientColumn = .sidebar
                patientDestinationID = nil
                #endif
            }
            isCompactPatientHeaderExpanded = false
        }
        .onChange(of: model.isEditingPatient) { isEditing in
            if isEditing {
                model.activePatientSection = .overview
                return
            }
            #if os(iOS)
            resetChartReturn()
            #endif
        }
        .onChange(of: patientViewMode) { [oldValue = patientViewMode] newValue in
            guard newValue == .trash else { return }
            #if os(iOS)
            keepDraft(or: { patientViewMode = oldValue }) { Task { await model.loadPatientTrash() } }
            #else
            Task { await model.loadPatientTrash() }
            #endif
        }
        .onChange(of: scenePhase) { newValue in
            guard newValue == .active else { return }
            model.refreshOfflineCacheIfNeeded()
            #if os(macOS)
            Task { await model.checkNetworkRevisionOnForeground() }
            #endif
        }
    }

    private var attachmentReadPatientID: String? {
        guard capabilities.hasCapability("network.replica.readonly-documents") else { return nil }
        #if os(iOS)
        if patientDestinationID == nil, let spreadPreviewID, model.selectedPatientID == spreadPreviewID { return nil }
        #endif
        #if DEBUG
        if PairedPatientsWorkspaceModel.isUITestSeeded { return model.selectedPatient?.id }
        #endif
        return model.canLoadAttachments ? model.selectedPatient?.id : nil
    }

    private var exportDialogWorkspace: some View {
        eventWorkspace
        .confirmationDialog(
            "Esportare dati FHIR?",
            isPresented: $confirmsFHIRExport,
            titleVisibility: .visible
        ) {
            Button("Valida ed esporta") {
                Task { await model.prepareFHIRExport() }
            }
            Button("Annulla", role: .cancel) {}
        } message: {
            Text("Include anagrafica, diagnosi, diario non eliminato, terapie e osservazioni già decifrati nella scheda. I controlli non fanno parte del bundle FHIR. Non invia dati al FSE e non pubblica nulla fuori dal dispositivo.")
        }
        .confirmationDialog(
            "Controllo locale con avvisi",
            isPresented: Binding(
                get: { model.pendingFHIRWarningValidation != nil },
                set: { if !$0 { model.dismissFHIRWarningValidation() } }
            ),
            titleVisibility: .visible
        ) {
            Button("Esporta comunque") {
                Task { await model.prepareFHIRExport(confirmWarnings: true) }
            }
            Button("Annulla", role: .cancel) {
                model.dismissFHIRWarningValidation()
            }
        } message: {
            if let validation = model.pendingFHIRWarningValidation {
                Text("\(validation.totalWarningCount) avvisi del controllo locale. Errori: \(validation.totalErrorCount). Controlla terapie e osservazioni prima di condividere se non sei sicuro.")
            }
        }
    }

    private var draftDialogWorkspace: some View {
        #if os(iOS)
        exportDialogWorkspace
            .alert("Lasciare la bozza?", isPresented: Binding(get: { draftExit != nil }, set: { if !$0 { draftExit = nil } }),
                   presenting: draftExit) { exit in
                Button("Perdi la bozza", role: .destructive, action: exit.proceed)
                Button("Annulla", role: .cancel, action: exit.stay)
            } message: { _ in
                Text("La bozza di \(writingPatientName) non è nel diario. Se continui, la perdi.")
            }
        #else
        exportDialogWorkspace
        #endif
    }

    private var entryDialogWorkspace: some View {
        draftDialogWorkspace
        .confirmationDialog(
            "Sostituire il contenuto?",
            isPresented: $confirmsReplacingEntryTemplate,
            titleVisibility: .visible
        ) {
            Button("Sostituisci con template", role: .destructive) {
                model.insertNewEntrySOAPTemplate()
            }
            Button("Mantieni contenuto", role: .cancel) {}
        } message: {
            Text("Il campo contiene già testo. Il template S/O/A/P sostituisce il contenuto corrente.")
        }
    }

    private var deleteDialogWorkspace: some View {
        entryDialogWorkspace
        .confirmationDialog(
            "Annullare questa terapia?",
            isPresented: $confirmsDeletingTherapy,
            titleVisibility: .visible
        ) {
            Button("Annulla terapia", role: .destructive) {
                guard let therapyDeletionCandidateId else { return }
                self.therapyDeletionCandidateId = nil
                Task { await model.softDeleteTherapy(id: therapyDeletionCandidateId) }
            }
            Button("Mantieni", role: .cancel) {}
        } message: {
            Text("La terapia resta nello storico come annullata.")
        }
        .confirmationDialog(
            "Annullare questo controllo?",
            isPresented: $confirmsDeletingCheckup,
            titleVisibility: .visible
        ) {
            Button("Annulla controllo", role: .destructive) {
                guard let checkupDeletionCandidateId else { return }
                self.checkupDeletionCandidateId = nil
                Task { await model.softDeleteCheckup(id: checkupDeletionCandidateId) }
            }
            Button("Mantieni", role: .cancel) {}
        } message: {
            Text("Il controllo resta nello storico come annullato.")
        }
        .confirmationDialog(
            "Annullare questa osservazione?",
            isPresented: $confirmsDeletingObservation,
            titleVisibility: .visible
        ) {
            Button("Annulla osservazione", role: .destructive) {
                guard let observationDeletionCandidateId else { return }
                self.observationDeletionCandidateId = nil
                Task { await model.softDeleteObservation(id: observationDeletionCandidateId) }
            }
            Button("Mantieni", role: .cancel) {}
        } message: {
            Text("L'osservazione resta nello storico come annullata.")
        }
    }

    #if os(iOS)
    @Environment(\.verticalSizeClass) private var verticalSizeClass
    #endif

    #if !os(macOS)
    /// Whether the container that was actually handed to the workspace can host
    /// list and chart side by side. Width follows the actual container; compact
    /// vertical size class additionally preserves room for the clinical content
    /// when a wide phone rotates. Keyboard changes do not remount the editor.
    private func usesSplitLayout(containerWidth: CGFloat) -> Bool {
        // Before the first measurement lands, stay in the single column: it is
        // the arrangement that is correct at every width.
        PatientsWorkspaceLayout.usesSideBySide(
            containerWidth: containerWidth,
            isAccessibilitySize: dynamicTypeSize.isAccessibilitySize,
            isCompactHeight: verticalSizeClass == .compact
        )
    }
    #endif

    @ViewBuilder
    private func patientAllergyStatus(_ detail: HomeBasePatientDetail, horizontal: Bool = false) -> some View {
        let result = PatientAllergiesCodec.decodeResult(detail.allergies)
        #if os(iOS)
        MobileChartV2PatientFlags(allergies: result.values?.map(\.displayText) ?? [],
            allergiesUnavailable: model.isPatientFieldLocked(.allergies) || result.isUnreadable,
            isADI: detail.isAdi == true, horizontal: horizontal)
        #else
        if model.isPatientFieldLocked(.allergies) || result.isUnreadable {
            Label("Allergie non disponibili", systemImage: "exclamationmark.triangle.fill")
                .font(.footnote)
                .accessibilityIdentifier("patient-allergy-unavailable")
        } else {
            PatientAllergyPill(allergies: result.values?.map(\.displayText) ?? [])
        }
        #endif
    }

    // Compact uses a destination; wide layouts retain list and chart together.
    @ViewBuilder
    private var layoutBody: some View {
        #if os(macOS)
        macOSWorkspace
        #else
        GeometryReader { proxy in
            if let spread = MobilePatientSpread.read(from: proxy) {
                spreadWorkspace(spread)
            } else {
                mobileWorkspace(containerSize: proxy.size)
            }
        }
        .onAppear {
            if patientDestinationID == nil, model.selectedPatientID != spreadPreviewID {
                patientDestinationID = model.selectedPatientID
            }
            if patientDestinationID != nil { preferredPatientColumn = .detail }
            revealLinkedPatient()
        }
        .onChange(of: linkedPatient?.id) { _ in
            revealLinkedPatient()
        }
        #endif
    }

    private func revealLinkedPatient() {
        guard let linkedPatient else { return }
        if model.selectedPatient?.id == linkedPatient.patientID {
            #if os(iOS)
            patientDestinationID = linkedPatient.patientID
            preferredPatientColumn = .detail
            #endif
        }
        linkedPatient.consume()
    }

    private var usesInlineAttachmentPreview: Bool {
        guard model.activePatientSection == .documents else { return false }
        #if os(macOS)
        return true
        #else
        return horizontalSizeClass == .regular && !dynamicTypeSize.isAccessibilitySize
        #endif
    }

    private var attachmentSheetCandidate: Binding<HomeBaseAttachmentSummary?> {
        Binding(
            get: { usesInlineAttachmentPreview ? nil : attachmentDetailCandidate },
            set: { if !usesInlineAttachmentPreview { attachmentDetailCandidate = $0 } }
        )
    }

    private var navigationPresentationIsOpen: Bool {
        showsConnectionSetup || confirmsClearingPairing || presentingScale != nil
            || entryDeletionCandidate != nil || patientLifecycleSheet != nil
            || attachmentDetailCandidate != nil || isPickingAttachmentFile || pickedPhotoItem != nil
            || confirmsDeletingTherapy || confirmsDeletingCheckup || confirmsDeletingObservation
            || confirmsReplacingEntryTemplate || confirmsFHIRExport
    }

    #if os(iOS)
    private func spreadWorkspace(_ spread: MobilePatientSpread) -> some View {
        spread.regions {
            if patientDestinationID == nil || !showsAdjacentDiary {
                NavigationStack {
                    mobileWorklist(isWide: false, previewsPatient: true)
                        .ignoresSafeArea(.container, edges: .trailing)
                        .patientBar()
                }
                    .accessibilityElement(children: .contain)
                    .accessibilityIdentifier("patient-spread-worklist")
            } else {
                NavigationStack {
                    mobilePatientDestination(isWide: false, separatesDiary: true)
                        .ignoresSafeArea(.container, edges: .trailing)
                        .patientBar()
                        .toolbar {
                            ToolbarItem(placement: .topBarLeading) {
                                Button("Pazienti", systemImage: "chevron.left") {
                                    showsAdjacentDiary = false
                                }
                                .accessibilityIdentifier("patient-back-to-worklist")
                            }
                            .patientBarItem()
                        }
                }
                .accessibilityElement(children: .contain)
                .accessibilityIdentifier("patient-spread-chart")
            }
        } trailing: {
            if patientDestinationID == nil {
                spreadPatientPreview
            } else if showsAdjacentDiary {
                spreadDiary
            } else {
                NavigationStack {
                    mobilePatientDestination(isWide: false, isRegional: true)
                        .patientBar()
                }
                .accessibilityElement(children: .contain)
                .accessibilityIdentifier("patient-spread-chart")
            }
        }
        .environment(\.horizontalSizeClass, .compact)
        .background(mobileCanvasColor)
    }

    private var spreadPreviewPatient: HomeBasePatientSummary? {
        guard patientViewMode != .trash else { return nil }
        let candidates = PatientsFiltering.apply(
            patients: model.patients, query: search.patientQuery, viewMode: patientViewMode, sortMode: patientSortMode
        )
        return candidates.first(where: { $0.id == spreadPreviewID }) ?? candidates.first
    }

    private var spreadPatientPreview: some View {
        let preview = spreadPreviewPatient
        return NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 20) {
                    if let preview {
                        let detail = model.selectedPatient.flatMap { $0.id == preview.id ? $0 : nil }
                        if let detail {
                            VStack(alignment: .leading, spacing: 12) {
                                MobilePatientChartHeader(model: model, detail: detail)
                                MobileNewDiaryEntryButton(model: model) { openPatient(preview) }
                            }
                            previewLastEntry(for: preview.id)
                            PatientClinicalOverview(model: model, detail: detail, showsMonitoring: false)
                        } else {
                            previewIdentity(preview)
                            if model.isWorking, model.selectedPatientID == preview.id {
                                ProgressView("Caricamento scheda")
                            } else if let diagnosis = PatientWorklistDiagnosisSummary(rawDiagnoses: preview.diagnoses) {
                                LabeledContent("Problemi", value: diagnosis.displayText)
                            }
                        }
                    } else {
                        Text("Seleziona un paziente dall’elenco.")
                            .foregroundStyle(PlatformColors.secondaryInk)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(16)
            }
            .background(PlatformColors.groupedBackground)
            .navigationTitle("Anteprima")
            .patientBar()
            .toolbar {
                if let preview {
                    ToolbarItem(placement: .topBarTrailing) {
                        Button("Apri scheda") { openPatient(preview) }
                            .disabled(!model.canChangePatientSelection || model.isWorking)
                            .accessibilityIdentifier("patient-spread-open-chart")
                    }
                    .patientBarItem()
                }
            }
        }
        .task(id: scenePhase == .active ? preview?.id : nil) {
            guard scenePhase == .active, !Task.isCancelled, let preview,
                  model.selectedPatientID == nil, spreadPreviewID == nil else { return }
            await selectSpreadPreview(preview)
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("patient-spread-preview")
    }

    private func selectSpreadPreview(_ patient: HomeBasePatientSummary) async {
        guard patientDestinationID == nil, model.canChangePatientSelection else { return }
        spreadPreviewID = patient.id
        guard model.selectedPatient?.id != patient.id,
              model.canLoadPatientPreview else { return }
        await model.loadPatient(patient)
    }

    private func previewIdentity(_ preview: HomeBasePatientSummary) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("\(preview.lastName) \(preview.firstName)")
                .mobileChartRole(.patient)
                .accessibilityHeading(.h1)
            Text(PairedPatientsWorkspaceSupport.patientMetadata(
                birthDate: preview.birthDate, taxCode: preview.taxCode,
                identifierType: preview.identifierType, birthDatePrecision: preview.birthDatePrecision,
                birthYear: preview.birthYear))
                .mobileChartRole(.value)
                .foregroundStyle(PlatformColors.secondaryInk)
        }
        .fixedSize(horizontal: false, vertical: true)
    }

    private func previewLastEntry(for patientID: String) -> some View {
        let entry = model.entries.filter { $0.patientId == patientID && $0.deletedAt == nil }
            .max { $0.date < $1.date }
        return VStack(alignment: .leading, spacing: 8) {
            MobileChartV2IslandTitle(title: "Ultima voce")
            VStack(alignment: .leading, spacing: 6) {
                if let entry {
                    Text(ClinicalDatePresentation.timestamp.string(from: entry.date))
                        .font(.caption)
                        .foregroundStyle(PlatformColors.secondaryInk)
                    Text(entry.lockedFields.contains(.title) ? "Titolo non leggibile" : entry.title)
                        .font(.subheadline.weight(.semibold))
                } else {
                    Text(model.selectedPatientEntriesRead ? "Nessuna voce di diario." : "Diario non ancora letto.")
                        .foregroundStyle(PlatformColors.secondaryInk)
                }
            }
            .padding(14)
            .frame(maxWidth: .infinity, alignment: .leading)
            .mobileChartIsland()
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("patient-preview-last-entry")
    }

    private var spreadDiary: some View {
        NavigationStack {
            VStack(spacing: 0) {
                if let detail = model.selectedPatient, detail.id == presentedPatientID {
                    patientDiary(usesRegionalControls: true)
                    mobilePatientThreshold(isWide: false, namesPatient: true)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .refreshable { await refreshPatientDataIfPossible() }
            .background(PlatformColors.groupedBackground)
            .navigationTitle("Diario clinico")
            .patientBar()
            .toolbar(.visible, for: .navigationBar)
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("patient-spread-diary")
    }

    private func mobileWorklist(isWide: Bool, previewsPatient: Bool = false) -> some View {
        Group {
            if previewsPatient {
                VStack(spacing: 0) {
                    VStack(alignment: .leading, spacing: 2) {
                        if allowsPatientSearch {
                            Label {
                                TextField("Nome o codice fiscale", text: $search.patientQuery)
                                    .textFieldStyle(.plain)
                                    .submitLabel(.search)
                                    .accessibilityIdentifier("patient-regional-worklist-search")
                            } icon: {
                                Image(systemName: "magnifyingglass").foregroundStyle(PlatformColors.secondaryInk)
                            }
                            .padding(.horizontal, 12)
                            .frame(minHeight: 44)
                            .background(PlatformColors.groupedBackground, in: RoundedRectangle(cornerRadius: LumeGeometry.controlRadius))
                        }
                        mobileWorklistStatus(showsCompactSetup: true)
                    }
                    .padding(.horizontal, 16)
                    compactWorklist(isWide: false, previewsPatient: true)
                }
            } else {
                ScrollView {
                    VStack(alignment: .leading, spacing: 8) {
                        mobileWorklistStatus(showsCompactSetup: true)
                        compactWorklist(isWide: isWide, previewsPatient: false)
                    }
                    .padding(16)
                }
                .safeAreaPadding(.bottom, 16)
            }
        }
        .refreshable { await refreshPatientDataIfPossible() }
        .background(PlatformColors.chartCardSurface)
        .inkWorkspaceTitle("Pazienti")
        .toolbar { mobileWorklistToolbar(isRegional: previewsPatient) }
    }

    private func mobileWorkspace(containerSize: CGSize) -> some View {
        let containerWidth = containerSize.width
        let isWide = usesSplitLayout(containerWidth: containerWidth)
        return NavigationSplitView(
            columnVisibility: .constant(isWide && patientDestinationID != nil ? .detailOnly : .all),
            preferredCompactColumn: $preferredPatientColumn
        ) {
            mobileWorklist(isWide: isWide)
                .navigationBarTitleDisplayMode(!isWide && containerSize.height < 700 ? .inline : .automatic)
                .navigationSplitViewColumnWidth(
                    min: PatientsWorkspaceLayout.minimumListWidth,
                    ideal: PatientsWorkspaceLayout.listWidth(forContainerWidth: containerWidth),
                    max: PatientsWorkspaceLayout.maximumListWidth
                )
        } detail: {
            mobilePatientDestination(isWide: isWide)
                #if DEBUG
                .toolbar {
                    if let patient = heldSyntheticPatientSelection {
                        ToolbarItem(placement: .topBarTrailing) {
                            Button("Complete synthetic selection") {
                                Task { await model.loadPatient(patient) }
                            }
                            .accessibilityIdentifier("layout-test-release-patient-selection")
                        }
                    }
                }
                #endif
                .navigationSplitViewColumnWidth(min: PatientsWorkspaceLayout.minimumDetailWidth, ideal: PatientsWorkspaceLayout.minimumDetailWidth)
        }
        .modifier(MobilePatientSearch(search: $search, isAvailable: allowsPatientSearch))
        .navigationSplitViewStyle(.balanced)
        .environment(\.horizontalSizeClass, isWide ? .regular : .compact)
        .background(PlatformColors.groupedBackground)
        .toolbar(removing: .sidebarToggle)
        #if DEBUG
        .onAppear {
            if focusedDetailOnly {
                patientDestinationID = model.selectedPatientID
                preferredPatientColumn = .detail
            }
        }
        #endif
    }

    private func keepDraft(or stay: @escaping () -> Void = {}, then proceed: @escaping () -> Void) {
        guard model.holdsUnregisteredDiaryDraft else { return proceed() }
        Task {
            if await model.storeDiaryDraft() {
                proceed()
            } else if model.hasNewEntryDraft {
                draftExit = DraftExit(proceed: proceed, stay: stay)
            } else {
                stay()
            }
        }
    }

    private func openPatient(_ patient: HomeBasePatientSummary) {
        guard model.canChangePatientSelection else { return }
        guard model.selectedPatient?.id != patient.id else { return showPatient(patient) }
        keepDraft { showPatient(patient) }
    }

    private func showPatient(_ patient: HomeBasePatientSummary) {
        guard model.canChangePatientSelection else { return }
        resetChartReturn()
        model.activePatientSection = .overview
        showsMeasuresFirst = false
        patientDestinationID = patient.id
        preferredPatientColumn = .detail
        if model.selectedPatient?.id != patient.id {
            #if DEBUG
            if model.selectedPatient != nil,
               ProcessInfo.processInfo.environment["MEDIFLOW_APPLE_UITEST_PATIENTS"] == "1",
               ProcessInfo.processInfo.environment["MEDIFLOW_APPLE_UITEST_HOLD_PATIENT_SELECTION"] == "1" {
                return
            }
            #endif
            Task { await model.loadPatient(patient) }
        }
    }

    private func compactWorklist(isWide: Bool, previewsPatient: Bool) -> some View {
        PairedPatientsWorklistView(
            model: model,
            patientQuery: $search.patientQuery,
            patientViewMode: $patientViewMode,
            patientSortMode: $patientSortMode,
            onOpenPatient: { patient in
                if previewsPatient {
                    guard model.canLoadPatientPreview else { return }
                    spreadPreviewID = patient.id
                }
                openPatient(patient)
            },
            onOpenVisitComposer: {
                guard let patientID = model.selectedPatient?.id, model.mobileVisitDraft != nil else { return }
                resetChartReturn()
                patientDestinationID = patientID
                preferredPatientColumn = .detail
            },
            isTabletList: isWide,
            previewedPatientID: previewsPatient ? patientDestinationID ?? spreadPreviewPatient?.id : nil,
            isRegional: previewsPatient
        )
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var presentedPatientID: String? {
        patientDestinationID ?? (model.selectedPatientID == spreadPreviewID ? nil : model.selectedPatientID)
    }

    private func resetChartReturn(endingSession: Bool = false) {
        chartScrollMemory.discardReturn(endingSession: endingSession)
        summaryReturn = nil
    }

    private var mobilePatientSectionSelection: Binding<PatientWorkspaceSection> {
        Binding(get: { model.activePatientSection }, set: { section in
            guard section != model.activePatientSection else { return }
            if model.activePatientSection == .overview { resetChartReturn() }
            chartScrollMemory.isRestoring = section == .overview
            if section != .diary && section != .overview { isCreatingEntry = false }
            model.activePatientSection = section
        })
    }

    private func mobilePatientDestination(isWide: Bool, separatesDiary: Bool = false, isRegional: Bool = false) -> some View {
        let isWriting = isWritingVisit && !separatesDiary
        return VStack(spacing: 0) {
            ScrollViewReader { scroll in
                ScrollView {
                    VStack(alignment: .leading, spacing: 0) {
                        if !isWriting, let detail = model.selectedPatient, detail.id == presentedPatientID {
                            if isRegional || model.activePatientSection == .overview || (separatesDiary && model.activePatientSection == .diary) {
                                MobilePatientChartHeader(model: model, detail: detail, showsFlags: !isRegional)
                                    .padding(.horizontal, 16)
                                    .padding(.top, 8)
                                    .padding(.bottom, 12)
                            } else if isWide {
                                mobileWidePatientHeader(detail)
                            } else if verticalSizeClass == .compact {
                                compactHeightPatientNavigation(detail)
                            } else {
                                compactPatientHeader(detail, matchesContainerWidth: false)
                            }
                            VStack(alignment: .leading, spacing: 0) {
                                pendingPatientDataNotice
                                if isRegional {
                                    patientAllergyStatus(detail, horizontal: true)
                                        .padding(.horizontal, 16)
                                        .padding(.bottom, 4)
                                }
                                mobileSectionNavigation
                            }
                            .padding(.vertical, 4)
                            .background(PlatformColors.groupedBackground)
                            .visualEffect { view, geometry in
                                view.offset(y: max(0, -geometry.frame(in: .named("patient-chart-scroll")).minY))
                            }
                            .zIndex(1)
                        }
                        VStack(alignment: .leading, spacing: ClinicalChartMetrics.sectionSpacing) {
                            workspaceFeedbackLine(hidesDemo: true)
                            if let detail = model.selectedPatient, detail.id == presentedPatientID {
                                if !isWriting && !separatesDiary { newEntryAction() }
                                selectedPatientSections(detail, separatesDiary: separatesDiary, allowsColumns: isWide,
                                                        onShowAdjacentDiary: isRegional ? { showsAdjacentDiary = true } : nil)
                            } else if let profile = model.cachedPatientProfile, profile.id == presentedPatientID {
                                cachedPatientProfile(profile)
                            } else if let patientID = presentedPatientID {
                                pendingPatientDetail(patientID: patientID)
                            } else {
                                emptyDetailState.accessibilityIdentifier("patient-detail-empty")
                            }
                        }
                        .padding(.horizontal, 16)
                        .padding(.top, isWriting ? 4 : 12)
                        .padding(.bottom, 16)
                        .frame(maxWidth: .infinity, alignment: .topLeading)
                    }
                    .accessibilityElement(children: .contain)
                    .accessibilityIdentifier(isWide ? "patient-workspace-detail" : "patient-compact-detail-destination")
                    .id("mobile-patient-chart-top")
                    .background {
                        if let detail = model.selectedPatient, detail.id == presentedPatientID {
                            let patientID = detail.id
                            let generation = chartScrollMemory.resetGeneration
                            PatientChartScrollRestoration(
                                patientID: patientID, section: model.activePatientSection,
                                memory: chartScrollMemory,
                                isCurrent: { model.selectedPatientID == patientID && model.activePatientSection == .overview && chartScrollMemory.resetGeneration == generation },
                                onRestore: {
                                    guard presentedPatientID == patientID, model.activePatientSection == .overview else { return }
                                    summaryReturn = chartScrollMemory.state.returnToChart(patientID: patientID)
                                })
                                .id(generation)
                        }
                    }
                }
                .coordinateSpace(name: "patient-chart-scroll")
                .accessibilityIdentifier("patient-chart-scroll-view")
                .refreshable { await refreshPatientDataIfPossible() }
                .onPreferenceChange(PatientChartHeaderHiddenKey.self) { patientChartHeaderHidden = $0 }
                .onChange(of: chartScrollMemory.resetGeneration) { _ in
                    scroll.scrollTo("mobile-patient-chart-top", anchor: .top)
                }
                .safeAreaPadding(.bottom, 16)
                .clipped()
                .safeAreaInset(edge: .top, spacing: 0) {
                    if isWriting, let detail = model.selectedPatient, detail.id == presentedPatientID {
                        VStack(alignment: .leading, spacing: 0) {
                            pendingPatientDataNotice
                            MobilePatientAllergyStrip(model: model, detail: detail)
                                .padding(.horizontal, 16)
                                .padding(.bottom, 6)
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(PlatformColors.groupedBackground)
                    }
                }
                .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { writingHeight = $0 }
                .onChange(of: isWriting) { _, _ in
                    scroll.scrollTo("mobile-patient-chart-top", anchor: .top)
                }
                .onChange(of: model.activePatientSection) { _ in
                    if model.activePatientSection == .overview {
                        chartScrollMemory.isRestoring = true
                    } else {
                        summaryReturn = nil
                        scroll.scrollTo("mobile-patient-chart-top", anchor: .top)
                    }
                }
            }
            if !separatesDiary { mobilePatientThreshold(isWide: isWide, namesPatient: false) }
        }
        .environment(\.patientChartScrollMemory, chartScrollMemory)
        .environment(\.patientChartPatientID, presentedPatientID)
        .onChange(of: model.selectedPatientID) { _ in isCreatingEntry = false }
        .onChange(of: model.statusMessage) { status in
            if let status, status.hasPrefix("Dettaglio ") {
                UIAccessibility.post(notification: .announcement, argument: status)
            }
        }
        .background(PlatformColors.groupedBackground)
        .navigationTitle(isWriting ? writingPatientName : separatesDiary || (isRegional && model.activePatientSection == .overview) ? "Scheda" : (model.activePatientSection == .overview ? "" : model.activePatientSection.title))
        .toolbar {
            #if DEBUG
            if AppleFoundationDemoMode.isDemoDataset,
               ProcessInfo.processInfo.environment["MEDIFLOW_APPLE_UITEST_CHART_RELOAD"] == "1",
               model.activePatientSection != .overview {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Ricarica dati inventati") {
                        if let patient = model.patients.first(where: { $0.id == presentedPatientID }) {
                            Task { await model.loadPatient(patient) }
                        }
                    }
                    .accessibilityIdentifier("layout-test-reload-chart")
                }
            }
            #endif
            if isWide, patientDestinationID != nil {
                ToolbarItem(placement: .topBarLeading) {
                    Button("Pazienti", systemImage: "chevron.left") {
                        patientDestinationID = nil
                        preferredPatientColumn = .sidebar
                    }
                    .accessibilityIdentifier("patient-back-to-worklist")
                }
            }
            if isWriting {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Riduci la bozza", systemImage: "chevron.down", action: minimizeVisitDraft)
                        .accessibilityIdentifier("diary-writing-minimize")
                }
                .patientBarItem()
            }
            ToolbarItem(placement: .principal) {
                if !separatesDiary, model.activePatientSection == .overview, patientChartHeaderHidden,
                   let detail = model.selectedPatient, detail.id == presentedPatientID {
                    Text("\(detail.lastName) \(detail.firstName)")
                        .font(.headline).lineLimit(1).truncationMode(.tail)
                        .accessibilityAddTraits(.isHeader)
                        .accessibilityIdentifier("patient-navigation-name")
                }
            }
        }
        .navigationBarTitleDisplayMode(.inline)
    }

    private var isWritingVisit: Bool {
        isCreatingEntry && model.activePatientSection == .diary
    }

    private var writingPatientName: String {
        model.selectedPatient.map { "\($0.lastName) \($0.firstName)" } ?? ""
    }

    private func minimizeVisitDraft() {
        UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
        isCreatingEntry = false
    }

    private var mobileSectionNavigation: some View {
        MobilePatientSectionNavigation(selection: mobilePatientSectionSelection, showsMeasuresFirst: $showsMeasuresFirst)
    }

    private func refreshPatientDataIfPossible() async {
        guard model.canRequestPatientDataRefresh else { return }
        await model.refreshPatientData()
    }

    @ViewBuilder
    private func mobilePatientThreshold(isWide: Bool, namesPatient: Bool) -> some View {
        if let detail = model.selectedPatient, detail.id == presentedPatientID {
            if isCreatingEntry && (model.activePatientSection == .diary || model.activePatientSection == .overview) {
                let layout = dynamicTypeSize.isAccessibilitySize
                    ? AnyLayout(VStackLayout(alignment: .leading, spacing: 8))
                    : AnyLayout(HStackLayout(spacing: 12))
                layout {
                    VStack(alignment: .leading, spacing: 4) {
                        if namesPatient {
                            Text("Registra nella scheda di \(detail.lastName) \(detail.firstName)")
                                .font(.subheadline.weight(.semibold))
                        }
                        Text("Bozza non registrata")
                            .mobileChartRole(.label)
                            .foregroundStyle(MobileChartV2Palette(scheme: colorScheme).secondary)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 4)
                            .overlay {
                                Capsule().strokeBorder(MobileChartV2Palette(scheme: colorScheme).draft,
                                    style: StrokeStyle(lineWidth: 1, dash: [3, 3]))
                            }
                            .accessibilityIdentifier("diary-writing-draft-state")
                    }
                    if !dynamicTypeSize.isAccessibilitySize { Spacer(minLength: 0) }
                    Button("Registra") {
                        UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
                        Task { await model.createEntryForSelectedPatient() }
                    }
                        .buttonStyle(LumePrimaryButtonStyle())
                        .disabled(!model.canCreateEntry)
                        .accessibilityHint("Nella scheda di \(detail.lastName) \(detail.firstName)")
                        .accessibilityIdentifier("homebase-create-entry-button")
                }
                .padding(.horizontal, isWide ? 20 : 16)
                .padding(.vertical, verticalSizeClass == .compact ? 2 : 6)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(MobileChartV2Palette(scheme: colorScheme).panel)
                .overlay(alignment: .top) { Divider() }
                .accessibilityElement(children: .contain)
                .accessibilityIdentifier("diary-writing-threshold")
            }
        }
    }

    private func compactHeightPatientNavigation(_ detail: HomeBasePatientDetail) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text("\(detail.lastName) \(detail.firstName)").font(.headline)
                .accessibilityAddTraits(.isHeader)
                .accessibilityIdentifier("patient-workspace-header")
            patientAllergyStatus(detail)
        }
        .padding(.horizontal, 16)
    }

    private func newEntryAction() -> some View {
        MobileNewDiaryEntryButton(model: model)
    }

    /* The wide chart always states identity and recency. */
    private func mobileWidePatientHeader(_ detail: HomeBasePatientDetail) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("\(detail.lastName) \(detail.firstName)")
                .mobileChartRole(.patient)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityHeading(.h1)
            Text(PairedPatientsWorkspaceSupport.labeledCompactTaxCode(detail.taxCode, type: detail.identifierType))
                .font(.subheadline)
                .codice()
                .foregroundStyle(.secondary)
            if let birth = PairedPatientsWorkspaceSupport.birthText(
                birthDate: detail.birthDate, precision: detail.birthDatePrecision, birthYear: detail.birthYear
            ) {
                Text(detail.birthDatePrecision == "estimated" ? "Nascita: \(birth)" : "Nato il \(birth)")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
            }
            if let updated = detail.updatedAt {
                Text("Aggiornato \(PairedPatientsWorkspaceSupport.relativeUpdated(updated))")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            }
            patientAllergyStatus(detail)
        }
        .padding(.horizontal, 24)
        .padding(.top, 20)
        .padding(.bottom, 12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("patient-workspace-header")
    }

    private var mobileCanvasColor: Color {
        MobileChartV2Palette(scheme: colorScheme).canvas
    }

    @ViewBuilder
    private func mobileWorklistStatus(showsCompactSetup: Bool) -> some View {
        if !dynamicTypeSize.isAccessibilitySize {
            mobilePairedStatus(showsCompactSetup: showsCompactSetup)
            if showsWorklistFeedback { workspaceFeedbackLine(hidesDemo: true) }
        }
    }

    private var showsWorklistFeedback: Bool {
        let phase = mobilePairedStatusPresentation.phase
        if let error = model.errorMessage { return phase != .error && error != HomeBaseClientError.sessionExpiredMessage }
        return model.statusMessage.map {
            isVisibleWorkspaceStatus($0, hidesDemo: true) && !(phase == .sessionExpired && $0.hasSuffix("Accedi di nuovo per continuare."))
        } ?? false
    }

    @ViewBuilder
    private var pendingPatientDataNotice: some View {
        #if DEBUG
        let awaitsData = model.chartAwaitsPatientData || MobilePairedStatusUITestOverride.load()?.state == .outdated
        #else
        let awaitsData = model.chartAwaitsPatientData
        #endif
        if awaitsData {
            Label("Dati non ancora aggiornati", systemImage: "clock.badge.exclamationmark")
                .font(.footnote.weight(.semibold))
                .foregroundStyle(LumePalette.warning)
                .padding(.horizontal, 16)
                .padding(.bottom, 4)
                .accessibilityIdentifier("patient-data-pending")
        }
    }

    private var mobilePairedStatusPresentation: MobilePairedStatusPresentation {
        #if DEBUG
        if let override = MobilePairedStatusUITestOverride.load() {
            return override.presentation
        }
        #endif
        return .make(
            connectionState: model.connectionState,
            isWorking: model.isWorking || model.isRefreshingPatientData,
            errorMessage: model.errorMessage,
            reconciliationLine: model.reconciliationLine,
            cacheIsStale: model.cacheIsStale,
            hasPairing: model.hasPairing,
            awaitsPatientData: model.patientDataRefreshPending
        )
    }

    private func mobilePairedStatus(showsCompactSetup: Bool) -> some View {
        MobilePairedStatusView(
            presentation: mobilePairedStatusPresentation,
            showsCompactSetup: showsCompactSetup,
            showsWorkspaceFeedback: showsWorklistFeedback
        ) {
            #if DEBUG
            if MobilePairedStatusUITestOverride.load() != nil { return }
            #endif
            switch model.connectionState {
            case .notLoaded, .sessionExpired:
                showsConnectionSetup = true
            case .cached, .pairedOnline, .pairedOfflineDegraded:
                Task { await model.updatePatients() }
            }
        }
    }
    #endif

    #if os(macOS)
    /// Window toolbar for the patients workspace.
    ///
    /// The chart actions live here, not in a grid inside the chart: on macOS the
    /// toolbar is the system's control surface, it adopts the platform material
    /// on its own, and it leaves the chart to the clinical content. The
    /// destructive action stays behind a menu rather than sitting one stray
    /// click away from the edit button.
    @ToolbarContentBuilder
    private var macOSWorkspaceToolbar: some ToolbarContent {
        ToolbarItem(placement: .primaryAction) {
            Button {
                model.startCreatingPatient()
            } label: {
                Label("Nuovo paziente", systemImage: "person.badge.plus")
            }
            .disabled(!model.canStartCreatingPatient)
            .help("Nuovo paziente")
            .accessibilityIdentifier("new-patient-toolbar-button")
        }

        if model.selectedPatient != nil, !isCreatingEntry {
            ToolbarItem(placement: .primaryAction) {
                Button {
                    model.activePatientSection = .overview
                    isCreatingEntry = true
                } label: {
                    Label(model.hasNewEntryDraft ? "Riprendi la bozza" : "Nuova voce", systemImage: "square.and.pencil")
                }
                .buttonStyle(LumePrimaryButtonStyle())
                .disabled(model.isWorking)
                .keyboardShortcut("n", modifiers: [.command, .shift])
                .accessibilityIdentifier("homebase-open-new-entry-button")
            }
        }

        // Same control, same identifier, on both platforms: the scope belongs
        // with the list it scopes wherever that list is shown.
        ambulatoryScopeToolbarItem

        // Separates "create" from "act on the open chart": on macOS 26 the
        // toolbar renders each group as its own glass island, which is what makes
        // the grouping read at a glance rather than as one undifferentiated row.
        if #available(macOS 26.0, *), model.selectedPatient != nil {
            ToolbarSpacer(.fixed)
        }

        if let detail = model.selectedPatient {
            ToolbarItemGroup(placement: .primaryAction) {
                Button {
                    model.startEditingPatient()
                } label: {
                    Label("Modifica", systemImage: "pencil")
                }
                .disabled(model.isEditingPatient)
                .help("Modifica anagrafica")
                .accessibilityIdentifier("edit-patient-toolbar-button")

                Button {
                    confirmsFHIRExport = true
                } label: {
                    Label("Esporta FHIR", systemImage: "doc.badge.arrow.up")
                }
                .disabled(!model.canPrepareFHIRExport)
                .help("Valida ed esporta FHIR in locale")
                .accessibilityIdentifier("patient-export-fhir-toolbar-button")

                if let fhirURL = model.patientFHIRExportURL {
                    ShareLink(item: fhirURL) {
                        Label("Condividi FHIR", systemImage: "square.and.arrow.up")
                    }
                    .accessibilityIdentifier("patient-share-fhir-toolbar-button")
                }

                Menu {
                    if detail.isArchived == true {
                        Button {
                            patientLifecycleSheet = .unarchive
                        } label: {
                            Label("Riattiva paziente", systemImage: "archivebox")
                        }
                        .disabled(!model.canUnarchivePatient)
                        .accessibilityIdentifier("unarchive-patient-toolbar-button")
                    } else {
                        Button {
                            patientLifecycleSheet = .archive
                        } label: {
                            Label("Archivia paziente", systemImage: "archivebox")
                        }
                        .disabled(!model.canArchivePatient)
                        .accessibilityIdentifier("archive-patient-toolbar-button")
                    }

                    if model.showsLombardyFeatures {
                        Button {
                            Task { await model.openPrregHandoff() }
                        } label: {
                            Label("Prescrittivo regionale", systemImage: "arrow.up.forward.app")
                        }
                        .accessibilityIdentifier("patient-prreg-handoff-toolbar-button")
                    }

                    Divider()

                    Button(role: .destructive) {
                        patientLifecycleSheet = .delete
                    } label: {
                        Label("Elimina paziente", systemImage: "trash")
                    }
                    .disabled(!model.canSoftDeletePatient)
                    .accessibilityIdentifier("soft-delete-patient-toolbar-button")
                } label: {
                    Label("Altre azioni", systemImage: "ellipsis.circle")
                }
                .help("Altre azioni sulla scheda")
                .accessibilityIdentifier("patient-actions-toolbar-menu")
            }
        }
    }

    // A single desktop split below the app navigation. A nested
    // NavigationSplitView extends its toolbar material over the patient header;
    // HSplitView leaves that chrome to the root NavigationStack.
    private var macOSWorkspace: some View {
        HSplitView {
            VStack(alignment: .leading, spacing: 0) {
                VStack(alignment: .leading, spacing: 8) {
                    connectionSetupBanner
                    workspaceFeedbackLine()
                }
                .padding(.horizontal, 12)
                .padding(.top, 8)
                .padding(.bottom, 4)

                // The worklist owns its own padding and its own vertical
                // distribution: applied here, every one of its top-level
                // elements got the frame and spread across the column.
                patientsListContent
            }
            .frame(minWidth: 240, idealWidth: 270, maxWidth: 300, maxHeight: .infinity)
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("patient-workspace-sidebar")
            // The identity is outside the scrolling plane, including
            // its system edge effect; it must remain readable during a scroll.
            VStack(spacing: 0) {
                if let detail = model.selectedPatient {
                    patientWorkspaceHeader(detail)
                    MacPatientSectionNavigation(selection: $model.activePatientSection)
                        .padding(.horizontal, 20)
                        .padding(.bottom, 8)
                    Divider()
                }
                // Keep the split pane stable while resetting only its scroll
                // position. Replacing the pane identity also moved AppKit's divider.
                ScrollViewReader { scroll in
                    ScrollView {
                        patientDetailContent
                            .padding(20)
                            // Keep clinical rows within a comfortable reading width.
                            .frame(maxWidth: 1000, alignment: .leading)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .id("patient-chart-scroll-top")
                    }
                    .onChange(of: model.activePatientSection) { _ in
                        scroll.scrollTo("patient-chart-scroll-top", anchor: .top)
                    }
                }
                macDiaryWritingThreshold
            }
            .background {
                GeometryReader { geometry in
                    Color.clear.preference(key: MacPatientDetailWidthKey.self, value: geometry.size.width)
                }
            }
            .onPreferenceChange(MacPatientDetailWidthKey.self) { macDetailWidth = $0 }
            .background(PlatformColors.chartCardSurface)
            .frame(minWidth: 360, maxWidth: .infinity, maxHeight: .infinity)
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("patient-workspace-detail")
        }
        .onChange(of: model.statusMessage) { status in
            guard let status, PatientWorkspaceStatusPresentation.isAnnouncementOnly(status), let application = NSApp else { return }
            NSAccessibility.post(element: application, notification: .announcementRequested,
                                 userInfo: [.announcement: status, .priority: NSAccessibilityPriorityLevel.medium.rawValue])
        }
    }

    @ViewBuilder
    private var macDiaryWritingThreshold: some View {
        if let detail = model.selectedPatient, isCreatingEntry,
           model.activePatientSection == .overview || model.activePatientSection == .diary {
            HStack(spacing: 16) {
                VStack(alignment: .leading, spacing: 4) {
                    Text("Registra nella scheda di \(detail.lastName) \(detail.firstName)")
                        .font(.body.weight(.semibold))
                    Text("Bozza non registrata").font(.caption)
                    if !model.newEntryAttachmentIds.isEmpty {
                        Text("\(model.newEntryAttachmentIds.count) allegati selezionati").font(.caption)
                    }
                }
                Spacer(minLength: 8)
                Button("Registra") { Task { await model.createEntryForSelectedPatient() } }
                    .buttonStyle(LumePrimaryButtonStyle())
                    .disabled(!model.canCreateEntry)
                    .accessibilityIdentifier("homebase-create-entry-button")
            }
            .padding(16)
            .background(PlatformColors.chartCardSurface)
            .overlay(alignment: .top) { Divider() }
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("diary-writing-threshold")
        }
    }

    private func patientWorkspaceHeader(_ detail: HomeBasePatientDetail) -> some View {
        let name = "\(detail.lastName) \(detail.firstName)"
        let metadata = patientWorkspaceHeaderMetadata(detail)

        return VStack(alignment: .leading, spacing: 8) {
            Group {
                if dynamicTypeSize >= .accessibility1 {
                    patientWorkspaceHeaderVertical(name: name, metadata: metadata)
                } else {
                    ViewThatFits(in: .horizontal) {
                        HStack(alignment: .firstTextBaseline, spacing: 16) {
                            patientWorkspaceHeaderName(name)
                            Spacer(minLength: 16)
                            patientWorkspaceHeaderAtoms(metadata)
                        }
                        patientWorkspaceHeaderVertical(name: name, metadata: metadata)
                    }
                }
            }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("\(name). \(metadata)")
            .accessibilityHeading(.h1)
            patientAllergyStatus(detail)
        }
        .padding(.horizontal, 20)
        .padding(.top, 16)
        .padding(.bottom, 12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("patient-workspace-header")
    }

    private func patientWorkspaceHeaderVertical(name: String, metadata: String) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            patientWorkspaceHeaderName(name)
            patientWorkspaceHeaderAtoms(metadata)
        }
    }

    private func patientWorkspaceHeaderName(_ name: String) -> some View {
        Text(name)
            .inkVoice(28)
            .fixedSize(horizontal: false, vertical: true)
    }

    private func patientWorkspaceHeaderAtoms(_ metadata: String) -> some View {
        Text(metadata)
            .font(.subheadline)
            .registro()
            .foregroundStyle(.secondary)
            .fixedSize(horizontal: false, vertical: true)
    }

    private func patientWorkspaceHeaderMetadata(_ detail: HomeBasePatientDetail) -> String {
        var atoms: [String] = []
        let identifier = PairedPatientsWorkspaceSupport.labeledCompactTaxCode(detail.taxCode, type: detail.identifierType)
        if !identifier.isEmpty { atoms.append(identifier) }
        if let age = PairedPatientsWorkspaceSupport.ageText(
            birthDate: detail.birthDate, precision: detail.birthDatePrecision, birthYear: detail.birthYear
        ) {
            atoms.append(age)
        }
        if let updatedAt = detail.updatedAt {
            atoms.append("Aggiornato \(PairedPatientsWorkspaceSupport.relativeUpdated(updatedAt))")
        } else {
            atoms.append("Aggiornamento non disponibile")
        }
        return atoms.joined(separator: " · ")
    }

    #endif

    @ViewBuilder
    private var patientDetailContent: some View {
        if let detail = model.selectedPatient {
            // No card around the cards. Every section below already draws its own
            // surface, so wrapping the lot in one more produced a card inside a
            // card: two nested rounded rectangles, two borders, and a hierarchy
            // that says the whole chart is one object rather than a sequence of
            // readable ones. The chart reads as a thread — you open a patient and
            // scroll their sections — and a thread has no outer envelope.
            selectedPatientSections(detail)
        } else if let profile = model.cachedPatientProfile {
            cachedPatientProfile(profile)
        } else if let patientID = model.selectedPatientID {
            pendingPatientDetail(patientID: patientID)
        } else if model.errorMessage != nil || !isPatientWorklistUsable {
            VStack(alignment: .leading, spacing: 12) {
                Label(model.connectionState.title, systemImage: "exclamationmark.circle")
                    .font(.headline)
                Button("Apri collegamento") { showsConnectionSetup = true }
            }
            .frame(maxWidth: .infinity, minHeight: 260, alignment: .center)
            .accessibilityIdentifier("patient-detail-unavailable")
        } else {
            emptyDetailState
                .accessibilityIdentifier("patient-detail-empty")
        }
    }

    /* A historical profile never enters the editable online chart. */
    private func cachedPatientProfile(_ profile: HomeBasePatientDetail) -> some View {
        CachedPatientProfileView(
            profile: profile,
            metadata: model.cachedProfileMetadata,
            lockedFields: model.cachedProfileLockedFields
        )
    }

    private func pendingPatientDetail(patientID: String) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            if model.isWorking {
                ProgressView("Caricamento della scheda…")
                    .accessibilityIdentifier("patient-detail-loading")
            } else if let error = model.errorMessage {
                Label("Scheda non disponibile", systemImage: "exclamationmark.triangle")
                    .font(.headline)
                    .foregroundStyle(LumePalette.critical)
                Text(error)
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .accessibilityIdentifier("patient-detail-load-error")
                retryPatientDetailButton(patientID: patientID)
            } else if model.connectionState == .cached || model.connectionState == .pairedOfflineDegraded {
                Label("Profilo non disponibile offline", systemImage: "wifi.slash")
                    .font(.headline)
                Text(model.reconciliationLine)
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                Button("Ricollega il computer") {
                    Task { await model.loadPatients() }
                }
                .frame(minHeight: 44)
                .accessibilityIdentifier("patient-cache-reconnect-button")
            } else {
                Label("Dettaglio da ricaricare", systemImage: "arrow.clockwise")
                    .font(.headline)
                Text("La selezione resta attiva, ma i dati clinici devono essere ricaricati prima di essere mostrati.")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                retryPatientDetailButton(patientID: patientID)
            }
        }
        .padding(20)
        .frame(maxWidth: 520, minHeight: 260, alignment: .leading)
        .lumeSurface(zone: .focal)
        .accessibilityIdentifier("patient-detail-pending")
    }

    private func retryPatientDetailButton(patientID: String) -> some View {
        Button("Ricarica scheda") {
            guard let patient = model.patients.first(where: { $0.id == patientID }) else { return }
            Task { await model.loadPatient(patient) }
        }
        .disabled(!model.canChangePatientSelection)
        .accessibilityIdentifier("patient-detail-reload-button")
    }
    #if DEBUG
    // Screenshot/UI-test affordance: render only the open patient's clinical
    // sections (skip the pairing card) so the detail view can be captured from
    // the top without scrolling. Debug-only, never compiled into release.
    private var focusedDetailOnly: Bool {
        ProcessInfo.processInfo.environment["MEDIFLOW_APPLE_UITEST_FOCUS_DETAIL"] == "1"
    }
    #endif

    @ViewBuilder
    private var connectionSetupBanner: some View {
        if let message = connectionSetupMessage {
            VStack(alignment: .leading, spacing: 8) {
                Label("Collegamento richiesto", systemImage: "exclamationmark.triangle.fill")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(LumePalette.warning)
                Text(message)
                    .font(.caption)
                    .fixedSize(horizontal: false, vertical: true)
                Button("Configura collegamento") {
                    showsConnectionSetup = true
                }
                .buttonStyle(.borderedProminent)
                .accessibilityHint("Apre le impostazioni necessarie per caricare i pazienti.")
                .accessibilityIdentifier("homebase-configuration-button")
            }
            .padding(12)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(LumePalette.warning.opacity(0.12), in: RoundedRectangle(cornerRadius: LumeGeometry.controlRadius))
            .overlay(RoundedRectangle(cornerRadius: LumeGeometry.controlRadius).strokeBorder(LumePalette.warning.opacity(0.4)))
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("homebase-connection-banner")
        }
    }

    private var isPatientWorklistUsable: Bool {
        switch model.connectionState {
        case .pairedOnline:
            return true
        case .cached, .pairedOfflineDegraded, .notLoaded:
            return !model.patients.isEmpty
        case .sessionExpired:
            return false
        }
    }

    private var connectionSetupMessage: String? {
        guard !isPatientWorklistUsable else { return nil }
        if model.errorMessage != nil {
            return "Non è possibile caricare i pazienti. Controlla il collegamento e riprova."
        }
        switch model.connectionState {
        case .sessionExpired:
            return "La sessione è scaduta. Accedi di nuovo per continuare."
        case .pairedOfflineDegraded:
            return "Il collegamento non è disponibile. Configuralo per ricaricare i pazienti."
        case .cached:
            return "L'elenco locale non è disponibile. Configura il collegamento per caricare i pazienti."
        case .notLoaded:
            return "Configura il collegamento per caricare l'elenco pazienti."
        case .pairedOnline:
            return nil
        }
    }

    private var patientsListContent: some View {
        PairedPatientsWorklistView(
            model: model,
            patientQuery: $search.patientQuery,
            patientViewMode: $patientViewMode,
            patientSortMode: $patientSortMode
        )
    }

    private var emptyDetailState: some View {
        VStack(spacing: 12) {
            Image(systemName: "person.text.rectangle")
                .font(.largeTitle)
                .foregroundStyle(.secondary)
                .accessibilityHidden(true) // The adjacent text states the empty selection.
            Text("Seleziona un paziente")
                .font(.headline)
            Text("Scegli un paziente dall'elenco per vederne scheda, diario, terapie, controlli e osservazioni.")
                .font(.subheadline)
                .lumeInchiostro(bozza: true)
                .multilineTextAlignment(.center)
        }
        .frame(maxWidth: 420)
        .frame(maxWidth: .infinity, minHeight: 320)
        .accessibilityElement(children: .contain) // Keep the container identifier off its children.
    }

    /// Native disclosure for the open patient's identity.
    ///
    /// This was a plain Button whose only affordance was a bare chevron.
    /// DisclosureGroup states expanded and collapsed natively, keeps the label
    /// readable, exposes the revealed block as its own accessibility subtree,
    /// and is operable from the keyboard without hand-written plumbing.
    private func compactPatientHeader(
        _ detail: HomeBasePatientDetail,
        matchesContainerWidth: Bool = true
    ) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            patientAllergyStatus(detail)
            DisclosureGroup(isExpanded: $isCompactPatientHeaderExpanded) {
                VStack(alignment: .leading, spacing: ClinicalChartMetrics.itemSpacing) {
                    if let birth = PairedPatientsWorkspaceSupport.birthText(
                        birthDate: detail.birthDate, precision: detail.birthDatePrecision, birthYear: detail.birthYear
                    ) {
                        headerIdentityRow(detail.birthDatePrecision == "estimated" ? "Nascita" : "Nato il", birth)
                    }
                    headerIdentityRow(
                        detail.identifierType == "none"
                            ? "Identificativo"
                            : PairedPatientsWorkspaceSupport.identifierTitle(detail.taxCode, type: detail.identifierType),
                        detail.identifierType == "none"
                            ? "Non ancora disponibile"
                            : PairedPatientsWorkspaceSupport.compactTaxCode(detail.taxCode)
                    )
                    // One uniquely identified revealed child, so a test can prove
                    // the disclosure opened rather than inferring it.
                    .accessibilityIdentifier("patient-compact-header-taxcode")
                }
                .padding(.top, 8)
                .frame(maxWidth: .infinity, alignment: .leading)
                // The whole header is one affordance: tap it anywhere to close it.
                //
                // A DisclosureGroup only toggles on its *label*, but its frame grows
                // to include the block it reveals — so where a tap lands depends on
                // how tall the revealed block happens to be. Setting the name at
                // headline and giving the rows real spacing pushed the expanded
                // frame's centre below the label, and the header opened and would
                // not close again. Making the revealed block toggle too removes the
                // dependency on that measurement instead of tuning it: a reader who
                // taps the birth date to dismiss the block gets what they asked for.
                .contentShape(.rect)
                .onTapGesture { isCompactPatientHeaderExpanded = false }
                // Container for the revealed block only, so the group's identifier
                // stops propagating onto these Text children and each keeps its own.
                // Deliberately not on the DisclosureGroup or its label: that is what
                // preserves the native button role and its expanded/collapsed state.
                .accessibilityElement(children: .contain)
            } label: {
                compactPatientHeaderLabel(detail)
            }
            .accessibilityHint("Mostra o nasconde data di nascita e codice fiscale mascherato.")
            .accessibilityIdentifier("patient-compact-header-disclosure")
        }
        // A DisclosureGroup paints its whole label with the accent colour, so a
        // `.foregroundStyle` on the name alone lost: the patient's name rendered
        // blue, like a link to somewhere else. Setting the style on the group
        // gives the label back to the content; `.tint` still drives the chevron,
        // which is the part that really is a control.
        .foregroundStyle(.primary)
        .tint(PlatformColors.freshInk)
        .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
        // Identity is an opaque part of the clinical document.
        #if os(iOS)
        .background(PlatformColors.groupedBackground)
        #else
        .background(PlatformColors.chartCardSurface)
        #endif
        // No accessibility label override here on purpose: an explicit label on
        // the group merges it into one element and hides the native disclosure
        // control. DisclosureGroup already announces its label and its
        // expanded/collapsed state; the label view carries the patient identity.
        // The identifier goes on the control itself, so it is not the one the
        // workspace ancestor propagates to unnamed descendants.
        .accessibilityElement(children: .contain)
        // `containerRelativeFrame` resolves against the nearest container, which
        // for a safe-area inset is not the column the inset belongs to. In the
        // two-column arrangement the header is already bounded by its column, so
        // it asks for its column's width and nothing wider.
        .modifier(CompactContainerWidth(isEnabled: matchesContainerWidth))
    }

    /// The disclosure's own label: patient identity plus heading semantics.
    /// It carries no identifier and does not become its own accessibility
    /// element, because collapsing it into one turned the label into an inert
    /// static node and hid the native disclosure control underneath it.
    @ViewBuilder
    private func compactPatientHeaderLabel(_ detail: HomeBasePatientDetail) -> some View {
        // Primary, not tinted. A DisclosureGroup paints its label with the accent
        // colour, which turned the patient's name blue and made the one piece of
        // content on screen look like a link to somewhere else. The chevron keeps
        // the tint, because the chevron really is the control.
        let name = Text("\(detail.lastName) \(detail.firstName)")
            #if os(iOS)
            .mobileChartRole(.patient)
            #else
            .inkVoice(28)
            #endif
            .foregroundStyle(.primary)
        let birthYear = PairedPatientsWorkspaceSupport.birthYearText(from: detail.birthDate)
        Group {
            if dynamicTypeSize >= .accessibility1 {
                VStack(alignment: .leading, spacing: 3) {
                    name.fixedSize(horizontal: false, vertical: true)
                    if let birthYear {
                        Text(birthYear).font(.caption).registro().foregroundStyle(.secondary)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            } else {
                HStack(spacing: 8) {
                    name
                    if let birthYear {
                        Text(birthYear).font(.caption).registro().foregroundStyle(.secondary)
                    }
                    Spacer(minLength: 8)
                }
            }
        }
        .frame(minHeight: 44)
        .accessibilityAddTraits(.isHeader)
    }

    /// What the workspace has to say about its last action, said where the action
    /// happened.
    ///
    /// `statusMessage` and `errorMessage` were rendered in exactly one place: the
    /// pairing form. On iOS that form is a configuration sheet, so every outcome
    /// the workspace produced — a scope switched, a load failed — was announced to
    /// a screen the clinician was not looking at. Switching ambulatory gave no
    /// confirmation anywhere, and an error from loading patients was invisible
    /// unless you happened to open the connection settings.
    ///
    /// Errors take precedence over status: if something failed, saying what
    /// succeeded first would bury it.
    @ViewBuilder
    private func workspaceFeedbackLine(hidesDemo: Bool = false) -> some View {
        if let error = model.errorMessage {
            Label(error, systemImage: "xmark.circle.fill")
                .font(.caption)
                .monospacedDigit()
                .foregroundStyle(LumePalette.critical)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
                .accessibilityIdentifier("workspace-error-message")
        } else if let status = model.statusMessage, isVisibleWorkspaceStatus(status, hidesDemo: hidesDemo) {
            Text(status)
                .font(.caption)
                .lumeInchiostro(bozza: false)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
                .accessibilityIdentifier("workspace-status-message")
        }
    }

    private func isVisibleWorkspaceStatus(_ status: String, hidesDemo: Bool) -> Bool {
        #if os(macOS)
        !PatientWorkspaceStatusPresentation.isAnnouncementOnly(status)
        #else
        !hidesDemo || (status != "Dati di test caricati." && !status.hasPrefix("Dettaglio "))
        #endif
    }

    /// The active ambulatory, in the toolbar of the list it scopes.
    ///
    /// This control lived in the pairing form, so on iOS it was behind a
    /// configuration sheet that is not even on the same screen as the worklist,
    /// and on macOS it sat among server URLs and tokens. But the scope is not a
    /// pairing setting: it is the ward or clinic a clinician is working in, and it
    /// changes during a shift. It belongs beside the sort order, which is the
    /// other thing that decides what this list shows.
    ///
    /// Same identifier as before, because it is the same control — moved, not
    /// duplicated. It renders only when the host has published ambulatories.
    @ToolbarContentBuilder
    private var ambulatoryScopeToolbarItem: some ToolbarContent {
        if !model.availableAmbulatories.isEmpty {
            ToolbarItem(placement: .primaryAction) {
                Menu {
                    ForEach(model.availableAmbulatories) { ambulatory in
                        Button(ambulatory.name) {
                            model.selectAmbulatory(ambulatory.id)
                        }
                    }
                } label: {
                    Label(activeAmbulatoryScopeLabel, systemImage: "building.2")
                }
                .accessibilityLabel("Ambulatorio attivo")
                .accessibilityValue(activeAmbulatoryScopeLabel)
                .accessibilityIdentifier("ambulatory-scope-picker")
            }
        }
    }

    private var activeAmbulatoryScopeLabel: String {
        if let match = model.availableAmbulatories.first(where: { $0.id == model.ambulatoryId }) {
            return match.name
        }
        return model.ambulatoryId.isEmpty ? "Tutti gli ambulatori" : model.ambulatoryId
    }

    /// A labelled identity fact, as a pair rather than a sentence.
    ///
    /// These were single strings — "Codice fiscale: …L0002X" — so the label and
    /// the value shared one typographic register and the eye had to parse a
    /// colon to tell them apart. Split, the label recedes and the value, which
    /// is what gets read and compared, stands in the monospaced register the
    /// rest of the chart uses for codes.
    private func headerIdentityRow(_ label: String, _ value: String) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Text(label)
                .font(.caption)
                .foregroundStyle(.secondary)
                .frame(width: 104, alignment: .leading)
            Text(value)
                .font(.subheadline)
                .registro()
                .foregroundStyle(.primary)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
        }
        .accessibilityElement(children: .combine)
    }



    private var populatedPatientSections: [(section: PatientWorkspaceSection, count: Int)] {
        // These are loaded records, not totals: paired list routes can be bounded.
        let sections: [(section: PatientWorkspaceSection, count: Int)] = [
            (.diary, model.entries.count),
            (.therapies, model.therapies.count),
            (.clinical, model.checkups.count + model.observations.count),
            (.prescriptions, model.servicePrescriptions.count + model.prostheticPrescriptions.count)
        ]
        return sections.filter { $0.count > 0 }
    }

    private var patientContents: some View {
        VStack(alignment: .leading, spacing: 12) {
            ForEach(populatedPatientSections, id: \.section) { item in
                patientSectionLink(item.section, status: "\(item.count) caricati")
            }
            if capabilities.hasCapability("network.replica.readonly-documents"),
               model.attachmentsLoadState != .loaded || !model.attachments.isEmpty {
                patientSectionLink(.documents, status: attachmentContentsStatus)
            }
        }
        .chartCard()
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("patient-chart-contents")
    }

    private var attachmentContentsStatus: String {
        switch model.attachmentsLoadState {
        case .loaded: return model.attachments.isEmpty ? "Nessun documento" : "\(model.attachments.count) caricati"
        case .loading: return "Caricamento…"
        case .idle: return "Da consultare"
        case .failed: return "Lettura non riuscita"
        case .unavailable: return "Non disponibili"
        }
    }

    private func patientSectionLink(_ section: PatientWorkspaceSection, status: String) -> some View {
        Button {
            model.activePatientSection = section
        } label: {
            HStack(spacing: 12) {
                VStack(alignment: .leading, spacing: 4) {
                    Label(section.title, systemImage: section.symbolName)
                        .font(.body.weight(.semibold))
                    Text(status)
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                }
                Spacer(minLength: 8)
                Image(systemName: "chevron.right").font(.footnote)
            }
            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("patient-open-section-\(section.rawValue)")
    }

    private func openPatientSummary(_ category: PatientChartSummaryCategory, patientID: String) {
        guard model.selectedPatientID == patientID else { return }
        #if os(iOS)
        showsMeasuresFirst = category == .measures
        chartScrollMemory.captureSummary(patientID: patientID, category: category)
        #endif
        model.activePatientSection = category.destination
    }

    private static var sectionSpacing: CGFloat { ClinicalChartMetrics.sectionSpacing }

    private var activePatientSectionSpacing: CGFloat {
        #if os(iOS)
        model.activePatientSection == .overview ? 0 : Self.sectionSpacing
        #else
        Self.sectionSpacing
        #endif
    }

    private func patientOverview(_ detail: HomeBasePatientDetail, showsVisitChanges: Bool = false, onShowAdjacentDiary: (() -> Void)? = nil) -> some View {
        #if os(macOS)
        VStack(alignment: .leading, spacing: 20) {
            PatientClinicalOverview(model: model, detail: detail)
            DisclosureGroup("Altri dati della scheda") { patientProfileFacts(detail) }
        }
        #else
        patientProfileFacts(detail, showsVisitChanges: showsVisitChanges, onShowAdjacentDiary: onShowAdjacentDiary)
        #endif
    }

    private func patientProfileFacts(_ detail: HomeBasePatientDetail, showsVisitChanges: Bool = false, onShowAdjacentDiary: (() -> Void)? = nil) -> some View {
        PairedPatientDetailSection(
                model: model,
                detail: detail,
                patientLifecycleSheet: $patientLifecycleSheet,
                icdQuery: $search.icdQuery,
                confirmsFHIRExport: $confirmsFHIRExport,
                onOpenSummary: { category in openPatientSummary(category, patientID: detail.id) },
                summaryReturn: summaryReturn,
                allergies: PatientAllergiesCodec.decodeResult(detail.allergies).values?.map(\.displayText) ?? [],
                showsVisitChanges: showsVisitChanges,
                onShowAdjacentDiary: onShowAdjacentDiary
            )
            .chartCard()
    }

    private var patientDiary: some View { patientDiary(usesRegionalControls: false) }

    private var writingHeightForComposer: CGFloat? {
        #if os(iOS)
        isWritingVisit ? writingHeight : nil
        #else
        nil
        #endif
    }

    private func patientDiary(usesRegionalControls: Bool, showsVisitChanges: Bool = false) -> some View {
        PairedPatientDiarySection(
            model: model, capabilities: capabilities,
            entryTypeFilter: $entryTypeFilter,
            showsDeletedDiaryEntries: $showsDeletedDiaryEntries,
            confirmsReplacingEntryTemplate: $confirmsReplacingEntryTemplate,
            isCreatingEntry: $model.isDiaryComposerOpen,
            entryDeletionCandidate: $entryDeletionCandidate,
            presentingScale: $presentingScale,
            attachmentDetailCandidate: $attachmentDetailCandidate,
            usesRegionalControls: usesRegionalControls,
            showsVisitChanges: usesRegionalControls || showsVisitChanges,
            writingHeight: writingHeightForComposer
        )
        .chartCard()
    }

    @ViewBuilder
    private func selectedPatientSections(_ detail: HomeBasePatientDetail, separatesDiary: Bool = false,
                                         allowsColumns: Bool = false, onShowAdjacentDiary: (() -> Void)? = nil) -> some View {
        VStack(alignment: .leading, spacing: activePatientSectionSpacing) {
            switch model.activePatientSection {
            case .overview:
            #if os(macOS)
            let usesColumns = macDetailWidth >= 680 && !dynamicTypeSize.isAccessibilitySize
            #else
            let usesColumns = allowsColumns && !dynamicTypeSize.isAccessibilitySize
            #endif
            let columns = usesColumns
                ? AnyLayout(HStackLayout(alignment: .top, spacing: 28))
                : AnyLayout(VStackLayout(alignment: .leading, spacing: 28))
            columns {
                patientOverview(detail, showsVisitChanges: !separatesDiary, onShowAdjacentDiary: onShowAdjacentDiary)
                    .frame(minWidth: 0, maxWidth: .infinity, alignment: .topLeading)
                if !separatesDiary {
                    patientDiary
                        .frame(minWidth: 0, maxWidth: .infinity, alignment: .topLeading)
                }
            }
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("patient-chart-columns")
            #if os(macOS)
            NativePatientInsightView(workspaceModel: model).chartCard()
            NativeSmartImportView(workspaceModel: model).chartCard()
            #else
            DisclosureGroup(isExpanded: chartScrollMemory.disclosure(.aiTools, patientID: detail.id)) {
                VStack(alignment: .leading, spacing: 20) {
                    NativePatientInsightView(workspaceModel: model)
                    Divider()
                    NativeSmartImportView(workspaceModel: model)
                }
                .padding(.top, 12)
            } label: {
                Text("Strumenti con IA").font(.headline)
            }
            .padding(14)
            .mobileChartIsland()
            .padding(.top, 20)
            .accessibilityIdentifier("patient-ai-tools-disclosure")
            .background {
                PatientChartScrollAnchor(patientID: detail.id, id: "patient-ai-tools-disclosure", memory: chartScrollMemory)
            }
            #endif
            #if !os(macOS)
            // Patient facts precede optional collection summaries.
            if !populatedPatientSections.isEmpty ||
                (capabilities.hasCapability("network.replica.readonly-documents") &&
                 (model.attachmentsLoadState != .loaded || !model.attachments.isEmpty)) {
                DisclosureGroup("Altre sezioni della cartella", isExpanded: chartScrollMemory.disclosure(.contents, patientID: detail.id)) {
                    patientContents.padding(.top, 12)
                }
                .disclosureGroupStyle(PatientChartContentsDisclosureStyle())
                .font(.headline)
                .padding(.horizontal, 14)
                .padding(.vertical, 4)
                .mobileChartIsland()
                .padding(.top, 12)
                .background {
                    PatientChartScrollAnchor(patientID: detail.id, id: "patient-chart-contents-disclosure", memory: chartScrollMemory)
                }
            }
            #endif
            case .diary:
            if separatesDiary { patientOverview(detail) }
            else { patientDiary }
            case .scales:
            PairedPatientScalesSection(
                model: model,
                presentingScale: $presentingScale
            )
            .chartSectionCard()
            case .therapies:
            PairedPatientTherapiesSection(
                model: model,
                therapyStatusFilter: $therapyStatusFilter,
                confirmsDeletingTherapy: $confirmsDeletingTherapy,
                therapyDeletionCandidateId: $therapyDeletionCandidateId
            )
            .chartSectionCard()
            #if os(iOS)
            NativeTreatmentReasoningView()
                .padding(14)
                .frame(maxWidth: .infinity, alignment: .leading)
                .mobileChartIsland()
            #endif
            case .clinical:
            PairedPatientClinicalSections(
                model: model,
                checkupStatusFilter: $checkupStatusFilter,
                confirmsDeletingCheckup: $confirmsDeletingCheckup,
                checkupDeletionCandidateId: $checkupDeletionCandidateId,
                confirmsDeletingObservation: $confirmsDeletingObservation,
                observationDeletionCandidateId: $observationDeletionCandidateId,
                showsMeasuresFirst: showsMeasuresFirst
            )
            .chartSectionCard()
            case .prescriptions:
            PairedPatientPrescriptionSections(model: model)
                .chartSectionCard()
            case .documents:
            PairedPatientDocumentsSection(
                model: model,
                capabilities: capabilities,
                attachmentDetailCandidate: $attachmentDetailCandidate,
                isPickingAttachmentFile: $isPickingAttachmentFile,
                pickedPhotoItem: $pickedPhotoItem,
                attachmentPickerError: $attachmentPickerError,
                fseValidationKind: $fseValidationKind,
                selectedFseTherapyId: $selectedFseTherapyId,
                selectedFseObservationId: $selectedFseObservationId,
                expandedInsightId: $expandedInsightId,
                usesInlinePreview: usesInlineAttachmentPreview
            )
            .chartSectionCard()
            }
        }
        .id(model.activePatientSection)
    }
}

private extension View {
    /// One card per section of the chart, all with the same padding, the same
    /// corner and the same surface. Applied per section rather than once around
    /// the lot: a single envelope made the whole chart read as one object, and
    /// nesting the two produced a card inside a card.
    /// A section card, on the platform's own content surface.
    ///
    /// This used the Lume `field` register when that token was `#f5f5f4` — very
    /// slightly warm. On its own that is invisible; sitting on the system's
    /// grouped background, which is slightly *blue*, the temperature difference
    /// is what made every card read as cream, paper, bone.
    ///
    /// The answer at the time was to leave the token alone, because the web
    /// shares it under a parity test, and to reach for the semantic content
    /// background here instead. That fixed the Mac and left the warmth on the
    /// web, which is where it kept being seen.
    ///
    /// The token has since been corrected at the source: the giorno register was
    /// the only one whose ramp changed temperature as it rose, from −5 and −4 at
    /// chrome and canvas to +1 at field and +4 at focal, while both dark
    /// registers stay cool throughout and grow cooler. `field` is now `#f4f6f8`
    /// and `focal` `#fbfcfe`, so the whole ramp is cool and the workaround below
    /// is no longer load-bearing. It is kept because the semantic colour still
    /// buys Increase Contrast for free on iOS; moving it to Lume `field` is now
    /// a free choice rather than a repair.
    @ViewBuilder
    func chartCard() -> some View {
        #if os(macOS)
        // The reading pane is the clinical surface. A section needs
        // hierarchy and spacing, not a second full-width rounded envelope.
        frame(maxWidth: .infinity, alignment: .leading)
        #else
        frame(maxWidth: .infinity, alignment: .leading)
        #endif
    }

    @ViewBuilder
    func chartSectionCard() -> some View {
        #if os(macOS)
        chartCard()
        #else
        padding(14)
            .frame(maxWidth: .infinity, alignment: .leading)
            .mobileChartIsland()
        #endif
    }
}

#if os(macOS)
private struct MacPatientSectionNavigation: View {
    @Binding var selection: PatientWorkspaceSection

    var body: some View {
        ViewThatFits(in: .horizontal) {
            sectionRow(PatientWorkspaceSection.allCases)
            VStack(alignment: .leading, spacing: 8) {
                sectionRow([.overview, .diary, .therapies, .documents])
                sectionRow([.scales, .clinical, .prescriptions])
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Sezione clinica")
        .accessibilityIdentifier("patient-section-navigation")
    }

    private func sectionRow(_ sections: [PatientWorkspaceSection]) -> some View {
        HStack(spacing: 18) {
            ForEach(sections) { section in
                Button { selection = section } label: {
                    Text(shortTitle(section))
                        .font(.body.weight(selection == section ? .semibold : .regular))
                        .foregroundStyle(selection == section ? .primary : .secondary)
                        .padding(.vertical, 8)
                        .overlay(alignment: .bottom) {
                            Rectangle()
                                .fill(selection == section ? PlatformColors.freshInk : Color.clear)
                                .frame(height: 2)
                        }
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(section.title)
                .accessibilityAddTraits(selection == section ? .isSelected : [])
                .accessibilityIdentifier("patient-section-\(section.rawValue)")
            }
        }
        .fixedSize(horizontal: true, vertical: false)
    }

    private func shortTitle(_ section: PatientWorkspaceSection) -> String {
        switch section {
        case .diary: "Diario"
        case .scales: "Scale"
        case .clinical: "Controlli"
        default: section.title
        }
    }
}
#endif

#if os(iOS)
private struct MobilePatientSearch: ViewModifier {
    @Binding var search: PairedPatientsWorkspaceView.SearchPresentation
    let isAvailable: Bool

    @ViewBuilder
    func body(content: Content) -> some View {
        if isAvailable {
            content
                .searchable(text: $search.patientQuery, isPresented: $search.isPresented, placement: .toolbar,
                            prompt: "Cerca per nome o codice fiscale")
                .modifier(MinimizedSearchToolbarBehavior())
        } else {
            content
        }
    }
}
#endif

/// Collapses the search field into a toolbar control where the system supports
/// it. `.minimize` is an iOS behaviour and is unavailable on macOS, where the
/// toolbar search field is already the native arrangement; on iOS before 26 the
/// standard field stays, which is the documented behaviour for those releases.
private struct MinimizedSearchToolbarBehavior: ViewModifier {
    @ViewBuilder
    func body(content: Content) -> some View {
        #if os(iOS)
        if #available(iOS 26.0, *) {
            content.searchToolbarBehavior(.minimize)
        } else {
            content
        }
        #else
        content
        #endif
    }
}

/// `compactContainerWidth` as a modifier, so a call site can decline it without
/// duplicating the view it wraps.
private struct CompactContainerWidth: ViewModifier {
    var isEnabled: Bool
    var inset: CGFloat = 0

    @ViewBuilder
    func body(content: Content) -> some View {
        if isEnabled {
            content.compactContainerWidth(inset: inset)
        } else {
            content
        }
    }
}

private extension View {
    @ViewBuilder
    func compactContainerWidth(inset: CGFloat = 0) -> some View {
        #if os(iOS)
        if #available(iOS 17.0, *) {
            containerRelativeFrame(.horizontal, alignment: .topLeading) { length, _ in
                max(0, length - inset)
            }
        } else {
            frame(maxWidth: .infinity, alignment: .topLeading)
        }
        #else
        frame(maxWidth: .infinity, alignment: .topLeading)
        #endif
    }
}

extension PairedPatientsWorkspaceView {
    static func age(from birthDate: Date?) -> Int? {
        PairedPatientsWorkspaceSupport.age(from: birthDate)
    }

    static func parseObservationValue(_ raw: String) -> Double? {
        PairedPatientClinicalSections.parseObservationValue(raw)
    }
}

struct PatientChartHeaderHiddenKey: PreferenceKey {
    static let defaultValue = false
    static func reduce(value: inout Bool, nextValue: () -> Bool) { value = value || nextValue() }
}

#if os(macOS)
private struct MacPatientDetailWidthKey: PreferenceKey {
    static var defaultValue: CGFloat = 0
    static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) { value = nextValue() }
}
#endif
