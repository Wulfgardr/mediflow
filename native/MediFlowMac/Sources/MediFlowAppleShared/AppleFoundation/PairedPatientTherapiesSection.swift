import SwiftUI

struct PairedPatientTherapiesSection: View {
    @ObservedObject var model: PairedPatientsWorkspaceModel
    @Binding var therapyStatusFilter: TherapyStatusFilter
    @Binding var confirmsDeletingTherapy: Bool
    @Binding var therapyDeletionCandidateId: String?
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.lumeGuardia) private var isGuardia

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            ChartSectionHeader { therapiesHeaderTitle } controls: { therapiesMenu }
            therapiesContent.chartSectionCard()
        }
    }

    private var therapiesContent: some View {
        VStack(alignment: .leading, spacing: 10) {
            if model.therapies.isEmpty {
                Text("Nessuna terapia caricata.")
                    .lumeRole(.recordMeta, mac: .caption)
                    .foregroundStyle(.recordSecondary)
            } else {
                let filteredTherapies = TherapyFiltering.apply(model.therapies, filter: therapyStatusFilter)
                if filteredTherapies.isEmpty {
                    Text("Nessuna terapia per questo filtro.")
                        .lumeRole(.recordMeta, mac: .caption)
                        .foregroundStyle(.recordSecondary)
                } else {
                    ForEach(filteredTherapies, id: \.id) { therapy in
                        therapyRow(therapy)
                            .accessibilityIdentifier("therapy-row-\(therapy.id)")
                    }
                }
            }

            if model.isEditingTherapy {
                Divider()
                therapyForm(
                    title: "Modifica terapia online",
                    drugName: $model.editTherapyDrugName,
                    aic: $model.editTherapyAIC,
                    atc: $model.editTherapyATC,
                    activePrinciple: $model.editTherapyActivePrinciple,
                    dosage: $model.editTherapyDosage,
                    motivation: $model.editTherapyMotivation,
                    motivationLocked: model.editingTherapyLockedFields.contains(.motivation),
                    status: $model.editTherapyStatus,
                    statusOptions: model.editTherapyStatusOptions,
                    startDate: $model.editTherapyStartDate,
                    hasEndDate: $model.editTherapyHasEndDate,
                    endDate: $model.editTherapyEndDate,
                    diagnosisCode: $model.editTherapyDiagnosisCode,
                    diagnosisChoices: model.editTherapyDiagnosisChoices,
                    drugCatalogResults: model.editTherapyDrugCatalogResults,
                    isSearchingDrugCatalog: model.isSearchingEditTherapyDrugCatalog,
                    drugCatalogStatusMessage: model.drugCatalogStatusMessage,
                    primaryLabel: "Salva modifiche",
                    primaryIdentifier: "homebase-update-therapy-button",
                    canSubmit: model.canUpdateEditingTherapy,
                    onDrugQueryChanged: { model.scheduleEditTherapyDrugCatalogSearch() },
                    onSelectDrug: { model.selectEditTherapyDrugCatalogResult($0) },
                    onCancel: { model.cancelEditingTherapy() },
                    onSubmit: { Task { await model.updateEditingTherapy() } }
                )
                Text("Disponibile solo online. Se la versione non coincide, ricarica le terapie prima di riprovare.")
                    .lumeRole(.recordMeta, mac: .caption2)
                    .foregroundStyle(.recordSecondary)
            }

            Divider()

            ClinicalCreationDisclosure(title: "Nuova terapia", identifier: "therapy-create-disclosure") {
                therapyForm(
                    title: "Nuova terapia online",
                    drugName: $model.newTherapyDrugName,
                    aic: $model.newTherapyAIC,
                    atc: $model.newTherapyATC,
                    activePrinciple: $model.newTherapyActivePrinciple,
                    dosage: $model.newTherapyDosage,
                    motivation: $model.newTherapyMotivation,
                    status: $model.newTherapyStatus,
                    startDate: $model.newTherapyStartDate,
                    hasEndDate: $model.newTherapyHasEndDate,
                    endDate: $model.newTherapyEndDate,
                    diagnosisCode: $model.newTherapyDiagnosisCode,
                    diagnosisChoices: model.newTherapyDiagnosisChoices,
                    drugCatalogResults: model.newTherapyDrugCatalogResults,
                    isSearchingDrugCatalog: model.isSearchingNewTherapyDrugCatalog,
                    drugCatalogStatusMessage: model.drugCatalogStatusMessage,
                    primaryLabel: "Salva terapia",
                    primaryIdentifier: "homebase-create-therapy-button",
                    canSubmit: model.canCreateTherapy,
                    onDrugQueryChanged: { model.scheduleNewTherapyDrugCatalogSearch() },
                    onSelectDrug: { model.selectNewTherapyDrugCatalogResult($0) },
                    onCancel: nil,
                    onSubmit: { Task { await model.createTherapyForSelectedPatient() } }
                )
            }
        }
    }

    /// Fixed at its ideal width: the title is what the section is called, and it
    /// is never the thing that gives way to make room for a control.
    private var therapiesHeaderTitle: some View {
        VStack(alignment: .leading, spacing: 2) {
            ClinicalSectionTitle("Terapie", systemImage: "pills", accent: .terapie)
            Text("Ultime \(PairedPatientsWorkspaceSupport.clinicalPreviewCap) terapie")
                .chartMetadata()
        }
        .fixedSize(horizontal: true, vertical: false)
    }

    /// The actions, in the order they are reached: reload, produce a report,
    /// share what was produced, export the plan itself.
    @ViewBuilder
    private var therapyActions: some View {
        Button {
            Task { await model.loadSelectedPatientTherapies() }
        } label: {
            Label("Aggiorna", systemImage: "arrow.clockwise")
        }
        .lumeRole(.recordData, mac: .caption)
        .disabled(model.isWorking || model.selectedPatient == nil)
        .accessibilityIdentifier("homebase-refresh-therapies-button")

        Button {
            model.generatePatientReportPDF()
        } label: {
            Label("Report PDF", systemImage: "doc.richtext")
                .lumeRole(.recordData, mac: .caption)
        }
        .disabled(model.selectedPatient == nil)
        .accessibilityIdentifier("patient-report-pdf-button")

        if let reportURL = model.patientReportURL {
            ShareLink(item: reportURL) {
                Label("Condividi", systemImage: "square.and.arrow.up")
                    .lumeRole(.recordData, mac: .caption)
            }
            .accessibilityIdentifier("share-patient-report-pdf-button")
        }

        if !model.therapies.isEmpty {
            ShareLink(item: TherapyPlanDocument.plainText(
                patientName: model.selectedPatient.map { "\($0.firstName) \($0.lastName)" } ?? "Paziente",
                therapies: model.therapies,
                dateLabel: PairedPatientsWorkspaceSupport.entryDateFormatter.string(from: Date())
            )) {
                Label("Esporta", systemImage: "square.and.arrow.up")
                    .lumeRole(.recordData, mac: .caption)
            }
            .accessibilityIdentifier("export-therapy-plan-button")
        }
    }

    private var therapiesMenu: some View {
        Menu {
            Picker("Stato terapie", selection: $therapyStatusFilter) {
                ForEach(TherapyStatusFilter.allCases) { option in
                    Text(option.title).tag(option)
                }
            }
            .pickerStyle(.inline)
            Divider()
            therapyActions
        } label: {
            Label(therapyStatusFilter.title, systemImage: "line.3.horizontal.decrease")
                .lumeRole(.recordData, mac: .subheadline)
                #if os(iOS)
                .frame(minWidth: 44, minHeight: 44)
                .contentShape(.rect)
                #endif
        }
        .accessibilityIdentifier("therapy-status-filter")
    }

    // Semantic Lume status color, or attention if soft-deleted.
    // Kept as tinted text rather than a glass badge: Liquid Glass is for the
    // control/navigation layer, not every content row.
    private func therapyStatusColor(_ therapy: HomeBaseTherapySummary) -> Color {
        if therapy.deletedAt != nil { return toneColor(.attention) }
        return toneColor(PairedTherapyStatus(rawValue: therapy.status)?.tone ?? .neutral)
    }

    private func toneColor(_ tone: LumeTone) -> Color {
        let palette = LumePalette.palette(for: colorScheme, isGuardia: isGuardia)
        return LumePalette.tint(for: tone, using: palette)
    }

    private func therapyRow(_ therapy: HomeBaseTherapySummary) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(alignment: .firstTextBaseline) {
                Text(therapy.drugName)
                    // The drug is what the row is about. At caption it was the
                    // same size as its own AIC code, and smaller than the value
                    // of an observation two sections below.
                    .chartRowTitle()
                Spacer(minLength: 8)
                Text(PairedTherapyStatus(rawValue: therapy.status)?.title ?? therapy.status)
                    .lumeRole(.recordLabel, mac: .caption.weight(.semibold))
                    .foregroundStyle(therapyStatusColor(therapy))
            }
            Text(therapy.dosage)
                .lumeRole(.recordData, mac: .callout)
                .registro()
                .foregroundStyle(therapy.deletedAt == nil ? AnyShapeStyle(.primary) : .recordSecondary)
                .lineLimit(2)
            if let activePrinciple = therapy.activePrinciple, !activePrinciple.isEmpty {
                Text(activePrinciple)
                    .lumeRole(.recordMeta, mac: .caption2)
                    .foregroundStyle(.recordSecondary)
                    .lineLimit(1)
            }
            if therapy.aic?.trimmedOrNil != nil || therapy.atc?.trimmedOrNil != nil {
                HStack(spacing: 6) {
                    if let aic = therapy.aic?.trimmedOrNil {
                        Text("AIC \(aic)")
                            #if os(macOS)
                            .font(.caption2.monospaced().weight(.semibold))
                            .registro()
                            #else
                            .codice()
                            #endif
                            .foregroundStyle(.recordSecondary)
                    }
                    if let atc = therapy.atc?.trimmedOrNil {
                        Text("ATC \(atc)")
                            #if os(macOS)
                            .font(.caption2.monospaced().weight(.semibold))
                            .registro()
                            #else
                            .codice()
                            #endif
                            .foregroundStyle(.recordSecondary)
                    }
                }
            }
            if therapy.lockedFields.contains(.motivation) {
                Label("Dato protetto", systemImage: "lock.fill")
                    .lumeRole(.recordMeta, mac: .caption2).foregroundStyle(.recordSecondary)
            } else if let motivation = therapy.motivation, !motivation.isEmpty {
                Text(motivation)
                    .lumeRole(.recordMeta, mac: .caption2)
                    .foregroundStyle(.recordSecondary)
                    .lineLimit(2)
            }
            Text(PairedPatientsWorkspaceSupport.therapyDateLine(for: therapy))
                .lumeRole(.recordMeta, mac: .caption2)
                .registro()
                .foregroundStyle(.recordSecondary)
            if therapy.deletedAt != nil {
                Text("Terapia annullata")
                    .lumeRole(.recordLabel, mac: .caption2.weight(.semibold))
                    .foregroundStyle(toneColor(.attention))
            } else if model.canMutateTherapy(therapy) {
                HStack(spacing: 8) {
                    Button {
                        model.startEditingTherapy(therapy)
                    } label: {
                        Label("Modifica", systemImage: "pencil")
                    }
                    .lumeRole(.recordData, mac: .caption)
                    .accessibilityIdentifier("homebase-edit-therapy-button-\(therapy.id)")

                    Button(role: .destructive) {
                        therapyDeletionCandidateId = therapy.id
                        confirmsDeletingTherapy = true
                    } label: {
                        Label("Annulla", systemImage: "xmark.circle")
                    }
                    .lumeRole(.recordData, mac: .caption)
                    .accessibilityIdentifier("homebase-delete-therapy-button-\(therapy.id)")
                }
            }
        }
        .padding(.vertical, 6)
        .frame(maxWidth: .infinity, alignment: .leading)
        .modifier(LumeRigaListaModifier(isSelected: false))
    }

    private func therapyForm(
        title: String,
        drugName: Binding<String>,
        aic: Binding<String>,
        atc: Binding<String>,
        activePrinciple: Binding<String>,
        dosage: Binding<String>,
        motivation: Binding<String>,
        motivationLocked: Bool = false,
        status: Binding<PairedTherapyStatus>,
        statusOptions: [PairedTherapyStatus] = PairedTherapyStatus.allCases,
        startDate: Binding<Date>,
        hasEndDate: Binding<Bool>,
        endDate: Binding<Date>,
        diagnosisCode: Binding<String>,
        diagnosisChoices: [PairedTherapyDiagnosisChoice],
        drugCatalogResults: [HomeBaseDrugSummary],
        isSearchingDrugCatalog: Bool,
        drugCatalogStatusMessage: String?,
        primaryLabel: String,
        primaryIdentifier: String,
        canSubmit: Bool,
        onDrugQueryChanged: @escaping () -> Void,
        onSelectDrug: @escaping (HomeBaseDrugSummary) -> Void,
        onCancel: (() -> Void)?,
        onSubmit: @escaping () -> Void
    ) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Label(title, systemImage: "pills")
                // A form opens a group inside a card, so it takes the group
                // heading register — the same one "DIAGNOSI" and "NOTE" use.
                // Left at caption it was indistinguishable from the placeholder
                // text of the fields it introduces.
                .chartGroupHeading()
            TextField("Farmaco", text: drugName)
                .accessibilityIdentifier("\(primaryIdentifier)-drug-name")
                .onChange(of: drugName.wrappedValue) { _ in
                    onDrugQueryChanged()
                }
            drugCatalogResultsList(
                results: drugCatalogResults,
                isLoading: isSearchingDrugCatalog,
                statusMessage: drugCatalogStatusMessage,
                primaryIdentifier: primaryIdentifier,
                onSelect: onSelectDrug
            )
            ClinicalFormColumns {
                ChartGroup("Farmaco e posologia") {
                    TextField("Codice AIC (opzionale)", text: aic)
                        .codice()
                        .autocorrectionDisabled()
                        .accessibilityIdentifier("\(primaryIdentifier)-aic")
                    TextField("Codice ATC (opzionale)", text: atc)
                        .codice()
                        .autocorrectionDisabled()
                        .accessibilityIdentifier("\(primaryIdentifier)-atc")
                    TextField("Principio attivo (opzionale)", text: activePrinciple)
                        .accessibilityIdentifier("\(primaryIdentifier)-active-principle")
                    TextField("Posologia", text: dosage)
                        .accessibilityIdentifier("\(primaryIdentifier)-dosage")
                    if motivationLocked {
                        ProtectedFormField(label: "Motivazione", identifier: "\(primaryIdentifier)-motivation")
                    } else {
                        TextField("Motivazione (opzionale)", text: motivation)
                            .accessibilityIdentifier("\(primaryIdentifier)-motivation")
                    }
                    if !diagnosisChoices.isEmpty {
                        Picker("Diagnosi collegata", selection: diagnosisCode) {
                            Text("Nessuna").tag("")
                            ForEach(diagnosisChoices, id: \.tag) { choice in
                                Text(choice.label).tag(choice.tag)
                            }
                        }
                        .pickerStyle(.menu)
                        .accessibilityIdentifier("\(primaryIdentifier)-diagnosis")
                    }
                }
            } trailing: {
                ChartGroup("Periodo e stato") {
                    Picker("Stato", selection: status) {
                        ForEach(statusOptions) { status in
                            Text(status.title).tag(status)
                        }
                    }
                    .pickerStyle(.segmented)
                    .accessibilityIdentifier("\(primaryIdentifier)-status")
                    if model.isEditingTherapy && !model.editTherapyHasStart {
                        Button("Indica la data di inizio") { model.editTherapyHasStart = true }
                    } else {
                        DatePicker("Inizio", selection: startDate, displayedComponents: .date)
                            .accessibilityIdentifier("\(primaryIdentifier)-start-date")
                    }
                    Toggle("Fine terapia", isOn: hasEndDate)
                        .accessibilityIdentifier("\(primaryIdentifier)-has-end-date")
                    if hasEndDate.wrappedValue {
                        DatePicker("Fine", selection: endDate, displayedComponents: .date)
                            .accessibilityIdentifier("\(primaryIdentifier)-end-date")
                    }
                }
            }
            HStack(spacing: 8) {
                if let onCancel {
                    Button("Annulla") {
                        onCancel()
                    }
                    .lumeRole(.recordData, mac: .caption)
                }
                Button {
                    onSubmit()
                } label: {
                    Label(primaryLabel, systemImage: "checkmark.circle")
                }
                .lumeRole(.recordData, mac: .caption)
                .disabled(!canSubmit)
                .accessibilityIdentifier(primaryIdentifier)
            }
        }
    }

    @ViewBuilder
    private func drugCatalogResultsList(
        results: [HomeBaseDrugSummary],
        isLoading: Bool,
        statusMessage: String?,
        primaryIdentifier: String,
        onSelect: @escaping (HomeBaseDrugSummary) -> Void
    ) -> some View {
        if isLoading || statusMessage != nil || !results.isEmpty {
            VStack(alignment: .leading, spacing: 4) {
                if isLoading {
                    HStack(spacing: 6) {
                        ProgressView()
                            .controlSize(.small)
                        Text("Ricerca catalogo AIFA")
                            .lumeRole(.recordMeta, mac: .caption2)
                            .foregroundStyle(.recordSecondary)
                    }
                }
                if let statusMessage {
                    Text(statusMessage)
                        .lumeRole(.recordMeta, mac: .caption2)
                        .foregroundStyle(.recordSecondary)
                }
                ForEach(results) { drug in
                    Button {
                        onSelect(drug)
                    } label: {
                        // Same three registers as everywhere else, and the same
                        // pill for the codes. The drug's name is what you are
                        // choosing, so it is the size of a choice; AIC and ATC
                        // are tokens you match, so they are tokens.
                        HStack(alignment: .firstTextBaseline, spacing: 8) {
                            VStack(alignment: .leading, spacing: 4) {
                                Text(drug.name)
                                    .chartRowTitle()
                                    .lineLimit(2)
                                if let principle = drug.activePrinciple?.trimmedOrNil {
                                    Text(principle)
                                        .chartMetadata()
                                        .lineLimit(1)
                                }
                                HStack(spacing: 6) {
                                    ClinicalCodePill("AIC \(drug.aic)")
                                    if let atc = drug.atc?.trimmedOrNil {
                                        ClinicalCodePill("ATC \(atc)")
                                    }
                                }
                            }
                            Spacer(minLength: 4)
                            Image(systemName: "checkmark.circle")
                                .foregroundStyle(.tint)
                        }
                        .padding(.vertical, 4)
                        .contentShape(.rect)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(
                        "Scegli \(drug.name), AIC \(drug.aic)"
                    )
                    .accessibilityIdentifier("\(primaryIdentifier)-drug-catalog-result-\(drug.aic)")
                }
            }
        }
    }

}
