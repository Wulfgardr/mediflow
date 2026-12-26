import SwiftUI

final class ClinicalScaleDraft: ObservableObject, Identifiable {
    let id = UUID()
    @Published var answers: [String: Int] = [:]
    let definition: ClinicalScaleDefinition
    let patientID: String
    let patientVersion: Int
    let patientLabel: String
    let connectionIdentity: ClinicalWorkspaceConnection.Identity?

    init(definition: ClinicalScaleDefinition, patient: HomeBasePatientDetail,
         connectionIdentity: ClinicalWorkspaceConnection.Identity?) {
        self.definition = definition
        patientID = patient.id
        patientVersion = patient.version
        patientLabel = "\(patient.lastName) \(patient.firstName)"
        self.connectionIdentity = connectionIdentity
    }

    func validate(patientID: String, isArchived: Bool?, deletedAt: Date?) throws {
        guard patientID == self.patientID else { throw ClinicalScaleDraftError.wrongPatient }
        guard isArchived != true, deletedAt == nil else { throw ClinicalScaleDraftError.unavailable }
    }

    private var preparedRequest: (answers: [String: Int], payload: HomeBaseEntryCreatePayload)?

    func request(answers: [String: Int], prepare: () throws -> HomeBaseEntryCreatePayload) throws -> HomeBaseEntryCreatePayload {
        if let preparedRequest {
            guard preparedRequest.answers == answers else { throw ClinicalScaleDraftError.answersChanged }
            return preparedRequest.payload
        }
        let payload = try prepare()
        preparedRequest = (answers, payload)
        return payload
    }

    var title: String {
        "\(definition.id == "adl" ? "ADL" : definition.title) · \(patientLabel)"
    }
}

enum ClinicalScaleDraftError: String, LocalizedError {
    case wrongPatient = "Il paziente della richiesta non coincide con quello della bozza. Punteggio non registrato."
    case unavailable = "Paziente archiviato o rimosso. Nessuna nuova registrazione. La bozza è conservata."
    case answersChanged = "Le risposte non coincidono con quelle del primo invio. Riprendi la stessa bozza o verifica gli esiti prima di iniziarne una nuova."
    case connectionChanged = "Il collegamento o l'ambulatorio è cambiato. Punteggio non registrato."
    var errorDescription: String? { rawValue }
}

/// MF085-003: unanswered is nil, not the first option or a false toggle.
struct ClinicalScaleFormView: View {
    @ObservedObject var draft: ClinicalScaleDraft
    let onSubmit: ([String: Int]) async -> String?
    @Environment(\.dismiss) private var dismiss
    @State private var isSubmitting = false
    @State private var hasAttemptedSubmission = false
    @State private var submissionError: String?
    private var definition: ClinicalScaleDefinition { draft.definition }

    private var result: ClinicalScaleResult? {
        try? definition.result(from: draft.answers)
    }

    var body: some View {
        NavigationStack {
            questions
            .background(PlatformColors.chartCardSurface)
            .navigationTitle(draft.title)
            #if os(iOS)
            .navigationBarTitleDisplayMode(.inline)
            #endif
            .keepsBarWhileScrolling()
            .toolbar {
                #if os(iOS)
                ToolbarItem(placement: .principal) {
                    Text(draft.title)
                        .lumeRole(.recordIsland)
                        .multilineTextAlignment(.center)
                        .fixedSize(horizontal: false, vertical: true)
                        .accessibilityIdentifier("scale-context-title")
                }
                #endif
                ToolbarItem(placement: .confirmationAction) { submitButton }
                ToolbarItem(placement: .cancellationAction) {
                    BarCommand("Annulla", symbol: "xmark") { dismiss() }
                        .disabled(isSubmitting)
                        .accessibilityIdentifier("cancel-scale-button")
                }
            }
        }
        .interactiveDismissDisabled(isSubmitting)
        .onDisappear { draft.answers = [:] }
    }

    private var questions: some View {
        ClinicalRegisterList {
            Section {
                resultPanel
                if let submissionError {
                    Text(submissionError)
                        .foregroundStyle(PlatformColors.signal(.critical))
                        .fixedSize(horizontal: false, vertical: true)
                        .accessibilityIdentifier("scale-submission-error")
                }
            }
            Section {
                Text(definition.scaleDescription).chartMetadata()
                    .fixedSize(horizontal: false, vertical: true)
            }
            Section("Voci") {
                ForEach(definition.questions) { question in
                    Picker(selection: Binding<Int?>(
                        get: { draft.answers[question.id] },
                        set: { draft.answers[question.id] = $0 }
                    )) {
                        Text("Seleziona…").tag(nil as Int?)
                        ForEach(question.options, id: \.value) { option in
                            Text(option.label).tag(Optional(option.value))
                        }
                    } label: {
                        Text(question.text).inkRegister()
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    .pickerStyle(.menu)
                    .disabled(isSubmitting || hasAttemptedSubmission)
                    .padding(.vertical, 8)
                    .accessibilityIdentifier("scale-question-\(question.id)")
                }
            }
        }
    }

    private var resultPanel: some View {
        VStack(alignment: .leading, spacing: 12) {
            Label("Risultato in bozza", systemImage: "circle")
                .lumeRole(.recordRow, mac: .body.weight(.semibold)).foregroundStyle(PlatformColors.pencil)
            if let result {
                Text("\(result.score)/\(definition.maxScore)")
                    .lumeRole(.recordPerson, mac: .largeTitle.weight(.semibold))
                    .monospacedDigit()
                    .accessibilityIdentifier("scale-score")
                Text(result.interpretation).inkRegister()
                    .fixedSize(horizontal: false, vertical: true)
            } else {
                Text("Valutazione incompleta: selezionare esplicitamente tutte le risposte richieste.")
                    .lumeRole(.recordText, mac: .callout)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("scale-incomplete")
            }
        }
    }

    private var submitButton: some View {
        Button("Completa") {
            guard result != nil, !isSubmitting else { return }
            let submittedAnswers = draft.answers
            hasAttemptedSubmission = true
            isSubmitting = true
            Task { @MainActor in
                submissionError = await onSubmit(submittedAnswers)
                isSubmitting = false
                if submissionError == nil { dismiss() }
            }
        }
        .buttonStyle(.borderedProminent)
        .tint(PlatformColors.freshInk)
        .disabled(result == nil || isSubmitting)
        .accessibilityIdentifier("submit-scale-button")
    }
}
