#if os(iOS)
import SwiftUI

struct DecisionsWorkspaceView: View {
    @ObservedObject var vault: MobileVisitModel
    let openVisits: () -> Void

    private var notes: [MobileVisitRetainedNote] { vault.retainedNotes.filter(\.status.needsDecision) }

    var body: some View {
        ClinicalRegisterList {
            if vault.hasStoredVisits, !vault.isUnlocked {
                Button("Apri le visite", systemImage: "faceid") { Task { await vault.unlock() } }
                    .clinicalRowLabel()
                    .disabled(vault.isBusy)
                    .accessibilityIdentifier("decisions-unlock")
                if let error = vault.errorMessage {
                    Text(error).foregroundStyle(PlatformColors.signal(.critical))
                }
            } else if notes.isEmpty {
                Text("Niente da decidere.")
                    .foregroundStyle(PlatformColors.secondaryInk)
                    .accessibilityIdentifier("decisions-empty")
            } else {
                ForEach(notes) { note in
                    Button { open(note) } label: { row(note) }
                        .accessibilityIdentifier("decisions-note")
                }
            }
        }
        .navigationTitle(MobileWorkspaceTab.decisions.title)
        .navigationSubtitle(count)
        .toolbarTitleDisplayMode(.inlineLarge)
        .accessibilityIdentifier("clinical-workspace-decisions-view")
    }

    private var count: String {
        switch notes.count {
        case 0: ""
        case 1: "1 appunto"
        case let count: "\(count) appunti"
        }
    }

    private func open(_ note: MobileVisitRetainedNote) {
        vault.open(note.id)
        openVisits()
    }

    private func row(_ note: MobileVisitRetainedNote) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            let lines = note.decisionLines(among: vault.retainedNotes, at: Date())
            Text(lines[0]).lumeRole(.recordRow)
            ForEach(lines.dropFirst(), id: \.self) { Text($0).lumeRole(.recordData).foregroundStyle(PlatformColors.secondaryInk) }
            VisitStateLabel(state: note.state).lumeRole(.recordData).fontWeight(.semibold)
        }
        .foregroundStyle(PlatformColors.ink)
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.vertical, 4)
        .privacySensitive()
    }
}
#endif
