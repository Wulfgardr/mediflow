#if os(iOS)
import MediFlowCore
import SwiftUI

struct TodayWorkspaceView: View {
    @ObservedObject var capabilities: ClinicalWorkspaceCapabilitiesStore
    @ObservedObject var workspace: PairedPatientsWorkspaceModel
    @ObservedObject var vault: MobileVisitModel
    @StateObject private var agenda: AgendaWorkspaceModel
    let openVisits: (MobileVisitEntry) -> Void
    let decide: () -> Void

    init(capabilities: ClinicalWorkspaceCapabilitiesStore, workspace: PairedPatientsWorkspaceModel, vault: MobileVisitModel,
         openVisits: @escaping (MobileVisitEntry) -> Void, decide: @escaping () -> Void) {
        self.capabilities = capabilities
        self.workspace = workspace
        self.vault = vault
        self.openVisits = openVisits
        self.decide = decide
        _agenda = StateObject(wrappedValue: AgendaWorkspaceModel(connectionProvider: { workspace.clinicalWorkspaceConnection },
                                                                 includesOverdue: true, invalidations: workspace.clinicalWorkspaceInvalidations))
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: VisitMetrics.step) {
                if let error = vault.errorMessage { VisitNotice(error) }
                VisitDay(vault: vault, canPrepare: workspace.connectionState == .pairedOnline, open: open,
                         prepare: { openVisits(.preparation) }, unlock: { Task { await vault.unlock() } }, decide: decide)
                TodayCheckups(state: isAvailable ? agenda.sectionContent(emptyMessage: "Nessun controllo pianificato.") : .message(capabilities.gateMessage(for: Self.capability)),
                              rows: agenda.rows)
                NavigationLink(value: ClinicalWorkspaceSection.diary) {
                    HStack {
                        Label(ClinicalWorkspaceSection.diary.title, systemImage: ClinicalWorkspaceSection.diary.symbolName)
                        Spacer(minLength: 0)
                        Image(systemName: "chevron.forward").imageScale(.small).foregroundStyle(PlatformColors.secondaryInk)
                    }
                    .foregroundStyle(PlatformColors.ink)
                    .padding(.horizontal, VisitMetrics.inner)
                    .frame(minHeight: LumeGeometry.rowHeight)
                    .contentShape(.rect)
                    .onVisitField()
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("clinical-workspace-section-diary-button")
                .padding(.top, VisitMetrics.step)
            }
            .frame(maxWidth: VisitMetrics.readableWidth)
            .padding(.horizontal, VisitMetrics.inner)
            .padding(.bottom, VisitMetrics.margin)
            .frame(maxWidth: .infinity)
        }
        .background { PlatformColors.groupedBackground.ignoresSafeArea() }
        #if DEBUG
        .safeAreaInset(edge: .bottom) {
            if AppleFoundationDemoMode.isDemoDataset {
                Text("Dati sintetici di esempio · Nessuna lettura dal computer")
                    .chartMetadata().padding(12).frame(maxWidth: .infinity, alignment: .leading)
                    .background(PlatformColors.chartCardSurface)
            }
        }
        #endif
        .task(id: workspace.clinicalWorkspaceConnection?.identity) {
            guard isAvailable else { return }
            await agenda.load()
        }
        .navigationTitle("Oggi")
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button("Aggiorna", systemImage: "arrow.clockwise") { Task { await agenda.load() } }
                    .disabled(!isAvailable || agenda.state == .loading)
                    .accessibilityIdentifier("clinical-workspace-agenda-refresh-button")
            }
        }
    }

    private static let capability = "network.replica.readonly-agenda"

    private var isAvailable: Bool { capabilities.hasCapability(Self.capability) }

    private func open(_ visit: MobileVisitRetainedNote) {
        vault.open(visit.id)
        openVisits(.visits)
    }
}

private struct TodayCheckups: View {
    let state: ClinicalWorkspaceSectionContent
    let rows: [AgendaWorkspaceRow]

    @State private var showsAll = false

    var body: some View {
        LazyVStack(alignment: .leading, spacing: 0) {
            VisitMoment(time: "", isLast: !hasRows) {
                Text("Controlli").lumeRole(.recordIsland).foregroundStyle(PlatformColors.ink).accessibilityAddTraits(.isHeader)
                switch state {
                case .progress: ProgressView()
                case .message(let message):
                    Text(message).lumeRole(.recordText).foregroundStyle(PlatformColors.secondaryInk)
                        .fixedSize(horizontal: false, vertical: true)
                        .accessibilityIdentifier("clinical-workspace-agenda-message")
                case .rows: EmptyView()
                }
            }
            if hasRows {
                let now = Date()
                let short = AgendaPresentation.shortList(rows.map(\.checkup.date), now: now)
                let shown = showsAll ? rows : Array(rows[short.shown])
                let more = showsAll ? nil : short.moreText
                ForEach(shown) { row in
                    VisitMoment(time: ClinicalDatePresentation.shortDayAndMonth.string(from: row.checkup.date), ink: .waiting,
                                isLast: row.id == shown.last?.id && more == nil) {
                        if let title = row.title.trimmedOrNil {
                            Text(title).lumeRole(.recordRow).foregroundStyle(PlatformColors.ink)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        Text(row.patientName).lumeRole(.recordData).foregroundStyle(PlatformColors.ink)
                            .fixedSize(horizontal: false, vertical: true)
                        if let late = AgendaPresentation.overdueText(row.checkup.date, now: now) {
                            Text(late.prefix(1).uppercased() + late.dropFirst()).lumeRole(.recordLabel)
                                .foregroundStyle(PlatformColors.signal(.attention))
                        } else if Calendar.current.isDate(row.checkup.date, inSameDayAs: now) {
                            Text("Oggi").lumeRole(.recordLabel).foregroundStyle(PlatformColors.ink)
                        }
                    }
                    .accessibilityElement(children: .combine)
                    .accessibilityIdentifier("today-checkup")
                }
                if let more {
                    Button { withAnimation(.snappy) { showsAll = true } } label: {
                        VisitMoment(time: "", isLast: true) {
                            Text(more)
                                .lumeRole(.recordData).fontWeight(.semibold).foregroundStyle(PlatformColors.freshInk)
                        }
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("today-more-checkups")
                }
            }
        }
    }

    private var hasRows: Bool { if case .rows = state { true } else { false } }
}
#endif
