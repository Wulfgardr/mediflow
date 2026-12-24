import SwiftUI

struct PairedHomeBaseCredentialsView: View {
    @ObservedObject var model: PairedPatientsWorkspaceModel
    @Binding var confirmsClearingPairing: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 20) {
            VStack(alignment: .leading, spacing: 6) {
                Label(model.pairingStatusTitle, systemImage: model.connectionState.symbolName)
                    .font(.headline)
                    .accessibilityIdentifier("homebase-connection-state")
                if model.connectionState == .notLoaded {
                    Text("Sul computer MediFlow, apri Impostazioni e scegli «Collega un dispositivo».")
                        .font(.subheadline)
                        .foregroundStyle(PlatformColors.secondaryInk)
                }
                Text(model.reconciliationLine)
                    .font(.footnote)
                    .foregroundStyle(PlatformColors.secondaryInk)
                    .accessibilityIdentifier("homebase-reconciliation-state")
            }
            credentialSection("Computer") {
                credentialField("Indirizzo") {
                    TextField("https://…", text: $model.serverURL)
                        .accessibilityIdentifier("homebase-server-url-field")
                }
                Divider()
                credentialField("Impronta SHA-256") {
                    TextField("Impronta mostrata sul computer", text: $model.tlsPin, axis: .vertical)
                        .font(.system(.subheadline, design: .monospaced))
                        .accessibilityIdentifier("homebase-tls-pin-field")
                }
                Button("Cerca nella rete locale", systemImage: "magnifyingglass") {
                    Task { await model.discoverHomeBase() }
                }
                .accessibilityIdentifier("homebase-discover-button")
                if let message = model.discoveryMessage {
                    Text(message).font(.footnote).accessibilityIdentifier("homebase-discovery-message")
                }
            }
            credentialSection("Dispositivo") {
                credentialField("Identificativo del dispositivo") {
                    TextField("Identificativo", text: $model.pairedClientId)
                        .accessibilityIdentifier("homebase-paired-client-id-field")
                }
                Divider()
                credentialField("Codice di abbinamento") {
                    SecureField("Codice di abbinamento", text: $model.pairedClientToken)
                        .accessibilityIdentifier("homebase-paired-client-token-field")
                }
                Button("Salva dispositivo") { Task { await model.savePairing() } }
                    .accessibilityIdentifier("homebase-save-pairing-button")
            }
            credentialSection("Accesso") {
                credentialField("Utente (facoltativo se unico)") {
                    TextField("Nome utente", text: $model.username)
                        .accessibilityIdentifier("homebase-username-field")
                }
                Divider()
                credentialField("Passphrase o PIN precedente") {
                    SecureField("Passphrase o PIN precedente", text: $model.password)
                        .submitLabel(.go)
                        .onSubmit { if !model.isWorking { Task { await model.login() } } }
                        .accessibilityIdentifier("homebase-password-field")
                }
                Divider()
                credentialField("Ambulatorio attivo (facoltativo)") {
                    TextField("Identificativo dell’ambulatorio", text: $model.ambulatoryId)
                        .accessibilityIdentifier("homebase-ambulatory-field")
                }
                Button("Accedi operatore") { Task { await model.login() } }
                    .accessibilityIdentifier("homebase-login-button")
            }
            Button("Carica pazienti") { Task { await model.updatePatients() } }
                .accessibilityIdentifier("homebase-load-patients-button")
            if let error = model.errorMessage {
                Text(error).font(.footnote).foregroundStyle(LumePalette.critical)
                    .accessibilityIdentifier("homebase-error-message")
            } else if let message = model.statusMessage {
                Text(message).font(.footnote).accessibilityIdentifier("homebase-status-message")
            }
            Button("Dissocia", role: .destructive) { confirmsClearingPairing = true }
                .accessibilityIdentifier("homebase-clear-pairing-button")
        }
        .buttonStyle(.bordered)
        .controlSize(.large)
        .disabled(model.isWorking)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("homebase-configuration-form")
        .confirmationDialog("Dissociare questo dispositivo?", isPresented: $confirmsClearingPairing, titleVisibility: .visible) {
            Button("Dissocia dispositivo", role: .destructive) { Task { await model.clearPairing() } }
            Button("Annulla", role: .cancel) {}
        } message: {
            Text("Rimuove da questo dispositivo le credenziali di abbinamento e la copia locale dei dati.")
        }
    }

    private func credentialSection<Content: View>(_ title: String, @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(title).font(.headline).accessibilityAddTraits(.isHeader)
            VStack(alignment: .leading, spacing: 12, content: content)
                .padding(16)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(PlatformColors.chartCardSurface, in: RoundedRectangle(cornerRadius: LumeGeometry.planeRadius))
        }
    }

    private func credentialField<Field: View>(_ title: String, @ViewBuilder field: () -> Field) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(title).font(.subheadline).foregroundStyle(PlatformColors.secondaryInk)
                .fixedSize(horizontal: false, vertical: true)
            field().textFieldStyle(.plain).frame(minHeight: 44)
                .autocorrectionDisabled()
                #if os(iOS)
                .textInputAutocapitalization(.never)
                #endif
        }
    }

}

extension PairedPatientsWorkspaceModel {
    var pairingStatusTitle: String {
        switch connectionState {
        case .notLoaded: "Collegamento non verificato"
        case .pairedOnline: "Collegato"
        case .pairedOfflineDegraded: "Offline, sola lettura"
        default: connectionState.title
        }
    }
}

struct PairedHomeBaseCredentialsSheet: View {
    @Environment(\.dismiss) private var dismiss
    @ObservedObject var model: PairedPatientsWorkspaceModel
    @Binding var confirmsClearingPairing: Bool

    var body: some View {
        NavigationStack {
            ScrollView {
                PairedHomeBaseCredentialsView(
                    model: model,
                    confirmsClearingPairing: $confirmsClearingPairing
                )
                .padding(20)
            }
            .background(PlatformColors.groupedBackground)
            .navigationTitle("Collegamento MediFlow")
            #if os(iOS)
            // #143: keep the setup title readable on compact screens.
            .navigationBarTitleDisplayMode(.inline)
            #endif
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Chiudi") {
                        dismiss()
                    }
                    .accessibilityLabel("Chiudi configurazione collegamento")
                    .accessibilityIdentifier("homebase-configuration-close-button")
                }
            }
            .accessibilityIdentifier("homebase-configuration-sheet")
        }
        #if os(macOS)
        .frame(minWidth: 520, minHeight: 600)
        #endif
    }
}

struct PairedPatientsWorklistView: View {
    #if os(iOS)
    @Environment(\.verticalSizeClass) private var verticalSizeClass
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    private var usesDenseRows: Bool { isTabletList && !dynamicTypeSize.isAccessibilitySize }
    #endif
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @State private var showingCSVImport = false
    @Environment(\.clinicalNavigationInteraction) private var navigationInteraction
    @State private var navigationInteractionID = UUID()
    @State var showingMobileVisit = false
    @ObservedObject var model: PairedPatientsWorkspaceModel
    @Binding var patientQuery: String
    @Binding var patientViewMode: PatientListViewMode
    @Binding var patientSortMode: PatientListSortMode
    // Compact navigation belongs to the workspace, not to a row.
    var onOpenPatient: ((HomeBasePatientSummary) -> Void)? = nil
    var onOpenVisitComposer: (() -> Void)? = nil
    var isTabletList: Bool = false
    var previewedPatientID: String?
    var isRegional = false

    private var mobileVisitPresentation: Binding<Bool> {
        Binding(get: { showingMobileVisit }, set: { showingMobileVisit = $0
            if !$0 { model.mobileVisit?.dismiss() }
        })
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            #if os(iOS)
            if !usesToolbarVisitAction && !isRegional {
                mobileVisitAction
                    .frame(minHeight: 44)
                    .buttonStyle(.bordered)
            }
            #endif
            platformWorklist
        }
            .sheet(isPresented: mobileVisitPresentation) {
                MobileVisitNavigation(model: model, close: { mobileVisitPresentation.wrappedValue = false },
                                      onOpenComposer: onOpenVisitComposer)
            }
            .onReceive(model.clinicalSessionInvalidationEvents) { _ in
                showingCSVImport = false
            }
            .sheet(isPresented: $showingCSVImport) {
                if let csv = model.patientCSVImport {
                    PairedPatientCSVImportSheet(model: csv, startNew: { model.resetPatientCSVImport() })
                        .id(ObjectIdentifier(csv))
                }
            }
            #if os(iOS)
            .toolbar {
                if usesToolbarVisitAction && (!isRegional || dynamicTypeSize.isAccessibilitySize) {
                    ToolbarItem(placement: worklistToolsPlacement) {
                        Menu {
                            mobileVisitAction
                            Divider()
                            refreshAction
                            if dynamicTypeSize.isAccessibilitySize {
                                Divider()
                                patientViewModePicker
                                mobileResultCount
                                csvImportAction
                            }
                        } label: {
                            Label("Elenco", systemImage: "line.3.horizontal.decrease")
                        }
                        .accessibilityLabel("Azioni elenco pazienti")
                        .accessibilityValue("\(filteredPatients.count) pazienti visibili nell’elenco caricato")
                        .accessibilityIdentifier("patient-worklist-tools-menu")
                    }
                }
            }
            #endif
            .onAppear {
                navigationInteraction?.register(navigationInteractionID, { showingMobileVisit })
            }
            .onDisappear { navigationInteraction?.unregister(navigationInteractionID) }
    }

    #if os(iOS)
    private var worklistToolsPlacement: ToolbarItemPlacement {
        horizontalSizeClass == .compact ? .topBarLeading : .primaryAction
    }

    private var usesToolbarVisitAction: Bool {
        dynamicTypeSize.isAccessibilitySize || verticalSizeClass == .compact
    }

    private var refreshAction: some View {
        Button("Aggiorna elenco", systemImage: "arrow.clockwise") {
            Task { await model.refreshPatientData() }
        }
        .disabled(!model.canRequestPatientDataRefresh)
        .accessibilityIdentifier("patient-worklist-refresh")
    }

    private var mobileVisitAction: some View {
        Button("Visita senza rete", systemImage: "note.text") { showingMobileVisit = true }
            .accessibilityIdentifier("mobile-visit-entry")
    }
    #endif

    @ViewBuilder
    private var platformWorklist: some View {
        #if os(macOS)
        // Keep the heading and filters fixed above the native list.
        // Creation belongs to the workspace toolbar, which owns its capability gate.
        VStack(alignment: .leading, spacing: 0) {
            macOSWorklistHeader
                .padding(.horizontal, 12)
                .padding(.top, 4)
                .padding(.bottom, 8)
            if let presentation = model.conflictPresentation {
                conflictBanner(presentation)
                    .padding(.horizontal, 12)
                    .padding(.bottom, 10)
            }
            patientSearchControls
                .padding(.horizontal, 12)
                .padding(.bottom, 12)
            Divider()
            macOSPatientList
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        }
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Elenco pazienti")
        #else
        // One container, so a surface applied by the caller wraps the whole
        // worklist. As a bare ViewBuilder sequence every top-level element
        // received the caller's padding and background separately, which drew
        // the list as a stack of loose cards instead of one list.
        if isRegional {
            List {
                if !dynamicTypeSize.isAccessibilitySize {
                    HStack(spacing: 8) {
                        patientViewModePicker
                        Menu {
                            mobileVisitAction
                            Divider()
                            refreshAction
                            csvImportAction
                        } label: {
                            Image(systemName: "line.3.horizontal.decrease")
                                .frame(minWidth: 44, minHeight: 44)
                        }
                        .accessibilityLabel("Azioni elenco pazienti")
                        .accessibilityIdentifier("patient-worklist-tools-menu")
                    }
                    .listRowSeparator(.hidden)
                    .listRowBackground(Color.clear)
                }
                worklistContent
            }
            .listStyle(.plain)
            .scrollContentBackground(.hidden)
            .accessibilityLabel("Elenco pazienti")
        } else {
            VStack(alignment: .leading, spacing: Self.mobileStackSpacing) {
                if isTabletList && verticalSizeClass != .compact && !dynamicTypeSize.isAccessibilitySize {
                    HStack(alignment: .firstTextBaseline) {
                        Text("Pazienti")
                            .mobileChartRole(.patient)
                            .accessibilityHeading(.h1)
                            .accessibilityIdentifier("patient-worklist-heading")
                        Spacer(minLength: 8)
                        mobileResultCount
                    }
                }
                if !usesCompactWorklistControls && !dynamicTypeSize.isAccessibilitySize {
                    csvImportAction
                }
                worklistContent
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .accessibilityElement(children: .contain)
            .accessibilityLabel("Elenco pazienti")
        }
        #endif
    }

    private var csvImportAction: some View {
        Button {
            model.preparePatientCSVImport()
            showingCSVImport = model.patientCSVImport != nil
        } label: {
            Label("Importa CSV", systemImage: "tablecells.badge.ellipsis")
        }
        .disabled(!model.canStartPatientCSVImport)
        .accessibilityIdentifier("patient-csv-open")
    }

    #if !os(macOS)
    private var usesCompactWorklistControls: Bool {
        verticalSizeClass == .compact && !dynamicTypeSize.isAccessibilitySize && !model.patients.isEmpty
    }

    @ViewBuilder
    private var mobileWorklistControls: some View {
        if usesCompactWorklistControls {
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 12) {
                    patientSearchControls
                        .fixedSize(horizontal: true, vertical: false)
                    Spacer(minLength: 0)
                    csvImportAction
                        .fixedSize()
                        .frame(minWidth: 44, minHeight: 44)
                        .contentShape(Rectangle())
                }
                VStack(alignment: .leading, spacing: Self.mobileStackSpacing) {
                    csvImportAction
                    patientSearchControls
                }
            }
        } else {
            patientSearchControls
        }
    }

    /// Spacing of the mobile worklist stack, shared by the outer stack and by
    /// the patient rows so the two cannot drift apart.
    private static let mobileStackSpacing: CGFloat = 16

    /* In a short viewport the navigation bar owns the title, while
       the result count shares the filter row without reducing its touch area. */
    @ViewBuilder
    private var mobileResultCount: some View {
        if !model.patients.isEmpty || model.connectionState == .pairedOnline {
            Text("\(filteredPatients.count)")
                .font(.headline)
                .monospacedDigit()
                .fixedSize()
                .padding(.vertical, 2)
                .foregroundStyle(.secondary)
                .accessibilityLabel("\(filteredPatients.count) pazienti visibili nell'elenco caricato")
                .accessibilityIdentifier("patient-worklist-count")
        }
    }
    #endif

    #if os(macOS)
    private var macOSWorklistHeader: some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Text("Visibili")
                .font(.caption.weight(.semibold))
                .foregroundStyle(.secondary)
                .accessibilityHeading(.h2)
                .accessibilityIdentifier("patient-worklist-title")
            // A count describes the loaded, filtered rows, never the host total.
            // An unread empty array must not announce an empty patient archive.
            if !model.patients.isEmpty || model.connectionState == .pairedOnline {
                Text("\(filteredPatients.count)")
                    .font(.headline)
                    .monospacedDigit()
                    .foregroundStyle(.secondary)
                    // the filtered result can contain exactly one patient.
                    .accessibilityLabel(filteredPatients.count == 1
                        ? "1 paziente visibile nell'elenco caricato"
                        : "\(filteredPatients.count) pazienti visibili nell'elenco caricato")
                    .help("Risultati nell'elenco caricato, dopo ricerca e filtro di stato.")
                    .accessibilityIdentifier("patient-worklist-count")
            }
            Spacer(minLength: 4)
            csvImportAction
                .labelStyle(.iconOnly)
                .help("Importa CSV")
                .fixedSize()
            patientSortMenu
                .labelsHidden()
                .controlSize(.small)
        }
    }

    /// The list portion of the Mac column: everything the banner, the filters and
    /// the heading already own is deliberately absent here.
    @ViewBuilder
    private var macOSPatientList: some View {
        worklistContent
    }
    #endif

    @ViewBuilder
    private var worklistContent: some View {
        #if !os(macOS)
        if let presentation = model.conflictPresentation {
            conflictBanner(presentation)
        }
        #endif
        if model.isWorking && model.patients.isEmpty {
            ProgressView()
                .worklistPlaceholder()
        } else if model.patients.isEmpty {
            Text("Nessun paziente caricato.")
                .font(.subheadline)
                .foregroundStyle(.secondary)
                .worklistPlaceholder()
        } else {
            // macOS hoists the filters above the list, so the column keeps them
            // in place while the list scrolls.
            #if !os(macOS)
            if !isRegional && !dynamicTypeSize.isAccessibilitySize { mobileWorklistControls }
            #endif
            let results = filteredPatients
            if results.isEmpty {
                Text(patientViewMode == .trash ? "Nessun paziente nel cestino." : "Nessun paziente per questi filtri.")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .worklistPlaceholder()
                    .accessibilityIdentifier("patient-search-empty")
            } else {
                let rows = ForEach(results) { patient in
                    if patientViewMode == .trash {
                        HStack(spacing: 8) {
                            VStack(alignment: .leading, spacing: 4) {
                                HStack(spacing: 6) {
                                    Text("\(patient.lastName) \(patient.firstName)")
                                        .font(.subheadline.weight(.semibold))
                                    PairedPatientFlagChip("Nel cestino", tone: .attention)
                                }
                                HStack(spacing: 6) {
                                    Text(PairedPatientsWorkspaceSupport.labeledCompactTaxCode(patient.taxCode, type: patient.identifierType))
                                        .font(.caption)
                                        .codice()
                                        .foregroundStyle(.secondary)
                                    if let deletedAt = patient.deletedAt {
                                        Text("Eliminato il \(ClinicalDatePresentation.day.string(from: deletedAt))")
                                            .font(.caption)
                                            .foregroundStyle(.secondary)
                                    }
                                }
                                if let reason = cleanedPatientWorkspaceValue(patient.deletionReason) {
                                    Text("Motivo: \(reason)")
                                        .font(.caption2)
                                        .foregroundStyle(.secondary)
                                }
                            }
                            Spacer(minLength: 8)
                            if model.canRestorePatient(patient) {
                                Button {
                                    Task { await model.restorePatient(patient) }
                                } label: {
                                    Label("Ripristina", systemImage: "arrow.uturn.backward.circle")
                                }
                                .font(.caption)
                                .accessibilityIdentifier("restore-patient-button-\(patient.id)")
                            }
                        }
                        .padding(.vertical, 6)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(
                            PlatformColors.chartCardSurface,
                            in: RoundedRectangle(cornerRadius: ClinicalChartMetrics.rowRadius, style: .continuous)
                        )
                        .accessibilityIdentifier("patient-trash-row-\(patient.id)")
                    } else {
                        #if os(macOS)
                        Button {
                            guard model.canChangePatientSelection else { return }
                            patientSelection.wrappedValue = patient.id
                        } label: {
                            activePatientLabel(patient)
                                .padding(.horizontal, 8)
                                .background(model.selectedPatientID == patient.id ? PlatformColors.selection : .clear)
                                .overlay(alignment: .bottom) { Divider() }
                        }
                        .buttonStyle(.plain)
                        .modifier(WorklistRowHover())
                        .listRowInsets(EdgeInsets())
                        .accessibilityElement(children: .combine)
                        .accessibilityAddTraits(model.selectedPatientID == patient.id ? .isSelected : [])
                        .accessibilityIdentifier("patient-cell-\(patient.id)")
                        #else
                        let isSelected = (previewedPatientID ?? model.selectedPatientID) == patient.id
                        Button {
                            guard model.canChangePatientSelection else { return }
                            if let onOpenPatient {
                                onOpenPatient(patient)
                            } else {
                                Task { await model.loadPatient(patient) }
                            }
                        } label: {
                            HStack(alignment: .top, spacing: 12) {
                                activePatientLabel(patient)
                                Image(systemName: "chevron.right")
                                    .font(.footnote.weight(.semibold))
                                    .foregroundStyle(.secondary)
                                    .padding(.top, 4)
                                    .accessibilityHidden(true)
                            }
                            .padding(.horizontal, 12)
                            .padding(.vertical, usesDenseRows ? 0 : 14)
                            .frame(minHeight: 44)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .disabled(isRegional ? !model.canLoadPatientPreview : !model.canChangePatientSelection)
                        .background {
                            if isSelected {
                                RoundedRectangle(cornerRadius: MobileChartV2Radius.row)
                                    .fill(PlatformColors.selection)
                            }
                        }
                        .overlay(alignment: .bottom) {
                            if !isRegional && patient.id != results.last?.id { Divider().padding(.horizontal, 12) }
                        }
                        .accessibilityAddTraits(isSelected ? .isSelected : [])
                        .accessibilityIdentifier("patient-cell-\(patient.id)")
                        #endif
                    }
                }
                #if os(macOS)
                rows.modifier(
                    NativePatientSelectionListModifier(
                        selection: patientSelection,
                        isEnabled: model.canChangePatientSelection,
                        allowsSelection: patientViewMode != .trash,
                        patientIDs: filteredPatients.map(\.id)
                    )
                )
                #else
                if isRegional {
                    rows
                        .listRowInsets(EdgeInsets(top: 0, leading: 12, bottom: 0, trailing: 12))
                        .listRowBackground(Color.clear)
                } else {
                    VStack(alignment: .leading, spacing: 0) { rows }
                }
                #endif
            }
        }
    }

    private var patientSelection: Binding<String?> {
        Binding(
            get: { model.selectedPatientID },
            set: { patientID in
                guard patientViewMode != .trash,
                      let patientID,
                      model.canChangePatientSelection,
                      let patient = filteredPatients.first(where: { $0.id == patientID }),
                      patientID != model.selectedPatientID || model.selectedPatient == nil else {
                    return
                }
                model.leaveChart { Task { await model.loadPatient(patient) } }
            }
        )
    }

    @ViewBuilder
    private func activePatientLabel(_ patient: HomeBasePatientSummary) -> some View {
        #if os(macOS)
        VStack(alignment: .leading, spacing: 2) {
            if dynamicTypeSize.isAccessibilitySize {
                patientName(patient)
                patientMetadata(patient)
                patientDiagnosis(patient)
            } else {
                HStack(spacing: 8) {
                    Text("\(patient.lastName) \(patient.firstName)")
                        .font(.body.weight(.semibold)).lineLimit(1)
                    Spacer(minLength: 4)
                    if let age = PairedPatientsWorkspaceSupport.ageText(
                        birthDate: patient.birthDate, precision: patient.birthDatePrecision, birthYear: patient.birthYear
                    ) { Text(age).font(.caption).foregroundStyle(PlatformColors.secondaryInk) }
                }
                patientDiagnosis(patient)
            }
        }
        .foregroundStyle(PlatformColors.ink)
        .frame(maxWidth: .infinity, alignment: .leading)
        .frame(height: dynamicTypeSize.isAccessibilitySize ? nil : LumeGeometry.rowHeight)
        .contentShape(Rectangle())
        .accessibilityHint(PairedPatientsWorkspaceSupport.labeledCompactTaxCode(patient.taxCode, type: patient.identifierType))
        #else
        if usesDenseRows {
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 8) {
                    Text("\(patient.lastName) \(patient.firstName)")
                        .inkRegister(weight: .semibold)
                        .lineLimit(1)
                        .truncationMode(.tail)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    if patient.isAdi == true { Text("ADI").font(.caption.weight(.semibold)) }
                    if let age = PairedPatientsWorkspaceSupport.ageText(
                        birthDate: patient.birthDate, precision: patient.birthDatePrecision, birthYear: patient.birthYear
                    ) { Text(age).font(.caption).foregroundStyle(.secondary).monospacedDigit() }
                }
                patientDiagnosis(patient)
            }
            .frame(height: LumeGeometry.rowHeight)
            .accessibilityHint(PairedPatientsWorkspaceSupport.labeledCompactTaxCode(patient.taxCode, type: patient.identifierType))
        } else if dynamicTypeSize.isAccessibilitySize {
            // Keep clinical context visible with scaled text. A single
            // wrapping summary avoids separate code, description and count rows.
            VStack(alignment: .leading, spacing: 6) {
                patientName(patient)
                patientMetadata(patient)
                accessibilityPatientDiagnosis(patient)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .contentShape(Rectangle())
        } else if verticalSizeClass == .compact {
            // Ordinary text in a short viewport keeps the identity-only
            // row; accessibility text retains its clinical summary above.
            VStack(alignment: .leading, spacing: 6) {
                patientName(patient)
                patientMetadata(patient)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .contentShape(Rectangle())
        } else {
            // Three lines, each with a fixed job, and nothing that moves between
            // rows.
            //
            // The row used to flow: the ADI chip sat after the name, so its x
            // depended on how long that name was — measured across four rendered
            // rows it landed at 103, 163, 203 and 224 points. A marker that moves
            // is not scanned, it is hunted, and it moved at exactly the moment the
            // eye was reading the name. The diagnosis wrapped, so row heights
            // varied continuously and the column of names lost its rhythm; "+1"
            // landed after the wrap, reading as part of the diagnosis text; and
            // the recency floated at the vertical centre of a block whose height
            // changed per patient.
            //
            // Now: the name owns the first line with the recency pinned to its
            // baseline, the flags open the second line at a fixed x, and the
            // clinical line is one line that truncates. Row height becomes
            // discrete rather than continuous.
            VStack(alignment: .leading, spacing: 3) {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    patientName(patient)
                    Spacer(minLength: 8)
                    patientUpdate(patient, alignment: .trailing)
                }
                patientMetadata(patient)
                patientDiagnosis(patient)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .contentShape(Rectangle())
        }
        #endif
    }

    /// The name alone. It wraps rather than truncates — a patient's name is not
    /// an email subject — but it no longer shares its line with a chip.
    private func patientName(_ patient: HomeBasePatientSummary) -> some View {
        Text("\(patient.lastName) \(patient.firstName)")
            #if os(macOS)
            .font(.body.weight(.semibold))
            #else
            .chartRowTitle()
            #endif
            .lineLimit(2)
            .fixedSize(horizontal: false, vertical: true)
    }


    /// The identity line, and the only place a care-category flag appears.
    ///
    /// The flag opens the line, so it is always at the same x and a column of ADI
    /// patients can be read at a glance. "Archiviato" is gone from here entirely:
    /// `PatientsFiltering` is exclusive — the Attivi tab shows `isArchived != true`
    /// and the Archiviati tab shows `isArchived == true` — so that chip could only
    /// ever appear in the tab where *every* row has it. A label repeated on every
    /// visible row carries no information; the tab already said it.
    ///
    /// Age before the tax code: the age is the human fact and the one that
    /// disambiguates two patients with the same name at a glance. The masked code
    /// is a matching tool, so it goes second and stays quiet.
    private func patientMetadata(_ patient: HomeBasePatientSummary) -> some View {
        let identifier = PairedPatientsWorkspaceSupport.labeledCompactTaxCode(patient.taxCode, type: patient.identifierType)
        return HStack(spacing: 6) {
            #if os(macOS)
            let isSelectedRow = model.selectedPatientID == patient.id
            #else
            let isSelectedRow = false
            #endif
            if patient.isAdi == true {
                PairedPatientFlagChip("ADI", tone: .info, isOnProminentBackground: isSelectedRow)
            }
            if let age = PairedPatientsWorkspaceSupport.ageText(
                birthDate: patient.birthDate, precision: patient.birthDatePrecision, birthYear: patient.birthYear
            ) {
                Text(age)
                    .font(.caption)
                    .registro()
                    .accessibilityIdentifier("patient-cell-age-\(patient.id)")
                if !identifier.isEmpty {
                    Text("·")
                        .font(.caption)
                }
            }
            if !identifier.isEmpty {
                Text(identifier)
                    .font(.caption)
                    .codice()
            }
        }
        .lineLimit(1)
        .foregroundStyle(PlatformColors.secondaryInk)
    }

    #if os(iOS)
    @ViewBuilder
    private func accessibilityPatientDiagnosis(_ patient: HomeBasePatientSummary) -> some View {
        if let summary = PatientWorklistDiagnosisSummary(rawDiagnoses: patient.diagnoses) {
            Text(summary.additionalCount > 0
                 ? "\(summary.displayText)  +\(summary.additionalCount)"
                 : summary.displayText)
                .font(.caption)
                .lineLimit(nil)
                .fixedSize(horizontal: false, vertical: true)
                .foregroundStyle(PlatformColors.secondaryInk)
                .accessibilityLabel(summary.additionalCount > 0
                    ? "\(summary.displayText). \(summary.additionalAccessibilityLabel)"
                    : summary.displayText)
                .accessibilityIdentifier("patient-cell-diagnosis-\(patient.id)")
        }
    }
    #endif

    @ViewBuilder
    private func patientDiagnosis(_ patient: HomeBasePatientSummary) -> some View {
        if let summary = PatientWorklistDiagnosisSummary(rawDiagnoses: patient.diagnoses) {
            // At accessibility sizes the wrapped diagnosis and a trailing "+N"
            // drift apart across lines, so the count moves under the text.
            // One line, truncated, with the count pinned to the trailing edge.
            //
            // This used to wrap to two lines with the count concatenated at the
            // end of the text. That kept the count out of the middle of a
            // sentence, but it bought the fix with the list's rhythm: every
            // patient whose diagnosis ran long made their row taller than their
            // neighbours', so scanning a column of sixty names meant re-finding
            // the baseline on each one. In a worklist the diagnosis is context —
            // it says why this patient matters, not what to do about them — and
            // the full text is one tap away in the chart. So the line gives up
            // its tail rather than the column giving up its rhythm.
            //
            // Accessibility sizes still wrap: there the row count is small, the
            // text is large, and losing the diagnosis would cost more than the
            // rhythm is worth.
            let stacksAtAccessibilitySize = dynamicTypeSize >= .accessibility1
            let layout = stacksAtAccessibilitySize
                ? AnyLayout(VStackLayout(alignment: .leading, spacing: 3))
                : AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: 6))
            layout {
                if !summary.code.isEmpty {
                    diagnosisCodePill(summary.code, patient: patient)
                }
                if !summary.descriptionText.isEmpty {
                    Text(summary.descriptionText)
                        .lineLimit(stacksAtAccessibilitySize ? 3 : 1)
                        .truncationMode(.tail)
                        .fixedSize(horizontal: false, vertical: stacksAtAccessibilitySize)
                }
                if !stacksAtAccessibilitySize {
                    Spacer(minLength: 4)
                }
                if summary.additionalCount > 0 {
                    Text("+\(summary.additionalCount)")
                        .fontWeight(.medium)
                        .fixedSize()
                }
            }
            .font(.caption)
            .foregroundStyle(PlatformColors.secondaryInk)
            .accessibilityElement(children: .combine)
            .accessibilityLabel(
                summary.additionalCount > 0
                    ? "\(summary.displayText). \(summary.additionalAccessibilityLabel)"
                    : summary.displayText
            )
            .accessibilityIdentifier("patient-cell-diagnosis-\(patient.id)")
        }
    }

    /// The selected row owns its ink and background; the code stays unfilled.
    private func diagnosisCodePill(_ code: String, patient: HomeBasePatientSummary) -> some View {
        #if os(macOS)
        Text(code)
            .font(.caption.weight(.semibold))
            .codice()
            .foregroundStyle(.primary)
            .fixedSize()
        #else
        ClinicalCodePill(code)
        #endif
    }

    private func patientUpdate(_ patient: HomeBasePatientSummary, alignment: HorizontalAlignment) -> some View {
        VStack(alignment: alignment, spacing: 4) {
            if let updated = patient.updatedAt {
                Text(PairedPatientsWorkspaceSupport.relativeUpdated(updated))
                    .font(.caption2)
                    .registro()
                    .foregroundStyle(.primary)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("patient-cell-updated-\(patient.id)")
            }
        }
    }

    private var filteredPatients: [HomeBasePatientSummary] {
        PatientsFiltering.apply(
            patients: model.patients,
            query: patientQuery,
            viewMode: patientViewMode,
            sortMode: patientSortMode
        )
    }


    private var patientSearchControls: some View {
        #if os(macOS)
        // Search stays in the workspace toolbar; local controls use
        // standard native styles without an additional material container.
        macOSFilterCluster
        #else
        // Mobile keeps only the scope control in the scrolling content. Search is
        // a system search field in the navigation bar and sort is a toolbar menu,
        // so neither spends height above the first patient.
        HStack(spacing: 12) {
            patientViewModePicker
                .frame(maxWidth: .infinity, alignment: .leading)
            if verticalSizeClass == .compact || dynamicTypeSize.isAccessibilitySize { mobileResultCount }
        }
        #endif
    }

    #if os(macOS)
    private var macOSFilterCluster: some View {
        VStack(alignment: .leading, spacing: 10) {
            patientViewModePicker
                .controlSize(.regular)
                .frame(maxWidth: .infinity, alignment: .leading)
            resetFiltersButton
                .controlSize(.small)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    @ViewBuilder
    private var resetFiltersButton: some View {
        if isFilteringActive {
            Button("Azzera") {
                patientQuery = ""
                patientViewMode = .active
                patientSortMode = .recent
            }
            .buttonStyle(.bordered)
            .fixedSize()
            .help("Azzera ricerca, stato e ordine")
            .accessibilityIdentifier("patient-filters-reset")
        }
    }

    private var isFilteringActive: Bool {
        !patientQuery.isEmpty || patientViewMode != .active || patientSortMode != .recent
    }
    #endif


    @ViewBuilder
    private var patientViewModePicker: some View {
        // A segmented control divides its width equally and truncates; it never
        // wraps. At accessibility sizes the same Picker becomes a menu so the
        // scope label reflows instead of clipping.
        let picker = Picker("Stato", selection: $patientViewMode) {
            Text("Attivi").tag(PatientListViewMode.active)
            Text("Archiviati").tag(PatientListViewMode.archived)
            Text("Cestino").tag(PatientListViewMode.trash)
        }
        if dynamicTypeSize.isAccessibilitySize {
            picker
                .pickerStyle(.menu)
                .accessibilityIdentifier("patient-view-mode")
        } else if isTabletList {
            tabletPatientViewModePicker
        } else {
            picker
                .pickerStyle(.segmented)
                #if os(macOS)
                // The segments name the scope themselves. Shown, the "Stato"
                // label wrapped to two lines in a narrow list column and pushed
                // the control out of alignment with the sort row. Hiding the
                // label keeps it for VoiceOver.
                .labelsHidden()
                #endif
                .accessibilityIdentifier("patient-view-mode")
        }
    }

    private var tabletPatientViewModePicker: some View {
        HStack(spacing: 0) {
            ForEach([PatientListViewMode.active, .archived, .trash], id: \.self) { mode in
                let title = mode == .active ? "Attivi" : mode == .archived ? "Archiviati" : "Cestino"
                Button { patientViewMode = mode } label: {
                    Text(title)
                        .fontWeight(patientViewMode == mode ? .semibold : .regular)
                        .frame(maxWidth: .infinity, minHeight: LumeGeometry.rowHeight)
                        .background(patientViewMode == mode ? PlatformColors.selection : .clear,
                                    in: RoundedRectangle(cornerRadius: LumeGeometry.controlRadius))
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(patientViewMode == mode ? .isSelected : [])
            }
        }
        .padding(4)
        .foregroundStyle(PlatformColors.ink)
        #if os(iOS)
        .mobileClinicalIsland()
        #else
        .background(PlatformColors.chartCardSurface,
                    in: RoundedRectangle(cornerRadius: LumeGeometry.controlRadius))
        #endif
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Stato")
        .accessibilityIdentifier("patient-view-mode")
    }

    #if os(macOS)
    private var patientSortMenu: some View {
        // A menu-style Picker states the active order on its own face. The
        // previous Menu showed a bare pair of arrows: the current sort was only
        // discoverable by opening it, and VoiceOver announced no value.
        Picker("Ordina", selection: $patientSortMode) {
            Text("Recenti").tag(PatientListSortMode.recent)
            Text("Alfabetico").tag(PatientListSortMode.alpha)
        }
        .pickerStyle(.menu)
        .accessibilityValue(patientSortMode == .recent ? "Recenti" : "Alfabetico")
        .accessibilityIdentifier("patient-sort-menu")
    }
    #endif

    @ViewBuilder

    private func conflictBanner(_ presentation: VersionConflictPresentation) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            // Identifier on the leaf title (not the container) so the inner buttons
            // stay individually queryable instead of collapsing into one element.
            Label(presentation.title, systemImage: "exclamationmark.triangle.fill")
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(LumePalette.warning)
                .accessibilityIdentifier("version-conflict-banner")
            Text(presentation.detail)
                .font(.caption)
                .fixedSize(horizontal: false, vertical: true)
            HStack(spacing: 10) {
                Button("Ricarica i dati aggiornati") {
                    Task { await model.reloadAfterConflict() }
                }
                .buttonStyle(.borderedProminent)
                .disabled(model.isWorking)
                .accessibilityIdentifier("reload-after-conflict-button")
                Button("Ignora") {
                    model.dismissConflict()
                }
                .accessibilityIdentifier("dismiss-conflict-button")
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(LumePalette.warning.opacity(0.12), in: RoundedRectangle(cornerRadius: LumeGeometry.controlRadius))
        .overlay(RoundedRectangle(cornerRadius: LumeGeometry.controlRadius).strokeBorder(LumePalette.warning.opacity(0.4)))
    }

    // Plain tinted capsule (no glass): glass inside the glass card would nest.
}

struct PatientWorklistDiagnosisSummary: Equatable {
    let displayText: String
    /// The code on its own, so the row can set it as a pill instead of running
    /// it into the description behind a hyphen. A code is matched at a glance;
    /// a description is read. Typeset identically, neither job is served.
    let code: String
    /// The description on its own. Empty when the diagnosis carries only a code.
    let descriptionText: String
    let additionalCount: Int

    init?(rawDiagnoses: String?) {
        let diagnoses = DiagnosesCodec.decode(rawDiagnoses)
        guard let first = diagnoses.first, !first.displayText.isEmpty else { return nil }
        displayText = first.displayText
        code = first.code
        descriptionText = first.description
        additionalCount = max(0, diagnoses.count - 1)
    }

    var additionalAccessibilityLabel: String {
        additionalCount == 1
            ? "Un'altra diagnosi registrata"
            : "Altre \(additionalCount) diagnosi registrate"
    }
}

private struct NativePatientSelectionListModifier: ViewModifier {
    @Binding var selection: String?
    let isEnabled: Bool
    let allowsSelection: Bool
    let patientIDs: [String]

    @ViewBuilder
    func body(content: Content) -> some View {
        #if os(macOS)
        if allowsSelection {
            List {
                content
            }
            .listStyle(.plain)
            .onMoveCommand { direction in
                guard isEnabled, !patientIDs.isEmpty else { return }
                let current = selection.flatMap { patientIDs.firstIndex(of: $0) }
                if direction == .down { selection = patientIDs[min((current ?? -1) + 1, patientIDs.count - 1)] }
                if direction == .up { selection = patientIDs[max((current ?? 1) - 1, 0)] }
            }
            .worklistTranslucentBackground()
            .background(PlatformColors.groupedBackground)
            .disabled(!isEnabled)
            .accessibilityLabel("Elenco pazienti")
            .accessibilityIdentifier("patients-selection-list")
        } else {
            List {
                content
            }
            .listStyle(.sidebar)
            .worklistTranslucentBackground()
            .background(PlatformColors.groupedBackground)
            .disabled(!isEnabled)
            .accessibilityLabel("Cestino pazienti")
            .accessibilityIdentifier("patients-trash-list")
        }
        #else
        content
        #endif
    }
}


#if os(macOS)
private extension View {
    /// Lets the window's sidebar material show through the worklist.
    ///
    /// A `.sidebar` List inside a split pane paints `controlBackgroundColor`, so
    /// the patient list sat on a flat opaque grey while every other surface in
    /// the app is either a translucent material or a rounded island on one. The
    /// grey is what made the column read as a control panel bolted to the side
    /// rather than part of the same document. Hiding the list's own fill hands
    /// the background back to the window, which is where a sidebar's material
    /// belongs.
    @ViewBuilder
    func worklistTranslucentBackground() -> some View {
        if #available(macOS 14.0, *) {
            scrollContentBackground(.hidden)
        } else {
            self
        }
    }
}

/// Tells the pointer the row is live before it is clicked. A list whose rows
/// only react on selection feels inert under the cursor, and on a worklist the
/// pointer is how a clinician explores before committing to open a chart.
private struct WorklistRowHover: ViewModifier {
    @State private var isHovering = false

    func body(content: Content) -> some View {
        content
            .background(isHovering ? PlatformColors.hover : .clear)
            .contentShape(Rectangle())
            .onHover { isHovering = $0 }
            // A hover tint that snaps is noise; one that eases reads as response.

    }
}
#endif

private extension View {
    /// Centres a worklist placeholder in the Mac column instead of leaving it
    /// hanging under the filters. Mobile keeps the inline flow it already had.
    @ViewBuilder
    func worklistPlaceholder() -> some View {
        #if os(macOS)
        frame(maxWidth: .infinity, maxHeight: .infinity)
            .padding(.horizontal, 12)
        #else
        self
        #endif
    }
}

struct PairedPatientCreateView: View {
    @ObservedObject var model: PairedPatientsWorkspaceModel

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("Nome", text: $model.newPatientFirstName)
                        .accessibilityIdentifier("new-patient-first-name")
                    TextField("Cognome", text: $model.newPatientLastName)
                        .accessibilityIdentifier("new-patient-last-name")
                    Picker("Identificativo", selection: $model.newPatientIdentifierType) {
                        ForEach(PatientIdentityForm.identifierTypes, id: \.self) { type in
                            Text(PatientIdentityForm.label(type)).tag(type)
                        }
                    }
                    .accessibilityIdentifier("new-patient-identifier-type")
                    .onChange(of: model.newPatientIdentifierType) { type in
                        if type == "none" { model.newPatientTaxCode = "" }
                    }
                    if model.newPatientIdentifierType != "none" {
                        TextField(PatientIdentityForm.label(model.newPatientIdentifierType), text: $model.newPatientTaxCode)
                            .accessibilityIdentifier("new-patient-tax-code")
                    }
                }
                Section {
                    Toggle("Conosco solo l’anno", isOn: $model.newPatientHasEstimatedBirthYear)
                        .accessibilityIdentifier("new-patient-estimated-birth")
                        .onChange(of: model.newPatientHasEstimatedBirthYear) { estimated in
                            if estimated { model.newPatientHasBirthDate = false }
                            model.newPatientBirthYear = ""
                        }
                    if model.newPatientHasEstimatedBirthYear {
                        TextField("Anno di nascita stimato", text: $model.newPatientBirthYear)
                            .accessibilityIdentifier("new-patient-birth-year")
                    } else {
                    Toggle("Data di nascita", isOn: $model.newPatientHasBirthDate)
                        .accessibilityIdentifier("new-patient-has-birth-date")
                    if model.newPatientHasBirthDate {
                        DatePicker("Nascita", selection: $model.newPatientBirthDate, in: ...Date(), displayedComponents: .date)
                            .environment(\.calendar, PairedPatientsWorkspaceModel.patientBirthDateCalendar)
                            .environment(\.timeZone, PairedPatientsWorkspaceModel.patientBirthDateCalendar.timeZone)
                            .accessibilityIdentifier("new-patient-birth-date")
                    }
                    }
                    TextField("Indirizzo (opzionale)", text: $model.newPatientAddress)
                        .accessibilityIdentifier("new-patient-address")
                    TextField("Telefono (opzionale)", text: $model.newPatientPhone)
                        .accessibilityIdentifier("new-patient-phone")
                    TextField("Caregiver (opzionale)", text: $model.newPatientCaregiver)
                        .accessibilityIdentifier("new-patient-caregiver")
                }
                if let error = model.newPatientIdentityError,
                   !model.newPatientTaxCode.isEmpty || model.newPatientIdentifierType == "none" {
                    Text(error).foregroundStyle(LumePalette.critical)
                        .accessibilityIdentifier("new-patient-identity-error")
                }
                if let error = model.errorMessage {
                    Text(error)
                        .foregroundStyle(LumePalette.critical)
                        .accessibilityIdentifier("new-patient-error")
                }
            }
            #if os(macOS)
            .formStyle(.grouped)
            #endif
            .navigationTitle("Nuovo paziente")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Annulla") { model.cancelCreatingPatient() }
                        .accessibilityIdentifier("cancel-new-patient-button")
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Crea") { Task { await model.createPatient() } }
                        .disabled(!model.canCreatePatient)
                        .accessibilityIdentifier("create-patient-button")
                }
            }
        }
        #if os(macOS)
        .frame(minWidth: 520, idealWidth: 620, minHeight: 480, idealHeight: 640)
        #endif
    }

}

extension PairedPatientsWorkspaceModel {
    var canRequestPatientDataRefresh: Bool {
        navigationAvailability == .ready && !isRefreshingPatientData && !isDiaryComposerOpen
    }
}

struct MobileVisitNavigation: View {
    @ObservedObject var model: PairedPatientsWorkspaceModel
    let close: () -> Void
    let onOpenComposer: (() -> Void)?

    var body: some View {
        if let coordinator = model.mobileVisit {
            NavigationStack {
                MobileVisitWorkspaceView(workspace: model, coordinator: coordinator) {
                    close()
                    onOpenComposer?()
                }
                .navigationTitle("Visita senza rete")
                #if os(iOS)
                .navigationBarTitleDisplayMode(.inline)
                #endif
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("Chiudi") { close() }
                            .accessibilityIdentifier("mobile-visit-close")
                    }
                }
            }
        } else { Text("Archivio locale non disponibile: Application Support non accessibile.") }
    }
}
