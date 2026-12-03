import Foundation

public struct MobileReconciliationCandidate: Equatable, Sendable {
    public let item: MobileOfflineOutboxItem
    public let base: MobilePatientSnapshotRecord?
    public let mac: MobilePatientSnapshotRecord?
}

public struct MobileReconciliationReport: Equatable, Sendable {
    public enum LocalChange: Equatable, Sendable { case newPatient, updated, archived, removed }
    public struct Update: Equatable, Sendable {
        public let patientID: String
        public let kind: LocalChange
        public let mac: MobilePatientSnapshotRecord?
    }

    public fileprivate(set) var aligned: [String] = []
    public fileprivate(set) var macUpdatedCleanly: [Update] = []
    public fileprivate(set) var readyToSendToMac: [MobileReconciliationCandidate] = []
    public fileprivate(set) var discrepancies: [MobileReconciliationDiscrepancy] = []
    public fileprivate(set) var blockingError: MobileOfflineError?

    public var localUpdateSummary: String {
        let labels: [(LocalChange, String, String)] = [(.newPatient, "nuovo paziente", "nuovi pazienti"),
            (.updated, "scheda aggiornata", "schede aggiornate"), (.archived, "scheda archiviata", "schede archiviate"),
            (.removed, "scheda rimossa", "schede rimosse")]
        let counts = labels.compactMap { kind, one, many -> String? in
            let count = macUpdatedCleanly.filter { $0.kind == kind }.count
            return count == 0 ? nil : "\(count) \(count == 1 ? one : many)"
        }
        if blockingError != nil { return "Il confronto richiede una nuova lettura dal Mac." }
        return counts.isEmpty ? "Nessuna scheda da aggiornare sull’iPhone." : counts.joined(separator: ", ") + "."
    }
}

public struct MobileReconciliationMutationPlan: Equatable, Sendable {
    public let vault: MobileOfflineVaultState
    public let sendToMac: MobileOfflineMacWrite?
}

public enum MobileReconciliationEngine {
    public static func reconcile(snapshot: MobileOfflineSnapshot, outbox: [MobileOfflineOutboxItem],
                                 livePatients: [MobilePatientSnapshotRecord]) -> MobileReconciliationReport {
        var report = MobileReconciliationReport()
        guard snapshot.isValid else { report.blockingError = .invalidSnapshot; return report }
        let liveGroups = Dictionary(grouping: livePatients, by: \.id)
        guard liveGroups.count == livePatients.count, livePatients.allSatisfy(\.isValid) else {
            report.blockingError = .invalidInventory
            return report
        }
        let items = Dictionary(grouping: outbox, by: \.id)
        guard items.values.allSatisfy({ group in group.allSatisfy { $0 == group.first && $0.isValid && $0.context == snapshot.context } }) else {
            report.blockingError = .invalidOutbox
            return report
        }
        let pending = Dictionary(grouping: items.values.compactMap(\.first).filter(\.state.isOpen), by: \.patientID)
        guard livePatients.allSatisfy({ live in
            pending[live.id] != nil || snapshot.patients[live.id].map { !live.hasEarlierRevision(than: $0) } != false
        }) else { report.blockingError = .invalidInventory; return report }
        for id in Set(snapshot.patients.keys).union(liveGroups.keys).union(pending.keys).sorted() {
            let base = snapshot.patients[id]
            let live = liveGroups[id]?.first
            if let drafts = pending[id] {
                for item in drafts.sorted(by: { $0.id.uuidString < $1.id.uuidString }) {
                    let candidate = MobileReconciliationCandidate(item: item, base: base, mac: live)
                    if let conflict = discrepancy(for: candidate) { report.discrepancies.append(conflict) }
                    else { report.readyToSendToMac.append(candidate) }
                }
            } else if let kind = localChange(base: base, live: live) {
                report.macUpdatedCleanly.append(.init(patientID: id, kind: kind, mac: live))
            } else {
                report.aligned.append(id)
            }
        }
        return report
    }

    private static func localChange(base: MobilePatientSnapshotRecord?, live: MobilePatientSnapshotRecord?) -> MobileReconciliationReport.LocalChange? {
        guard let live, live.deletedAt == nil else { return base == nil ? nil : .removed }
        guard base?.contentDigest != live.contentDigest else { return nil }
        if live.isArchived && base?.isArchived != true { return .archived }
        return base == nil ? .newPatient : .updated
    }

    public static func fastForward(_ vault: MobileOfflineVaultState, livePatients: [MobilePatientSnapshotRecord]) throws -> MobileOfflineVaultState {
        let report = reconcile(snapshot: vault.snapshot, outbox: vault.outbox, livePatients: livePatients)
        if let error = report.blockingError { throw error }
        var next = vault
        for update in report.macUpdatedCleanly { next.snapshot.refreshPatient(update.patientID, from: update.mac) }
        return next
    }

    private static func discrepancy(for candidate: MobileReconciliationCandidate) -> MobileReconciliationDiscrepancy? {
        typealias Reason = MobileReconciliationDiscrepancy.Reason
        let item = candidate.item
        let base = candidate.base
        let mac = candidate.mac
        var reasons: [Reason] = []
        if item.submission != nil { reasons.append(.awaitingReceipt) }
        if mac == nil || mac?.deletedAt != nil { reasons.append(.patientRemoved) }
        else if mac?.isArchived == true { reasons.append(.patientArchived) }
        if let base, let mac, mac.deletedAt == nil, !mac.isArchived {
            if item.baseSnapshotDigest != base.contentDigest || item.change.version(in: base) != item.baseVersion {
                reasons.append(.unverifiedBase)
            }
            if mac.hasEarlierRevision(than: base) { reasons.append(.olderEntityVersion) }
            if let version = item.change.version(in: mac) {
                switch item.change {
                case .newDiaryNote:
                    if mac.recentNotes.contains(where: { $0.id == item.entityID }) { reasons.append(.noteIDInUse) }
                    if base.contentDigest != mac.contentDigest { reasons.append(.patientChanged) }
                case .updateDiaryNote(let id, _):
                    if base.recentNotes.first(where: { $0.id == id }) != mac.recentNotes.first(where: { $0.id == id }) {
                        reasons.append(.concurrentDiaryNote)
                    }
                case .updatePatientContacts(let fields):
                    if version != item.baseVersion || fields.keys.contains(where: { $0.value(in: base) != $0.value(in: mac) }) {
                        reasons.append(.concurrentContacts)
                    }
                case .updateTherapyNote(let id, _):
                    if base.activeTherapies.first(where: { $0.id == id }) != mac.activeTherapies.first(where: { $0.id == id }) {
                        reasons.append(.concurrentTherapy)
                    }
                case .updateCheckupStatus(let id, _):
                    if base.checkups.first(where: { $0.id == id }) != mac.checkups.first(where: { $0.id == id }) {
                        reasons.append(.concurrentCheckup)
                    }
                }
            } else { reasons.append(.entityUnavailable) }
            if item.entityType != .patient && (base.allergies != mac.allergies || base.diagnoses != mac.diagnoses ||
                base.activeTherapies.sorted(by: { $0.id < $1.id }) != mac.activeTherapies.sorted(by: { $0.id < $1.id })) {
                reasons.append(.clinicalContextChanged)
            }
        } else if base == nil { reasons.append(.unverifiedBase) }
        if reasons.isEmpty, item.state == .needsResolution { reasons.append(.reviewRequested) }
        return reasons.isEmpty ? nil : MobileReconciliationDiscrepancy(candidate: candidate, reasons: reasons)
    }

    public static func confirmSend(_ candidate: MobileReconciliationCandidate, snapshot: MobileOfflineSnapshot,
                                   outbox: [MobileOfflineOutboxItem]) throws -> MobileReconciliationMutationPlan {
        guard discrepancy(for: candidate) == nil else { throw MobileOfflineError.unavailableAction }
        return try plan(.applyIPhoneChange, candidate: candidate, snapshot: snapshot, outbox: outbox)
    }

    public static func applyResolution(_ action: MobileReconciliationResolutionOption.Action,
                                       to discrepancy: MobileReconciliationDiscrepancy, snapshot: MobileOfflineSnapshot,
                                       outbox: [MobileOfflineOutboxItem]) throws -> MobileReconciliationMutationPlan {
        guard self.discrepancy(for: discrepancy.candidate) == discrepancy,
              discrepancy.options.contains(where: { $0.action == action }) else { throw MobileOfflineError.unavailableAction }
        return try plan(action, candidate: discrepancy.candidate, snapshot: snapshot, outbox: outbox)
    }

    private static func plan(_ action: MobileReconciliationResolutionOption.Action, candidate: MobileReconciliationCandidate,
                             snapshot: MobileOfflineSnapshot, outbox: [MobileOfflineOutboxItem]) throws -> MobileReconciliationMutationPlan {
        var vault = try MobileOfflineVaultState(snapshot: snapshot, outbox: outbox)
        var item = candidate.item
        guard item.state.isOpen, item.context == snapshot.context, vault.outbox.first(where: { $0.id == item.id }) == item,
              snapshot.patients[item.patientID] == candidate.base else { throw MobileOfflineError.staleReview }
        var write: MobileOfflineMacWrite?
        switch action {
        case .reviewPatientOnMacFirst:
            if item.submission == nil { item.state = .needsResolution }
        case .keepMacVersion, .discardIPhoneDraft:
            guard item.submission == nil else { throw MobileOfflineError.awaitingReceipt }
            item.state = .discarded
        case .applyIPhoneChange, .keepBothAsSeparateDiaryNote:
            guard item.submission == nil, let mac = candidate.mac, mac.id == item.patientID, !mac.isArchived, mac.deletedAt == nil else {
                throw MobileOfflineError.unavailableAction
            }
            let change: MobileOfflineChange
            if action == .keepBothAsSeparateDiaryNote {
                guard let text = item.change.diaryText else { throw MobileOfflineError.unavailableAction }
                change = .newDiaryNote(text: text)
            } else { change = item.change }
            guard item.attempt < Int.max, let version = change.version(in: mac) else { throw MobileOfflineError.unavailableAction }
            item.attempt += 1
            write = MobileOfflineMacWrite(idempotencyKey: item.id, attempt: item.attempt, context: item.context, patientID: item.patientID, change: change,
                                          expectedVersion: version, expectedPatientVersion: mac.version, reviewedPatientDigest: mac.contentDigest)
            item.submission = write
            item.state = .pending
        }
        try vault.replace(item)
        if action == .keepMacVersion, !vault.outbox.contains(where: { $0.patientID == item.patientID && $0.state.isOpen }) {
            vault.snapshot.refreshPatient(item.patientID, from: candidate.mac)
        }
        return MobileReconciliationMutationPlan(vault: vault, sendToMac: write)
    }

    public enum MacOutcome: Sendable { case committed, versionConflict }

    public static func recording(_ outcome: MacOutcome, for write: MobileOfflineMacWrite,
                                 in vault: MobileOfflineVaultState) throws -> MobileOfflineVaultState {
        guard vault.isValid, vault.snapshot.context == write.context,
              var item = vault.outbox.first(where: { $0.id == write.idempotencyKey }), item.submission == write else {
            throw MobileOfflineError.staleReview
        }
        if item.state == .applied && outcome == .committed { return vault }
        guard item.state == .pending else { throw MobileOfflineError.staleReview }
        switch outcome {
        case .committed: item.state = .applied
        case .versionConflict:
            item.submission = nil
            item.state = .needsResolution
        }
        var next = vault
        try next.replace(item)
        return next
    }
}
