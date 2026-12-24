import SwiftUI
import MediFlowCore
#if os(macOS)
import AppKit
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
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    @State private var mobileSpread: MobilePatientSpread?
    @State private var keyboardIsVisible = false
    #endif
    @State private var section: ClinicalWorkspaceSection
    @State private var showsToolsIndex = false
    @State private var patientSearch = PairedPatientsWorkspaceView.SearchPresentation()
    @State private var patientDestinationID: String?
    @State private var patientPreviewID: String?
    @State private var showsAdjacentDiary = false
    @State private var showsMeasuresFirst = false
    @State private var showsOfflineVisits = false
    @State private var profileWasOpen = false
    @State private var foregroundGate = PrivacyShield.ForegroundGate.open
    @StateObject private var navigationRouter = ClinicalNavigationRouter()
    @StateObject private var workspaceModel = PairedPatientsWorkspaceModel()
    @StateObject private var capabilitiesStore = ClinicalWorkspaceCapabilitiesStore()

    public init(appearance: AppleAppearanceStore) {
        _appearance = ObservedObject(wrappedValue: appearance)
        let launchOverrides = AppleFoundationLaunchOverrides.load()
        dynamicTypeSizeOverride = launchOverrides.dynamicTypeSizeOverride
        _section = State(initialValue: launchOverrides.initialSection ?? .patients)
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
            if showsOfflineVisits {
                MobileVisitNavigation(model: workspaceModel, close: { showsOfflineVisits = false }) {
                    section = .patients
                    patientDestinationID = workspaceModel.selectedPatientID
                }
                .task(id: foregroundGate) {
                    guard foregroundGate == .openingVisits, !Task.isCancelled else { return }
                    foregroundGate = .open
                }
            } else if usesSplitLayout {
                HStack(spacing: 0) {
                    mobileClinicalSidebar.frame(width: 192)
                    Divider()
                    if section == .patients {
                        detailView(for: section)
                    } else {
                        NavigationStack { detailView(for: section).inkWorkspaceTitle(section.title) }
                    }
                }
            } else {
                mobileTabWorkspace
                    .safeAreaInset(edge: .bottom, spacing: 0) {
                        if let mobileSpread, !keyboardIsVisible { spreadTabBar(mobileSpread) }
                    }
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
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillShowNotification)) { _ in
            keyboardIsVisible = true
        }
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillHideNotification)) { _ in
            keyboardIsVisible = false
        }
        .frame(minWidth: 0, maxWidth: .infinity)
        .onGeometryChange(for: MobilePatientSpread?.self) { geometry in
            MobilePatientSpread.read(from: geometry)
        } action: {
            mobileSpread = $0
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
        .onReceive(workspaceModel.clinicalSessionInvalidationEvents) { patientSearch = .init() }
        .onChange(of: workspaceModel.selectedPatientID) { selected in
            if selected == nil {
                patientDestinationID = nil
                patientPreviewID = nil
                showsAdjacentDiary = false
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
            section = .patients
            showsOfflineVisits = true
        }
    }

    private var desktopSidebar: some View {
        List {
            Section("Clinica") { ForEach(ClinicalWorkspaceSection.clinicalSections) { sidebarButton($0) } }
            Section("Impostazioni") { ForEach(ClinicalWorkspaceSection.settingsSections) { sidebarButton($0) } }
        }
        .navigationTitle("MediFlow")
        .accessibilityIdentifier("clinical-workspace-desktop-sidebar")
    }

    #if os(iOS)
    private var mobileClinicalSidebar: some View {
        VStack(alignment: .leading, spacing: 8) {
            ScrollView {
                VStack(alignment: .leading, spacing: 8) {
                    Text("MediFlow").inkVoice(21)
                        .lineLimit(1)
                        .minimumScaleFactor(0.5)
                        .padding(16)
                    ForEach(ClinicalWorkspaceSection.clinicalSections) { item in
                        sidebarButton(item)
                            .padding(.horizontal, 12)
                            .background(item == section ? PlatformColors.selection : .clear)
                    }
                }
            }
            .scrollBounceBehavior(.basedOnSize)
            sidebarButton(.settings).padding(.horizontal, 12)
                .background(section == .settings ? PlatformColors.selection : .clear)
            Button {
                Task { await workspaceModel.lockSessionNow() }
            } label: {
                Label("Blocca", systemImage: "lock")
                    .frame(maxWidth: .infinity, minHeight: LumeGeometry.rowHeight, alignment: .leading)
                    .padding(.horizontal, 12)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(workspaceModel.isWorking)
            .accessibilityIdentifier("clinical-workspace-lock-button")
        }
        .padding(.vertical, 12)
        .mobileClinicalIsland()
        .padding(.vertical, 8)
        .padding(.horizontal, 6)
        .background(PlatformColors.groupedBackground)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("clinical-workspace-sidebar")
    }

    private var mobileTabWorkspace: some View {
        TabView(selection: Binding(get: { selectedTab }, set: selectTab)) {
            ForEach(MobileWorkspaceTab.allCases) { tab in
                tabContent(tab)
                    .toolbar(mobileSpread == nil ? .automatic : .hidden, for: .tabBar)
                    .tag(tab)
                    .tabItem { Label(tab.title, systemImage: tab.symbolName) }
            }
        }
    }

    @ViewBuilder
    private func tabContent(_ tab: MobileWorkspaceTab) -> some View {
        switch tab.rootSection {
        case .patients?:
            detailView(for: .patients).inkWorkspaceTitle(tab.title)
        case let root?:
            NavigationStack { detailView(for: root).inkWorkspaceTitle(tab.title) }
        case nil:
            NavigationStack(path: Binding(get: { openTools }, set: showTools)) {
                toolsIndex
                    .navigationDestination(for: ClinicalWorkspaceSection.self) { tool in
                        detailView(for: tool).inkWorkspaceTitle(tool.title)
                    }
            }
        }
    }

    private var toolsIndex: some View {
        List(ClinicalWorkspaceSection.toolSections) { tool in
            NavigationLink(value: tool) {
                Label(tool.title, systemImage: tool.symbolName)
                    .foregroundStyle(PlatformColors.ink)
                    .frame(minHeight: LumeGeometry.rowHeight)
            }
            .accessibilityIdentifier("clinical-workspace-section-\(tool.rawValue)-button")
        }
        .inkWorkspaceTitle(MobileWorkspaceTab.tools.title)
        .accessibilityIdentifier("clinical-workspace-tools-index")
    }

    private var selectedTab: MobileWorkspaceTab {
        showsToolsIndex ? .tools : MobileWorkspaceTab(showing: section)
    }

    private var openTools: [ClinicalWorkspaceSection] {
        !showsToolsIndex && ClinicalWorkspaceSection.toolSections.contains(section) ? [section] : []
    }

    private func showTools(_ path: [ClinicalWorkspaceSection]) {
        navigationRouter.cancel()
        if let tool = path.last {
            section = tool
            showsToolsIndex = false
        } else {
            showsToolsIndex = true
        }
    }

    private func selectTab(_ tab: MobileWorkspaceTab) {
        if let root = tab.rootSection {
            selectSection(root)
        } else if selectedTab != .tools {
            navigationRouter.cancel()
            showsToolsIndex = true
        }
    }

    private func spreadTabBar(_ spread: MobilePatientSpread) -> some View {
        spread.regions {
            spreadTabs([.patients, .agenda])
        } trailing: {
            spreadTabs([.diary, .tools, .settings])
        }
        .padding(.vertical, 6)
        .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Schede")
        .accessibilityIdentifier("mobile-spread-tabs")
    }

    private func spreadTabs(_ tabs: [MobileWorkspaceTab]) -> some View {
        HStack(spacing: 0) {
            ForEach(tabs) { tab in
                let isSelected = selectedTab == tab
                Button { selectTab(tab) } label: {
                    VStack(spacing: 2) {
                        Image(systemName: tab.symbolName).font(.body.weight(.medium))
                        Text(tab.title).font(.caption2.weight(.medium)).lineLimit(1)
                    }
                    .frame(maxWidth: .infinity, minHeight: 48)
                    .background(isSelected ? PlatformColors.selection : .clear, in: Capsule())
                    .foregroundStyle(isSelected ? PlatformColors.freshInk : PlatformColors.ink)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(tab.title)
                .accessibilityShowsLargeContentViewer { Label(tab.title, systemImage: tab.symbolName) }
                .accessibilityAddTraits(isSelected ? .isSelected : [])
                .accessibilityIdentifier("mobile-spread-tab-\(tab.rawValue)")
            }
        }
        .padding(3)
        .mobileChartGlass()
        .padding(.horizontal, 12)
    }
    #endif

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
        showsToolsIndex = false
        section = item
    }

    private func navigateFromLink(_ area: ClinicalNavigationArea) {
        guard let target = ClinicalWorkspaceSection(rawValue: area.rawValue) else { return }
        showsToolsIndex = false
        section = target
    }

    private var usesSplitLayout: Bool {
        #if os(macOS)
        return true
        #else
        #if DEBUG
        if usesLayoutTestHarness { return layoutTestWidth != 400 }
        #endif
        return horizontalSizeClass == .regular && mobileSpread == nil
        #endif
    }

    @ViewBuilder
    private func detailView(for section: ClinicalWorkspaceSection) -> some View {
        switch section {
        case .patients:
            PairedPatientsWorkspaceView(model: workspaceModel, capabilities: capabilitiesStore, search: $patientSearch,
                patientDestinationID: $patientDestinationID, patientPreviewID: $patientPreviewID,
                showsAdjacentDiary: $showsAdjacentDiary, showsMeasuresFirst: $showsMeasuresFirst)
                // Container, so the identifier names this workspace only and is
                // not propagated onto descendants. Without it the identifier was
                // inherited by the safeAreaInset chart header, which made the
                // header's own identifier unreachable from tests.
                .accessibilityElement(children: .contain)
                .accessibilityIdentifier("clinical-workspace-patients-view")
        case .agenda:
            AgendaWorkspaceView(capabilities: capabilitiesStore, workspaceModel: workspaceModel)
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

