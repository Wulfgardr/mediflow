import Foundation
import MediFlowCore

extension MobileOfflineSnapshotSyncCoordinator {
    typealias OpenedVault = MobileOfflineSnapshotStore.OpenedVault

    func refresh(_ context: MobileSnapshotContext, gateway: (any MobileOfflineHomeBaseGateway)?,
                 forcing ids: Set<String> = [], renewVerification: Bool = true) async throws {
        try checkAccess(context, gateway)
        guard let gateway else { try await browse(context); return }
        progress("Verifica dell’archivio sul Mac")
        let started = now()
        try await gateway.verifyAuthority()
        try checkAccess(context, gateway)
        var opened = try await store.readForReconciliation(context: context)
        if let previous = opened {
            try checkClock(previous, at: started)
            opened = try await recoverReceipts(previous, gateway: gateway)
        }
        let retention = preferences.values(for: context).retentionWindow
        let vault = try opened?.state ?? MobileOfflineVaultState(snapshot: .init(context: context, capturedAt: started,
            lastVerifiedAt: started, retentionSeconds: retention.seconds, patients: []))
        let live = try await livePatients(for: vault, forcing: ids, gateway: gateway)
        try await gateway.verifyAuthority()
        try checkAccess(context, gateway)
        guard now() >= started else { throw MobileOfflineSyncError.clock }
        let report = MobileReconciliationEngine.reconcile(snapshot: vault.snapshot, outbox: vault.outbox, livePatients: live)
        if let error = report.blockingError { throw error }
        let forwarded = try MobileReconciliationEngine.fastForward(vault, livePatients: live)
        let fullyUpdated = renewVerification && !vault.outbox.contains(where: \.state.isOpen)
        let verified = fullyUpdated ? started : vault.snapshot.lastVerifiedAt
        let updated = try Self.replacingMetadata(forwarded, verifiedAt: verified, retention: retention)
        try await store.save(updated, replacing: opened?.revision)
        try checkAccess(context, gateway)
        if renewVerification {
            let outcome: String
            if !report.discrepancies.isEmpty { outcome = "Bozze da confrontare." }
            else if report.readyToSendToMac.isEmpty { outcome = report.localUpdateSummary }
            else { outcome = gateway.supportsAtomicOutbox ? "Bozze in attesa di conferma." : MobileOfflineSyncError.unavailableWrite.localizedDescription }
            try preferences.recordSync(for: context, at: started, outcome: outcome)
        }
        try await present(updated, report: report, gateway: gateway)
    }

    static func replacingMetadata(_ state: MobileOfflineVaultState, verifiedAt: Date,
                                  retention: MobileSnapshotRetentionWindow) throws -> MobileOfflineVaultState {
        let old = state.snapshot
        let snapshot = try MobileOfflineSnapshot(context: old.context, capturedAt: old.capturedAt,
            lastVerifiedAt: verifiedAt, retentionSeconds: retention.seconds, patients: Array(old.patients.values))
        return try MobileOfflineVaultState(snapshot: snapshot, outbox: state.outbox)
    }

    private func livePatients(for vault: MobileOfflineVaultState, forcing ids: Set<String>,
                              gateway: any MobileOfflineHomeBaseGateway) async throws -> [MobilePatientSnapshotRecord] {
        try Task.checkCancellation()
        let index = try await gateway.fetchPatientIndex()
        try Task.checkCancellation()
        let snapshot = vault.snapshot
        let plan = try snapshot.computeIncrementalFetchPlan(completeInventory: index)
        let active = Dictionary(uniqueKeysWithValues: index.filter { $0.deletedAt == nil }.map { ($0.id, $0) })
        let pending = vault.outbox.filter(\.state.isOpen).map(\.patientID)
        var fetch = Set(plan.toFetch).union(Set(pending).union(ids).intersection(active.keys))
        var stamps: [String: Data] = [:]
        for id in plan.unchanged where !fetch.contains(id) && active[id]?.clinicalRevisionDigest == nil {
            let stamp = try await gateway.fetchClinicalRevision(patientID: id)
            try Task.checkCancellation()
            guard stamp.count == 32, let previous = snapshot.patients[id] else { throw MobileOfflineSyncError.incompleteInventory }
            if stamp != MobilePatientIndexEntry(previous).clinicalRevisionDigest {
                fetch.insert(id)
                stamps[id] = stamp
            }
        }
        var live = snapshot.patients
        for id in plan.toRemove { live.removeValue(forKey: id) }
        for (offset, id) in fetch.sorted().enumerated() {
            try Task.checkCancellation()
            progress("Aggiornamento scheda \(offset + 1) di \(fetch.count)")
            let record = try await gateway.fetchPatientSnapshotRecord(patientID: id)
            try Task.checkCancellation()
            let revision = MobilePatientIndexEntry(record)
            guard let listed = active[id], record.id == id, revision.version == listed.version,
                  revision.updatedAt == listed.updatedAt, revision.deletedAt == nil,
                  (stamps[id] ?? listed.clinicalRevisionDigest).map({ $0 == revision.clinicalRevisionDigest }) != false else {
                throw MobileOfflineSyncError.incompleteInventory
            }
            live[id] = record
        }
        return Array(live.values)
    }

    private func recoverReceipts(_ opened: OpenedVault, gateway: any MobileOfflineHomeBaseGateway) async throws -> OpenedVault {
        var current = opened
        for item in opened.state.outbox where item.state.isOpen {
            guard let write = item.submission else { continue }
            let receipt = try await gateway.receipt(for: write)
            try checkAccess(write.context, gateway)
            if let receipt { current = try await record(receipt, for: write, in: current) }
        }
        return current
    }

    private func checkClock(_ opened: OpenedVault, at time: Date) throws {
        guard time.timeIntervalSinceReferenceDate.isFinite, time >= opened.state.snapshot.lastVerifiedAt,
              opened.lastOpenedAt.map({ time >= $0 }) != false else { throw MobileOfflineSyncError.clock }
    }

    func queueOfflineDraft(_ item: MobileOfflineOutboxItem, context: MobileSnapshotContext) async throws {
        try await enqueue(context: context) { _ in item }
    }

    func queueOfflineDraft(patientID: String, change: MobileOfflineChange, context: MobileSnapshotContext) async throws {
        try await enqueue(context: context) { snapshot in
            try MobileOfflineOutboxItem(patientID: patientID, change: change, capturedAt: self.now(), snapshot: snapshot)
        }
    }

    private func enqueue(context: MobileSnapshotContext, make: @escaping (MobileOfflineSnapshot) throws -> MobileOfflineOutboxItem) async throws {
        try await run(context: context) {
            try self.checkAccess(context)
            guard let opened = try await self.store.readForReconciliation(context: context) else { throw MobileOfflineSyncError.noSnapshot }
            let time = self.now()
            try self.checkClock(opened, at: time)
            var vault = opened.state
            guard [.aging, .fresh].contains(vault.snapshot.freshness(at: time)) else { throw MobileOfflineSyncError.expired }
            let item = try make(vault.snapshot)
            guard item.capturedAt <= time else { throw MobileOfflineSyncError.clock }
            try vault.enqueue(item)
            try await self.store.save(vault, replacing: opened.revision)
            try await self.present(vault, report: nil, gateway: nil)
        }
    }

    func resolveDiscrepancy(discrepancyID: MobileReconciliationDiscrepancy.ReviewID,
                            option: MobileReconciliationResolutionOption.Action,
                            context: MobileSnapshotContext, gateway: any MobileOfflineHomeBaseGateway) async throws {
        try await run(context: context) {
            try self.checkAccess(context, gateway)
            guard self.activeReport?.discrepancies.contains(where: { $0.id == discrepancyID }) == true else {
                throw MobileOfflineError.staleReview
            }
            try await self.refresh(context, gateway: gateway, renewVerification: false)
            guard let comparison = self.activeReport?.discrepancies.first(where: { $0.id == discrepancyID }) else { return }
            if comparison.candidate.item.submission != nil && option == .reviewPatientOnMacFirst { return }
            let opened = try await self.openForDecision(context)
            let plan = try MobileReconciliationEngine.applyResolution(option, to: comparison,
                snapshot: opened.state.snapshot, outbox: opened.state.outbox)
            _ = try await self.execute(plan, replacing: opened, patientID: comparison.candidate.item.patientID, gateway: gateway)
        }
    }

    func sendReadyOutboxItems(context: MobileSnapshotContext, gateway: any MobileOfflineHomeBaseGateway) async throws {
        try await run(context: context) {
            try self.checkAccess(context, gateway)
            guard let report = self.activeReport, !report.readyToSendToMac.isEmpty else { throw MobileOfflineError.staleReview }
            guard gateway.supportsAtomicOutbox else { throw MobileOfflineSyncError.unavailableWrite }
            try await gateway.verifyAuthority()
            try self.checkAccess(context, gateway)
            for candidate in report.readyToSendToMac {
                guard self.activeReport?.readyToSendToMac.contains(candidate) == true else { continue }
                let opened = try await self.openForDecision(context)
                let plan = try MobileReconciliationEngine.confirmSend(candidate, snapshot: opened.state.snapshot, outbox: opened.state.outbox)
                if try await !self.execute(plan, replacing: opened, patientID: candidate.item.patientID, gateway: gateway) { break }
            }
        }
    }

    private func openForDecision(_ context: MobileSnapshotContext) async throws -> OpenedVault {
        guard let opened = try await store.readForReconciliation(context: context) else { throw MobileOfflineSyncError.noSnapshot }
        try checkAccess(context)
        try checkClock(opened, at: now())
        return opened
    }

    private func execute(_ plan: MobileReconciliationMutationPlan, replacing opened: OpenedVault, patientID: String,
                         gateway: any MobileOfflineHomeBaseGateway) async throws -> Bool {
        let context = opened.state.snapshot.context
        if plan.sendToMac != nil && !gateway.supportsAtomicOutbox { throw MobileOfflineSyncError.unavailableWrite }
        let submitted = try await store.save(plan.vault, replacing: opened.revision)
        try checkAccess(context, gateway)
        countDrafts(in: submitted.state)
        var committed = false
        if let write = plan.sendToMac {
            progress("Attesa della conferma del Mac")
            let outcome: MobileOutboxCommitOutcome
            do { outcome = try await gateway.applyOutboxMutation(plan) }
            catch HomeBaseClientError.versionConflict(let response) { outcome = try .conflict(response, for: write) }
            try checkAccess(context, gateway)
            _ = try await record(outcome, for: write, in: submitted)
            if case .applied = outcome { committed = true }
        }
        try await refresh(context, gateway: gateway, forcing: [patientID], renewVerification: false)
        return committed
    }

    private func record(_ outcome: MobileOutboxCommitOutcome, for write: MobileOfflineMacWrite, in opened: OpenedVault) async throws -> OpenedVault {
        let result = try outcome.recording(for: write)
        let state = try MobileReconciliationEngine.recording(result, for: write, in: opened.state)
        let saved = try await store.save(state, replacing: opened.revision)
        try checkAccess(write.context)
        countDrafts(in: saved.state)
        return saved
    }
}
