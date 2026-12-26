import SwiftUI
import MediFlowCore
#if os(macOS)
import AppKit
#else
import UIKit
#endif

private struct PatientDataObservation: Equatable {
    let enabled: Bool
    let connection: ClinicalWorkspaceConnection.Identity?
}

public struct AppleFoundationMobileRootView: View {
    @ObservedObject private var appearance: AppleAppearanceStore
    @Environment(\.dynamicTypeSize) private var inheritedDynamicTypeSize
    @Environment(\.scenePhase) private var scenePhase
    private let dynamicTypeSizeOverride: DynamicTypeSize?

    #if os(iOS)
    @State private var route: MobileWorkspaceRoute
    #else
    @State private var section: ClinicalWorkspaceSection
    #endif
    @State private var patientSearch = PairedPatientsWorkspaceView.SearchPresentation()
    @State private var patientDestinationID: String?
    @State private var preferredPatientColumn = PatientWorkspaceColumn.sidebar
    @State private var showsMeasuresFirst = false
    @State private var visits: MobileVisitEntry?
    @State private var profileWasOpen = false
    @State private var foregroundGate = PrivacyShield.ForegroundGate.open
    @StateObject private var navigationRouter = ClinicalNavigationRouter()
    @StateObject private var workspaceModel = PairedPatientsWorkspaceModel()
    @StateObject private var capabilitiesStore = ClinicalWorkspaceCapabilitiesStore()

    #if os(iOS)
    private static let configureNavigationBar: Void = {
        let base = UIFont.systemFont(ofSize: LumeTypeRole.recordPerson.mobileSize, weight: .semibold)
        let scaled = UIFontMetrics(forTextStyle: .title1).scaledFont(for: base)
        let appearance = UINavigationBarAppearance()
        appearance.largeTitleTextAttributes = [.font: scaled]
        let subtitle: [NSAttributedString.Key: Any] = [.foregroundColor: UIColor(PlatformColors.secondaryInk)]
        appearance.subtitleTextAttributes = subtitle
        appearance.largeSubtitleTextAttributes = subtitle
        UINavigationBar.appearance().standardAppearance = appearance
    }()
    #endif

    public init(appearance: AppleAppearanceStore) {
        #if os(iOS)
        _ = Self.configureNavigationBar
        #endif
        _appearance = ObservedObject(wrappedValue: appearance)
        let launchOverrides = AppleFoundationLaunchOverrides.load()
        dynamicTypeSizeOverride = launchOverrides.dynamicTypeSizeOverride
        let initialSection = launchOverrides.initialSection ?? .patients
        #if os(iOS)
        _route = State(initialValue: MobileWorkspaceRoute(showing: initialSection))
        #else
        _section = State(initialValue: initialSection)
        #endif
    }

    #if DEBUG && os(iOS)
    @State private var layoutTestWidth: CGFloat = 400
    private var usesLayoutTestHarness: Bool {
        ProcessInfo.processInfo.environment["MEDIFLOW_APPLE_UITEST_ADAPTIVE_LAYOUT"] == "1"
    }
    #endif

    public var body: some View {
        #if DEBUG && os(iOS)
        if usesLayoutTestHarness {
            GeometryReader { proxy in
                VStack(spacing: 0) {
                    HStack {
                        ForEach([400, 650, 1000], id: \.self) { width in
                            Button("\(width) pt") { layoutTestWidth = CGFloat(width) }
                                .accessibilityIdentifier("layout-test-width-\(width)")
                        }
                    }
                    .frame(height: 44)
                    workspaceBody
                        .environment(\.horizontalSizeClass, layoutTestWidth == 400 ? .compact : .regular)
                        .frame(width: min(layoutTestWidth, proxy.size.width))
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        } else {
            workspaceBody
        }
        #else
        workspaceBody
        #endif
    }

    private var workspaceBody: some View {
        ZStack {
            #if os(macOS)
            NavigationSplitView {
                desktopSidebar
            } detail: {
                detailView(for: section)
                    .inkWorkspaceTitle(section.title)
            }
            #else
            if let visits {
                MobileVisitNavigation(model: workspaceModel, entry: visits, close: closeVisits)
                    .task(id: foregroundGate) {
                        guard foregroundGate == .openingVisits, !Task.isCancelled else { return }
                        foregroundGate = .open
                    }
            } else {
                mobileTabWorkspace
            }
            #endif
        }
        .alert("Lasciare la scheda?", isPresented: Binding(get: { workspaceModel.chartExit != nil },
                                                           set: { if !$0 { workspaceModel.chartExit = nil } }),
               presenting: workspaceModel.chartExit) { exit in
            Button("Perdi le modifiche", role: .destructive, action: exit.proceed)
            Button("Resta qui", role: .cancel, action: exit.stay)
        } message: { Text($0.message) }
        #if os(iOS)
        .onReceive(NotificationCenter.default.publisher(for: UIApplication.willResignActiveNotification)) { _ in
            if foregroundGate == .open { profileWasOpen = workspaceModel.hasOpenProfile }
        }
        .frame(minWidth: 0, maxWidth: .infinity)
        .task {
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(1))
                workspaceModel.mobileVisit?.vault.checkExpiry()
            }
        }
        #endif
        .task(id: workspaceModel.clinicalWorkspaceConnection?.identity) {
            workspaceModel.updateTerritorialPacks(nil)
            await capabilitiesStore.loadIfNeeded(using: workspaceModel.clinicalWorkspaceConnection)
            // Hand the answer to the workspace model, which is the object every
            // clinical section observes. Only some of them receive the store, so
            // a gate hanging off the store alone would not redraw their buttons
            // when the answer arrived.
            workspaceModel.updateAvailableCapabilities(capabilitiesStore.settledCapabilityKeys)
            workspaceModel.updateTerritorialPacks(capabilitiesStore.territorialPacks)
        }
        .onReceive(workspaceModel.clinicalSessionInvalidationEvents) { patientSearch.clearText() }
        .onChange(of: workspaceModel.selectedPatientID) { selected in
            if selected == nil {
                patientDestinationID = nil
                preferredPatientColumn = .sidebar
                showsMeasuresFirst = false
            }
        }
        .modifier(ClinicalNavigationReception(
            router: navigationRouter, platform: .mobile, workspace: workspaceModel,
            navigate: navigateFromLink
        ))
        .environment(\.appleReduceMotionOverride, appearance.reduceMotionOverride)
        .environment(\.dynamicTypeSize, dynamicTypeSizeOverride ?? inheritedDynamicTypeSize)
        .respectsAppleMotionPreference()
        .privacyShield(
            sessionEnded: workspaceModel.sessionEnded.eraseToAnyPublisher(),
            hasDiaryDraft: workspaceModel.hasNewEntryDraft,
            appearance: appearance,
            gate: $foregroundGate,
            verify: { await workspaceModel.checkNetworkRevisionOnForeground() },
            lock: {
                profileWasOpen = false
                await workspaceModel.lockSessionNow()
            },
            visits: offlineVisitAction
        )
        .task(id: PatientDataObservation(
            enabled: PrivacyShield.observesPatientData(scenePhase: scenePhase, gate: foregroundGate),
            connection: workspaceModel.clinicalWorkspaceConnection?.identity
        )) {
            guard PrivacyShield.observesPatientData(scenePhase: scenePhase, gate: foregroundGate) else { return }
            await workspaceModel.observePatientData()
        }
        .tint(PlatformColors.freshInk)
        .foregroundStyle(PlatformColors.ink)
        .inkRegister()
    }

    private var offlineVisitAction: (@MainActor () -> Void)? {
        guard foregroundGate.allowsOfflineVisits || foregroundGate == .confirmProfile || foregroundGate == .confirmDiaryLoss,
              workspaceModel.mobileVisit?.vault.hasStoredVisits == true else { return nil }
        let source = foregroundGate
        return {
            guard foregroundGate == source else { return }
            if source == .confirmDiaryLoss { return openOfflineVisits() }
            let ticket = PrivacyShield.ForegroundGate.preservingDiary(UUID())
            foregroundGate = ticket
            Task { @MainActor in
                guard foregroundGate == ticket else { return }
                let result = await workspaceModel.prepareOfflineExit(
                    confirmedProfile: source == .confirmProfile, profileWasOpen: profileWasOpen)
                guard foregroundGate == ticket else { return }
                switch result {
                case .ready: openOfflineVisits()
                case .unlockFailed: foregroundGate = .unlockFailed
                case .confirmProfile: foregroundGate = .confirmProfile
                case .confirmDiaryLoss: foregroundGate = .confirmDiaryLoss
                }
            }
        }
    }

    private func openOfflineVisits() {
        var transaction = Transaction()
        transaction.disablesAnimations = true
        withTransaction(transaction) {
            foregroundGate = .openingVisits
            workspaceModel.lockForOfflineVisits()
            #if os(iOS)
            route.show(.patients)
            #endif
            visits = .visits
        }
    }

    #if os(iOS)
    private var mobileTabWorkspace: some View {
        TabView(selection: Binding(get: { route.tab }, set: { tab in
            navigationRouter.cancel()
            route.tab = tab
        })) {
            Tab(MobileWorkspaceTab.today.title, systemImage: MobileWorkspaceTab.today.symbolName, value: .today) {
                tabStack($route.today) { detailView(for: .agenda) }
            }
            Tab(MobileWorkspaceTab.patients.title, systemImage: MobileWorkspaceTab.patients.symbolName, value: .patients) {
                detailView(for: .patients)
            }
            Tab(MobileWorkspaceTab.decisions.title, systemImage: MobileWorkspaceTab.decisions.symbolName, value: .decisions) {
                NavigationStack {
                    if let visits = workspaceModel.mobileVisit {
                        DecisionsWorkspaceView(vault: visits.vault, openVisits: { openVisits() })
                    } else {
                        Text("Archivio locale non disponibile: Application Support non accessibile.")
                    }
                }
            }
            Tab(MobileWorkspaceTab.settings.title, systemImage: MobileWorkspaceTab.settings.symbolName, value: .settings) {
                tabStack($route.settings) { detailView(for: .settings) }
            }
        }
    }

    private func tabStack(_ path: Binding<[ClinicalWorkspaceSection]>, @ViewBuilder root: () -> some View) -> some View {
        NavigationStack(path: Binding(get: { path.wrappedValue }, set: { sections in
            navigationRouter.cancel()
            path.wrappedValue = sections
        })) {
            root()
                .toolbarTitleDisplayMode(.inlineLarge)
                .navigationDestination(for: ClinicalWorkspaceSection.self) { section in
                    detailView(for: section).inkWorkspaceTitle(section.title)
                }
        }
    }
    #endif

    #if os(iOS)
    private func closeVisits() {
        visits = nil
        guard let wanted = patientDestinationID, wanted != workspaceModel.selectedPatient?.id,
              workspaceModel.connectionState == .pairedOnline else { return }
        guard let patient = workspaceModel.patients.first(where: { $0.id == wanted }) else {
            patientDestinationID = nil
            preferredPatientColumn = .sidebar
            return
        }
        Task { await workspaceModel.loadPatient(patient) }
    }
    #endif

    private func openVisits(_ entry: MobileVisitEntry = .visits) {
        navigationRouter.cancel()
        visits = entry
    }

    #if os(macOS)
    private var desktopSidebar: some View {
        List {
            Section("Clinica") { ForEach(ClinicalWorkspaceSection.clinicalSections) { sidebarButton($0) } }
            Section("Impostazioni") { ForEach(ClinicalWorkspaceSection.settingsSections) { sidebarButton($0) } }
        }
        .navigationTitle("MediFlow")
        .accessibilityIdentifier("clinical-workspace-desktop-sidebar")
    }

    private func sidebarButton(_ item: ClinicalWorkspaceSection) -> some View {
        Button {
            selectSection(item)
        } label: {
            HStack {
                Label(item.title, systemImage: item.symbolName)
                Spacer(minLength: 12)
                if item == section { Image(systemName: "checkmark") }
            }
            .foregroundStyle(PlatformColors.ink)
            .fontWeight(item == section ? .semibold : .regular)
            .frame(maxWidth: .infinity, minHeight: LumeGeometry.rowHeight, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .listRowBackground(item == section ? PlatformColors.selection : Color.clear)
        .accessibilityAddTraits(item == section ? .isSelected : [])
        .accessibilityIdentifier("clinical-workspace-section-\(item.rawValue)-button")
    }

    // Manual navigation cancels an in-flight link. Programmatic navigation
    // uses the same section values, without replacing the workspace or its drafts.
    private func selectSection(_ item: ClinicalWorkspaceSection) {
        navigationRouter.cancel()
        section = item
    }
    #endif

    private func navigateFromLink(_ area: ClinicalNavigationArea) {
        guard let target = ClinicalWorkspaceSection(rawValue: area.rawValue) else { return }
        #if os(iOS)
        route.show(target)
        guard target == .scales else { return }
        if let patientID = workspaceModel.selectedPatient?.id {
            workspaceModel.activePatientSection = .scales
            patientDestinationID = patientID
            preferredPatientColumn = .detail
        } else {
            preferredPatientColumn = .sidebar
        }
        #else
        section = target
        #endif
    }

    @ViewBuilder
    private var agendaView: some View {
        #if os(iOS)
        if let vault = workspaceModel.mobileVisit?.vault {
            TodayWorkspaceView(capabilities: capabilitiesStore, workspace: workspaceModel, vault: vault,
                               openVisits: { openVisits($0) }, decide: { route.tab = .decisions })
        } else {
            Text("Archivio locale non disponibile: Application Support non accessibile.")
        }
        #else
        AgendaWorkspaceView(capabilities: capabilitiesStore, workspaceModel: workspaceModel)
        #endif
    }

    @ViewBuilder
    private func detailView(for section: ClinicalWorkspaceSection) -> some View {
        switch section {
        case .patients:
            PairedPatientsWorkspaceView(model: workspaceModel, capabilities: capabilitiesStore, search: $patientSearch,
                patientDestinationID: $patientDestinationID, preferredPatientColumn: $preferredPatientColumn,
                showsMeasuresFirst: $showsMeasuresFirst)
                // Container, so the identifier names this workspace only and is
                // not propagated onto descendants. Without it the identifier was
                // inherited by the safeAreaInset chart header, which made the
                // header's own identifier unreachable from tests.
                .accessibilityElement(children: .contain)
                .accessibilityIdentifier("clinical-workspace-patients-view")
        case .agenda:
            agendaView
                .accessibilityIdentifier("clinical-workspace-agenda-view")
        case .diary:
            GlobalDiaryWorkspaceView(capabilities: capabilitiesStore, workspaceModel: workspaceModel)
                .accessibilityIdentifier("clinical-workspace-diary-view")
        case .analytics:
            PopulationAnalyticsWorkspaceView(capabilities: capabilitiesStore, workspaceModel: workspaceModel)
                .accessibilityIdentifier("clinical-workspace-analytics-view")
        case .scales:
            ClinicalScalesWorkspaceView(capabilities: capabilitiesStore, workspaceModel: workspaceModel)
                .accessibilityIdentifier("clinical-workspace-scales-view")
        case .settings:
            SettingsWorkspaceView(
                capabilities: capabilitiesStore,
                workspaceModel: workspaceModel,
                appearance: appearance
            )
                .accessibilityIdentifier("clinical-workspace-settings-view")
        case .repertori, .host:
            EmptyView()
        }
    }
}

