import SwiftUI
import MediFlowCore

enum MobileVisitEntry { case visits, preparation }

struct MobileVisitNavigation: View {
    @Environment(\.clinicalNavigationInteraction) private var navigationInteraction
    @State private var navigationInteractionID = UUID()
    @ObservedObject var model: PairedPatientsWorkspaceModel
    var entry = MobileVisitEntry.visits
    let close: () -> Void

    var body: some View {
        NavigationStack {
            #if os(iOS)
            if let coordinator = model.mobileVisit {
                MobileVisitWorkspaceView(workspace: model, coordinator: coordinator, entry: entry, close: close)
            } else {
                Text("Archivio locale non disponibile: Application Support non accessibile.")
                    .toolbar { ToolbarItem(placement: .cancellationAction) { BarCommand("Chiudi", symbol: "xmark", action: close) } }
            }
            #else
            EmptyView()
            #endif
        }
        .onAppear { navigationInteraction?.register(navigationInteractionID, { true }) }
        .onDisappear { navigationInteraction?.unregister(navigationInteractionID) }
    }
}

#if os(iOS)
struct MobileVisitWorkspaceView: View {
    @ObservedObject var workspace: PairedPatientsWorkspaceModel
    @ObservedObject var coordinator: MobileVisitProductCoordinator
    @ObservedObject var model: MobileVisitModel
    let close: () -> Void

    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.horizontalSizeClass) private var width
    @State private var isPreparing: Bool
    @State private var returnsToTabs: Bool
    @State private var writingID: UUID?
    @State private var correctsDoubt = false
    @State private var contact: VisitContactRequest?
    @State private var consentFor: HomeBasePatientSummary?
    @State private var preparing: HomeBasePatientSummary?
    @State private var searchingForMac: UUID?
    @State private var searchResult: String?

    init(workspace: PairedPatientsWorkspaceModel, coordinator: MobileVisitProductCoordinator, entry: MobileVisitEntry, close: @escaping () -> Void) {
        self.workspace = workspace
        self.coordinator = coordinator
        self.model = coordinator.vault
        self.close = close
        _isPreparing = State(initialValue: entry == .preparation)
        _returnsToTabs = State(initialValue: entry == .preparation || coordinator.vault.selectedNote != nil)
    }

    var body: some View {
        guardedPage
            .task(id: searchingForMac) { await findMac() }
            .onChange(of: model.selectedNote?.id) { followSelection() }
            .onReceive(workspace.clinicalSessionInvalidationEvents) { leaveLostSession() }
            .onDisappear { coordinator.dismiss() }
            .sensoryFeedback(.success, trigger: model.selectedNote?.status, condition: justRegistered)
            .overlay { privacyCover }
    }

    private var guardedPage: some View {
        page
            .background { PlatformColors.groupedBackground.ignoresSafeArea() }
            .privacySensitive()
            .confirmationDialog(consentTitle, isPresented: asksConsent, titleVisibility: .visible, presenting: consentFor, actions: consentActions) { _ in
                Text("Comprende indirizzo, telefono e persona di riferimento. È cifrata, fuori dal backup, e scade entro 24 ore. Nome, età e appunti restano finché non decidi tu. Se togli il codice del dispositivo, gli appunti non registrati possono andare persi.")
            }
    }

    @ViewBuilder
    private func consentActions(_ patient: HomeBasePatientSummary) -> some View {
        Button("Acconsento e preparo la visita") {
            preparing = patient
            Task { await coordinator.prepare(patient) }
        }
        .accessibilityIdentifier("mobile-visit-consent")
        Button("Annulla", role: .cancel) {}
    }

    @ViewBuilder
    private var privacyCover: some View {
        if scenePhase != .active {
            Rectangle().fill(.background).ignoresSafeArea().overlay { Label("Dati protetti", systemImage: "lock") }
        }
    }

    @ViewBuilder
    private var page: some View {
        if coordinator.needsAuthentication {
            MobileVisitAccessView(workspace: workspace, message: coordinator.message, isWorking: coordinator.isWorking || model.isBusy,
                                  signIn: signIn, cancel: coordinator.lock)
        } else if isPreparing {
            MobileVisitPreparationView(workspace: workspace, model: model, message: problem, isWorking: isWorking, preparing: preparing,
                                       choose: { consentFor = $0 }, open: openPrepared)
                .toolbar { back("Chiudi", leavePreparation) }
        } else if let visit = model.selectedNote {
            visitPage(visit.updated(from: model.onlineReview))
        } else {
            home
        }
    }

    private var home: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: VisitMetrics.margin) {
                if let problem { VisitNotice(problem) }
                VisitDay(vault: model, canPrepare: isOnline, open: { model.open($0.id) }, prepare: { isPreparing = true },
                         unlock: { Task { await coordinator.unlock() } })
                if model.isUnlocked, !isOnline {
                    Text("I controlli dell’agenda si leggono con il Mac.").lumeRole(.recordData).foregroundStyle(PlatformColors.secondaryInk)
                        .accessibilityIdentifier("mobile-visit-agenda-needs-mac")
                }
            }
            .frame(maxWidth: VisitMetrics.readableWidth)
            .padding(.horizontal, VisitMetrics.inner)
            .padding(.bottom, VisitMetrics.margin)
            .frame(maxWidth: .infinity)
        }
        .navigationTitle("Visite")
        .toolbarTitleDisplayMode(.inlineLarge)
        .toolbar {
            back("Chiudi", close, symbol: "xmark")
            if model.isUnlocked {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Blocca le visite", systemImage: "lock", action: coordinator.lock)
                        .accessibilityIdentifier("mobile-visit-lock")
                }
            }
        }
    }

    @ViewBuilder
    private func visitPage(_ visit: MobileVisitRetainedNote) -> some View {
        let isWide = width == .regular
        let isWriting = writingID == visit.id
        Group {
            if reviews(visit) {
                MobileVisitReviewView(visit: visit, dossier: model.onlineReview ?? model.selected, isLive: model.onlineReview != nil,
                    change: model.onlineReview == nil ? nil : model.statusMessage, message: problem,
                    text: model.text(for: visit.id), isWide: isWide, isWorking: isWorking,
                    setDate: { model.setVisitDate($0, for: visit.id) }, settle: { model.settleDoubt($0, for: visit.id) },
                    correct: { correct(visit) }, register: { read in Task { await coordinator.register(visit.id, read: read) } })
            } else if isWide || isWriting {
                MobileVisitPages(visit: visit, dossier: model.selected, isWide: isWide, model: model,
                    isWriting: Binding { writingID == visit.id } set: { writingID = $0 ? visit.id : nil },
                    correctsDoubt: $correctsDoubt, actions: actions(visit))
            } else {
                MobileVisitView(visit: visit, dossier: model.selected, text: model.text(for: visit.id), actions: actions(visit)) {
                    model.setVisitDate($0, for: visit.id)
                }
            }
        }
        .id(visit.id)
        .visitContacts($contact, for: visit)
        .toolbar { commands(visit, isWide: isWide, isWriting: isWriting && !reviews(visit)) }
    }

    @ToolbarContentBuilder
    private func commands(_ visit: MobileVisitRetainedNote, isWide: Bool, isWriting: Bool) -> some ToolbarContent {
        if isWriting, !isWide {
            back("Torna alla visita", { withAnimation(.smooth) { writingID = nil } }, symbol: "chevron.backward")
        } else {
            back("Chiudi", leaveVisit, symbol: "chevron.backward")
        }
        if isWriting {
            done(visit, isWide: isWide)
        } else {
            if visit.person?.directions != nil {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Indicazioni", systemImage: "arrow.triangle.turn.up.right.diamond") { contact = .directions }
                        .accessibilityIdentifier("mobile-visit-directions")
                }
            }
            if visit.person?.canCall == true {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Chiama", systemImage: "phone") { contact = .call }.accessibilityIdentifier("mobile-visit-call")
                }
            }
            overflow(visit)
        }
    }

    private func back(_ title: String, _ action: @escaping () -> Void, symbol: String = "chevron.backward") -> some ToolbarContent {
        ToolbarItem(placement: .cancellationAction) {
            Button(title, systemImage: symbol, action: action).accessibilityIdentifier("mobile-visit-close")
        }
    }

    @ToolbarContentBuilder
    private func done(_ visit: MobileVisitRetainedNote, isWide: Bool) -> some ToolbarContent {
        #if compiler(>=6.4)
        if #available(iOS 27.0, *) {
            ToolbarItem(placement: .topBarPinnedTrailing) { doneButton(visit, isWide: isWide) }
        } else {
            ToolbarItem(placement: .confirmationAction) { doneButton(visit, isWide: isWide) }
        }
        #else
        ToolbarItem(placement: .confirmationAction) { doneButton(visit, isWide: isWide) }
        #endif
    }

    private func doneButton(_ visit: MobileVisitRetainedNote, isWide: Bool) -> some View {
        Button(role: .confirm) {
            withAnimation(.smooth) { writingID = nil }
            if !isWide { leaveVisit() }
        } label: {
            Label { Text("Fine") } icon: { doneMark }
        }
        .disabled(model.text(for: visit.id).isEmpty)
        .accessibilityIdentifier("mobile-visit-done")
    }

    private var doneMark: Image {
        let ink = UIColor(PlatformColors.onFreshInk)
            .resolvedColor(with: UITraitCollection(userInterfaceStyle: colorScheme == .dark ? .dark : .light))
        return UIImage(systemName: "checkmark").map { Image(uiImage: $0.withTintColor(ink, renderingMode: .alwaysOriginal)) }
            ?? Image(systemName: "checkmark")
    }

    @ToolbarContentBuilder
    private func overflow(_ visit: MobileVisitRetainedNote) -> some ToolbarContent {
        #if compiler(>=6.4)
        if #available(iOS 27.0, *) {
            ToolbarOverflowMenu { moreActions(visit) }
        } else {
            ToolbarItem(placement: .topBarTrailing) { moreMenu(visit) }
        }
        #else
        ToolbarItem(placement: .topBarTrailing) { moreMenu(visit) }
        #endif
    }

    private func moreMenu(_ visit: MobileVisitRetainedNote) -> some View {
        Menu("Altre azioni", systemImage: "ellipsis") { moreActions(visit) }
    }

    @ViewBuilder
    private func moreActions(_ visit: MobileVisitRetainedNote) -> some View {
        Button("Ritrova il Mac abbinato", systemImage: "desktopcomputer") { searchingForMac = visit.id }
            .accessibilityIdentifier("mobile-visit-find-mac")
        Button("Blocca le visite", systemImage: "lock", action: coordinator.lock)
            .accessibilityIdentifier("mobile-visit-lock")
    }

    private var isOnline: Bool { workspace.connectionState == .pairedOnline }
    private var isWorking: Bool { coordinator.isWorking || model.isBusy || searchingForMac != nil }
    private var problem: String? { model.errorMessage ?? coordinator.message ?? searchResult }

    private func reviews(_ visit: MobileVisitRetainedNote) -> Bool {
        guard visit.status == .notRegistered || visit.status == .editedAfterRegistration else { return false }
        return model.onlineReview != nil || coordinator.holdsDraft(visit.id)
    }

    private func actions(_ visit: MobileVisitRetainedNote) -> MobileVisitActions {
        MobileVisitActions(isOnline: visit.status == .awaitingReceipt ? coordinator.hasFreshLogin(for: visit.id) : isOnline,
                           canRetry: coordinator.canRetry(visit.id), isWorking: isWorking, message: problem) { command in
            perform(command, on: visit)
        }
    }

    private func perform(_ command: MobileVisitCommand, on visit: MobileVisitRetainedNote) {
        searchResult = nil
        switch command {
        case .write, .edit: write(visit)
        case .reopen: correct(visit)
        case .confirmDate: model.setVisitDate(visit.visitDate ?? visit.updatedAt, for: visit.id)
        case .review, .signInToVerify: coordinator.requestOnlineReview(visit.id)
        case .verify: Task { await coordinator.reconcile(visit.id) }
        case .retry: Task { await coordinator.register(visit.id, read: true) }
        case .prepareAgain: consentFor = workspace.patients.first { $0.id == visit.context.patientID && $0.deletedAt == nil }
        }
    }

    private func write(_ visit: MobileVisitRetainedNote) {
        if !model.canEditNote(visit.id) || coordinator.holdsDraft(visit.id) { coordinator.correct(visit.id) }
        withAnimation(.smooth) { writingID = visit.id }
    }

    private func correct(_ visit: MobileVisitRetainedNote) {
        correctsDoubt = !visit.doubts.isEmpty
        coordinator.correct(visit.id)
        withAnimation(.smooth) { writingID = visit.id }
    }

    private func signIn() {
        Task {
            guard let id = await coordinator.authenticateAndReview() else { return }
            if let visit = model.selectedNote, visit.id == id, visit.status == .awaitingReceipt { await coordinator.reconcile(id) }
        }
    }

    private func openPrepared(_ visit: MobileVisitRetainedNote) {
        isPreparing = false
        model.open(visit.id)
    }

    private func followSelection() {
        searchResult = nil
        if let id = model.selectedNote?.id, id != writingID { writingID = nil }
    }

    private func justRegistered(_ before: MobileVisitNoteStatus?, _ after: MobileVisitNoteStatus?) -> Bool {
        guard let before else { return false }
        return before != .registered && after == .registered
    }

    private func leavePreparation() {
        coordinator.closeDossier()
        if returnsToTabs { close() } else { isPreparing = false }
    }

    private func leaveLostSession() {
        guard isPreparing else { return }
        consentFor = nil
        isPreparing = false
        returnsToTabs = false
    }

    private func leaveVisit() {
        writingID = nil
        coordinator.closeDossier()
        if returnsToTabs { close() }
    }

    private var consentTitle: String {
        consentFor.map { patient in
            "Preparare la copia di \([patient.identityLine, patient.birthLine.map { "nascita \($0)" }].compactMap { $0 }.joined(separator: ", "))?"
        } ?? ""
    }

    private var asksConsent: Binding<Bool> {
        Binding { consentFor != nil } set: { if !$0 { consentFor = nil } }
    }

    private func findMac() async {
        guard let id = searchingForMac else { return }
        defer { if searchingForMac == id { searchingForMac = nil } }
        guard let note = model.retainedNotes.first(where: { $0.id == id }) else { return }
        await workspace.discoverHomeBase(for: note.context, isCurrent: {
            model.isUnlocked && model.retainedNotes.contains { $0.id == id }
        })
        guard !Task.isCancelled else { return }
        searchResult = workspace.errorMessage ?? workspace.discoveryMessage
    }
}
#endif
