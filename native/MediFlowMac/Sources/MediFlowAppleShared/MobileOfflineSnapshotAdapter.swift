import CryptoKit
import Foundation
import MediFlowCore

typealias MobilePatientIndexEntry = MobileSnapshotPatientRevision

enum MobileOutboxCommitOutcome: Equatable {
    case applied(newVersion: Int)
    case versionConflict(liveRecord: MobilePatientSnapshotRecord?)
    case offline, unauthorized

    static func conflict(_ response: VersionConflictPayload, for write: MobileOfflineMacWrite) throws -> Self {
        guard response.code == "VERSION_CONFLICT",
              (response.recordId == write.patientID && response.expectedVersion == write.expectedPatientVersion)
                || (response.recordId == write.entityID && response.expectedVersion == write.expectedVersion) else {
            throw MobileOfflineSyncError.unconfirmedReceipt
        }
        return .versionConflict(liveRecord: nil)
    }

    func recording(for write: MobileOfflineMacWrite) throws -> MobileReconciliationEngine.MacOutcome {
        switch self {
        case .applied(let version):
            guard version > 0 else { throw MobileOfflineSyncError.unconfirmedReceipt }
            if case .newDiaryNote = write.change { return .committed }
            guard version > write.expectedVersion else { throw MobileOfflineSyncError.unconfirmedReceipt }
            return .committed
        case .versionConflict(let live):
            guard live == nil || live?.id == write.patientID else { throw MobileOfflineSyncError.unconfirmedReceipt }
            return .versionConflict
        case .offline: throw MobileOfflineSyncError.offline
        case .unauthorized: throw MobileOfflineSyncError.unauthorized
        }
    }
}

@MainActor
protocol MobileOfflineHomeBaseGateway {
    var context: MobileSnapshotContext { get }
    var supportsAtomicOutbox: Bool { get }
    func verifyAuthority() async throws
    func fetchPatientIndex() async throws -> [MobilePatientIndexEntry]
    func fetchClinicalRevision(patientID: String) async throws -> Data
    func fetchPatientSnapshotRecord(patientID: String) async throws -> MobilePatientSnapshotRecord
    func applyOutboxMutation(_ plan: MobileReconciliationMutationPlan) async throws -> MobileOutboxCommitOutcome
    func receipt(for write: MobileOfflineMacWrite) async throws -> MobileOutboxCommitOutcome?
}

struct MobileOfflineCommitReceipt {
    let command: MobileOfflineMacWrite
    enum Decision { case applied(newVersion: Int), versionConflict }
    let decision: Decision
}

@MainActor
protocol MobileOfflineAtomicWriting {
    func commit(_ write: MobileOfflineMacWrite, credentials: HomeBasePairedCredentials,
                sessionCookie: String) async throws -> MobileOfflineCommitReceipt
    func receipt(for write: MobileOfflineMacWrite, credentials: HomeBasePairedCredentials,
                 sessionCookie: String) async throws -> MobileOfflineCommitReceipt?
}

enum MobileOfflineSyncError: LocalizedError, Equatable {
    case disabled, locked, busy, offline, unauthorized, authorityChanged, staleSession
    case noSnapshot, expired, incompleteInventory, clock, unavailableWrite, unconfirmedReceipt
    case unreadableField(String), missingField(String), incompleteCollection(String)
    case pendingDrafts(Int)

    var errorDescription: String? {
        switch self {
        case .disabled: return "La copia locale è disattivata."
        case .locked: return "Sblocca il dispositivo per aprire la copia locale."
        case .busy: return "Attendi la fine dell’operazione in corso."
        case .offline: return "Il Mac non è raggiungibile."
        case .unauthorized: return "Accedi di nuovo al Mac per verificare l’abbinamento."
        case .authorityChanged: return "L’abbinamento o l’archivio è cambiato. La copia locale è stata revocata."
        case .staleSession: return "La sessione è cambiata. Riapri la copia con la sessione corrente."
        case .noSnapshot: return "Collegati al Mac per acquisire la prima copia."
        case .expired: return "La copia è scaduta. Aggiornala sul Mac prima di aggiungere una bozza."
        case .incompleteInventory: return "Il Mac non ha restituito tutte le revisioni necessarie. Ripeti il confronto."
        case .missingField(let name): return "Nel profilo ricevuto dal Mac manca il campo «\(name)». La copia conserva la verifica precedente."
        case .unreadableField(let name): return "Impossibile decifrare il campo «\(name)». Riapri l’archivio sul Mac."
        case .incompleteCollection(let name): return "Il Mac ha raggiunto il limite di lettura per \(name). La copia conserva la verifica precedente."
        case .clock: return "Verifica data e ora del dispositivo prima di aggiornare la copia."
        case .unavailableWrite: return "Questa versione del Mac non può confermare l’invio delle bozze offline. Le bozze restano sull’iPhone."
        case .unconfirmedReceipt: return "La ricevuta del Mac non corrisponde al comando inviato. La bozza resta in attesa di verifica."
        case .pendingDrafts(let count):
            return count == 1 ? "Una bozza attende l’invio. Conferma la cancellazione per disattivare la copia."
                : "\(count) bozze attendono l’invio. Conferma la cancellazione per disattivare la copia."
        }
    }

    static func network(_ error: Error) -> Self? {
        switch error {
        case let known as Self: return known
        case HomeBaseClientError.transport(.timeout), HomeBaseClientError.transport(.unreachable): return .offline
        case HomeBaseClientError.httpStatus(let status, _) where status == 401 || status == 403: return .unauthorized
        case HomeBaseClientError.archiveReplaced: return .authorityChanged
        case let url as URLError where [.notConnectedToInternet, .cannotConnectToHost, .networkConnectionLost,
                                         .cannotFindHost, .dnsLookupFailed, .timedOut].contains(url.code): return .offline
        default: return nil
        }
    }
}

@MainActor
struct LiveMobileOfflineHomeBaseGateway: MobileOfflineHomeBaseGateway {
    let context: MobileSnapshotContext
    private let client: HomeBasePatientsClient
    private let inventory: MobileOfflineSnapshotInventory
    private let writer: (any MobileOfflineAtomicWriting)?
    private let credentials: HomeBasePairedCredentials
    private let sessionCookie: String
    private let masterKey: SymmetricKey
    private let isCurrent: () -> Bool
    var supportsAtomicOutbox: Bool { writer != nil }

    init(context: MobileSnapshotContext, configuration: HomeBaseConnectionConfiguration, credentials: HomeBasePairedCredentials,
         sessionCookie: String, masterKey: SymmetricKey, isCurrent: @escaping () -> Bool,
         session: URLSession? = nil, writer: (any MobileOfflineAtomicWriting)? = nil) throws {
        guard context.isValid, try [configuration.serverURL(), configuration.apiBaseURL()].map(\.absoluteString).contains(context.serverURL),
              configuration.normalizedTLSPin == context.tlsPin, !sessionCookie.isEmpty, !credentials.clientToken.isEmpty,
              context.pairedClientID == credentials.clientId,
              context.pairedTokenDigest == Data(SHA256.hash(data: Data(credentials.clientToken.utf8))) else {
            throw MobileOfflineSyncError.staleSession
        }
        self.context = context
        self.credentials = credentials
        self.sessionCookie = sessionCookie
        self.masterKey = masterKey
        self.isCurrent = isCurrent
        self.writer = writer
        let connection: URLSession
        if let session { connection = session }
        else {
            let options = URLSessionConfiguration.ephemeral
            options.httpShouldSetCookies = false
            options.urlCache = nil
            options.requestCachePolicy = .reloadIgnoringLocalAndRemoteCacheData
            let tls = HomeBaseTLSSessionDelegate(expectedPin: context.tlsPin, rejectsRedirects: true)
            connection = URLSession(configuration: options, delegate: tls, delegateQueue: nil)
        }
        client = HomeBasePatientsClient(configuration: configuration, session: connection)
        inventory = MobileOfflineSnapshotInventory(patientsURL: try configuration.apiBaseURL().appendingPathComponent("network/patients"),
            session: connection, credentials: credentials, cookie: HomeBasePatientsClient.cookieHeader(sessionCookie: sessionCookie, ambulatoryId: context.ambulatoryID)) {
                try Task.checkCancellation()
                guard isCurrent() else { throw MobileOfflineSyncError.staleSession }
            }
    }

    private func checkSession() throws {
        try Task.checkCancellation()
        guard isCurrent() else { throw MobileOfflineSyncError.staleSession }
    }

    func verifyAuthority() async throws {
        try checkSession()
        let profile = try await client.fetchAccountProfile(credentials: credentials, sessionCookie: sessionCookie)
        try checkSession()
        let identity = try await client.fetchNetworkIdentity(credentials: credentials, sessionCookie: sessionCookie,
                                                            ambulatoryId: context.ambulatoryID)
        try checkSession()
        guard profile.userId == context.operatorID, profile.archiveGeneration == context.archiveGeneration,
              identity.operator.userId == context.operatorID, identity.scope.effectiveAmbulatoryId == context.ambulatoryID else {
            throw MobileOfflineSyncError.authorityChanged
        }
        let capabilities = try await client.fetchNetworkCapabilities(credentials: credentials, sessionCookie: sessionCookie,
                                                                     ambulatoryId: context.ambulatoryID)
        try checkSession()
        let available = Set(capabilities.capabilities.filter { $0.status == "available" }.map(\.key))
        let required = ["network.replica.readonly-patients", "network.replica.readonly-clinical-diary",
                        "network.replica.readonly-therapies", "network.replica.readonly-checkups"]
        guard required.allSatisfy(available.contains) else { throw MobileOfflineSyncError.authorityChanged }
    }

    func fetchPatientIndex() async throws -> [MobilePatientIndexEntry] {
        try await inventory.index()
    }

    private func date(_ value: Date?) throws -> Date {
        guard let value else { throw MobileOfflineSyncError.incompleteInventory }
        return value
    }

    func fetchClinicalRevision(patientID: String) async throws -> Data {
        try await inventory.clinicalDigest(patientID: patientID)
    }

    func fetchPatientSnapshotRecord(patientID: String) async throws -> MobilePatientSnapshotRecord {
        let patient = try await inventory.patient(patientID)
        if patient.ambulatoryId != context.ambulatoryID {
            let members = try await inventory.index()
            guard members.contains(where: { $0.id == patientID && $0.version == patient.version && $0.deletedAt == nil }) else {
                throw MobileOfflineSyncError.incompleteInventory
            }
        }
        var record = MobilePatientSnapshotRecord(id: patientID, version: patient.version, updatedAt: try date(patient.updatedAt),
                                                 firstName: patient.firstName, lastName: patient.lastName)
        record.isArchived = patient.isArchived == true
        record.deletedAt = patient.deletedAt
        record.phone = try field(patient.phone, "Telefono")
        record.address = try field(patient.address, "Indirizzo")
        record.caregiver = try field(patient.caregiver, "Persona di riferimento")
        record.allergies = try field(patient.allergies, "Allergie", structured: true)
        record.diagnoses = try field(patient.diagnoses, "Diagnosi", structured: true)
        let therapies: [HomeBaseTherapySummary] = try await inventory.rows(.therapies, patientID: patientID) { $0.status == PairedTherapyStatus.active.rawValue }
        record.activeTherapies = try therapies.map {
            .init(id: $0.id, version: $0.version, updatedAt: try date($0.updatedAt), drugName: try field($0.drugName, "Farmaco") ?? "",
                  dosage: try field($0.dosage, "Posologia") ?? "", note: try field($0.motivation, "Annotazione sulla terapia"))
        }
        let checkups: [HomeBaseCheckupSummary] = try await inventory.rows(.checkups, patientID: patientID) { $0.status == PairedCheckupStatus.pending.rawValue }
        record.checkups = try checkups.map {
            .init(id: $0.id, version: $0.version, updatedAt: try date($0.updatedAt),
                  title: try field($0.title, "Titolo del controllo") ?? "", date: $0.date, status: $0.status)
        }
        let notes: [HomeBaseEntrySummary] = try await inventory.rows(.entries, patientID: patientID) { _ in true }
        record.recentNotes = try notes.map {
            .init(id: $0.id, version: $0.version, updatedAt: try date($0.updatedAt), text: try field($0.content, "Testo della nota di diario") ?? "")
        }
        return record
    }

    private func field(_ value: String?, _ name: String, structured: Bool = false) throws -> String? {
        let result = structured ? PatientFieldCrypto.resolveStructuredField(value, masterKey: masterKey)
                                : PatientFieldCrypto.resolveStringField(value, masterKey: masterKey)
        switch result {
        case .absent: return nil
        case .plaintext(let text): return text
        case .locked: throw MobileOfflineSyncError.unreadableField(name)
        }
    }

    func applyOutboxMutation(_ plan: MobileReconciliationMutationPlan) async throws -> MobileOutboxCommitOutcome {
        guard let writer else { throw MobileOfflineSyncError.unavailableWrite }
        guard let command = plan.sendToMac, command.context == context, plan.vault.isValid,
              plan.vault.outbox.contains(where: { $0.submission == command && $0.state == .pending }) else { throw MobileOfflineError.staleReview }
        try checkSession()
        do {
            let receipt = try await writer.commit(command, credentials: credentials, sessionCookie: sessionCookie)
            try checkSession()
            return try checked(receipt, for: command)
        } catch HomeBaseClientError.versionConflict(let response) {
            return try .conflict(response, for: command)
        } catch {
            switch MobileOfflineSyncError.network(error) {
            case .offline: return .offline
            case .unauthorized: return .unauthorized
            default: throw error
            }
        }
    }

    func receipt(for write: MobileOfflineMacWrite) async throws -> MobileOutboxCommitOutcome? {
        try checkSession()
        guard write.context == context else { throw MobileOfflineError.staleReview }
        guard let writer, let receipt = try await writer.receipt(for: write, credentials: credentials, sessionCookie: sessionCookie) else {
            return nil
        }
        try checkSession()
        return try checked(receipt, for: write)
    }

    private func checked(_ receipt: MobileOfflineCommitReceipt, for write: MobileOfflineMacWrite) throws -> MobileOutboxCommitOutcome {
        guard receipt.command == write else { throw MobileOfflineSyncError.unconfirmedReceipt }
        let outcome: MobileOutboxCommitOutcome
        switch receipt.decision {
        case .applied(let version): outcome = .applied(newVersion: version)
        case .versionConflict: outcome = .versionConflict(liveRecord: nil)
        }
        _ = try outcome.recording(for: write)
        return outcome
    }
}
