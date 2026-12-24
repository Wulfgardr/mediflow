import SwiftUI
import Combine
import MediFlowCore

struct MobileVisitWorkspaceView: View {
    @ObservedObject var workspace: PairedPatientsWorkspaceModel
    @ObservedObject var coordinator: MobileVisitProductCoordinator
    @ObservedObject var model: MobileVisitModel
    var onOpenComposer: () -> Void
    @Environment(\.scenePhase) private var scenePhase
    @State private var confirmsPreparation = false
    @State private var reviewed = false
    @FocusState private var writing: Bool
    @State private var searchingForMac: UUID?
    @State private var searchResult: String?
    @State private var moreDiary = false
    @State private var moreTherapies = false
    @State private var showPastTherapies = false
    private let expiryTimer = Timer.publish(every: 1, on: .main, in: .common).autoconnect()

    init(workspace: PairedPatientsWorkspaceModel, coordinator: MobileVisitProductCoordinator, onOpenComposer: @escaping () -> Void) {
        self.workspace = workspace
        self.coordinator = coordinator
        self.model = coordinator.vault
        self.onOpenComposer = onOpenComposer
    }

    var body: some View {
        ScrollViewReader { scroll in
            ScrollView {
                content.padding()
            }
            #if os(iOS)
            .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardDidShowNotification)) { _ in
                if writing, let id = model.selectedNote?.id { scroll.scrollTo(id, anchor: .top) }
            }
            .onChange(of: model.noteText.isEmpty) { _ in
                if writing, let id = model.selectedNote?.id { scroll.scrollTo(id, anchor: .top) }
            }
            #endif
            .toolbar {
                #if os(iOS)
                ToolbarItemGroup(placement: .keyboard) {
                    if writing {
                        Button("Allergie") { scroll.scrollTo("allergies", anchor: .top) }
                            .disabled(model.selected == nil)
                        Spacer()
                        Button("Appunto") { scroll.scrollTo("note", anchor: .top) }
                        Button("Fine") { writing = false }
                    }
                }
                #endif
            }
        }
        .onChange(of: model.selectedNote?.id) { _ in
            moreDiary = false
            moreTherapies = false
            showPastTherapies = false
            reviewed = false
        }
        .task(id: searchingForMac) {
            guard let id = searchingForMac else { return }
            defer { if searchingForMac == id { searchingForMac = nil } }
            guard let note = model.retainedNotes.first(where: { $0.id == id }) else { return }
            await workspace.discoverHomeBase(for: note.context, isCurrent: {
                model.isUnlocked && model.retainedNotes.contains { $0.id == id }
            })
            guard !Task.isCancelled else { return }
            searchResult = workspace.errorMessage ?? workspace.discoveryMessage
        }
        .privacySensitive()
        .disabled(model.isBusy || coordinator.isWorking || searchingForMac != nil)
        .confirmationDialog("Preparare una copia riservata sul dispositivo?", isPresented: $confirmsPreparation,
                            titleVisibility: .visible) {
            Button("Acconsento e preparo il dossier") { Task { await coordinator.prepare() } }
            Button("Annulla", role: .cancel) {}
        } message: {
            Text("Dossier e appunti sono cifrati e non inclusi nel backup. Rimuovere il codice del dispositivo può rendere irrecuperabili gli appunti non registrati. Il dossier scade entro 24 ore; gli appunti restano fino a una tua decisione esplicita. Lo sblocco del dispositivo non accede al computer dell’archivio. Le variazioni dei permessi sono verificabili solo online.")
        }
        .onDisappear { coordinator.dismiss() }
        .onReceive(expiryTimer) { _ in model.checkExpiry() }
        .onChange(of: model.onlineReview?.id) { _ in reviewed = false }
        .overlay {
            if scenePhase != .active {
                Rectangle().fill(.background).ignoresSafeArea().overlay { Label("Dati protetti", systemImage: "lock") }
            }
        }
    }

    private var content: some View {
        VStack(alignment: .leading, spacing: 14) {
            if coordinator.needsAuthentication {
                authentication
            } else {
                if model.isUnlocked {
                    Button("Blocca dossier e appunti", systemImage: "lock") { coordinator.lock() }
                } else {
                    Button("Apri con autenticazione dispositivo", systemImage: "lock.open") {
                        Task { await model.unlock() }
                    }
                    .accessibilityIdentifier("mobile-visit-unlock")
                }
                if let note = model.selectedNote {
                    visit(note)
                } else {
                    preparation
                    ForEach(model.retainedNotes) { note in
                        Button {
                            searchResult = nil
                            model.open(note.id)
                        } label: {
                            VStack(alignment: .leading) {
                                Text(note.label).font(.headline)
                                Text(note.dateLine)
                                if !note.preview.isEmpty { Text(note.preview).lineLimit(2) }
                                Text(note.status.title).font(.subheadline.bold())
                            }
                            .multilineTextAlignment(.leading)
                            .privacySensitive()
                        }
                        .accessibilityIdentifier("mobile-visit-open-note")
                        if model.retainedNoteIDs.contains(note.id) { actions(note) }
                    }
                }
            }
            if model.isBusy || coordinator.isWorking { ProgressView("Verifica in corso") }
            if model.selectedNote == nil {
                if let searchResult { Text(searchResult) }
                messages
            }
            if let error = workspace.errorMessage, coordinator.needsAuthentication { Text(error).foregroundStyle(PlatformColors.signal(.critical)) }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    @ViewBuilder private var messages: some View {
        if let error = model.errorMessage { Text(error).foregroundStyle(PlatformColors.signal(.critical)).accessibilityIdentifier("mobile-visit-error") }
        if let status = model.statusMessage, model.onlineReview == nil { Text(status).font(.callout).accessibilityIdentifier("mobile-visit-status") }
        if let message = coordinator.message, message != model.statusMessage { Text(message).font(.callout) }
    }

    @ViewBuilder private func editor(_ note: MobileVisitRetainedNote) -> some View {
        Text("Appunto").font(.headline).id("note")
        if note.legacySubmission {
            Text("Appunto già inviato senza una data di visita. Puoi leggerlo e controllare la ricevuta. Per una nuova visita, torna ai dossier.")
                .accessibilityIdentifier("mobile-visit-legacy-submitted")
            Button("Torna ai dossier") { coordinator.closeDossier() }
        } else if note.submitted {
            if let date = note.visitDate {
                Text("Visita del \(ClinicalDatePresentation.timestamp.string(from: date))")
            }
        } else if !model.noteText.isEmpty {
            Text("Data della visita")
            DatePicker("Data della visita", selection: Binding(
                get: { note.visitDate ?? note.updatedAt },
                set: {
                    model.setVisitDate($0, for: note.id)
                    if model.selectedNote?.id == note.id { reviewed = false }
                }
            ), in: ...Date())
            .id("date-\(note.id)")
            .labelsHidden()
            .environment(\.locale, ClinicalDatePresentation.locale)
            .accessibilityIdentifier("mobile-visit-date")
            if note.visitDate == nil {
                Text("Manca la data della visita. Controlla la data proposta, che corrisponde all’ultima modifica.")
                Button("Conferma questa data") { model.setVisitDate(note.updatedAt, for: note.id) }
            }
        }
        if model.onlineReview != nil || note.legacySubmission {
            Text(model.noteText)
            if !note.submitted {
                Toggle("Ho confrontato le fonti aggiornate e rivisto l’appunto", isOn: $reviewed)
                Button("Prepara una nuova voce del diario") {
                    Task {
                        await coordinator.importNote(confirmed: reviewed)
                        if workspace.mobileVisitDraft != nil { onOpenComposer() }
                        reviewed = false
                    }
                }
                .disabled(!reviewed || model.isBusy || note.visitDate == nil)
                .accessibilityIdentifier("mobile-visit-import")
            }
        } else {
            let editable = model.canEditNote(note.id)
            if !editable {
                Button("Riapri per correggere") { model.open(note.id) }
                    .accessibilityIdentifier("mobile-visit-reopen")
            }
            TextEditor(text: Binding(get: { model.text(for: note.id) },
                                     set: { model.saveNote($0, for: note.id) }))
                .id(note.id)
                .disabled(!editable || (!model.noteText.isEmpty && note.visitDate == nil))
                .frame(minHeight: 145)
                .focused($writing)
                .overlay(RoundedRectangle(cornerRadius: LumeGeometry.writingRadius, style: .continuous).stroke(.secondary.opacity(0.5)))
                .autocorrectionDisabled()
                .privacySensitive()
                .accessibilityIdentifier("mobile-visit-note")
        }
    }

    @ViewBuilder private func actions(_ note: MobileVisitRetainedNote) -> some View {
        if model.selectedNote != nil, let registration = note.registrations.first(where: \.awaitingReceipt) ?? note.registrations.last {
            Text(receiptLine(registration, revision: note.revision)).accessibilityIdentifier("mobile-visit-receipt")
        }
        if model.onlineReview == nil {
            action("Rivedi sul Mac", note, "mobile-visit-review") {
                searchResult = nil
                coordinator.requestOnlineReview(note.id)
            }
            action("Ritrova il Mac abbinato", note, "mobile-visit-find-mac") {
                writing = false
                searchResult = nil
                searchingForMac = note.id
            }
            if searchingForMac == note.id { ProgressView("Cerco il Mac…") }
            if model.selectedNote?.id == note.id, let searchResult { Text(searchResult) }
        }
        if note.registrations.contains(where: \.awaitingReceipt) {
            action("Verifica l’esito dell’invio", note, "mobile-visit-reconcile") {
                Task { await coordinator.reconcile(note.id) }
            }
        }
    }

    private func action(_ title: String, _ note: MobileVisitRetainedNote, _ identifier: String,
                        perform: @escaping () -> Void) -> some View {
        Button(title, action: perform)
            .accessibilityLabel(note.accessibilityLabel(for: title))
            .accessibilityIdentifier(identifier)
    }

    private var authentication: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("Nuovo accesso online").font(.headline)
            Text("Dopo l’accesso verrà richiesto un nuovo sblocco locale. Nessun appunto viene inviato.")
            TextField("Utente", text: $workspace.username).accessibilityIdentifier("mobile-visit-username")
            SecureField("Passphrase o PIN precedente", text: $workspace.password)
                .accessibilityIdentifier("mobile-visit-password")
            Button("Accedi e continua la revisione") { Task { await coordinator.authenticateAndReview() } }
                .accessibilityIdentifier("mobile-visit-authenticate")
            Button("Annulla", role: .cancel) { coordinator.lock() }
        }
        .textFieldStyle(.roundedBorder)
    }

    @ViewBuilder private var preparation: some View {
        if workspace.connectionState == .pairedOnline {
            Menu("Scegli il paziente per la visita") {
                ForEach(workspace.patients.filter { $0.deletedAt == nil }) { patient in
                    Button("\(patient.lastName) \(patient.firstName)") { Task { await coordinator.selectPatient(patient) } }
                }
            }
            .accessibilityIdentifier("mobile-visit-choose-patient")
            if let patient = workspace.selectedPatient {
                Text("Paziente scelto: \(patient.lastName) \(patient.firstName)")
                Button("Prepara questo paziente per la visita", systemImage: "arrow.down.doc") { confirmsPreparation = true }
                    .disabled(workspace.isWorking)
                    .accessibilityIdentifier("mobile-visit-prepare")
            }
        }
    }

    private func receiptLine(_ registration: MobileVisitRegistration, revision: Int) -> String {
        switch registration.phase {
        case .draft: return "Bozza preparata per il diario."
        case .uncertain: return "Esito incerto. Verifica sul Mac prima di riprovare."
        case .registered:
            return registration.noteRevision == revision
                ? "Appunto registrato in cartella e confermato sul Mac."
                : "Ricevuta della versione precedente. Le modifiche successive non sono registrate."
        }
    }

    @ViewBuilder private func visit(_ note: MobileVisitRetainedNote) -> some View {
        let dossier = model.onlineReview ?? model.selected
        Text(dossier?.patientName ?? note.label).font(.title2.bold())
        if let dossier {
            if let status = model.statusMessage, model.onlineReview != nil {
                Text(status)
            } else {
                Text("Copia del \(ClinicalDatePresentation.timestamp.string(from: dossier.acquiredAt))").font(.caption)
                if dossier.expiresAt.timeIntervalSinceNow <= 3 * 3600 {
                    Text("Disponibile fino al \(ClinicalDatePresentation.timestamp.string(from: dossier.expiresAt))")
                }
            }
            Text("Allergie").font(.headline).id("allergies")
            Text(dossier.allergies?.rows.first?.text ?? "Questa copia non include le allergie.")
                .accessibilityIdentifier("mobile-visit-allergies")
            if let therapies = dossier.sections.first(where: { $0.id == "therapies" }) {
                therapyList(therapies)
            }
        } else {
            Text(note.dossierExpired ? "La copia è scaduta. L’appunto resta disponibile." : "La copia non è disponibile.")
                .accessibilityIdentifier("mobile-visit-dossier-expired")
        }
        editor(note)
        messages
        if model.retainedNoteIDs.contains(note.id) { actions(note) }
        if let dossier {
            Text("Diagnosi e note").font(.headline)
            if let profile = dossier.sections.first(where: { $0.id == "profile" })?.rows.first {
                let lines = profile.text.split(separator: "\n").drop(while: { $0 == dossier.patientName })
                ForEach(Array(lines.enumerated()), id: \.offset) { _, line in
                    Text(line == "Diagnosi: Non presente nella fonte acquisita" ? "Nessuna diagnosi registrata" : String(line))
                }
            }
            if let diary = dossier.sections.first(where: { $0.id == "diary" }) {
                Text("Diario").font(.headline)
                if diary.rows.isEmpty { Text("Nessuna voce nella copia") }
                ForEach(diary.rows.prefix(3)) { entry($0) }
                if diary.rows.count > 3 {
                    Button(moreDiary ? "Mostra solo le ultime tre" : "Altre \(diary.rows.count - 3) voci") { moreDiary.toggle() }
                        .accessibilityIdentifier("mobile-visit-more-diary")
                    if moreDiary {
                        LazyVStack(alignment: .leading, spacing: 14) {
                            ForEach(diary.rows.dropFirst(3)) { entry($0) }
                        }
                    }
                }
                if let limit = diary.limitation { Text(limit).font(.caption) }
            }
            Text("Esclusi dalla copia: documenti, allegati, controlli, osservazioni e prescrizioni.").font(.caption)
        }
        if !note.legacySubmission { Button("Torna ai dossier") { coordinator.closeDossier() } }
    }

    @ViewBuilder private func therapyList(_ section: MobileVisitSection) -> some View {
        let current = section.rows.filter { !$0.isPastTherapy }
        let past = section.rows.filter(\.isPastTherapy)
        Text("Terapie").font(.headline)
        if let limit = section.limitation { Text(limit).font(.callout) }
        if section.rows.isEmpty { Text("Nessuna terapia nella copia") }
        ForEach(current.prefix(moreTherapies ? current.count : 8)) { Text($0.text) }
        if current.count > 8 {
            Button(moreTherapies ? "Mostra solo le prime 8" : "Mostra tutte le \(current.count) terapie in corso") {
                moreTherapies.toggle()
            }
            .buttonStyle(.bordered)
        }
        if !past.isEmpty {
            Button("Sospese e concluse (\(past.count))", systemImage: showPastTherapies ? "chevron.up" : "chevron.down") {
                showPastTherapies.toggle()
            }
            .buttonStyle(.bordered)
            .accessibilityValue(showPastTherapies ? "Espanso" : "Compresso")
            if showPastTherapies { ForEach(past) { Text($0.text) } }
        }
    }

    @ViewBuilder private func entry(_ row: MobileVisitSection.Row) -> some View {
        let parts = row.text.split(separator: "\n", maxSplits: 1)
        if let title = parts.first { Text(String(title)).font(.subheadline.bold()) }
        if parts.count == 2 {
            ClinicalContentText(ClinicalRichText.render(document: ClinicalRichText.parse(html: String(parts[1]))))
        }
    }
}
