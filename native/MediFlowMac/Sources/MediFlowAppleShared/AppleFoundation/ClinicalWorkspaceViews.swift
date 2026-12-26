import CryptoKit
import Combine
import SwiftUI
import MediFlowCore

struct ClinicalWorkspaceConnection {
    struct AccountIdentity: Hashable {
        let clientId: String
        let clientToken: String
        let sessionCookie: String
        let serverURL: String?
        let tlsPin: String?
        let sessionGeneration: UInt
    }

    struct Identity: Hashable {
        let clientId: String
        let clientToken: String
        let sessionCookie: String
        let ambulatoryId: String?
        let serverURL: String?
        let tlsPin: String?
        let sessionGeneration: UInt
    }

    let dataSource: any HomeBasePatientsDataSource
    let credentials: HomeBasePairedCredentials
    let sessionCookie: String
    let ambulatoryId: String?
    let masterKey: SymmetricKey?
    var serverURL: String? = nil
    var tlsPin: String? = nil
    var sessionGeneration: UInt = 0
    var revokeAfterReadFailure: @MainActor (Identity, Error) -> Bool = { _, _ in false }

    @MainActor func handleReadFailure(_ error: Error) -> Bool {
        guard !Task.isCancelled else { return false }
        return revokeAfterReadFailure(identity, error)
    }

    var accountIdentity: AccountIdentity {
        AccountIdentity(clientId: credentials.clientId, clientToken: credentials.clientToken,
            sessionCookie: sessionCookie, serverURL: serverURL, tlsPin: tlsPin, sessionGeneration: sessionGeneration)
    }

    var identity: Identity {
        Identity(
            clientId: credentials.clientId,
            clientToken: credentials.clientToken,
            sessionCookie: sessionCookie,
            ambulatoryId: ambulatoryId,
            serverURL: serverURL, tlsPin: tlsPin, sessionGeneration: sessionGeneration
        )
    }

    // the read snapshot omits masterKey. Decryption obtains the key
    // from the current connection only after the pending read is validated.
    var readRequest: ClinicalWorkspaceReadRequest {
        ClinicalWorkspaceReadRequest(dataSource: dataSource, credentials: credentials,
            sessionCookie: sessionCookie, ambulatoryId: ambulatoryId, identity: identity)
    }
}

struct ClinicalWorkspaceReadRequest {
    let dataSource: any HomeBasePatientsDataSource
    let credentials: HomeBasePairedCredentials
    let sessionCookie: String
    let ambulatoryId: String?
    let identity: ClinicalWorkspaceConnection.Identity

    @MainActor func current(using provider: () -> ClinicalWorkspaceConnection?) -> ClinicalWorkspaceConnection? {
        guard !Task.isCancelled, let connection = provider(), connection.identity == identity else { return nil }
        return connection
    }
}

enum ClinicalWorkspaceLoadState: Equatable {
    case idle
    case loading
    case loaded
    case unavailable(String)
    case failed(String)
}

/// What a list section should say, given the load state and whether the read
/// came back with anything.
///
/// This exists because the three cross-patient views each wrote the decision
/// inline as an `if` chain ending in `rows.isEmpty`, and that chain let `.idle`
/// and `.unavailable` fall through to the empty-result sentence. The Agenda
/// therefore stated "Nessuna visita pianificata." at moments when it had not
/// read the archive at all — in demo mode, where the capability gate is forced
/// open while the connection is nil, that was simply what the screen said. A
/// false statement about a clinical archive is not a presentation defect.
///
/// Written inline it was also untestable: a suite of 32 UI tests passed with
/// that sentence on screen. As a value, the mapping can be asserted directly,
/// including the case that matters — an unread archive must never be described
/// as an empty one.
enum ClinicalWorkspaceSectionContent: Equatable {
    case progress
    case message(String)
    case rows

    init(state: ClinicalWorkspaceLoadState, isEmpty: Bool, idleMessage: String, emptyMessage: String) {
        switch state {
        case .loading:
            self = .progress
        case .failed(let message), .unavailable(let message):
            self = .message(message)
        case .idle:
            self = .message(idleMessage)
        case .loaded:
            self = isEmpty ? .message(emptyMessage) : .rows
        }
    }
}

/// The host's capability keys, as names rather than loose strings.
///
/// The gate travels on `String`, so a typo is not a compile error and lands as
/// a permanently closed surface with a message about reading patients — the
/// fallback arm of `unavailableMessage`. Naming the keys does not fix that on
/// its own, but it removes the typo from every call site that uses these.
///
/// Mirrors `NetworkCapabilityKey` in lib/api/v1/types.ts. That contract declares
/// 29 keys; these are the ones the Apple client gates on.
/// The proactive gate, as a value.
///
/// A value rather than a method on the workspace model, because that model
/// reads the shared paired store in its initialiser — and therefore the
/// Keychain — so a test that builds one to ask a question about permissions
/// sits on an authorization panel instead of answering in a millisecond. The
/// rule being encoded is small and deserves to be testable on its own.
struct ClinicalCapabilityGate: Equatable {
    /// `nil` means the host has not answered yet, which is not the same as
    /// answering "none".
    private(set) var availableKeys: Set<String>?

    init(availableKeys: Set<String>? = nil) {
        self.availableKeys = availableKeys
    }

    /// Denies only what the host has actually reported as absent.
    ///
    /// Deliberately more permissive than the store's `hasCapability`, and the
    /// difference is the point. That predicate answers "is this known to be
    /// available", which is right for a section deciding whether to draw
    /// itself: while the check is in flight the section says so and nothing is
    /// lost. An action button is not the same. Answering "no" before the answer
    /// is known would disable the app for the duration of the capability fetch,
    /// and permanently if that fetch failed, turning a network hiccup into a
    /// read-only archive.
    func permits(_ key: String) -> Bool {
        guard let availableKeys else { return true }
        return availableKeys.contains(key)
    }
}

enum NetworkCapabilityKey {
    static let readonlyPatients = "network.replica.readonly-patients"
    static let readonlyAgenda = "network.replica.readonly-agenda"
    static let readonlyClinicalDiaryGlobal = "network.replica.readonly-clinical-diary-global"
    static let readonlyDocuments = "network.replica.readonly-documents"
    static let writeDocuments = "network.replica.write-documents"
    static let writePatientProfile = "network.replica.write-patient-profile"
    static let writePatientLifecycle = "network.replica.write-patient-lifecycle"
    static let writeClinicalDiary = "network.replica.write-clinical-diary"
    static let fseValidate = "network.fse.validate"
    static let ambulatoriesWrite = "network.ambulatories.write"
    static let computeVisitDraft = "network.compute.visit-draft"
}

@MainActor
final class ClinicalWorkspaceCapabilitiesStore: ObservableObject {
    @Published private(set) var state: ClinicalWorkspaceLoadState = .idle
    @Published private(set) var territorialPacks: TerritorialPackCapability?
    private var availableKeys = Set<String>()
    private var loadedConnectionIdentity: ClinicalWorkspaceConnection.Identity?
    private var requestGeneration: UInt64 = 0

    func loadIfNeeded(using connection: ClinicalWorkspaceConnection?) async {
        #if DEBUG
        // Offline demo: there is no host to interrogate, so every capability the
        // UI gates on is reported available. Without this the demo dataset loads
        // but Agenda, Diario, Analytics and Scale all render "collega
        // l'home-base" and cannot be worked on at all.
        if AppleFoundationDemoMode.isActive {
            availableKeys = Set(Self.demoCapabilityKeys)
            loadedConnectionIdentity = connection?.identity
            state = .loaded
            return
        }
        #endif
        guard let connection else {
            requestGeneration &+= 1
            territorialPacks = nil
            availableKeys.removeAll()
            loadedConnectionIdentity = nil
            state = .unavailable("Collega il computer.")
            return
        }
        let connectionIdentity = connection.identity
        guard loadedConnectionIdentity != connectionIdentity || state != .loaded else { return }
        requestGeneration &+= 1
        let generation = requestGeneration
        availableKeys.removeAll()
        loadedConnectionIdentity = nil
        territorialPacks = nil
        state = .loading
        do {
            let response = try await connection.dataSource.fetchNetworkCapabilities(
                credentials: connection.credentials,
                sessionCookie: connection.sessionCookie,
                ambulatoryId: connection.ambulatoryId
            )
            guard requestGeneration == generation else { return }
            availableKeys = Set(response.capabilities.compactMap { capability in
                capability.status == "available" ? capability.key : nil
            })
            territorialPacks = response.territorialPacks
            loadedConnectionIdentity = connectionIdentity
            state = .loaded
        } catch {
            guard requestGeneration == generation else { return }
            if connection.handleReadFailure(error) { return }
            if Task.isCancelled {
                state = .idle
                return
            }
            state = .failed("Impossibile verificare che cosa offre il computer: \(error.localizedDescription)")
        }
    }

    #if DEBUG
    /// Every key the clinical surfaces gate on. Kept beside the gate itself so a
    /// new gated capability that is not listed here shows up as a dead surface in
    /// the demo, rather than silently.
    static let demoCapabilityKeys = [
        NetworkCapabilityKey.ambulatoriesWrite,
        NetworkCapabilityKey.computeVisitDraft,
        NetworkCapabilityKey.readonlyAgenda,
        NetworkCapabilityKey.readonlyClinicalDiaryGlobal,
        NetworkCapabilityKey.readonlyDocuments,
        NetworkCapabilityKey.readonlyPatients,
        NetworkCapabilityKey.writeDocuments,
        // Added with the action gate in the workspace model. Without these the
        // demo would offer a patient list it cannot edit: creating, archiving,
        // deleting, writing a diary entry and exporting FHIR all became gated,
        // and a gated key missing from this list is a dead surface.
        NetworkCapabilityKey.writePatientProfile,
        NetworkCapabilityKey.writePatientLifecycle,
        NetworkCapabilityKey.writeClinicalDiary,
        NetworkCapabilityKey.fseValidate
    ]
    #endif

    func hasCapability(_ key: String) -> Bool {
        availableKeys.contains(key)
    }

    /// The answer, or `nil` while there is not one yet.
    ///
    /// `hasCapability` collapses "absent" and "not asked yet" into `false`,
    /// which is right for a section that draws a "verifying" placeholder and
    /// wrong for an action button. Callers that disable controls need the two
    /// apart, so they get the set only once it means something.
    var settledCapabilityKeys: Set<String>? {
        guard case .loaded = state else { return nil }
        return availableKeys
    }

    func unavailableMessage(for key: String) -> String? {
        guard state == .loaded, !availableKeys.contains(key) else { return nil }
        switch key {
        case "network.replica.readonly-agenda":
            return "Il computer non offre ancora l'agenda. Aggiorna MediFlow sul computer."
        case "network.replica.readonly-clinical-diary-global":
            return "Il computer non offre ancora il diario di tutti i pazienti. Aggiorna MediFlow sul computer."
        case "network.ambulatories.write":
            return "Il computer non offre la gestione ambulatori. Aggiorna MediFlow sul computer, poi ripeti l’abbinamento."
        case "network.replica.readonly-documents":
            return "Il computer non offre ancora l'archivio documenti. Aggiorna MediFlow sul computer, poi ripeti l’abbinamento."
        case "network.replica.write-documents":
            return "Il computer non offre il caricamento documenti. Aggiorna MediFlow sul computer, poi ripeti l’abbinamento."
        case "network.compute.visit-draft":
            return "Il computer non offre ancora la bozza visita. Aggiorna MediFlow sul computer, poi ripeti l’abbinamento."
        default:
            return "Il computer non offre ancora questa sezione. Aggiorna MediFlow sul computer."
        }
    }
}

struct AgendaWorkspaceRow: Identifiable, Equatable {
    let checkup: AgendaCheckup
    let patientName: String
    let presentation: AgendaPillPresentation
    var title = ""
    var id: String { checkup.id }
}

@MainActor
final class AgendaWorkspaceModel: ObservableObject {
    @Published private(set) var state: ClinicalWorkspaceLoadState = .idle
    @Published private(set) var rows: [AgendaWorkspaceRow] = []
    @Published private(set) var todayCount = 0
    @Published private(set) var plannedCount = 0
    @Published private(set) var activePatientCount = 0

    private var requestGeneration: UInt = 0
    private var invalidationSubscription: AnyCancellable?
    private let connectionProvider: () -> ClinicalWorkspaceConnection?
    private let now: () -> Date
    private let includesOverdue: Bool
    private static let pageSize = 500

    func sectionContent(emptyMessage: String = "Nessuna visita pianificata.") -> ClinicalWorkspaceSectionContent {
        ClinicalWorkspaceSectionContent(state: state, isEmpty: rows.isEmpty, idleMessage: "Agenda non ancora letta.", emptyMessage: emptyMessage)
    }

    init(connectionProvider: @escaping () -> ClinicalWorkspaceConnection?, now: @escaping () -> Date = Date.init, includesOverdue: Bool = false,
         invalidations: AnyPublisher<Void, Never>? = nil) {
        self.connectionProvider = connectionProvider
        self.includesOverdue = includesOverdue
        self.now = now
        invalidationSubscription = invalidations?.sink { [weak self] in self?.invalidateReadContext() }
    }

    // called synchronously on lock/session/scope changes, even off-screen.
    private func invalidateReadContext() {
        requestGeneration &+= 1
        rows = []
        todayCount = 0
        plannedCount = 0
        activePatientCount = 0
        state = .idle
    }

    func load() async {
        invalidateReadContext()
        let generation = requestGeneration
        #if DEBUG
        if AppleFoundationDemoMode.isDemoDataset {
            let patients = AppleFoundationDemoMode.patients().filter { $0.isArchived != true }
            let offsets = includesOverdue ? [-210, -40, -12, -2, 0, 0, 1, 3, 7, 14] : [-2, 0, 1, 3, 7, 14]
            let titles = ["Creatinina e potassio", "Medicazione al tallone", "Controllo della pressione", "Elettrocardiogramma", "Peso ed edemi", "Prelievo a domicilio"]
            let checkups = zip(patients, offsets).enumerated().map { index, item in
                AgendaCheckup(id: "demo-agenda-\(index)", patientId: item.0.id,
                    date: now().addingTimeInterval(Double(item.1) * 86400), status: "pending")
            }
            rows = checkups.map { checkup in
                let patient = patients.first { $0.id == checkup.patientId }!
                let index = checkups.firstIndex(of: checkup) ?? 0
                return AgendaWorkspaceRow(checkup: checkup, patientName: includesOverdue ? patient.identityLine(at: now()) : "\(patient.lastName) \(patient.firstName)",
                    presentation: AgendaPresentation.classifyCheckupPill(date: checkup.date, status: checkup.status, now: now()),
                    title: titles[index % titles.count])
            }
            todayCount = AgendaPresentation.countTodayCheckups(checkups, now: now())
            plannedCount = AgendaPresentation.countPlannedCheckups(checkups, now: now())
            activePatientCount = patients.count
            state = .loaded
            return
        }
        #endif
        guard let connection = connectionProvider()?.readRequest else {
            state = .unavailable("Collega il computer.")
            return
        }
        state = .loading
        do {
            let currentDate = now()
            let today = Calendar.current.startOfDay(for: currentDate)
            async let patientsRequest = connection.dataSource.fetchPatients(
                credentials: connection.credentials,
                sessionCookie: connection.sessionCookie,
                ambulatoryId: connection.ambulatoryId,
                includeDeleted: true
            )
            async let checkupsRequest = connection.dataSource.fetchScopedCheckups(
                dateFrom: today,
                dateTo: nil,
                status: [],
                limit: Self.pageSize,
                credentials: connection.credentials,
                sessionCookie: connection.sessionCookie,
                ambulatoryId: connection.ambulatoryId
            )
            let patients = try await patientsRequest
            let upcoming = try await checkupsRequest
            let checkups = includesOverdue ? try await overdue(before: today, connection) + upcoming : upcoming
            guard requestGeneration == generation,
                  connection.current(using: connectionProvider) != nil else { return }
            let names = Dictionary(patients.map { ($0.id, includesOverdue ? $0.identityLine(at: currentDate) : "\($0.firstName) \($0.lastName)") },
                                   uniquingKeysWith: { first, _ in first })
            let titles = Dictionary(checkups.map { ($0.id, $0.title) }, uniquingKeysWith: { first, _ in first })
            let agendaCheckups = checkups.map { AgendaCheckup(id: $0.id, patientId: $0.patientId, date: $0.date, status: $0.status) }
            rows = AgendaPresentation.agendaCandidates(from: agendaCheckups, now: currentDate, includingOverdue: includesOverdue,
                                                       limit: includesOverdue ? .max : 6).map { checkup in
                AgendaWorkspaceRow(
                    checkup: checkup,
                    patientName: names[checkup.patientId] ?? "Paziente non trovato",
                    presentation: AgendaPresentation.classifyCheckupPill(date: checkup.date, status: checkup.status, now: currentDate),
                    title: titles[checkup.id] ?? ""
                )
            }
            todayCount = AgendaPresentation.countTodayCheckups(agendaCheckups, now: currentDate)
            plannedCount = AgendaPresentation.countPlannedCheckups(agendaCheckups, now: currentDate)
            activePatientCount = patients.filter { $0.isArchived != true && $0.deletedAt == nil }.count
            state = .loaded
        } catch {
            guard requestGeneration == generation,
                  let current = connection.current(using: connectionProvider),
                  !current.handleReadFailure(error) else { return }
            state = .failed("Impossibile caricare l'agenda: \(error.localizedDescription)")
        }
    }

    private func overdue(before today: Date, _ connection: ClinicalWorkspaceReadRequest) async throws -> [HomeBaseCheckupSummary] {
        var found: [HomeBaseCheckupSummary] = []
        var seen: Set<String> = []
        var start: Date?
        while true {
            let page = try await connection.dataSource.fetchScopedCheckups(dateFrom: start, dateTo: today, status: ["pending"], limit: Self.pageSize,
                credentials: connection.credentials, sessionCookie: connection.sessionCookie, ambulatoryId: connection.ambulatoryId)
            let fresh = page.filter { seen.insert($0.id).inserted }
            found += fresh.filter { $0.date < today }
            guard page.count == Self.pageSize else { return found }
            guard !fresh.isEmpty else { throw HomeBaseClientError.contract }
            start = page.last?.date
        }
    }
}

struct GlobalDiaryWorkspaceRow: Identifiable, Equatable {
    let item: GlobalDiaryItem
    let date: Date
    let type: String
    let attachmentCount: Int?
    /// Which fields this session could not open.
    ///
    /// `GlobalDiaryItem` is built from the decrypted strings, and an unreadable
    /// field arrives there as `""` — at which point the presentation layer fills
    /// the blank with "Voce diario" and "Voce senza testo clinico.". Those are
    /// the words for an entry someone left empty, and they are read that way.
    /// Carrying the lock alongside the item lets the row say the true thing
    /// instead: the note exists on the host, this device cannot read it.
    let lockedFields: LockedClinicalFields
    var id: String { item.id }
}

@MainActor
final class GlobalDiaryWorkspaceModel: ObservableObject {
    @Published private(set) var state: ClinicalWorkspaceLoadState = .idle
    @Published private(set) var rows: [GlobalDiaryWorkspaceRow] = []
    @Published private(set) var activeCount = 0
    @Published private(set) var patientCount = 0

    private var requestGeneration: UInt = 0
    private var invalidationSubscription: AnyCancellable?
    private let connectionProvider: () -> ClinicalWorkspaceConnection?

    init(connectionProvider: @escaping () -> ClinicalWorkspaceConnection?, invalidations: AnyPublisher<Void, Never>? = nil) {
        self.connectionProvider = connectionProvider
        invalidationSubscription = invalidations?.sink { [weak self] in self?.invalidateReadContext() }
    }

    // called synchronously on lock/session/scope changes, even off-screen.
    private func invalidateReadContext() {
        requestGeneration &+= 1
        rows = []
        activeCount = 0
        patientCount = 0
        state = .idle
    }

    func load() async {
        invalidateReadContext()
        let generation = requestGeneration
        #if DEBUG
        if AppleFoundationDemoMode.isDemoDataset, let patient = AppleFoundationDemoMode.patients().first {
            let entries = PairedPatientsWorkspaceModel.uiTestSeededEntries(patientId: patient.id)
            rows = entries.map { entry in
                GlobalDiaryWorkspaceRow(
                    item: GlobalDiaryItem(id: entry.id, patientId: patient.id,
                        patientName: "\(patient.lastName) \(patient.firstName)", patientCode: patient.taxCode,
                        title: entry.title, preview: entry.content ?? "", deleted: false),
                    date: entry.date, type: entry.type, attachmentCount: 0, lockedFields: [])
            }
            activeCount = entries.count
            patientCount = 1
            state = .loaded
            return
        }
        #endif
        guard let connection = connectionProvider()?.readRequest else {
            state = .unavailable("Collega il computer.")
            return
        }
        state = .loading
        do {
            async let patientsRequest = connection.dataSource.fetchPatients(
                credentials: connection.credentials,
                sessionCookie: connection.sessionCookie,
                ambulatoryId: connection.ambulatoryId,
                includeDeleted: true
            )
            async let entriesRequest = connection.dataSource.fetchScopedEntries(
                type: nil,
                dateFrom: nil,
                dateTo: nil,
                limit: 50,
                credentials: connection.credentials,
                sessionCookie: connection.sessionCookie,
                ambulatoryId: connection.ambulatoryId
            )
            let patients = try await patientsRequest
            let encryptedEntries = try await entriesRequest
            guard requestGeneration == generation,
                  let current = connection.current(using: connectionProvider) else { return }
            let entries = encryptedEntries.map { ClinicalFieldCrypto.decryptEntry($0, masterKey: current.masterKey) }
            let presentation = GlobalDiaryPresentation.buildState(
                entries: entries.map {
                    GlobalDiaryEntry(id: $0.id, patientId: $0.patientId, title: $0.title, content: $0.content, deletedAt: $0.deletedAt)
                },
                patients: patients.map { GlobalDiaryPatient(id: $0.id, name: "\($0.firstName) \($0.lastName)", code: $0.taxCode) }
            )
            let entryByID = Dictionary(entries.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
            rows = presentation.entries.compactMap { item in
                guard let entry = entryByID[item.id] else { return nil }
                return GlobalDiaryWorkspaceRow(
                    item: item,
                    date: entry.date,
                    type: entry.type,
                    attachmentCount: Self.attachmentCount(entry.attachments),
                    lockedFields: entry.lockedFields
                )
            }
            activeCount = presentation.activeCount
            patientCount = presentation.patientCount
            state = .loaded
        } catch {
            guard requestGeneration == generation,
                  let current = connection.current(using: connectionProvider),
                  !current.handleReadFailure(error) else { return }
            state = .failed("Impossibile caricare il diario globale: \(error.localizedDescription)")
        }
    }

    private static func attachmentCount(_ attachments: String?) -> Int? {
        HomeBaseEntryAttachmentReferencesCodec.decodeResult(attachments).count
    }
}

@MainActor
final class PopulationAnalyticsWorkspaceModel: ObservableObject {
    @Published private(set) var state: ClinicalWorkspaceLoadState = .idle
    @Published private(set) var statistics: PopulationAnalyticsStats?
    @Published var minimumAge = 0 { didSet { normalizeRange() } }
    @Published var maximumAge = 120 { didSet { normalizeRange() } }

    private var requestGeneration: UInt = 0
    private var invalidationSubscription: AnyCancellable?
    private let connectionProvider: () -> ClinicalWorkspaceConnection?
    private let now: () -> Date

    init(connectionProvider: @escaping () -> ClinicalWorkspaceConnection?, now: @escaping () -> Date = Date.init, invalidations: AnyPublisher<Void, Never>? = nil) {
        self.connectionProvider = connectionProvider
        self.now = now
        invalidationSubscription = invalidations?.sink { [weak self] in self?.invalidateReadContext() }
    }

    // called synchronously on lock/session/scope changes, even off-screen.
    private func invalidateReadContext() {
        requestGeneration &+= 1
        statistics = nil
        state = .idle
    }

    func load() async {
        invalidateReadContext()
        let generation = requestGeneration
        #if DEBUG
        if AppleFoundationDemoMode.isDemoDataset {
            let patients = AppleFoundationDemoMode.patients().filter { $0.isArchived != true }.map {
                PopulationPatient(id: $0.id, birthDate: $0.birthDate, isAdi: $0.isAdi, diagnoses: DiagnosesCodec.decode($0.diagnoses))
            }
            statistics = PopulationAnalytics.statistics(for: patients, ageRange: (minimumAge, maximumAge), now: now())
            state = .loaded
            return
        }
        #endif
        guard let connection = connectionProvider()?.readRequest else {
            state = .unavailable("Collega il computer.")
            return
        }
        state = .loading
        do {
            let summaries = try await connection.dataSource.fetchPatients(
                credentials: connection.credentials,
                sessionCookie: connection.sessionCookie,
                ambulatoryId: connection.ambulatoryId,
                includeDiagnoses: true
            )
            guard requestGeneration == generation,
                  let current = connection.current(using: connectionProvider) else { return }
            let patients = summaries
                .filter { $0.isArchived != true && $0.deletedAt == nil }
                .map { summary in
                    let decrypted = PatientFieldCrypto.decryptSummary(summary, masterKey: current.masterKey)
                    return PopulationPatient(
                        id: decrypted.id,
                        birthDate: decrypted.birthDate,
                        isAdi: decrypted.isAdi,
                        diagnoses: DiagnosesCodec.decode(decrypted.diagnoses)
                    )
                }
            statistics = PopulationAnalytics.statistics(
                for: patients,
                ageRange: (minimumAge, maximumAge),
                now: now()
            )
            state = .loaded
        } catch {
            guard requestGeneration == generation,
                  let current = connection.current(using: connectionProvider),
                  !current.handleReadFailure(error) else { return }
            state = .failed("Impossibile caricare l'analisi: \(error.localizedDescription)")
        }
    }

    private func normalizeRange() {
        let normalized = PopulationAnalytics.normalizeAgeRange((minimumAge, maximumAge))
        if minimumAge != normalized.0 { minimumAge = normalized.0 }
        if maximumAge != normalized.1 { maximumAge = normalized.1 }
    }
}

@MainActor
final class ClinicalScalesCatalogModel: ObservableObject {
    @Published private(set) var state: ClinicalWorkspaceLoadState = .idle
    @Published private(set) var patients: [HomeBasePatientSummary] = []
    @Published private(set) var visiblePatients: [HomeBasePatientSummary] = []

    private var requestGeneration: UInt = 0
    private var invalidationSubscription: AnyCancellable?
    private let connectionProvider: () -> ClinicalWorkspaceConnection?
    private var searchTask: Task<Void, Never>?

    init(connectionProvider: @escaping () -> ClinicalWorkspaceConnection?, invalidations: AnyPublisher<Void, Never>? = nil) {
        self.connectionProvider = connectionProvider
        invalidationSubscription = invalidations?.sink { [weak self] in self?.invalidateReadContext() }
    }

    deinit { searchTask?.cancel() }

    // called synchronously on lock/session/scope changes, even off-screen.
    private func invalidateReadContext() {
        requestGeneration &+= 1
        searchTask?.cancel()
        patients = []
        visiblePatients = []
        state = .idle
    }

    func load() async {
        invalidateReadContext()
        let generation = requestGeneration
        guard let connection = connectionProvider()?.readRequest else {
            state = .unavailable("Collega il computer.")
            return
        }
        state = .loading
        do {
            let loadedPatients = try await connection.dataSource.fetchPatients(
                credentials: connection.credentials,
                sessionCookie: connection.sessionCookie,
                ambulatoryId: connection.ambulatoryId,
                includeDeleted: false
            ).filter { $0.isArchived != true && $0.deletedAt == nil }
            guard requestGeneration == generation,
                  connection.current(using: connectionProvider) != nil else { return }
            patients = loadedPatients
            visiblePatients = patients
            state = .loaded
        } catch {
            guard requestGeneration == generation,
                  let current = connection.current(using: connectionProvider),
                  !current.handleReadFailure(error) else { return }
            state = .failed("Impossibile caricare i pazienti: \(error.localizedDescription)")
        }
    }

    /// What the patient picker of a scale shows. Without this the sheet drew
    /// only the list, so a missing home-base or a failed read looked exactly
    /// like an archive with no patients.
    var pickerContent: ClinicalWorkspaceSectionContent {
        ClinicalWorkspaceSectionContent(
            state: state,
            isEmpty: visiblePatients.isEmpty,
            idleMessage: "Pazienti non ancora letti.",
            emptyMessage: "Nessun paziente."
        )
    }

    var canRetry: Bool {
        if case .failed = state { return true }
        return false
    }

    func search(_ query: String) {
        searchTask?.cancel()
        searchTask = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(300))
            guard !Task.isCancelled, let self else { return }
            let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            visiblePatients = trimmed.isEmpty ? patients : patients.filter {
                "\($0.firstName) \($0.lastName) \($0.taxCode)".lowercased().contains(trimmed)
            }
        }
    }

    var groups: [(area: String, scales: [ClinicalScaleDefinition])] {
        ClinicalScales.all.reduce(into: []) { result, scale in
            let area = PairedScalesSection.area(for: scale.id)
            if let index = result.firstIndex(where: { $0.area == area }) {
                result[index].scales.append(scale)
            } else {
                result.append((area, [scale]))
            }
        }
    }
}

extension ClinicalWorkspaceCapabilitiesStore {
    func gateMessage(for capability: String) -> String {
        if let message = unavailableMessage(for: capability) { return message }
        switch state {
        case .failed(let message), .unavailable(let message): return message
        case .loading: return "Verifica del computer in corso."
        case .idle: return "Collega il computer."
        case .loaded: return "Il computer non offre ancora questa sezione. Aggiorna MediFlow sul computer."
        }
    }
}

struct ClinicalCapabilityGateView: View {
    let store: ClinicalWorkspaceCapabilitiesStore
    let capability: String

    var body: some View {
        VStack(spacing: 12) {
            Image(systemName: "lock.slash")
                .lumeRole(.recordZone, mac: .title2)
                .foregroundStyle(.recordSecondary)
            Text(store.gateMessage(for: capability))
                .lumeRole(.recordText, mac: .body)
                .multilineTextAlignment(.center)
                .foregroundStyle(.recordSecondary)
        }
        .frame(maxWidth: 440, maxHeight: .infinity)
        .padding(24)
    }

}

struct AgendaWorkspaceView: View {
    @ObservedObject var capabilities: ClinicalWorkspaceCapabilitiesStore
    @ObservedObject var workspaceModel: PairedPatientsWorkspaceModel
    @StateObject private var model: AgendaWorkspaceModel

    init(capabilities: ClinicalWorkspaceCapabilitiesStore, workspaceModel: PairedPatientsWorkspaceModel) {
        self.capabilities = capabilities
        self.workspaceModel = workspaceModel
        _model = StateObject(wrappedValue: AgendaWorkspaceModel(connectionProvider: { workspaceModel.clinicalWorkspaceConnection }, invalidations: workspaceModel.clinicalWorkspaceInvalidations))
    }

    var body: some View {
        workspace
    }

    private var workspace: some View {
        Group {
            if isAvailable {
                content
            } else {
                ClinicalCapabilityGateView(store: capabilities, capability: "network.replica.readonly-agenda")
            }
        }
        .task(id: workspaceModel.clinicalWorkspaceConnection?.identity) {
            guard isAvailable else { return }
            await model.load()
        }
    }

    private var isAvailable: Bool { capabilities.hasCapability("network.replica.readonly-agenda") }

    private var canRefresh: Bool { isAvailable && model.state != .loading }

    private func refresh() {
        guard canRefresh else { return }
        Task { await model.load() }
    }

    private var content: some View {
        ClinicalRegisterList {
            switch model.sectionContent() {
            case .progress:
                ProgressView()
            case .message(let message):
                Text(message).lumeRole(.recordText, mac: .body).foregroundStyle(PlatformColors.secondaryInk)
                    .accessibilityIdentifier("clinical-workspace-agenda-message")
            case .rows:
                ForEach([AgendaPill.coral, .yellow, .blue, .green, .muted], id: \.rawValue) { group in
                    let rows = model.rows.filter { $0.presentation.pill == group }
                    if !rows.isEmpty {
                        Section {
                            ForEach(rows) { row in
                                HStack(alignment: .firstTextBaseline, spacing: 16) {
                                    Text(row.patientName).chartRowTitle()
                                        .fixedSize(horizontal: false, vertical: true)
                                    Spacer(minLength: 8)
                                    VStack(alignment: .trailing, spacing: 4) {
                                        Text(ClinicalDatePresentation.timestamp.string(from: row.checkup.date))
                                            .inkRegister().monospacedDigit()
                                        Text(row.presentation.label).chartMetadata()
                                            .foregroundStyle(pillColor(row.presentation.pill))
                                    }
                                }.padding(.vertical, 8)
                            }
                        } header: {
                            HStack {
                                Text(agendaGroupTitle(group))
                                Spacer()
                                Text("\(rows.count)").monospacedDigit()
                            }
                        }
                    }
                }
            }
            if model.state == .loaded {
                Text("Visite oggi: \(model.todayCount) · Pianificate: \(model.plannedCount) · Pazienti attivi: \(model.activePatientCount)")
                    .chartMetadata()
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        #if DEBUG
        .safeAreaInset(edge: .bottom) {
            if AppleFoundationDemoMode.isDemoDataset {
                Text("Dati sintetici di esempio · Nessuna lettura dal computer")
                    .chartMetadata().padding(12).frame(maxWidth: .infinity, alignment: .leading)
                    .background(PlatformColors.chartCardSurface)
            }
        }
        #endif
        .navigationTitle("Agenda")
        .toolbar {
            Button("Aggiorna", systemImage: "arrow.clockwise", action: refresh)
                .disabled(!canRefresh)
                .accessibilityIdentifier("clinical-workspace-agenda-refresh-button")
        }
    }

    private func agendaGroupTitle(_ pill: AgendaPill) -> String {
        switch pill {
        case .coral: "Scaduti"
        case .yellow: "Oggi"
        case .blue: "Prossimi"
        case .green: "Completati"
        case .muted: "Annullati"
        }
    }

    private func pillColor(_ pill: AgendaPill) -> Color {
        switch pill { case .coral: PlatformColors.signal(.critical); case .yellow: PlatformColors.signal(.attention); case .blue: PlatformColors.secondaryInk; case .green: PlatformColors.signal(.positive); case .muted: PlatformColors.secondaryInk }
    }
}

struct GlobalDiaryWorkspaceView: View {
    @ObservedObject var capabilities: ClinicalWorkspaceCapabilitiesStore
    @ObservedObject var workspaceModel: PairedPatientsWorkspaceModel
    @StateObject private var model: GlobalDiaryWorkspaceModel

    init(capabilities: ClinicalWorkspaceCapabilitiesStore, workspaceModel: PairedPatientsWorkspaceModel) {
        self.capabilities = capabilities
        self.workspaceModel = workspaceModel
        _model = StateObject(wrappedValue: GlobalDiaryWorkspaceModel(connectionProvider: { workspaceModel.clinicalWorkspaceConnection }, invalidations: workspaceModel.clinicalWorkspaceInvalidations))
    }

    var body: some View {
        workspace
    }

    private var workspace: some View {
        Group {
            if capabilities.hasCapability("network.replica.readonly-clinical-diary-global") { content }
            else { ClinicalCapabilityGateView(store: capabilities, capability: "network.replica.readonly-clinical-diary-global") }
        }
        .task(id: workspaceModel.clinicalWorkspaceConnection?.identity) {
            guard capabilities.hasCapability("network.replica.readonly-clinical-diary-global") else { return }
            await model.load()
        }
    }

    private var canRefresh: Bool {
        capabilities.hasCapability("network.replica.readonly-clinical-diary-global") && model.state != .loading
    }

    private func refresh() {
        guard canRefresh else { return }
        Task { await model.load() }
    }

    var sectionContent: ClinicalWorkspaceSectionContent {
        ClinicalWorkspaceSectionContent(
            state: model.state,
            isEmpty: model.rows.isEmpty,
            idleMessage: "Diario non ancora letto.",
            emptyMessage: "Nessuna voce di diario."
        )
    }

    private var content: some View {
        ClinicalRegisterList {
            // "0 voci attive, 0 pazienti" was printed whatever the state, so an
            // unread archive announced itself as an empty one.
            if model.state == .loaded {
                Section { Text("\(model.activeCount) voci attive, \(model.patientCount) pazienti").foregroundStyle(.recordSecondary) }
            }
            Section("Voci recenti") {
                switch sectionContent {
                case .progress:
                    ProgressView()
                case .message(let message):
                    Text(message).foregroundStyle(.recordSecondary)
                        .accessibilityIdentifier("clinical-workspace-diary-message")
                case .rows:
                    ForEach(model.rows) { row in
                        VStack(alignment: .leading, spacing: ClinicalChartMetrics.itemSpacing / 2) {
                            HStack {
                                // Same language the per-patient diary already
                                // uses, for the same reason: a sealed note and a
                                // note nobody wrote must not look alike.
                                if row.lockedFields.contains(.title) {
                                    Label("Titolo non leggibile", systemImage: "lock").chartRowTitle().foregroundStyle(.recordSecondary)
                                } else {
                                    Text(row.item.title).chartRowTitle()
                                }
                                Spacer()
                                if row.item.deleted { Text("Eliminata").chartMetadata().fontWeight(.semibold) }
                            }
                            Text("\(row.item.patientName) · \(row.item.patientCode)").chartMetadata()
                            Text("\(row.type) · \(ClinicalDatePresentation.timestamp.string(from: row.date))").chartMetadata()
                            if row.lockedFields.contains(.content) {
                                Text("Contenuto cifrato non leggibile con la chiave di questa sessione. La voce esiste sul computer.")
                                    .chartMetadata()
                                    .fixedSize(horizontal: false, vertical: true)
                                    .accessibilityIdentifier("global-diary-content-locked-\(row.id)")
                            } else {
                                Text(row.item.preview).chartProse()
                            }
                            if let count = row.attachmentCount {
                                if count > 0 { Label("\(count) allegati", systemImage: "paperclip").chartMetadata() }
                            } else {
                                Label("Riferimenti agli allegati presenti ma non leggibili su questo dispositivo.", systemImage: "lock.fill").chartMetadata()
                            }
                        }
                        .accessibilityIdentifier("clinical-workspace-diary-row-\(row.id)")
                        .padding(.vertical, ClinicalChartMetrics.itemSpacing / 2)
                    }
                }
            }
        }
        .navigationTitle("Diario")
        .toolbar {
            Button("Aggiorna", systemImage: "arrow.clockwise", action: refresh)
                .disabled(!canRefresh)
                .accessibilityIdentifier("clinical-workspace-diary-refresh-button")
        }
    }
}

struct PopulationAnalyticsWorkspaceView: View {
    @ObservedObject var capabilities: ClinicalWorkspaceCapabilitiesStore
    @ObservedObject var workspaceModel: PairedPatientsWorkspaceModel
    @StateObject private var model: PopulationAnalyticsWorkspaceModel

    init(capabilities: ClinicalWorkspaceCapabilitiesStore, workspaceModel: PairedPatientsWorkspaceModel) {
        self.capabilities = capabilities
        self.workspaceModel = workspaceModel
        _model = StateObject(wrappedValue: PopulationAnalyticsWorkspaceModel(connectionProvider: { workspaceModel.clinicalWorkspaceConnection }, invalidations: workspaceModel.clinicalWorkspaceInvalidations))
    }

    var body: some View {
        workspace
    }

    private var workspace: some View {
        Group {
            if capabilities.hasCapability("network.replica.readonly-patients") { content }
            else { ClinicalCapabilityGateView(store: capabilities, capability: "network.replica.readonly-patients") }
        }
        .task(id: workspaceModel.clinicalWorkspaceConnection?.identity) {
            guard capabilities.hasCapability("network.replica.readonly-patients") else { return }
            await model.load()
        }
    }

    private var canRefresh: Bool {
        capabilities.hasCapability("network.replica.readonly-patients") && model.state != .loading
    }

    private func refresh() {
        guard canRefresh else { return }
        Task { await model.load() }
    }

    private var content: some View {
        ClinicalRegisterList {
            Section("Fascia di età") {
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: 24) { ageControls }
                    VStack(alignment: .leading, spacing: 12) { ageControls }
                }.padding(.vertical, 8)
            }
            if model.state == .loaded, let statistics = model.statistics {
                // Two counts and two percentages, not four percentages.
                //
                // "Pazienti" was `percent(totalInRange, total: totalInRange)`,
                // which is 100 by construction — a tile that could only ever
                // read 100%. And "Senza nascita" is a share of the whole cohort,
                // because a patient with no birth date is excluded from the age
                // range entirely: its base is genuinely not the base of the two
                // beside it. Percentages side by side are read as comparable, so
                // the two that do not share a base are stated as counts, and the
                // base of the two that do is written under them.
                Section {
                    LazyVGrid(columns: [GridItem(.adaptive(minimum: 140), alignment: .leading)], alignment: .leading, spacing: 16) {
                        count("Pazienti in fascia", statistics.totalInRange)
                        metric("ADI", statistics.adiCount, statistics.totalInRange)
                        metric("Con diagnosi", statistics.withDiagnoses, statistics.totalInRange)
                        count("Senza data di nascita", statistics.withoutBirthDate)
                    }
                    .accessibilityIdentifier("clinical-workspace-analytics-summary")
                } footer: {
                    Text("Le percentuali sono sui \(statistics.totalInRange) pazienti in fascia. Chi non ha una data di nascita resta fuori dalla fascia e non entra in quel conteggio.")
                }
                Section("Distribuzione per età") { ForEach(PopulationAgeBucket.allCases, id: \.self) { bucket in distributionRow(bucket.rawValue, value: statistics.ageDistribution[bucket, default: 0], total: statistics.totalInRange) } }
                Section("Diagnosi più frequenti") {
                    if statistics.topDiagnoses.isEmpty { Text("Nessuna diagnosi disponibile.").foregroundStyle(.recordSecondary) }
                    ForEach(Array(statistics.topDiagnoses.enumerated()), id: \.element.key) { _, diagnosis in HStack { VStack(alignment: .leading) { Text(diagnosis.description).chartRowTitle(); ClinicalCodePill(diagnosis.code) }; Spacer(); Text("\(diagnosis.count)").lumeRole(.recordIsland, mac: .headline) } }
                }
            } else {
                // Previously only `.loading` and `.failed` were handled, so with
                // no connection the view rendered nothing at all: a screen with
                // the age steppers and nothing under them, saying neither what
                // the numbers are nor why they are missing.
                switch sectionContent {
                case .progress:
                    Section { ProgressView() }
                case .message(let message):
                    Section { Text(message).foregroundStyle(.recordSecondary) }
                case .rows:
                    EmptyView()
                }
            }
        }
        #if DEBUG
        .safeAreaInset(edge: .bottom) {
            if AppleFoundationDemoMode.isDemoDataset {
                Text("Dati sintetici di esempio · Nessuna lettura dal computer")
                    .chartMetadata().padding(12).frame(maxWidth: .infinity, alignment: .leading)
                    .background(PlatformColors.chartCardSurface)
            }
        }
        #endif
        .navigationTitle("Analisi")
        .toolbar {
            Button("Aggiorna", systemImage: "arrow.clockwise", action: refresh)
                .disabled(!canRefresh)
                .accessibilityIdentifier("clinical-workspace-analytics-refresh-button")
        }
    }

    var sectionContent: ClinicalWorkspaceSectionContent {
        ClinicalWorkspaceSectionContent(
            state: model.state,
            isEmpty: model.statistics == nil,
            idleMessage: "Statistiche non ancora calcolate.",
            emptyMessage: "Nessun paziente nell'intervallo di età scelto."
        )
    }

    @ViewBuilder
    private var ageControls: some View {
        Stepper("Da \(model.minimumAge) anni", value: $model.minimumAge, in: 0...120)
        Stepper("A \(model.maximumAge) anni", value: $model.maximumAge, in: 0...120)
        Button("Applica intervallo") { Task { await model.load() } }
    }

    private func metric(_ label: String, _ value: Int, _ total: Int) -> some View { tile(label, "\(PopulationAnalytics.percent(value, total: total))%") }

    /// A plain number, for the quantities whose base is not the base of the
    /// percentages next to them.
    private func count(_ label: String, _ value: Int) -> some View { tile(label, "\(value)") }

    private func tile(_ label: String, _ value: String) -> some View {
        VStack(alignment: .leading, spacing: ClinicalChartMetrics.itemSpacing / 2) {
            #if os(iOS)
            Text(value).lumeRole(.recordPerson)
            #else
            Text(value).font(.system(size: 28, weight: .semibold)).monospacedDigit()
            #endif
            Text(label).chartMetadata()
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
    private func distributionRow(_ label: String, value: Int, total: Int) -> some View { VStack(alignment: .leading, spacing: 4) { HStack { Text(label); Spacer(); Text("\(value)").foregroundStyle(.recordSecondary) }; ProgressView(value: Double(value), total: Double(max(total, 1))) } }
}

struct ClinicalScalesWorkspaceView: View {
    @ObservedObject var capabilities: ClinicalWorkspaceCapabilitiesStore
    @ObservedObject var workspaceModel: PairedPatientsWorkspaceModel
    @StateObject private var model: ClinicalScalesCatalogModel
    @State private var query = ""
    @State private var pendingScale: ClinicalScaleDefinition?
    @State private var selectedScale: ClinicalScaleDraft?
    @State private var showsPatientPicker = false
    @State private var pickedPatient: HomeBasePatientSummary?
    @State private var readContextID = UUID()

    init(capabilities: ClinicalWorkspaceCapabilitiesStore, workspaceModel: PairedPatientsWorkspaceModel) {
        self.capabilities = capabilities
        self.workspaceModel = workspaceModel
        _model = StateObject(wrappedValue: ClinicalScalesCatalogModel(connectionProvider: { workspaceModel.clinicalWorkspaceConnection }, invalidations: workspaceModel.clinicalWorkspaceInvalidations))
    }

    var body: some View {
        Group {
            if capabilities.hasCapability("network.replica.readonly-patients") { catalog }
            else { ClinicalCapabilityGateView(store: capabilities, capability: "network.replica.readonly-patients") }
        }
        .task(id: workspaceModel.clinicalWorkspaceConnection?.identity) {
            guard capabilities.hasCapability("network.replica.readonly-patients") else { return }
            await model.load()
        }
        .onReceive(workspaceModel.clinicalWorkspaceInvalidations) {
            readContextID = UUID()
            query = ""
            pendingScale = nil
            selectedScale = nil
            pickedPatient = nil
            showsPatientPicker = false
        }
        .sheet(isPresented: $showsPatientPicker, onDismiss: openPicked) { patientPicker }
        .sheet(item: $selectedScale) { draft in scaleForm(draft) }
    }

    private var catalog: some View {
        ClinicalRegisterList {
            ForEach(model.groups, id: \.area) { group in
                Section(group.area) {
                    ForEach(group.scales) { scale in
                        Button { pendingScale = scale; showsPatientPicker = true } label: {
                            HStack(alignment: .firstTextBaseline, spacing: 16) {
                                VStack(alignment: .leading, spacing: 4) {
                                    Text(scale.title).chartRowTitle().foregroundStyle(.primary)
                                    Text(scale.scaleDescription).chartMetadata()
                                        .fixedSize(horizontal: false, vertical: true)
                                }
                                Spacer(minLength: 8)
                                Text("\(scale.questions.count) domande").chartMetadata()
                                    .fixedSize(horizontal: true, vertical: false)
                            }.padding(.vertical, 10).contentShape(Rectangle())
                        }.buttonStyle(.plain)
                    }
                }
            }
        }
        .navigationTitle("Scale")
    }

    private var patientPicker: some View {
        NavigationStack {
            List {
                switch model.pickerContent {
                case .progress:
                    ProgressView()
                case .message(let message):
                    Text(message)
                        .lumeRole(.recordText, mac: .body)
                        .foregroundStyle(PlatformColors.secondaryInk)
                        .fixedSize(horizontal: false, vertical: true)
                        .accessibilityIdentifier("scale-patient-picker-message")
                    if model.canRetry {
                        Button("Riprova") { Task { await model.load() } }
                            .accessibilityIdentifier("scale-patient-picker-retry")
                    }
                case .rows:
                    ForEach(model.visiblePatients) { patient in
                        Button { pickedPatient = patient; showsPatientPicker = false } label: {
                            VStack(alignment: .leading) {
                                Text("\(patient.firstName) \(patient.lastName)")
                                Text(PairedPatientsWorkspaceSupport.labeledCompactTaxCode(patient.taxCode, type: patient.identifierType))
                                    .lumeRole(.recordMeta, mac: .caption)
                                    .codice()
                                    .foregroundStyle(.recordSecondary)
                            }
                        }
                    }
                }
            }
            .searchable(text: $query, prompt: "Cerca paziente")
            .onChange(of: query) { model.search($0) }
            .navigationTitle("Seleziona paziente")
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Annulla") { showsPatientPicker = false } } }
        }
    }

    private func scaleForm(_ draft: ClinicalScaleDraft) -> some View {
        ClinicalScaleFormView(draft: draft) { answers in
            await workspaceModel.submitScale(draft, answers: answers) ? nil : (workspaceModel.errorMessage ?? "Punteggio non registrato.")
        }
        .id(draft.id)
    }

    private func openPicked() {
        guard let patient = pickedPatient else { return }
        pickedPatient = nil
        guard workspaceModel.selectedPatient?.id != patient.id else { return presentScale() }
        workspaceModel.leaveChart(or: { pendingScale = nil }) { Task { await open(patient) } }
    }

    private func open(_ patient: HomeBasePatientSummary) async {
        let contextID = readContextID
        await workspaceModel.loadPatient(patient)
        guard contextID == readContextID, workspaceModel.clinicalWorkspaceConnection != nil,
              workspaceModel.selectedPatient?.id == patient.id else { return }
        presentScale()
    }

    private func presentScale() {
        selectedScale = pendingScale.flatMap { workspaceModel.makeScaleDraft($0) }
        pendingScale = nil
    }
}
