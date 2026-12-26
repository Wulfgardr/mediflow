import CryptoKit
import Foundation
import MediFlowCore

@MainActor
protocol MobileVisitOnlineReading {
    var loginDigest: Data { get }
    func acquire(patientID: String, forImport: Bool) async throws -> MobileVisitDossier
}

@MainActor
struct MobileVisitOnlineAdapter: MobileVisitOnlineReading {
    private let makeClient: () -> HomeBasePatientsClient
    private let readFailed: (Error) -> Void
    let configuration: HomeBaseConnectionConfiguration
    let credentials: HomeBasePairedCredentials
    let sessionCookie: String
    let operatorID: String
    let scopeID: String
    let masterKey: SymmetricKey
    let isCurrent: () -> Bool
    var now: () -> Date = Date.init
    var loginDigest: Data { Data(SHA256.hash(data: Data(sessionCookie.utf8))) }

    init(configuration: HomeBaseConnectionConfiguration, credentials: HomeBasePairedCredentials,
         sessionCookie: String, operatorID: String, scopeID: String, masterKey: SymmetricKey,
         isCurrent: @escaping () -> Bool, now: @escaping () -> Date = Date.init,
         clientFactory: (() -> HomeBasePatientsClient)? = nil,
         readFailed: @escaping (Error) -> Void = { _ in }) {
        self.configuration = configuration
        self.credentials = credentials
        self.sessionCookie = sessionCookie
        self.operatorID = operatorID
        self.scopeID = scopeID
        self.masterKey = masterKey
        self.isCurrent = isCurrent
        self.now = now
        self.readFailed = readFailed
        self.makeClient = clientFactory ?? { HomeBasePatientsClient(configuration: configuration) }
    }

    func acquire(patientID: String, forImport: Bool) async throws -> MobileVisitDossier {
        do {
            return try await readDossier(patientID: patientID, forImport: forImport)
        } catch {
            if isCurrent(), !Task.isCancelled { readFailed(error) }
            throw error
        }
    }

    private func readDossier(patientID: String, forImport: Bool) async throws -> MobileVisitDossier {
        let started = now()
        try checkCurrent()
        let before = try await authority(patientID: patientID, forImport: forImport)
        try checkCurrent()
        let client = makeClient()
        let entries = try await client.fetchEntries(patientId: patientID, credentials: credentials,
            sessionCookie: sessionCookie, ambulatoryId: scopeID, limit: 100, fresh: true)
        try checkCurrent()
        let therapies = try await client.fetchTherapies(patientId: patientID, credentials: credentials,
            sessionCookie: sessionCookie, ambulatoryId: scopeID, limit: 100, fresh: true)
        try checkCurrent()
        let observations = !before.available.contains("network.replica.readonly-observations") ? nil
            : try await client.fetchObservations(patientId: patientID, credentials: credentials,
                sessionCookie: sessionCookie, ambulatoryId: scopeID, limit: 100, fresh: true)
        try checkCurrent()
        let checkups = !before.available.contains("network.replica.readonly-checkups") ? nil
            : try await client.fetchCheckups(patientId: patientID, credentials: credentials,
                sessionCookie: sessionCookie, ambulatoryId: scopeID, limit: 100, fresh: true)
        try checkCurrent()
        let after = try await authority(patientID: patientID, forImport: forImport)
        try checkCurrent()
        guard before.context == after.context, before.patient.version == after.patient.version,
              before.patient.updatedAt == after.patient.updatedAt, before.receivedAllergies == after.receivedAllergies,
              before.patient.allergies == after.patient.allergies,
              entries.allSatisfy({ $0.patientId == patientID && $0.version > 0 }),
              therapies.allSatisfy({ $0.patientId == patientID && $0.version > 0 }),
              Set(entries.map(\.id)).count == entries.count,
              Set(therapies.map(\.id)).count == therapies.count,
              observations?.allSatisfy({ $0.patientId == patientID && $0.version > 0 }) != false,
              checkups?.allSatisfy({ $0.patientId == patientID && $0.version > 0 }) != false,
              Set(observations?.map(\.id) ?? []).count == observations?.count ?? 0,
              Set(checkups?.map(\.id) ?? []).count == checkups?.count ?? 0,
              now() >= started, now().timeIntervalSince(started) < 86_400 else { throw MobileVisitError.changed }
        let patient = after.patient
        let profileText = [diagnoses(patient.diagnoses), patient.notes?.trimmedOrNil.map { "Note: \(field($0))" }]
            .compactMap { $0 }.joined(separator: "\n")
        var sections = [
            MobileVisitSection(id: "allergies", source: "patient.allergies",
                rows: [.init(id: patientID, version: patient.version, text: after.receivedAllergies
                    ? allergyText(patient.allergies) : MobileVisitAllergies.notReceivedText)]),
            MobileVisitSection(id: "therapies", source: "GET /api/v1/network/patients/{id}/therapies?limit=100",
                rows: therapies.filter { $0.deletedAt == nil }.map {
                    let status = $0.status == "active" ? "In corso" : PairedTherapyStatus(rawValue: $0.status)?.title ?? $0.status
                    return .init(id: $0.id, version: $0.version,
                                 text: "\(field($0.drugName)) · \(field($0.dosage)) · \(status)", therapyStatus: $0.status)
                }, receivedCount: therapies.count),
            MobileVisitSection(id: "profile", source: "GET /api/v1/network/patients/{id}",
                rows: [.init(id: patientID, version: patient.version, text: profileText)]),
            MobileVisitSection(id: "diary", source: "GET /api/v1/network/patients/{id}/entries?limit=100",
                rows: entries.filter { $0.deletedAt == nil }.map {
                    .init(id: $0.id, version: $0.version,
                          text: "\(ClinicalDatePresentation.timestamp.string(from: $0.date)) · \(field($0.title))\n\(field($0.content))")
                }, receivedCount: entries.count)
        ]
        if let observations {
            sections.append(.init(id: "observations", source: "GET /api/v1/network/patients/{id}/observations?limit=100",
                                  rows: values(observations), receivedCount: observations.count))
        }
        if let checkups {
            sections.append(.init(id: "checkups", source: "GET /api/v1/network/patients/{id}/checkups?limit=100",
                                  rows: due(checkups), receivedCount: checkups.count))
        }
        return MobileVisitDossier(id: UUID(), context: after.context,
            patientName: "\(patient.lastName) \(patient.firstName)", acquiredAt: started,
            expiresAt: started.addingTimeInterval(86_400), sections: sections,
            omissions: ["Documenti e allegati", observations == nil ? "Valori" : nil, checkups == nil ? "Controlli" : nil, "Prescrizioni"]
                .compactMap { $0 }, person: person(patient))
    }

    private func values(_ observations: [HomeBaseObservationSummary]) -> [MobileVisitSection.Row] {
        let current = observations.filter { $0.deletedAt == nil }.sorted { ($0.observedAt, $0.id) > ($1.observedAt, $1.id) }
        return Dictionary(grouping: current) { [$0.codeSystem, $0.code, $0.unitSystem, $0.unitCode] }.values
            .compactMap { series in
                guard let latest = series.first else { return nil }
                let previous = series.dropFirst().first.map { "Prima \(measure($0)), \(ClinicalDatePresentation.recordDay.string(from: $0.observedAt))" }
                return .init(id: latest.id, version: latest.version,
                             text: [latest.display.trimmedOrNil ?? latest.code, measure(latest), previous].compactMap { $0 }.joined(separator: "\n"),
                             date: latest.observedAt)
            }
            .sorted { ($0.date ?? .distantPast, $0.id) > ($1.date ?? .distantPast, $1.id) }
    }

    private func measure(_ observation: HomeBaseObservationSummary) -> String {
        [observation.value, ClinicalUnitDisplay.unit(observation.unitCode)].compactMap(\.trimmedOrNil).joined(separator: " ")
    }

    private func due(_ checkups: [HomeBaseCheckupSummary]) -> [MobileVisitSection.Row] {
        checkups.filter { $0.deletedAt == nil && $0.status != "completed" && $0.status != "cancelled" }
            .sorted { ($0.date, $0.id) < ($1.date, $1.id) }
            .map { checkup in
                let notes: String?
                switch PatientFieldCrypto.resolveStringField(checkup.notes, masterKey: masterKey) {
                case .absent: notes = nil
                case .locked: notes = "Nota non leggibile"
                case .plaintext(let text): notes = text.trimmedOrNil
                }
                return .init(id: checkup.id, version: checkup.version,
                             text: [checkup.title.trimmedOrNil ?? "Controllo", notes].compactMap { $0 }.joined(separator: "\n"), date: checkup.date)
            }
    }

    private func person(_ patient: HomeBasePatientDetail) -> MobileVisitPerson {
        var person = MobileVisitPerson(birthDate: patient.birthDate, birthDatePrecision: patient.birthDatePrecision,
            birthYear: patient.birthYear)
        var unreadable: [MobileVisitPerson.Contact] = []
        let contacts: [(MobileVisitPerson.Contact, String?, WritableKeyPath<MobileVisitPerson, String?>)] = [
            (.address, patient.address, \.address), (.phone, patient.phone, \.phone), (.caregiver, patient.caregiver, \.caregiver),
        ]
        for (contact, value, path) in contacts {
            switch PatientFieldCrypto.resolveStringField(value, masterKey: masterKey) {
            case .absent: break
            case .locked: unreadable.append(contact)
            case .plaintext(let text): person[keyPath: path] = text.trimmedOrNil
            }
        }
        person.unreadable = unreadable.isEmpty ? nil : unreadable
        return person
    }

    private func checkCurrent() throws {
        guard isCurrent(), !Task.isCancelled else { throw MobileVisitError.locked }
    }

    func context(patientID: String, archive: String) throws -> MobileVisitContext {
        MobileVisitContext(serverURL: try configuration.apiBaseURL().absoluteString,
            tlsPin: configuration.normalizedTLSPin, pairedClientID: credentials.clientId,
            pairedTokenDigest: Data(SHA256.hash(data: Data(credentials.clientToken.utf8))),
            archiveGeneration: archive, operatorID: operatorID, scopeID: scopeID, patientID: patientID)
    }

    private func authority(patientID: String, forImport: Bool) async throws
        -> (context: MobileVisitContext, patient: HomeBasePatientDetail, receivedAllergies: Bool, available: Set<String>) {
        try checkCurrent()
        let client = makeClient()
        let profile = try await client.fetchAccountProfile(credentials: credentials, sessionCookie: sessionCookie)
        try checkCurrent()
        let identity = try await client.fetchNetworkIdentity(credentials: credentials, sessionCookie: sessionCookie, ambulatoryId: scopeID)
        try checkCurrent()
        let capabilities = try await client.fetchNetworkCapabilities(credentials: credentials,
            sessionCookie: sessionCookie, ambulatoryId: scopeID)
        try checkCurrent()
        let available = Set(capabilities.capabilities.filter { $0.status == "available" }.map(\.key))
        guard profile.userId == operatorID, identity.operator.userId == operatorID,
              identity.scope.effectiveAmbulatoryId == scopeID,
              available.contains("network.replica.readonly-patients"),
              !forImport || (available.contains("network.replica.write-clinical-diary")) else {
            throw MobileVisitError.denied
        }
        let response = try await client.fetchPatientResponse(id: patientID, credentials: credentials,
            sessionCookie: sessionCookie, ambulatoryId: scopeID, fresh: true)
        try checkCurrent()
        let patient = response.detail
        let context = try context(patientID: patientID, archive: profile.archiveGeneration)
        guard context.isValid, patient.id == patientID, patient.ambulatoryId == scopeID,
              patient.deletedAt == nil, patient.version > 0 else { throw MobileVisitError.invalidContext }
        return (context, patient, response.receivedAllergies, available)
    }

    private func diagnoses(_ value: String?) -> String {
        let result: StructuredFieldRead<[ClinicalDiagnosis]>
        switch PatientFieldCrypto.resolveStructuredField(value, masterKey: masterKey) {
        case .absent: result = .absent
        case .locked: result = .unreadable
        case .plaintext(let text): result = DiagnosesCodec.decodeResult(text)
        }
        switch result {
        case .absent: return "Nessuna diagnosi registrata"
        case .unreadable: return "Diagnosi non leggibili"
        case .present(let values): return values.map(\.displayText).joined(separator: "\n")
        }
    }

    private func allergyText(_ value: String?) -> String {
        let result: StructuredFieldRead<[PatientAllergy]>
        switch PatientFieldCrypto.resolveStructuredField(value, masterKey: masterKey) {
        case .absent: result = .absent
        case .locked: result = .unreadable
        case .plaintext(let text): result = PatientAllergiesCodec.decodeResult(text)
        }
        switch result {
        case .absent: return MobileVisitAllergies.noneText
        case .unreadable: return MobileVisitAllergies.unreadableText
        case .present(let allergies):
            return PatientAllergiesCodec.summary(allergies)
        }
    }

    private func field(_ value: String?) -> String {
        switch PatientFieldCrypto.resolveStringField(value, masterKey: masterKey) {
        case .absent: return "Non presente nella fonte acquisita"
        case .locked: return "Non disponibile: campo non decifrabile"
        case .plaintext(let text): return text.isEmpty ? "Vuoto nella fonte acquisita" : text
        }
    }
}

extension PatientAllergiesCodec {
    static func summary(_ allergies: [PatientAllergy]) -> String {
        let severity = ["mild": "Lieve", "moderate": "Moderata", "severe": "Grave"]
        return allergies.map { allergy in
            [allergy.displayText, allergy.reaction, allergy.severity.flatMap { severity[$0] }]
                .compactMap { $0?.trimmedOrNil }.joined(separator: " · ")
        }.joined(separator: "\n")
    }
}
