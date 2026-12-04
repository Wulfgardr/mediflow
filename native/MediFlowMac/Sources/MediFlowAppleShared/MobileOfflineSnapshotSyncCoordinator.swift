import Combine
import Foundation
import MediFlowCore
#if os(iOS)
import UIKit
#endif

struct MobileOfflineSnapshotMetadata: Equatable {
    let capturedAt: Date
    let lastVerifiedAt: Date
    let expiresAt: Date
    var freshness: MobileOfflineSnapshot.Freshness
}

extension MobileReconciliationDiscrepancy {
    struct ReviewID: Hashable {
        let draft: UUID
        let attempt: Int
        let macDigest: Data?
        let reasons: [String]
    }

    var id: ReviewID {
        .init(draft: candidate.item.id, attempt: candidate.item.attempt,
              macDigest: candidate.mac?.contentDigest, reasons: reasons.map(\.rawValue))
    }
}

@MainActor
final class MobileOfflineSnapshotSyncCoordinator: ObservableObject {
    enum SyncState: Equatable {
        case disabled, idle, syncing(progress: String), offlineBrowsing(MobileOfflineSnapshotMetadata)
        case syncedQuietly(summary: String), readyToSendToMac(count: Int, report: MobileReconciliationReport)
        case needsReconciliation(report: MobileReconciliationReport), error(message: String)
    }

    @Published private(set) var isEnabled = false
    @Published private(set) var syncState: SyncState = .disabled
    @Published private(set) var cachedPatients: [MobilePatientSnapshotRecord] = []
    @Published private(set) var snapshotMetadata: MobileOfflineSnapshotMetadata?
    @Published private(set) var pendingOutboxCount = 0
    @Published private(set) var activeReport: MobileReconciliationReport?
    @Published private(set) var canSendToMac = false
    private(set) var context: MobileSnapshotContext?
    let preferences: MobileOfflineSnapshotPreferences
    let store: MobileOfflineSnapshotStore
    let now: () -> Date
    private let access: MobileOfflineSnapshotAccess
    private var operation: (id: UUID, task: Task<Void, Error>)?
    private var freshnessTimer: Task<Void, Never>?
    #if os(iOS)
    private var protectionObservers: [NSObjectProtocol] = []
    #endif

    init(directory: URL, unlocker: any MobileOfflineSnapshotUnlocking, preferences: MobileOfflineSnapshotPreferences,
         now: @escaping () -> Date = Date.init) {
        let access = MobileOfflineSnapshotAccess(unlocker)
        self.access = access
        self.preferences = preferences
        self.now = now
        store = MobileOfflineSnapshotStore(directory: directory, keyProvider: access.vaultKey, revokeKey: unlocker.revoke)
        if preferences.purgePending {
            do { try purge() }
            catch { syncState = .error(message: "La rimozione della copia locale è ancora in corso.") }
        }
    }

    private static var applicationInstance: MobileOfflineSnapshotSyncCoordinator?

    static func applicationCoordinator() throws -> MobileOfflineSnapshotSyncCoordinator {
        if let applicationInstance { return applicationInstance }
        let directory = try MobileOfflineSnapshotStore.applicationStore().fileURL.deletingLastPathComponent()
        let coordinator = MobileOfflineSnapshotSyncCoordinator(directory: directory, unlocker: MobileOfflineSnapshotLocalUnlock(), preferences: .init())
        #if os(iOS)
        for event in [UIApplication.didEnterBackgroundNotification, UIApplication.protectedDataWillBecomeUnavailableNotification] {
            let observer = NotificationCenter.default.addObserver(forName: event, object: nil, queue: .main) { [weak coordinator] _ in
                MainActor.assumeIsolated { coordinator?.lock() }
            }
            coordinator.protectionObservers.append(observer)
        }
        #endif
        applicationInstance = coordinator
        return coordinator
    }

    func restore(context: MobileSnapshotContext) throws {
        if preferences.changedAuthority(context) { preferences.recordAuthorityRemoval() }
        if preferences.purgePending || preferences.changedAuthority(context) || (self.context != nil && self.context != context) {
            try purge()
        }
        guard context.isValid else { throw MobileOfflineSyncError.staleSession }
        self.context = context
        isEnabled = preferences.values(for: context).isEnabled
        if !isEnabled { syncState = .disabled }
        else if syncState == .disabled { syncState = .idle }
    }

    func lock() {
        operation?.task.cancel()
        operation = nil
        access.lock()
        clearPresentation()
        syncState = isEnabled ? .idle : .disabled
    }

    func handleContextChangeOrUnpair() throws {
        if isEnabled || preferences.purgePending { preferences.recordAuthorityRemoval() }
        try purge()
    }

    private func purge() throws {
        preferences.beginPurge()
        isEnabled = false
        context = nil
        lock()
        do {
            try store.purge()
            preferences.finishPurge()
        } catch {
            syncState = .error(message: "La copia è disattivata. La cancellazione riprenderà alla riapertura.")
            throw error
        }
    }

    func setEnabled(_ enabled: Bool, context: MobileSnapshotContext, gateway: (any MobileOfflineHomeBaseGateway)? = nil,
                    confirmDiscardPendingOutbox: Bool = false) async throws {
        try restore(context: context)
        if !enabled {
            if confirmDiscardPendingOutbox { try purge(); return }
            if !isEnabled && operation == nil { return }
            lock()
        }
        try await run(context: context) {
            if enabled {
                try self.match(gateway, context)
                try await self.verifyBeforeUnlockIfRequired(context, gateway)
                try await self.access.unlock(createIfMissing: !self.isEnabled && !FileManager.default.fileExists(atPath: self.store.fileURL.path))
                try Task.checkCancellation()
                try self.preferences.activate(for: context)
                self.isEnabled = true
                try await self.refresh(context, gateway: gateway)
            } else {
                if FileManager.default.fileExists(atPath: self.store.fileURL.path) {
                    try await self.access.unlock(createIfMissing: false)
                }
                let opened = try await self.store.readForReconciliation(context: context)
                try Task.checkCancellation()
                let count = opened?.state.outbox.filter(\.state.isOpen).count ?? 0
                guard count == 0 else {
                    self.pendingOutboxCount = count
                    throw MobileOfflineSyncError.pendingDrafts(count)
                }
                try self.purge()
            }
        }
    }

    func unlock(context: MobileSnapshotContext, gateway: (any MobileOfflineHomeBaseGateway)? = nil) async throws {
        try await run(context: context) {
            guard self.isEnabled else { throw MobileOfflineSyncError.disabled }
            try self.match(gateway, context)
            try await self.verifyBeforeUnlockIfRequired(context, gateway)
            try await self.access.unlock(createIfMissing: false)
            try Task.checkCancellation()
            try await self.refresh(context, gateway: gateway)
        }
    }

    private func verifyBeforeUnlockIfRequired(_ context: MobileSnapshotContext, _ gateway: (any MobileOfflineHomeBaseGateway)?) async throws {
        if preferences.values(for: context).requiresOnlineVerification {
            guard let gateway else { throw MobileOfflineSyncError.unauthorized }
            try await gateway.verifyAuthority()
            try Task.checkCancellation()
            try preferences.requireOnlineVerification(false, for: context)
        }
    }

    func syncWhenOnline(context: MobileSnapshotContext, gateway: (any MobileOfflineHomeBaseGateway)?) async throws {
        try bind(context)
        guard isEnabled else { return }
        try await run(context: context) {
            try self.checkAccess(context, gateway)
            try await self.refresh(context, gateway: gateway)
        }
    }

    func syncOnReconnect(context: MobileSnapshotContext, gateway: any MobileOfflineHomeBaseGateway) async throws {
        try bind(context)
        guard isEnabled, access.isUnlocked, operation == nil, preferences.values(for: context).autoSyncOnReconnect else { return }
        try await syncWhenOnline(context: context, gateway: gateway)
    }

    func configure(context: MobileSnapshotContext, retention: MobileSnapshotRetentionWindow, autoSyncOnReconnect: Bool) async throws {
        try await run(context: context) {
            try self.checkAccess(context)
            if let opened = try await self.store.readForReconciliation(context: context) {
                let state = try Self.replacingMetadata(opened.state, verifiedAt: opened.state.snapshot.lastVerifiedAt, retention: retention)
                try await self.store.save(state, replacing: opened.revision)
            }
            try Task.checkCancellation()
            try self.preferences.configure(for: context, retention: retention, autoSyncOnReconnect: autoSyncOnReconnect)
            try await self.browse(context)
        }
    }

    private func bind(_ context: MobileSnapshotContext) throws {
        if self.context == nil || preferences.purgePending { try restore(context: context) }
        guard self.context == context else { throw MobileOfflineSyncError.staleSession }
    }

    private func match(_ gateway: (any MobileOfflineHomeBaseGateway)?, _ context: MobileSnapshotContext) throws {
        if let gateway, gateway.context != context { throw MobileOfflineSyncError.staleSession }
    }

    func checkAccess(_ context: MobileSnapshotContext, _ gateway: (any MobileOfflineHomeBaseGateway)? = nil) throws {
        try Task.checkCancellation()
        try match(gateway, context)
        let values = preferences.values(for: context)
        guard isEnabled, values.isEnabled else { throw MobileOfflineSyncError.disabled }
        guard !values.requiresOnlineVerification else { throw MobileOfflineSyncError.unauthorized }
        guard access.isUnlocked else { throw MobileOfflineSyncError.locked }
    }

    func run(context: MobileSnapshotContext, _ work: @escaping @MainActor () async throws -> Void) async throws {
        try bind(context)
        guard operation == nil else { throw MobileOfflineSyncError.busy }
        let id = UUID()
        let task = Task { @MainActor in
            do {
                try Task.checkCancellation()
                try await work()
            } catch {
                try Task.checkCancellation()
                switch MobileOfflineSyncError.network(error) {
                case .offline where isEnabled && access.isUnlocked && !preferences.values(for: context).requiresOnlineVerification:
                    do { try await browse(context); return }
                    catch { try Task.checkCancellation(); showFailure(error); throw error }
                case .authorityChanged:
                    preferences.recordAuthorityRemoval()
                    try purge()
                    syncState = .error(message: MobileOfflineSyncError.authorityChanged.localizedDescription)
                case .unauthorized, .staleSession:
                    if isEnabled { try preferences.requireOnlineVerification(true, for: context) }
                    lock()
                    syncState = .error(message: MobileOfflineSyncError.unauthorized.localizedDescription)
                default: showFailure(error)
                }
                throw error
            }
        }
        operation = (id, task)
        defer {
            if operation?.id == id {
                operation = nil
                if task.isCancelled { lock() }
            }
        }
        try await withTaskCancellationHandler { try await task.value } onCancel: { task.cancel() }
    }

    func resolutionOptions(for discrepancy: MobileReconciliationDiscrepancy) -> [MobileReconciliationResolutionOption] {
        guard activeReport?.discrepancies.contains(discrepancy) == true else { return [] }
        return discrepancy.options.filter { canSendToMac || ![.applyIPhoneChange, .keepBothAsSeparateDiaryNote].contains($0.action) }
    }

    private func showFailure(_ error: Error) {
        if error as? MobileOfflineSyncError == .unavailableWrite {
            canSendToMac = false
            syncState = .error(message: MobileOfflineSyncError.unavailableWrite.localizedDescription)
            return
        }
        let count = pendingOutboxCount
        clearPresentation()
        pendingOutboxCount = count
        let message: String
        switch error {
        case let known as MobileOfflineSyncError: message = known.localizedDescription
        case MobileOfflineSnapshotStoreError.locked: message = MobileOfflineSyncError.locked.localizedDescription
        case MobileOfflineError.staleReview: message = "Il confronto è cambiato. Rileggi la modifica prima di confermare."
        default: message = "Impossibile verificare la copia. Riaprila e ripeti il confronto."
        }
        syncState = .error(message: message)
    }

    func countDrafts(in state: MobileOfflineVaultState) {
        pendingOutboxCount = state.outbox.filter(\.state.isOpen).count
    }

    func progress(_ message: String) {
        activeReport = nil
        canSendToMac = false
        syncState = .syncing(progress: message)
    }

    private func clearPresentation() {
        freshnessTimer?.cancel()
        freshnessTimer = nil
        cachedPatients = []
        snapshotMetadata = nil
        pendingOutboxCount = 0
        activeReport = nil
        canSendToMac = false
    }

    func browse(_ context: MobileSnapshotContext) async throws {
        try checkAccess(context)
        guard let opened = try await store.readForReconciliation(context: context) else {
            try Task.checkCancellation()
            clearPresentation()
            syncState = .error(message: MobileOfflineSyncError.noSnapshot.localizedDescription)
            return
        }
        try await present(opened.state, report: nil, gateway: nil)
    }

    func present(_ state: MobileOfflineVaultState, report: MobileReconciliationReport?, gateway: (any MobileOfflineHomeBaseGateway)?) async throws {
        let snapshot = state.snapshot
        let time = now()
        guard let view = try await store.consult(context: snapshot.context, at: time) else { throw MobileOfflineSyncError.noSnapshot }
        try checkAccess(snapshot.context, gateway)
        let metadata = MobileOfflineSnapshotMetadata(capturedAt: snapshot.capturedAt, lastVerifiedAt: view.lastVerifiedAt,
            expiresAt: view.lastVerifiedAt.addingTimeInterval(snapshot.retentionSeconds), freshness: view.freshness)
        snapshotMetadata = metadata
        cachedPatients = view.patients.values.sorted { $0.id < $1.id }
        countDrafts(in: state)
        activeReport = pendingOutboxCount > 0 ? report : nil
        canSendToMac = gateway?.supportsAtomicOutbox == true
        if let report {
            if !report.discrepancies.isEmpty { syncState = .needsReconciliation(report: report) }
            else if report.readyToSendToMac.isEmpty { syncState = .syncedQuietly(summary: report.localUpdateSummary) }
            else if canSendToMac { syncState = .readyToSendToMac(count: report.readyToSendToMac.count, report: report) }
            else { syncState = .error(message: MobileOfflineSyncError.unavailableWrite.localizedDescription) }
        } else {
            syncState = .offlineBrowsing(metadata)
        }
        scheduleFreshnessChange(metadata)
    }

    private func scheduleFreshnessChange(_ metadata: MobileOfflineSnapshotMetadata) {
        freshnessTimer?.cancel()
        guard metadata.freshness == .fresh || metadata.freshness == .aging else { return }
        let boundary = metadata.freshness == .fresh ? min(metadata.lastVerifiedAt.addingTimeInterval(86_400), metadata.expiresAt) : metadata.expiresAt
        let delay = max(0, boundary.timeIntervalSince(now()))
        freshnessTimer = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .seconds(delay))
            guard !Task.isCancelled, let self, self.snapshotMetadata == metadata else { return }
            var next = metadata
            let time = self.now()
            if time < metadata.lastVerifiedAt { next.freshness = .clockMovedBackwards }
            else if time >= metadata.expiresAt { next.freshness = .expired }
            else if time >= metadata.lastVerifiedAt.addingTimeInterval(86_400) { next.freshness = .aging }
            self.snapshotMetadata = next
            if [.expired, .clockMovedBackwards].contains(next.freshness) {
                self.cachedPatients = []
                self.activeReport = nil
                self.canSendToMac = false
                self.syncState = .offlineBrowsing(next)
            } else if case .offlineBrowsing = self.syncState {
                self.syncState = .offlineBrowsing(next)
            }
            self.scheduleFreshnessChange(next)
        }
    }
}
