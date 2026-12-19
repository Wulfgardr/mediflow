#if os(macOS)
// WUL-673. Consultation only; canonical paired WHO, no patient autoapply.
import SwiftUI

@MainActor
final class RepertoriStore: ObservableObject {
    enum Catalogue: String, CaseIterable, Identifiable {
        case drugs, exemptions, terminology
        var id: String { rawValue }
        var title: String {
            switch self {
            case .drugs: "Farmaci"
            case .exemptions: "Esenzioni"
            case .terminology: "ICD-11 WHO"
            }
        }
        var prompt: String {
            switch self {
            case .drugs: "Nome commerciale, principio attivo o AIC"
            case .exemptions: "Codice o descrizione dell’esenzione"
            case .terminology: "Termini ICD-11 in inglese — premi Cerca"
            }
        }
    }
    enum Operation { case search, checkCode, readiness }

    @Published var catalogue: Catalogue = .drugs { didSet { if catalogue != oldValue { invalidate() } } }
    @Published var query = "" { didSet { if query != oldValue { invalidate() } } }
    @Published var code = "" { didSet { if code != oldValue { invalidate() } } }
    @Published private(set) var drugs: [HomeBaseDrugSummary] = []
    @Published private(set) var exemptions: [HomeBaseExemptionSummary] = []
    @Published private(set) var whoSearch: HomeBaseWHOSearchResponse?
    @Published private(set) var whoCheck: HomeBaseWHOCodeCheckResponse?
    @Published private(set) var whoReadiness: HomeBaseWHOReadiness?
    @Published private(set) var isSearching = false
    @Published private(set) var failure: String?
    @Published private(set) var hasSearched = false
    @Published private(set) var wasCancelled = false

    private let connectionProvider: () -> ClinicalWorkspaceConnection?
    private var pending: Task<Void, Never>?
    private var fence = RepertoriRequestFence<ClinicalWorkspaceConnection.Identity>()
    private var lastOperation: Operation = .search
    // Read-only completion handle for owner/tests; it cannot start or retry work.
    var pendingCompletion: Task<Void, Never>? { pending }

    init(connectionProvider: @escaping () -> ClinicalWorkspaceConnection?) {
        self.connectionProvider = connectionProvider
    }

    private func clearResults() {
        drugs = []; exemptions = []
        whoSearch = nil; whoCheck = nil; whoReadiness = nil
        failure = nil; hasSearched = false
    }
    private func invalidate() {
        fence.invalidate(); pending?.cancel(); pending = nil
        isSearching = false; wasCancelled = false
        clearResults()
    }
    func connectionChanged() { invalidate() }
    func close() { invalidate() }
    func cancel() { invalidate(); wasCancelled = true }

    var canSearch: Bool {
        if catalogue == .terminology { return (try? HomeBaseWHODecoder.normalizedQuery(query)) != nil }
        return query.trimmingCharacters(in: .whitespacesAndNewlines).count >= 2
    }
    var canCheckCode: Bool {
        HomeBaseWHODecoder.isCheckCode(code.trimmingCharacters(in: .whitespacesAndNewlines))
    }

    // Drugs/exemptions retain their existing debounce; WHO requires explicit intent.
    func scheduleSearch() {
        guard catalogue != .terminology, canSearch else { return }
        start(.search, debounce: true)
    }
    func submitSearch() { guard canSearch else { return }; start(.search) }
    func submitCodeCheck() { guard catalogue == .terminology, canCheckCode else { return }; start(.checkCode) }
    func inspectService() { guard catalogue == .terminology else { return }; start(.readiness) }
    func retry() {
        switch lastOperation {
        case .search: submitSearch()
        case .checkCode: submitCodeCheck()
        case .readiness: inspectService()
        }
    }
    func check(_ entry: HomeBaseWHOEntry) {
        code = entry.code
        submitCodeCheck()
    }

    private func start(_ operation: Operation, debounce: Bool = false) {
        invalidate()
        lastOperation = operation
        guard let connection = connectionProvider() else {
            failure = "Collega il computer per consultare i repertori."
            return
        }
        // No master key is retained by an outstanding reference-data lookup.
        let request = connection.readRequest
        let selectedCatalogue = catalogue
        let term = query.trimmingCharacters(in: .whitespacesAndNewlines)
        let checkedCode = code.trimmingCharacters(in: .whitespacesAndNewlines)
        let ticket = fence.begin(identity: request.identity)
        isSearching = true
        pending = Task { [weak self] in
            if debounce {
                do { try await Task.sleep(nanoseconds: 300_000_000) } catch { return }
            }
            guard let self, self.current(ticket, request: request) else { return }
            defer {
                // An obsolete task must not clear another task's spinner or state.
                if self.current(ticket, request: request) {
                    self.isSearching = false; self.hasSearched = true; self.pending = nil
                }
            }
            do {
                switch selectedCatalogue {
                case .drugs:
                    let rows = try await request.dataSource.searchDrugs(query: term,
                        limit: HomeBaseCatalogSearchLimit.defaultMaximum, credentials: request.credentials,
                        sessionCookie: request.sessionCookie, ambulatoryId: request.ambulatoryId)
                    guard self.current(ticket, request: request) else { return }
                    self.drugs = rows
                case .exemptions:
                    let rows = try await request.dataSource.searchExemptions(query: term,
                        limit: HomeBaseCatalogSearchLimit.defaultMaximum, credentials: request.credentials,
                        sessionCookie: request.sessionCookie, ambulatoryId: request.ambulatoryId)
                    guard self.current(ticket, request: request) else { return }
                    self.exemptions = rows
                case .terminology:
                    switch operation {
                    case .search:
                        let result = try await request.dataSource.searchWHO(query: term, credentials: request.credentials,
                            sessionCookie: request.sessionCookie, ambulatoryId: request.ambulatoryId)
                        guard self.current(ticket, request: request) else { return }
                        self.whoSearch = result
                    case .checkCode:
                        let result = try await request.dataSource.checkWHOCode(code: checkedCode, credentials: request.credentials,
                            sessionCookie: request.sessionCookie, ambulatoryId: request.ambulatoryId)
                        guard self.current(ticket, request: request) else { return }
                        self.whoCheck = result
                    case .readiness:
                        let result = try await request.dataSource.readWHOReadiness(credentials: request.credentials,
                            sessionCookie: request.sessionCookie, ambulatoryId: request.ambulatoryId)
                        guard self.current(ticket, request: request) else { return }
                        self.whoReadiness = result
                    }
                }
            } catch {
                guard self.current(ticket, request: request) else { return }
                if error is CancellationError { self.wasCancelled = true }
                else { self.failure = error.localizedDescription }
            }
        }
    }
    private func current(_ ticket: RepertoriRequestFence<ClinicalWorkspaceConnection.Identity>.Ticket,
                         request: ClinicalWorkspaceReadRequest) -> Bool {
        !Task.isCancelled && fence.isCurrent(ticket, identity: connectionProvider()?.identity)
            && request.current(using: connectionProvider) != nil
    }
    var resultCount: Int {
        switch catalogue {
        case .drugs: drugs.count
        case .exemptions: exemptions.count
        case .terminology: whoSearch?.entries.count ?? (whoCheck?.status == .found ? 1 : 0)
        }
    }
}
#endif
