import SwiftUI

struct NativeFabricLocalExperience: View {
    @ObservedObject var workspaceModel: PairedPatientsWorkspaceModel
    let function: NativeOrdinaryFunction
    @ObservedObject var model: NativeFabricModel
    @Environment(\.scenePhase) private var scenePhase
    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(function.title).chartGroupHeading()
            Text(model.message).lumeRole(.recordText, mac: .callout).fixedSize(horizontal: false, vertical: true)
                .accessibilityIdentifier("clinical-workspace-\(function.rawValue)-fabric-status")
            if let selection = model.selection {
                Text("\(selection.model) · \(selection.provider) · locale sul computer").lumeRole(.recordMeta, mac: .caption)
                DisclosureGroup("Dettagli tecnici") {
                    Text(selection.source == "saved_preference" ? "Preferenza salvata sul computer" : "Configurazione del computer")
                    Text("Opzione: \(selection.modelOptionId)")
                    Text("Catalogo: \(selection.catalogRevision)")
                }.lumeRole(.recordMeta, mac: .caption).textSelection(.enabled)
            }
            if model.isWorking { ProgressView("Verifica sul computer…") }
            if model.phase == .idle {
                Button("Genera proposta") { model.prepare() }.disabled(!model.canPrepare)
                    .accessibilityIdentifier("clinical-workspace-\(function.rawValue)-fabric-prepare")
            }
            if model.phase == .ready {
                Button("Genera proposta") { model.generate() }.disabled(model.isWorking)
                    .accessibilityIdentifier("clinical-workspace-\(function.rawValue)-fabric-generate")
            }
            if [.preparing, .ready, .generating, .completed].contains(model.phase) {
                Button(model.phase == .completed ? "Nuova proposta" : "Annulla e chiudi") { model.invalidate() }
                    .accessibilityIdentifier("clinical-workspace-\(function.rawValue)-fabric-cancel")
            }
            if model.phase == .blocked { Button("Verifica la chiusura") { model.verifyClosure() }.disabled(model.isWorking) }
            if let proposal = model.proposal {
                NativeOrdinaryProposalView(function: function, result: proposal)
                    .accessibilityIdentifier("clinical-workspace-\(function.rawValue)-fabric-proposal")
            }
        }
        #if os(iOS)
        .buttonStyle(LumeSecondaryButtonStyle())
        #else
        .buttonStyle(.bordered)
        #endif
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityIdentifier("clinical-workspace-\(function.rawValue)-fabric")
        .onAppear { model.observe(workspaceModel) }
        .onDisappear { model.invalidate() }
        #if DEBUG
        .onAppear { NativeFabricPresentationProbe.localModel?(model) }
        #endif
        .onChange(of: scenePhase) { if $0 == .background { model.invalidate() } }
    }
}
