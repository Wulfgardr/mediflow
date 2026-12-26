import Combine
import CryptoKit
import Foundation
import MediFlowCore

@MainActor
final class MobileVisitProductCoordinator: ObservableObject {
    let vault: MobileVisitModel
    private weak var workspace: PairedPatientsWorkspaceModel?
    @Published private(set) var needsAuthentication = false
    @Published private(set) var isWorking = false
    @Published private(set) var message: String?
    private var requestID: UUID?
    private var recordID: UUID?
    private var openVisitID: UUID?

    init(workspace: PairedPatientsWorkspaceModel, store: MobileVisitStore, unlocker: any MobileVisitUnlocking) {
        self.workspace = workspace
        vault = MobileVisitModel(store: store, unlocker: unlocker)
    }

    func invalidateAuthority() { lockVault() }

    private func lockVault() {
        if vault.isUnlocked { openVisitID = vault.selectedNote?.id }
        vault.lock()
    }

    func unlock() async {
        await vault.unlock()
        guard vault.isUnlocked, let id = openVisitID else { return }
        openVisitID = nil
        guard vault.retainedNotes.contains(where: { $0.id == id && !$0.submitted }) else { return }
        vault.open(id)
    }

    func lock() {
        let cancelAuthentication = needsAuthentication || isWorking
        requestID = nil
        recordID = nil
        needsAuthentication = false
        isWorking = false
        message = nil
        lockVault()
        workspace?.clearMobileVisitComposer()
        if cancelAuthentication {
            workspace?.password = ""
            workspace?.cancelMobileVisitAuthentication()
        }
    }

    func dismiss() {
        let cancelLogin = needsAuthentication && isWorking
        requestID = nil
        recordID = nil
        needsAuthentication = false
        isWorking = false
        message = nil
        vault.cancelPendingWork()
        if cancelLogin { workspace?.retireMobileVisitAuthentication() }
    }

    func selectPatient(_ patient: HomeBasePatientSummary) async {
        guard !isWorking, let workspace else { return }
        let ticket = UUID()
        requestID = ticket
        recordID = nil
        vault.cancelPendingWork()
        isWorking = true
        defer { if requestID == ticket { isWorking = false } }
        do {
            try await workspace.selectMobileVisitPatient(id: patient.id, isCurrent: { [weak self] in
                self?.requestID == ticket
            })
        } catch { if requestID == ticket { show(error) } }
    }

    func prepare() async {
        guard let workspace, let patientID = workspace.selectedPatient?.id else { return }
        do {
            let reader = try workspace.mobileVisitReader()
            await vault.prepare(patientID: patientID, online: reader, consent: true)
        } catch { show(error) }
    }

    func prepare(_ patient: HomeBasePatientSummary) async {
        message = nil
        await selectPatient(patient)
        guard workspace?.selectedPatient?.id == patient.id, message == nil else { return }
        await prepare()
    }

    func closeDossier() {
        dismiss()
        workspace?.clearMobileVisitComposer()
        vault.closeDossier()
    }

    func requestOnlineReview(_ id: UUID) {
        guard !isWorking, let workspace else { return }
        if holdsDraft(id) { workspace.clearMobileVisitComposer() }
        do { try workspace.requireMobileVisitReviewAvailability() }
        catch {
            requestID = nil
            recordID = nil
            needsAuthentication = false
            show(error)
            return
        }
        lock()
        workspace.password = ""
        requestID = UUID()
        recordID = id
        needsAuthentication = true
        message = "Accedi online, poi sblocca di nuovo l’appunto sul dispositivo. Nessun dato viene inviato."
    }

    @discardableResult
    func authenticateAndReview() async -> UUID? {
        guard !isWorking, let workspace, let ticket = requestID, let id = recordID else { return nil }
        isWorking = true
        defer { if requestID == ticket { isWorking = false } }
        do {
            try workspace.requireMobileVisitReviewAvailability()
            try await workspace.authenticateMobileVisit()
            guard requestID == ticket, !Task.isCancelled else { return nil }
            needsAuthentication = false
            await vault.unlock()
            guard requestID == ticket, !Task.isCancelled else { return nil }
            let context = try vault.context(for: id)
            message = nil
            vault.open(id)
            await vault.reviewOnline(id: id, freshLogin: { expected in
                guard expected == context else { throw MobileVisitError.invalidContext }
                return try workspace.mobileVisitReader()
            })
            guard requestID == ticket, !Task.isCancelled, vault.onlineReview != nil else { return nil }
            try await workspace.selectMobileVisitPatient(context, isCurrent: { [weak self] in
                self?.requestID == ticket
            })
            return requestID == ticket && !Task.isCancelled ? id : nil
        } catch {
            if requestID == ticket { show(error) }
            return nil
        }
    }

    func importNote(confirmed: Bool) async {
        guard let workspace else { return }
        await vault.importReviewedNote(confirmed: confirmed,
            freshLogin: { _ in try workspace.mobileVisitReader() },
            insertIntoOrdinaryComposer: { request in try workspace.importMobileVisit(request) })
    }

    func register(_ id: UUID, read: Bool) async {
        guard read, !isWorking, let workspace else { return }
        let ticket = UUID()
        requestID = ticket
        isWorking = true
        message = nil
        defer { if requestID == ticket { isWorking = false } }
        if !holdsDraft(id) {
            await importNote(confirmed: read)
            guard requestID == ticket, !Task.isCancelled, holdsDraft(id) else { return }
            vault.open(id)
        }
        guard workspace.canCreateEntry else { return show(MobileVisitError.denied) }
        await workspace.createEntryForSelectedPatient()
        guard requestID == ticket, !Task.isCancelled, holdsDraft(id) else { return }
        message = workspace.errorMessage
    }

    func holdsDraft(_ id: UUID) -> Bool { workspace?.mobileVisitDraft?.recordID == id }

    func hasFreshLogin(for id: UUID) -> Bool {
        guard let reader = try? workspace?.mobileVisitReader(), let prepared = try? vault.preparationDigest(for: id) else { return false }
        return reader.loginDigest != prepared
    }

    func canRetry(_ id: UUID) -> Bool {
        guard let draft = workspace?.mobileVisitDraft, draft.recordID == id else { return false }
        return (try? vault.registration(for: draft)).map { $0.phase == .draft && $0.payload != nil } == true
    }

    func correct(_ id: UUID) {
        workspace?.clearMobileVisitComposer()
        message = nil
        vault.open(id)
    }

    func reconcile(_ id: UUID) async {
        guard !isWorking, let workspace else { return }
        let ticket = UUID()
        requestID = ticket
        isWorking = true
        defer { if requestID == ticket { isWorking = false } }
        do {
            let binding = try vault.unresolvedImport(recordID: id)
            let reader = try workspace.mobileVisitReader()
            guard reader.loginDigest != (try vault.preparationDigest(for: id)) else { throw MobileVisitError.denied }
            let current = try await reader.acquire(patientID: binding.context.patientID, forImport: true)
            guard requestID == ticket, !Task.isCancelled else { return }
            guard current.context == binding.context else { throw MobileVisitError.invalidContext }
            try await workspace.reconcileMobileVisit(binding, isCurrent: { [weak self] in self?.requestID == ticket })
            guard requestID == ticket, !Task.isCancelled else { return }
            message = vault.statusMessage
        } catch { if requestID == ticket, !Task.isCancelled { show(error) } }
    }

    func registrationCanSubmit(_ binding: MobileVisitImport) -> Bool {
        guard let registration = try? vault.registration(for: binding) else { return false }
        return registration.phase == .draft
    }

    private func show(_ error: Error) { message = (error as? MobileVisitError ?? .denied).localizedDescription }
}
