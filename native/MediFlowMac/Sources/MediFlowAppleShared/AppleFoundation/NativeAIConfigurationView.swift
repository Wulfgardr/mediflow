import SwiftUI
import MediFlowCore

@MainActor
final class NativeAIConfigurationModel: ObservableObject {
    @Published private(set) var snapshot: NativeAIFunctionPreferences?
    @Published private(set) var preview: NativeAIFunctionPreview?
    @Published private(set) var message = "Collega il computer e accedi con il PIN operatore."
    @Published private(set) var isWorking = false
    private var task: Task<Void, Never>?
    private var generation: UInt = 0
    private var snapshotIdentity: ClinicalWorkspaceConnection.Identity?
    private let connectionProvider: () -> ClinicalWorkspaceConnection?
    // Typed service seams permit synthetic tests without Web sessions or real data.
    struct Services {
        var read: (ClinicalWorkspaceConnection) async throws -> NativeAIFunctionPreferences
        var preview: (NativeAIFunctionCommand, ClinicalWorkspaceConnection) async throws -> NativeAIFunctionPreview
        var apply: (NativeAIFunctionCommand, ClinicalWorkspaceConnection) async throws -> NativeAIFunctionPreferences
        static let live = Services(read: { connection in
            try await client(connection).readNativeFunctionPreferences(credentials: connection.credentials, sessionCookie: connection.sessionCookie)
        }, preview: { command, connection in
            try await client(connection).previewNativeFunctionPreferences(command, credentials: connection.credentials, sessionCookie: connection.sessionCookie)
        }, apply: { command, connection in
            try await client(connection).applyNativeFunctionPreferences(command, credentials: connection.credentials, sessionCookie: connection.sessionCookie)
        })
        private static func client(_ connection: ClinicalWorkspaceConnection) throws -> HomeBasePatientsClient {
            guard let url = connection.serverURL, let pin = connection.tlsPin, !pin.isEmpty else { throw HomeBaseClientError.contract }
            return HomeBasePatientsClient(configuration: HomeBaseConnectionConfiguration(serverURLString: url, tlsPin: pin))
        }
    }
    private let services: Services
    init(connectionProvider: @escaping () -> ClinicalWorkspaceConnection?, services: Services = .live) {
        self.connectionProvider = connectionProvider; self.services = services
    }
    func invalidate() {
        generation &+= 1; task?.cancel(); task = nil
        snapshot = nil; preview = nil; snapshotIdentity = nil; isWorking = false
        message = "Rileggi la configurazione con una sessione autorizzata."
    }
    func load() {
        invalidate()
        run { connection in
            let value = try await self.services.read(connection)
            try value.validate()
            return (value, nil, "Configurazione letta dal computer.")
        }
    }
    func prepare(_ command: NativeAIFunctionCommand) {
        guard !command.affectsUnavailableFunction else { message = NativeOrdinaryFailureCode.treatmentReasoningUnavailableInRelease.safeReason; return }
        guard snapshotIdentity == connectionProvider()?.identity else { invalidate(); return }
        guard !isWorking, let snapshot, command.expectedRevision == snapshot.revision,
              command.expectedCatalogRevision == snapshot.catalogRevision else { return }
        preview = nil
        run { connection in
            let value = try await self.services.preview(command, connection)
            try value.validate(command: command)
            return (snapshot, value, "Anteprima: nessuna modifica salvata.")
        }
    }
    func cancelPreview() { preview = nil }
    func confirm() {
        guard snapshotIdentity == connectionProvider()?.identity else { invalidate(); return }
        guard !isWorking, let preview else { return }
        self.preview = nil
        run { connection in
            let applied = try await self.services.apply(preview.command, connection)
            try applied.validate()
            // Do not issue a follow-up read if this session was retired while applying.
            guard !Task.isCancelled, self.connectionProvider()?.identity == connection.identity else { throw CancellationError() }
            let observed = try await self.services.read(connection)
            try observed.validate()
            return (observed, nil, observed.revision == applied.revision && observed.catalogRevision == applied.catalogRevision
                ? "Preferenze salvate e rilette dal computer." : "La configurazione sul computer è cambiata dopo il salvataggio. Mostro la configurazione riletta.")
        }
    }
    private func run(_ operation: @escaping (ClinicalWorkspaceConnection) async throws -> (NativeAIFunctionPreferences, NativeAIFunctionPreview?, String)) {
        guard let connection = connectionProvider() else {
            snapshot = nil; preview = nil; message = "Collega il computer e accedi con il PIN operatore."; return
        }
        generation &+= 1; let expected = generation
        task?.cancel(); isWorking = true
        task = Task { [weak self] in
            guard let self else { return }
            do {
                let result = try await operation(connection)
                guard !Task.isCancelled, self.generation == expected, self.connectionProvider()?.identity == connection.identity else { return }
                self.snapshot = result.0; self.snapshotIdentity = connection.identity
                self.preview = result.1; self.message = result.2
            } catch {
                guard !Task.isCancelled, self.generation == expected, self.connectionProvider()?.identity == connection.identity else { return }
                self.snapshot = nil; self.preview = nil; self.snapshotIdentity = nil
                if let failure = error as? NativeOrdinaryServerFailure { self.message = failure.code.safeReason }
                else if case HomeBaseClientError.httpStatus(let status, _) = error {
                    switch status {
                    case 401: self.message = "Sessione o abbinamento non più validi. Accedi nuovamente."
                    case 403: self.message = "L’amministratore deve autorizzare questo operatore e questo Mac sul computer MediFlow."
                    case 409: self.message = "La configurazione è cambiata. Rileggi e prepara una nuova anteprima."
                    case 404: self.message = "Questo computer non espone ancora la configurazione IA nativa."
                    default: self.message = "Esito non verificato. Rileggi prima di riprovare; nessun invio automatico."
                    }
                } else { self.message = "Esito non verificato. Rileggi prima di riprovare; nessun invio automatico." }
            }
            self.isWorking = false; self.task = nil
        }
    }
}
