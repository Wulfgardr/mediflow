import SwiftUI
import MediFlowCore

@MainActor
final class SettingsAccessModel: ObservableObject {
    @Published private(set) var message: String?
    @Published private(set) var isWorking = false

    func isAvailable(using workspaceModel: PairedPatientsWorkspaceModel) -> Bool {
        guard let connection = workspaceModel.nativeOperatorConnection else { return false }
        return connection.masterKey != nil
    }

    func unavailableMessage(using workspaceModel: PairedPatientsWorkspaceModel) -> String {
        if workspaceModel.connectionState == .pairedOnline {
            return "Accedi con il PIN operatore per sbloccare la cifratura prima di modificare l'accesso."
        }
        return "Collega il computer e accedi con il PIN operatore per gestire l'accesso."
    }

    func changePin(
        currentPin: String,
        newPin: String,
        confirmation: String,
        using workspaceModel: PairedPatientsWorkspaceModel
    ) async {
        guard newPin == confirmation else {
            message = "La conferma del nuovo PIN non corrisponde."
            return
        }
        isWorking = true
        message = nil
        await workspaceModel.changePin(currentPin: currentPin, newPin: newPin)
        isWorking = false
        message = workspaceModel.errorMessage ?? workspaceModel.statusMessage
    }

    func lockSession(using workspaceModel: PairedPatientsWorkspaceModel) async {
        isWorking = true
        message = nil
        await workspaceModel.lockSessionNow()
        isWorking = false
        message = workspaceModel.statusMessage
    }
}

@MainActor
final class SettingsProfileModel: ObservableObject {
    @Published var displayName = ""
    @Published var ambulatoryName = ""
    @Published private(set) var message: String?
    @Published private(set) var isWorking = false
    @Published private(set) var currentProfile: HomeBaseAccountProfile?
    @Published private(set) var requiresRead = true

    private let connectionProvider: () -> ClinicalWorkspaceConnection?
    private let profileUpdated: (HomeBaseAccountProfile, ClinicalWorkspaceConnection.AccountIdentity) -> Void
    private let sessionExpired: () async -> Void
    private var loadedConnection: ClinicalWorkspaceConnection.AccountIdentity?
    private var loadedUserId: String?
    private var requestGeneration: UInt = 0
    private var attemptedInitialRead = false

    init(
        connectionProvider: @escaping () -> ClinicalWorkspaceConnection?,
        profileUpdated: @escaping (HomeBaseAccountProfile, ClinicalWorkspaceConnection.AccountIdentity) -> Void,
        sessionExpired: @escaping () async -> Void
    ) {
        self.connectionProvider = connectionProvider
        self.profileUpdated = profileUpdated
        self.sessionExpired = sessionExpired
    }

    private func synchronize(identity: PairedPatientsWorkspaceModel.OperatorIdentity?) {
        let connection = connectionProvider()
        let changedAccount = loadedUserId != identity?.userId
        let changedAuthority = connection.map { loadedConnection != $0.accountIdentity } ?? false
        if changedAccount || changedAuthority {
            requestGeneration &+= 1
            loadedConnection = connection?.accountIdentity
            loadedUserId = identity?.userId
            currentProfile = nil
            displayName = ""
            ambulatoryName = ""
            requiresRead = true
            isWorking = false
            message = nil
            attemptedInitialRead = false
        } else if connection == nil, isWorking {
            requestGeneration &+= 1
            isWorking = false
            requiresRead = true
            message = "Operazione non confermata. La bozza è conservata. Usa «Ricarica salvato» prima di salvare."
        }
    }

    func load(identity: PairedPatientsWorkspaceModel.OperatorIdentity?) async {
        synchronize(identity: identity)
        guard !attemptedInitialRead else { return }
        await read(identity: identity)
    }

    func read(identity: PairedPatientsWorkspaceModel.OperatorIdentity?) async {
        synchronize(identity: identity)
        let connection = connectionProvider()
        guard let connection, let identity, !isWorking else { return }
        attemptedInitialRead = true
        requestGeneration &+= 1
        let generation = requestGeneration
        let initial = currentProfile == nil
        isWorking = true
        requiresRead = true
        defer {
            if requestGeneration == generation, connectionProvider()?.accountIdentity == connection.accountIdentity { isWorking = false }
        }
        do {
            let profile = try await connection.dataSource.fetchAccountProfile(
                credentials: connection.credentials, sessionCookie: connection.sessionCookie)
            guard isCurrent(connection, generation) else { return }
            try validate(profile, userId: identity.userId)
            currentProfile = profile
            if initial {
                displayName = profile.displayName ?? ""
                ambulatoryName = profile.ambulatoryName ?? ""
            }
            requiresRead = false
            profileUpdated(profile, connection.accountIdentity)
            message = initial ? nil : "Profilo ricaricato. Confronta i valori salvati con la tua bozza prima di salvare."
        } catch {
            guard isCurrent(connection, generation) else { return }
            await present(error)
        }
    }

    func save(identity: PairedPatientsWorkspaceModel.OperatorIdentity?) async {
        guard !isWorking, !requiresRead, let expected = currentProfile,
              let identity, identity.userId == expected.userId,
              let connection = connectionProvider(), loadedConnection == connection.accountIdentity else { return }
        guard displayName.count <= 200, ambulatoryName.count <= 200 else {
            message = "Usa al massimo 200 caratteri per ciascun nome."
            return
        }
        requestGeneration &+= 1
        let generation = requestGeneration
        isWorking = true
        requiresRead = true
        message = nil
        defer {
            if requestGeneration == generation, connectionProvider()?.accountIdentity == connection.accountIdentity { isWorking = false }
        }
        do {
            let profile = try await connection.dataSource.updateProfile(
                expectedVersion: expected.profileVersion, displayName: displayName,
                ambulatoryName: ambulatoryName, archiveGeneration: expected.archiveGeneration,
                credentials: connection.credentials, sessionCookie: connection.sessionCookie)
            guard isCurrent(connection, generation) else { return }
            try validate(profile, userId: identity.userId)
            guard let changed = profile.changed else { throw HomeBaseClientError.contract }
            currentProfile = profile
            requiresRead = false
            displayName = profile.displayName ?? ""
            ambulatoryName = profile.ambulatoryName ?? ""
            profileUpdated(profile, connection.accountIdentity)
            message = changed ? "Profilo aggiornato." : "Il profilo è già aggiornato."
        } catch {
            guard isCurrent(connection, generation) else { return }
            requiresRead = true
            if case HomeBaseClientError.profileVersionConflict(let profile) = error {
                do {
                    try validate(profile, userId: identity.userId)
                    currentProfile = profile
                    message = "Il profilo è cambiato su un altro dispositivo. La tua bozza è conservata. Usa «Ricarica salvato» e confronta i valori prima di salvare."
                } catch { await present(error) }
            } else { await present(error) }
        }
    }

    private func isCurrent(_ connection: ClinicalWorkspaceConnection, _ generation: UInt) -> Bool {
        !Task.isCancelled && requestGeneration == generation && connectionProvider()?.accountIdentity == connection.accountIdentity
    }

    private func validate(_ profile: HomeBaseAccountProfile, userId: String) throws {
        guard profile.userId == userId, !profile.profileVersion.isEmpty, !profile.archiveGeneration.isEmpty else {
            throw HomeBaseClientError.contract
        }
        if let currentProfile, currentProfile.archiveGeneration != profile.archiveGeneration {
            throw HomeBaseClientError.archiveReplaced
        }
    }

    private func present(_ error: Error) async {
        if case HomeBaseClientError.httpStatus(401, _) = error {
            await sessionExpired()
            return
        }
        if case HomeBaseClientError.archiveReplaced = error {
            await sessionExpired()
            return
        }
        message = "Operazione non confermata. La bozza è conservata. Verifica l’accesso e usa «Ricarica salvato» prima di riprovare."
    }
}

@MainActor
final class SettingsAmbulatoriesModel: ObservableObject {
    @Published private(set) var state: ClinicalWorkspaceLoadState = .idle
    @Published private(set) var ambulatories: [NetworkAmbulatorySummary] = []
    @Published var newName = ""
    @Published var newType = "live"
    @Published var editingName = ""
    @Published private(set) var editingId: String?
    @Published private(set) var message: String?
    @Published private(set) var isWorking = false

    private let connectionProvider: () -> ClinicalWorkspaceConnection?
    private let sessionExpired: () async -> Void

    init(
        connectionProvider: @escaping () -> ClinicalWorkspaceConnection?,
        sessionExpired: @escaping () async -> Void
    ) {
        self.connectionProvider = connectionProvider
        self.sessionExpired = sessionExpired
    }

    func load() async {
        guard let connection = connectionProvider()?.readRequest else {
            state = .unavailable("Collega il computer e accedi con il PIN operatore per gestire gli ambulatori.")
            return
        }
        state = .loading
        do {
            let result = try await connection.dataSource.fetchNetworkAmbulatories(
                credentials: connection.credentials,
                sessionCookie: connection.sessionCookie,
                ambulatoryId: connection.ambulatoryId
            )
            guard connection.current(using: connectionProvider) != nil else { return }
            ambulatories = result
            state = .loaded
        } catch {
            guard connection.current(using: connectionProvider) != nil else { return }
            await presentLoad(error)
        }
    }

    func create() async {
        let name = newName.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty else {
            message = "Inserisci il nome del nuovo ambulatorio."
            return
        }
        await mutate {
            let connection = try self.connection()
            let response = try await connection.dataSource.createAmbulatory(
                payload: HomeBaseAmbulatoryCreatePayload(name: name, type: self.newType),
                credentials: connection.credentials,
                sessionCookie: connection.sessionCookie
            )
            guard response.success else { throw HomeBaseClientError.contract }
            self.newName = ""
            self.newType = "live"
            self.message = "Ambulatorio creato."
        }
    }

    func beginRenaming(_ ambulatory: NetworkAmbulatorySummary) {
        editingId = ambulatory.id
        editingName = ambulatory.name
        message = nil
    }

    func cancelRenaming() {
        editingId = nil
        editingName = ""
    }

    func rename(_ ambulatory: NetworkAmbulatorySummary) async {
        let name = editingName.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty else {
            message = "Inserisci il nuovo nome dell'ambulatorio."
            return
        }
        await mutate {
            let connection = try self.connection()
            let response = try await connection.dataSource.updateAmbulatory(
                id: ambulatory.id,
                payload: HomeBaseAmbulatoryUpdatePayload(expectedVersion: ambulatory.version, name: name),
                credentials: connection.credentials,
                sessionCookie: connection.sessionCookie
            )
            guard response.success else { throw HomeBaseClientError.contract }
            self.cancelRenaming()
            self.message = "Ambulatorio rinominato."
        }
    }

    func makeDefault(_ ambulatory: NetworkAmbulatorySummary) async {
        await mutate {
            let connection = try self.connection()
            let response = try await connection.dataSource.updateAmbulatory(
                id: ambulatory.id,
                payload: HomeBaseAmbulatoryUpdatePayload(expectedVersion: ambulatory.version, isDefault: true),
                credentials: connection.credentials,
                sessionCookie: connection.sessionCookie
            )
            guard response.success else { throw HomeBaseClientError.contract }
            self.message = "Ambulatorio predefinito aggiornato."
        }
    }

    private func connection() throws -> ClinicalWorkspaceConnection {
        guard let connection = connectionProvider() else {
            throw HomeBaseClientError.missingSessionCookie
        }
        return connection
    }

    private func mutate(_ operation: @escaping () async throws -> Void) async {
        isWorking = true
        message = nil
        do {
            try await operation()
            await load()
        } catch {
            if await refreshAfterConflict(error) {
                isWorking = false
                return
            }
            await presentMutation(error)
        }
        isWorking = false
    }

    private func refreshAfterConflict(_ error: Error) async -> Bool {
        let isConflict: Bool
        switch error {
        case HomeBaseClientError.versionConflict:
            isConflict = true
        case HomeBaseClientError.httpStatus(let status, _):
            isConflict = status == 409
        default:
            isConflict = false
        }
        guard isConflict else { return false }
        await load()
        message = "I dati sono cambiati sul computer. La lista è stata aggiornata."
        return true
    }

    private func presentLoad(_ error: Error) async {
        if await handleAuthentication(error) { return }
        state = .failed("Impossibile caricare gli ambulatori: \(error.localizedDescription)")
    }

    private func presentMutation(_ error: Error) async {
        if await handleAuthentication(error) { return }
        message = "Impossibile aggiornare gli ambulatori: \(error.localizedDescription)"
    }

    private func handleAuthentication(_ error: Error) async -> Bool {
        guard case HomeBaseClientError.httpStatus(let status, _) = error else { return false }
        switch status {
        case 401:
            await sessionExpired()
            state = .unavailable("La sessione è scaduta. Accedi di nuovo per gestire gli ambulatori.")
            return true
        case 403:
            message = "Non hai l'autorizzazione per gestire gli ambulatori."
            return true
        default:
            return false
        }
    }
}

@MainActor
final class SettingsAiFunctionsModel: ObservableObject {
    @Published private(set) var state: ClinicalWorkspaceLoadState = .idle
    @Published private(set) var runtime: HomeBaseNetworkAiRuntimeSummary?

    private let connectionProvider: () -> ClinicalWorkspaceConnection?

    init(connectionProvider: @escaping () -> ClinicalWorkspaceConnection?) {
        self.connectionProvider = connectionProvider
    }

    func load() async {
        guard let connection = connectionProvider()?.readRequest else {
            runtime = nil
            state = .unavailable("Collega il computer e accedi con il PIN operatore per consultare le funzioni IA.")
            return
        }

        state = .loading
        do {
            let result = try await connection.dataSource.fetchAiRuntimeStatus(
                credentials: connection.credentials,
                sessionCookie: connection.sessionCookie,
                ambulatoryId: connection.ambulatoryId
            )
            guard connection.current(using: connectionProvider) != nil else { return }
            runtime = result
            state = .loaded
        } catch {
            guard let current = connection.current(using: connectionProvider) else { return }
            runtime = nil
            if current.handleReadFailure(error) { return }
            state = .failed("Stato non disponibile.")
        }
    }
}

struct SettingsWorkspaceView: View {
    @ObservedObject var capabilities: ClinicalWorkspaceCapabilitiesStore
    @ObservedObject var workspaceModel: PairedPatientsWorkspaceModel
    @ObservedObject var appearance: AppleAppearanceStore
    @StateObject private var accessModel = SettingsAccessModel()
    @ObservedObject private var profileModel: SettingsProfileModel
    @StateObject private var ambulatoriesModel: SettingsAmbulatoriesModel
    @StateObject private var aiFunctionsModel: SettingsAiFunctionsModel
    @State private var currentPin = ""
    @State private var newPin = ""
    @State private var newPinConfirmation = ""
    @State private var showsConnectionSetup = false
    @State private var confirmsClearingPairing = false
    @State private var selectedArea: SettingsArea = .connection
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize


    init(
        capabilities: ClinicalWorkspaceCapabilitiesStore,
        workspaceModel: PairedPatientsWorkspaceModel,
        appearance: AppleAppearanceStore
    ) {
        self.capabilities = capabilities
        self.workspaceModel = workspaceModel
        self.appearance = appearance
        _profileModel = ObservedObject(wrappedValue: workspaceModel.settingsProfileModel)
        _ambulatoriesModel = StateObject(wrappedValue: SettingsAmbulatoriesModel(
            connectionProvider: { workspaceModel.clinicalWorkspaceConnection },
            sessionExpired: { await workspaceModel.lockSessionNow() }
        ))
        _aiFunctionsModel = StateObject(wrappedValue: SettingsAiFunctionsModel(
            connectionProvider: { workspaceModel.clinicalWorkspaceConnection }
        ))
    }

    var body: some View {
        Group {
            if usesSidebar {
                sidebarLayout
            } else {
                VStack(spacing: 0) {
                    #if os(iOS)
                    MobileSegmentedNavigation(
                        items: SettingsArea.allCases,
                        current: selectedArea,
                        title: \.title,
                        accessibilityLabelText: "Sezioni delle impostazioni",
                        accessibilityIdentifierText: "settings-area-navigation"
                    ) { area in
                        selectedArea = area
                    }
                    .padding(.vertical, 8)
                    #else
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 20) {
                            ForEach(SettingsArea.allCases) { area in
                                Button { selectedArea = area } label: {
                                    Text(area.title)
                                        .font(.body.weight(selectedArea == area ? .semibold : .regular))
                                        .foregroundStyle(selectedArea == area ? Color.primary : Color.secondary)
                                        .frame(minHeight: 44)
                                        .overlay(alignment: .bottom) {
                                            if selectedArea == area { Rectangle().fill(PlatformColors.freshInk).frame(height: 2) }
                                        }
                                }
                                .buttonStyle(.plain)
                                .accessibilityAddTraits(selectedArea == area ? .isSelected : [])
                            }
                        }.padding(.horizontal, 20)
                    }
                    .padding([.top, .trailing], 1)
                    .accessibilityIdentifier("settings-area-navigation")
                    Divider()
                    #endif
                    settingsDetail
                }
                .background(PlatformColors.groupedBackground)
            }
        }
        .navigationTitle("Impostazioni")
        .task(id: workspaceModel.nativeOperatorConnection?.accountIdentity) {
            await profileModel.load(identity: workspaceModel.operatorIdentity)
        }
        .task(id: workspaceModel.operatorIdentity?.userId) {
            await profileModel.load(identity: workspaceModel.operatorIdentity)
        }
        .task(id: selectedArea) {
            if selectedArea == .profile { await profileModel.load(identity: workspaceModel.operatorIdentity) }
        }
        .task(id: workspaceModel.connectionState) {
            guard capabilities.hasCapability("network.ambulatories.write") else { return }
            await ambulatoriesModel.load()
        }
        .task(id: workspaceModel.connectionState) {
            await aiFunctionsModel.load()
        }
        .sheet(isPresented: $showsConnectionSetup) {
            PairedHomeBaseCredentialsSheet(
                model: workspaceModel,
                confirmsClearingPairing: $confirmsClearingPairing
            )
        }
    }

    private var sidebarLayout: some View {
        HStack(spacing: 0) {
            areaSidebar.frame(width: 240)
            Divider()
            settingsDetail
        }
    }

    private var areaSidebar: some View {
        List {
            ForEach(SettingsArea.allCases) { area in
                Button { selectedArea = area } label: {
                    Label(area.title, systemImage: area.symbol)
                        .fontWeight(selectedArea == area ? .semibold : .regular)
                        .foregroundStyle(PlatformColors.ink)
                        .frame(maxWidth: .infinity, minHeight: LumeGeometry.rowHeight, alignment: .leading)
                        .padding(.horizontal, 12)
                        .background(selectedArea == area ? PlatformColors.selection : .clear)
                }
                .buttonStyle(.plain)
                .listRowInsets(EdgeInsets())
                .listRowBackground(Color.clear)
                .accessibilityAddTraits(selectedArea == area ? .isSelected : [])
            }
        }
        .scrollContentBackground(.hidden)
        .background(PlatformColors.groupedBackground)
        .listStyle(.sidebar)
        .accessibilityIdentifier("settings-area-navigation")
    }

    private var usesSidebar: Bool {
        horizontalSizeClass == .regular && !dynamicTypeSize.isAccessibilitySize
    }

    private var settingsDetail: some View {
        ClinicalRegisterList {
            Section(selectedArea == .connection ? "Computer MediFlow" : selectedArea.title) {
                switch selectedArea {
                case .connection:
                    if let computer = workspaceModel.pairedComputerName { Text(computer).lumeRole(.recordIsland, mac: .headline) }
                    LabeledContent("Stato", value: workspaceModel.pairingStatusTitle)
                    if let updated = workspaceModel.lastUpdateAt { LabeledContent("Ultimo aggiornamento", value: ClinicalDatePresentation.timestamp.string(from: updated)) }
                    Button { showsConnectionSetup = true } label: {
                        HStack {
                            Label("Configura collegamento", systemImage: "link")
                            Spacer()
                            Image(systemName: "chevron.right").lumeRole(.recordMeta, mac: .footnote).foregroundStyle(.recordSecondary)
                        }
                        .clinicalRowLabel()
                        .frame(minHeight: 44)
                        .contentShape(Rectangle())
                    }
                    .accessibilityHint("Apre la configurazione del collegamento al computer MediFlow.")
                    .accessibilityIdentifier("settings-mediflow-connection-button")
                    #if os(iOS)
                    NavigationLink(value: ClinicalWorkspaceSection.analytics) {
                        Label(ClinicalWorkspaceSection.analytics.title, systemImage: ClinicalWorkspaceSection.analytics.symbolName)
                            .clinicalRowLabel()
                            .frame(minHeight: 44)
                    }
                    .accessibilityIdentifier("clinical-workspace-section-analytics-button")
                    #endif
                case .access: accessContent
                case .profile: profileContent
                case .ambulatories: ambulatoryContent
                case .ai: aiFunctionsContent
                case .appearance: appearanceContent
                case .privacy: privacyContent
                }
            }
        }
        .id(selectedArea)
        .accessibilityIdentifier("settings-area-\(selectedArea.rawValue)")
    }

    private enum SettingsArea: String, CaseIterable, Identifiable {
        case connection, access, profile, ambulatories, ai
        case appearance, privacy
        var id: String { rawValue }
        var title: String {
            switch self {
            case .connection: "Collegamento"
            case .access: "Accesso"
            case .profile: "Profilo"
            case .ambulatories: "Ambulatori"
            case .ai: "Funzioni IA"
            case .appearance: "Aspetto"
            case .privacy: "Privacy"
            }
        }
        var symbol: String {
            switch self {
            case .connection: "link"
            case .access: "key"
            case .profile: "person"
            case .ambulatories: "building.2"
            case .ai: "sparkles"
            case .appearance: "circle.lefthalf.filled"
            case .privacy: "hand.raised"
            }
        }
    }

    @ViewBuilder
    private var accessContent: some View {
        if accessModel.isAvailable(using: workspaceModel) {
            SecureField("PIN attuale", text: $currentPin)
                .textContentType(.password)
            SecureField("Nuovo PIN", text: $newPin)
            SecureField("Conferma nuovo PIN", text: $newPinConfirmation)
            Button("Aggiorna PIN") {
                Task {
                    await accessModel.changePin(
                        currentPin: currentPin,
                        newPin: newPin,
                        confirmation: newPinConfirmation,
                        using: workspaceModel
                    )
                    if workspaceModel.errorMessage == nil {
                        currentPin = ""
                        newPin = ""
                        newPinConfirmation = ""
                    }
                }
            }
            .disabled(accessModel.isWorking || currentPin.isEmpty || newPin.isEmpty || newPinConfirmation.isEmpty)
            if let message = accessModel.message { settingsMessage(message) }
        } else {
            settingsMessage(accessModel.unavailableMessage(using: workspaceModel))
        }
        // a native operator can lock even before a patient read or key unwrap.
        if workspaceModel.nativeOperatorConnection != nil {
            Button("Blocca sessione adesso", role: .destructive) {
                Task { await accessModel.lockSession(using: workspaceModel) }
            }
            .disabled(accessModel.isWorking)
        }
    }

    @ViewBuilder
    private var profileContent: some View {
        if workspaceModel.operatorIdentity != nil, workspaceModel.nativeOperatorConnection != nil {
            TextField("Nome visualizzato", text: $profileModel.displayName)
                .disabled(profileModel.isWorking || profileModel.currentProfile == nil)
            TextField("Nome ambulatorio", text: $profileModel.ambulatoryName)
                .disabled(profileModel.isWorking || profileModel.currentProfile == nil)
            Button("Salva profilo") {
                Task { await profileModel.save(identity: workspaceModel.operatorIdentity) }
            }
            .disabled(profileModel.isWorking || profileModel.requiresRead)
            if profileModel.requiresRead {
                Button("Ricarica salvato") {
                    Task { await profileModel.read(identity: workspaceModel.operatorIdentity) }
                }
                .disabled(profileModel.isWorking)
            }
            if let current = profileModel.currentProfile, profileModel.message != nil {
                Text("Valori salvati: \(current.displayName ?? "Nome medico vuoto") · \(current.ambulatoryName ?? "Nome ambulatorio vuoto")")
                    .lumeRole(.recordText, mac: .callout).foregroundStyle(.recordSecondary)
            }
            if let message = profileModel.message { settingsMessage(message) }
        } else {
            settingsMessage("Collega il computer e accedi con il PIN operatore per aggiornare il profilo.")
        }
    }

    @ViewBuilder
    private var ambulatoryContent: some View {
        if capabilities.hasCapability("network.ambulatories.write") {
            TextField("Nome nuovo ambulatorio", text: $ambulatoriesModel.newName)
            Picker("Tipo", selection: $ambulatoriesModel.newType) {
                Text("Operativo").tag("live")
                Text("Test").tag("test")
            }
            Button("Crea ambulatorio") { Task { await ambulatoriesModel.create() } }
                .disabled(ambulatoriesModel.isWorking || ambulatoriesModel.newName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)

            if ambulatoriesModel.state == .loading {
                ProgressView()
            } else if case .unavailable(let message) = ambulatoriesModel.state {
                settingsMessage(message)
            } else if case .failed(let message) = ambulatoriesModel.state {
                settingsMessage(message)
            } else if ambulatoriesModel.ambulatories.isEmpty {
                settingsMessage("Nessun ambulatorio disponibile.")
            } else {
                ForEach(ambulatoriesModel.ambulatories) { ambulatory in
                    ambulatoryRow(ambulatory)
                }
            }
            if let message = ambulatoriesModel.message { settingsMessage(message) }
        } else {
            ClinicalCapabilityGateView(store: capabilities, capability: "network.ambulatories.write")
                .frame(minHeight: 160)
        }
    }

    @ViewBuilder
    private var appearanceContent: some View {
        Picker("Tema", selection: $appearance.theme) {
            ForEach(AppleAppearanceTheme.allCases) { theme in
                Text(theme.title).tag(theme)
            }
        }
        Toggle("Riduci movimento", isOn: $appearance.reduceMotionOverride)
        Text("Riduce gli effetti visivi anche se il dispositivo non li limita.")
            .lumeRole(.recordData, mac: .subheadline)
            .foregroundStyle(.recordSecondary)
    }

    @ViewBuilder
    private var aiFunctionsContent: some View {
        Text("Stato dei servizi IA in sola lettura.")
            .lumeRole(.recordData, mac: .subheadline)
            .foregroundStyle(.recordSecondary)

        settingsStatusRow("Treatment Reasoning", value: NativeOrdinaryFailureCode.treatmentReasoningUnavailableInRelease.safeReason)

        if aiFunctionsModel.state == .loading {
            ProgressView()
        } else if let runtime = aiFunctionsModel.runtime, aiFunctionsModel.state == .loaded {
            settingsStatusRow("Quadro paziente", value: aiFunctionState(runtime.killSwitches.patientInsight))
            settingsStatusRow("Document Synthesis", value: aiFunctionState(runtime.killSwitches.documentSynthesis))
            settingsStatusRow("Smart Import", value: aiFunctionState(runtime.killSwitches.smartImport))
            settingsStatusRow("Piano IA", value: runtime.plane)
            settingsStatusRow("Modalità", value: runtime.mode)
            settingsStatusRow("Runtime locale", value: "\(runtime.localRuntime.state), \(runtime.localRuntime.provider)")
            settingsStatusRow("Runtime centrale", value: runtime.centralRuntime.state)
            settingsStatusRow("Superfici", value: runtime.surfaces.isEmpty ? "Nessuna" : runtime.surfaces.joined(separator: ", "))
        } else if case .unavailable(let message) = aiFunctionsModel.state {
            settingsMessage(message)
        } else if case .failed(let message) = aiFunctionsModel.state {
            settingsMessage(message)
        } else {
            settingsMessage("Stato non disponibile.")
        }
    }

    @ViewBuilder
    private var privacyContent: some View {
        Toggle("Oscura contenuti clinici", isOn: $appearance.privacyShieldEnabled)
        Text("Quando è attivo, MediFlow mantiene coperti i contenuti clinici anche mentre l'app è aperta.")
            .lumeRole(.recordData, mac: .subheadline)
            .foregroundStyle(.recordSecondary)
    }

    @ViewBuilder
    private func ambulatoryRow(_ ambulatory: NetworkAmbulatorySummary) -> some View {
        if ambulatoriesModel.editingId == ambulatory.id {
            TextField("Nome ambulatorio", text: $ambulatoriesModel.editingName)
            HStack {
                Button("Annulla") { ambulatoriesModel.cancelRenaming() }
                Button("Salva") { Task { await ambulatoriesModel.rename(ambulatory) } }
                    .disabled(ambulatoriesModel.isWorking)
            }
        } else {
            VStack(alignment: .leading, spacing: 5) {
                HStack {
                    Text(ambulatory.name)
                        .lumeRole(.recordIsland, mac: .headline)
                    if ambulatory.isDefault == true {
                        Text("Predefinito")
                            .lumeRole(.recordLabel, mac: .caption.weight(.semibold))
                            .foregroundStyle(.recordSecondary)
                    }
                }
                if let address = ambulatory.address, !address.isEmpty {
                    Text(address).lumeRole(.recordData, mac: .subheadline).foregroundStyle(.recordSecondary)
                }
                HStack {
                    Button("Rinomina") { ambulatoriesModel.beginRenaming(ambulatory) }
                    if ambulatory.isDefault != true {
                        Button("Rendi predefinito") { Task { await ambulatoriesModel.makeDefault(ambulatory) } }
                    }
                }
                .buttonStyle(.borderless)
                .disabled(ambulatoriesModel.isWorking)
            }
        }
    }

    private func settingsMessage(_ message: String) -> some View {
        Text(message)
            .lumeRole(.recordData, mac: .subheadline)
            .foregroundStyle(.recordSecondary)
    }

    private func settingsStatusRow(_ label: String, value: String) -> some View {
        LabeledContent(label) {
            Text(value)
                .foregroundStyle(.recordSecondary)
        }
    }

    private func aiFunctionState(_ state: HomeBaseNetworkAiKillSwitchState) -> String {
        switch state {
        case .enabled:
            return "Attivo"
        case .disabled:
            return "Disattivato"
        }
    }
}
