import CryptoKit
import XCTest
@testable import MediFlowAppleShared

final class PairedPatientsWorkspaceModelS6Tests: XCTestCase {
    func testServiceTransitionSendsOneRequestWithEveryChildVersion() async throws {
        let patient = detail(id: "p1")
        let prescribedAt = Date(timeIntervalSince1970: 1_750_000_000)
        let source = S6MockDataSource(
            details: ["p1": patient],
            services: [
                service(id: "rx1", date: prescribedAt, status: "booked", version: 4),
            ],
            serviceItems: [
                item(id: "i1", prescriptionId: "rx1", ordinal: 1, status: "booked", version: 10),
                item(id: "i2", prescriptionId: "rx1", ordinal: 2, status: "booked", version: 11),
            ]
        )
        let model = await makeModel(source: source)
        await model.configurePairedOnlineForTests(selectedPatient: patient)
        await model.loadSelectedPatientServicePrescriptions()

        guard let prescription = await model.servicePrescriptions.first else {
            return XCTFail("expected loaded prescription")
        }
        await model.performServicePrescription(prescription)

        let serviceUpdate = await source.lastServiceUpdate
        XCTAssertEqual(serviceUpdate?.id, "rx1")
        XCTAssertEqual(serviceUpdate?.payload.version, 4)
        XCTAssertEqual(serviceUpdate?.payload.status, "performed")
        XCTAssertEqual(serviceUpdate?.payload.items, [
            HomeBaseServicePrescriptionCascadeItem(id: "i1", version: 10),
            HomeBaseServicePrescriptionCascadeItem(id: "i2", version: 11),
        ])
        let itemUpdates = await source.itemUpdates
        XCTAssertTrue(itemUpdates.isEmpty, "le voci cambiano stato nella richiesta della prescrizione")
    }

    func testServiceAndProstheticGuardsRequireOnlineAndAllowedState() async {
        let patient = detail(id: "p1")
        let model = await makeModel(source: S6MockDataSource(details: ["p1": patient]))
        let performed = service(id: "rx1", date: Date(), status: "performed", version: 1)
        let tested = prosthetic(id: "pt1", status: "tested", version: 1)

        await model.configurePairedOnlineForTests(selectedPatient: patient)
        let canCancelPerformed = await model.canCancelServicePrescription(performed)
        let canTestTested = await model.canTestProstheticPrescription(tested)
        XCTAssertFalse(canCancelPerformed)
        XCTAssertFalse(canTestTested)
        await model.clearPairing()
        let canCreateServiceOffline = await model.canCreateServicePrescription
        let canExportOffline = await model.canPrepareFHIRExport
        XCTAssertFalse(canCreateServiceOffline)
        XCTAssertFalse(canExportOffline)
    }

    /// La decisione WUL-800 sta in docs/domain/clinical-status-transitions.json ed
    /// è letta anche dai test del server: Swift non può divergere senza che un test lo dica.
    private func decidedTransitions(_ entity: String) throws -> [String: Set<String>] {
        var root = URL(fileURLWithPath: #filePath)
        for _ in 0..<5 { root.deleteLastPathComponent() }
        let data = try Data(contentsOf: root.appendingPathComponent("docs/domain/clinical-status-transitions.json"))
        let json = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        let table = try XCTUnwrap(json[entity] as? [String: [String]])
        return table.mapValues(Set.init)
    }

    func testCheckupStatusChoicesFollowTheDecidedTable() throws {
        let decided = try decidedTransitions("checkup")
        XCTAssertEqual(Set(decided.keys), Set(PairedCheckupStatus.allCases.map(\.rawValue)))
        for status in PairedCheckupStatus.allCases {
            let offered = Set(status.allowedTargets.map(\.rawValue)).subtracting([status.rawValue])
            XCTAssertEqual(offered, decided[status.rawValue], status.rawValue)
            XCTAssertTrue(status.allowedTargets.contains(status), "restare nello stesso stato è ammesso")
        }
    }

    func testTherapyStatusChoicesFollowTheDecidedTable() throws {
        let decided = try decidedTransitions("therapy")
        XCTAssertEqual(Set(decided.keys), Set(PairedTherapyStatus.allCases.map(\.rawValue)))
        for status in PairedTherapyStatus.allCases {
            let offered = Set(status.allowedTargets.map(\.rawValue)).subtracting([status.rawValue])
            XCTAssertEqual(offered, decided[status.rawValue], status.rawValue)
            XCTAssertTrue(status.allowedTargets.contains(status), "restare nello stesso stato è ammesso")
        }
    }

    func testEditingACompletedTherapyOffersOnlyReachableStatesAndReactivatingDropsTheOldEnd() async {
        let patient = detail(id: "p1")
        let model = await makeModel(source: S6MockDataSource(details: ["p1": patient]))
        await model.configurePairedOnlineForTests(selectedPatient: patient)
        await model.startEditingTherapy(therapy(id: "t1", status: "completed", endDate: Date(timeIntervalSince1970: 1_780_000_000)))
        let options = await model.editTherapyStatusOptions
        XCTAssertEqual(options, [.active, .completed])
        let hadEnd = await model.editTherapyHasEndDate
        XCTAssertTrue(hadEnd)
        await MainActor.run { model.editTherapyStatus = .active }
        let keepsEnd = await model.editTherapyHasEndDate
        XCTAssertFalse(keepsEnd, "la data di conclusione non diventa una fine programmata")
        await MainActor.run { model.editTherapyStatus = .completed }
        let restored = await (model.editTherapyHasEndDate, model.editTherapyEndDate)
        XCTAssertTrue(restored.0, "tornando a Conclusa la data salvata ritorna")
        XCTAssertEqual(restored.1, Date(timeIntervalSince1970: 1_780_000_000))
    }

    func testChoosingNoneUnlinksTheDiagnosisWithExplicitNulls() async throws {
        let body = try await editedTherapyBody(savedCode: "5A11", savedName: "Diabete sintetico") { model in
            model.editTherapyDiagnosisCode = ""
        }
        XCTAssertTrue(body["diagnosisCode"] is NSNull)
        XCTAssertTrue(body["diagnosisName"] is NSNull)
    }

    func testSwitchingDiagnosisSendsTheNewCodeWithoutNulls() async throws {
        let body = try await editedTherapyBody(savedCode: "5A11", savedName: "Diabete sintetico") { model in
            model.editTherapyDiagnosisCode = "BA00"
        }
        XCTAssertEqual(body["diagnosisCode"] as? String, "BA00")
        XCTAssertFalse(body["diagnosisName"] is NSNull)
    }

    func testEditingOnlyTheDoseKeepsAnUncataloguedDiagnosisLinked() async throws {
        let body = try await editedTherapyBody(savedCode: "XX-STORICO", savedName: "Diagnosi storica") { model in
            model.editTherapyDosage = "2 cp"
        }
        XCTAssertEqual(body["dosage"] as? String, "2 cp")
        XCTAssertEqual(body["diagnosisCode"] as? String, "XX-STORICO")
        XCTAssertFalse(body.keys.contains("diagnosisName"))
    }

    func testEditingATherapyWithoutDiagnosisOmitsBothFields() async throws {
        let body = try await editedTherapyBody(savedCode: nil, savedName: nil) { model in
            model.editTherapyStatus = .suspended
        }
        XCTAssertEqual(body["status"] as? String, "suspended")
        XCTAssertFalse(body.keys.contains("diagnosisCode"))
        XCTAssertFalse(body.keys.contains("diagnosisName"))
    }

    func testHistoricalNameOnlyDiagnosisCanBeUnlinkedOrKept() async throws {
        let unlinked = try await editedTherapyBody(savedCode: nil, savedName: "Diagnosi storica") { model in
            XCTAssertEqual(model.editTherapyDiagnosisChoices.map(\.label), ["Diagnosi storica"])
            model.editTherapyDiagnosisCode = ""
        }
        XCTAssertTrue(unlinked["diagnosisCode"] is NSNull)
        XCTAssertTrue(unlinked["diagnosisName"] is NSNull)
        let kept = try await editedTherapyBody(savedCode: nil, savedName: "Diagnosi storica") { model in
            model.editTherapyDosage = "2 cp"
        }
        XCTAssertEqual(kept["dosage"] as? String, "2 cp")
        XCTAssertFalse(kept.keys.contains("diagnosisCode"))
        XCTAssertFalse(kept.keys.contains("diagnosisName"))
    }

    func testHistoricalCodeOnlyDiagnosisOffersNoneWithAnEmptyDiagnosisList() async throws {
        let body = try await editedTherapyBody(savedCode: "XX-STORICO", savedName: nil) { model in
            XCTAssertEqual(model.editTherapyDiagnosisChoices.map(\.tag), ["XX-STORICO"])
            model.editTherapyDiagnosisCode = ""
        }
        XCTAssertTrue(body["diagnosisCode"] is NSNull)
        XCTAssertTrue(body["diagnosisName"] is NSNull)
    }

    func testClearingPayloadIgnoresStaleDiagnosisValues() throws {
        let data = try JSONEncoder().encode(HomeBaseTherapyUpdatePayload(version: 2, diagnosisCode: "5A11", diagnosisName: "Diabete sintetico", clearsDiagnosis: true))
        let body = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        XCTAssertTrue(body["diagnosisCode"] is NSNull)
        XCTAssertTrue(body["diagnosisName"] is NSNull)
        let partial = try JSONEncoder().encode(HomeBaseTherapyUpdatePayload(version: 2, dosage: "1 cp"))
        let partialBody = try XCTUnwrap(JSONSerialization.jsonObject(with: partial) as? [String: Any])
        XCTAssertFalse(partialBody.keys.contains("diagnosisCode"))
        XCTAssertFalse(partialBody.keys.contains("diagnosisName"))
    }

    private func editedTherapyBody(
        savedCode: String?,
        savedName: String?,
        edit: @MainActor @Sendable (PairedPatientsWorkspaceModel) -> Void
    ) async throws -> [String: Any] {
        let patient = detail(id: "p1")
        let source = S6MockDataSource(details: ["p1": patient])
        let model = await makeModel(source: source)
        await model.configurePairedOnlineForTests(masterKey: Self.operatorKey, selectedPatient: patient)
        await model.startEditingTherapy(therapy(id: "t3", status: "active", endDate: nil, diagnosisCode: savedCode, diagnosisName: savedName))
        await MainActor.run { edit(model) }
        await model.updateEditingTherapy()
        let captured = await source.lastTherapyUpdatePayload
        let payload = try XCTUnwrap(captured)
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .iso8601
        let data = try encoder.encode(payload)
        return try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
    }

    func testCompletingAheadOfAPlannedEndProposesToday() async {
        let patient = detail(id: "p1")
        let model = await makeModel(source: S6MockDataSource(details: ["p1": patient]))
        await model.configurePairedOnlineForTests(selectedPatient: patient)
        await model.startEditingTherapy(therapy(id: "t2", status: "active", endDate: Date().addingTimeInterval(60 * 86_400)))
        await MainActor.run { model.editTherapyStatus = .completed }
        let end = await model.editTherapyEndDate
        XCTAssertLessThanOrEqual(end, Date())
    }

    func testProstheticCollaudoIsOfferedOnlyWhereTheDecidedTableAllowsIt() async throws {
        let decided = try decidedTransitions("prostheticPrescription")
        XCTAssertEqual(Set(decided.keys), Set(PairedProstheticPrescriptionStatus.allCases.map(\.rawValue)))
        let patient = detail(id: "p1")
        let model = await makeModel(source: S6MockDataSource(details: ["p1": patient]))
        await model.configurePairedOnlineForTests(selectedPatient: patient)
        for status in PairedProstheticPrescriptionStatus.allCases {
            XCTAssertEqual(Set(status.allowedTargets.map(\.rawValue)), decided[status.rawValue], status.rawValue)
            let canTest = await model.canTestProstheticPrescription(prosthetic(id: "pt-\(status.rawValue)", status: status.rawValue, version: 1))
            XCTAssertEqual(canTest, decided[status.rawValue]?.contains("tested") == true, status.rawValue)
        }
    }

    func testEditingACompletedCheckupNeverOffersCancelled() async {
        let patient = detail(id: "p1")
        let model = await makeModel(source: S6MockDataSource(details: ["p1": patient]))
        await model.configurePairedOnlineForTests(selectedPatient: patient)
        await model.startEditingCheckup(checkup(id: "c1", status: "completed"))
        let options = await model.editCheckupStatusOptions
        XCTAssertEqual(options, [.pending, .completed])
        await model.cancelEditingCheckup()
        let resetOptions = await model.editCheckupStatusOptions
        XCTAssertEqual(resetOptions, PairedCheckupStatus.allCases)
    }

    func testServicePrescriptionActionsAreStepsInsideTheDecidedTable() async throws {
        let decided = try decidedTransitions("servicePrescription")
        let patient = detail(id: "p1")
        let model = await makeModel(source: S6MockDataSource(details: ["p1": patient]))
        await model.configurePairedOnlineForTests(selectedPatient: patient)
        for from in PairedServicePrescriptionStatus.allCases {
            let prescription = service(id: "rx-\(from.rawValue)", date: Date(), status: from.rawValue, version: 1)
            let offered: [(Bool, PairedServicePrescriptionStatus)] = [
                (await model.canBookServicePrescription(prescription), .booked),
                (await model.canPerformServicePrescription(prescription), .performed),
                (await model.canReceiveReportServicePrescription(prescription), .reportReceived),
                (await model.canCancelServicePrescription(prescription), .cancelled),
            ]
            for (isOffered, to) in offered where isOffered {
                XCTAssertTrue(decided[from.rawValue, default: []].contains(to.rawValue), "\(from.rawValue) -> \(to.rawValue)")
            }
        }
    }

    func testCreatePayloadsUseWebDefaultWireValues() async {
        let patient = detail(id: "p1")
        let source = S6MockDataSource(details: ["p1": patient])
        let model = await makeModel(source: source)
        await model.configurePairedOnlineForTests(masterKey: Self.operatorKey, selectedPatient: patient)
        await MainActor.run {
            model.newServiceName = "Prestazione sintetica"
            model.newProstheticDescription = "Ausilio sintetico"
        }

        await model.createServicePrescriptionForSelectedPatient()
        await model.createProstheticPrescriptionForSelectedPatient()

        let servicePayload = await source.lastServiceCreatePayload
        let itemPayload = await source.lastServiceItemCreatePayload
        let prostheticPayload = await source.lastProstheticCreatePayload
        XCTAssertEqual(servicePayload?.status, "prescribed")
        XCTAssertEqual(servicePayload?.category, "visit")
        XCTAssertEqual(servicePayload?.priority, "routine")
        XCTAssertEqual(servicePayload?.source, "manual")
        XCTAssertEqual(itemPayload?.status, "prescribed")
        XCTAssertEqual(itemPayload?.category, "visit")
        XCTAssertEqual(prostheticPayload?.status, "prescribed")
        XCTAssertEqual(prostheticPayload?.category, "standard")
        XCTAssertEqual(prostheticPayload?.source, "manual")
    }

    func testPrescriptionCreatesSealEveryClassifiedFieldAndReadsOpenWebAndHistoricalValues() async throws {
        let patient = detail(id: "p1")
        let source = S6MockDataSource(details: ["p1": patient])
        let model = await makeModel(source: source)
        await model.configurePairedOnlineForTests(masterKey: Self.operatorKey, selectedPatient: patient)
        await MainActor.run {
            model.newServiceName = "Prestazione sintetica"
            model.newServiceClinicalQuestion = "Quesito sintetico"
            model.newServiceProvider = "Erogatore sintetico"
            model.newServiceOutcomeNote = "Esito sintetico"
            model.newServiceRequestReference = "Riferimento sintetico"
            model.newServiceDocumentRefs = "Documento sintetico"
            model.newServiceNotes = "Nota sintetica"
            model.newProstheticDescription = "Ausilio sintetico"
            model.newProstheticMeasures = "Misure sintetiche"
            model.newProstheticClinicalReason = "Motivo sintetico"
            model.newProstheticRegionalPrescriptionId = "Pratica sintetica"
            model.newProstheticSupplier = "Fornitore sintetico"
            model.newProstheticCollaudoOutcome = "Collaudo sintetico"
            model.newProstheticDocumentRefs = "Documento protesico sintetico"
            model.newProstheticNotes = "Nota protesica sintetica"
        }
        await model.createServicePrescriptionForSelectedPatient()
        await model.createProstheticPrescriptionForSelectedPatient()

        let recordedService = await source.lastServiceCreatePayload
        let recordedItem = await source.lastServiceItemCreatePayload
        let recordedProsthetic = await source.lastProstheticCreatePayload
        let servicePayload = try XCTUnwrap(recordedService)
        let itemPayload = try XCTUnwrap(recordedItem)
        let prostheticPayload = try XCTUnwrap(recordedProsthetic)
        let sent: [(String?, String)] = [
            (servicePayload.serviceName, "Prestazione sintetica"), (servicePayload.clinicalQuestion, "Quesito sintetico"),
            (servicePayload.provider, "Erogatore sintetico"), (servicePayload.outcomeNote, "Esito sintetico"),
            (servicePayload.requestReference, "Riferimento sintetico"), (servicePayload.documentRefs, "Documento sintetico"),
            (servicePayload.notes, "Nota sintetica"), (itemPayload.serviceName, "Prestazione sintetica"), (itemPayload.outcomeNote, "Esito sintetico"),
            (prostheticPayload.description, "Ausilio sintetico"), (prostheticPayload.measures, "Misure sintetiche"),
            (prostheticPayload.clinicalReason, "Motivo sintetico"), (prostheticPayload.regionalPrescriptionId, "Pratica sintetica"),
            (prostheticPayload.supplier, "Fornitore sintetico"), (prostheticPayload.collaudoOutcome, "Collaudo sintetico"),
            (prostheticPayload.documentRefs, "Documento protesico sintetico"), (prostheticPayload.notes, "Nota protesica sintetica"),
        ]
        for (value, plain) in sent {
            let sealed = try XCTUnwrap(value)
            XCTAssertTrue(CryptoService.isCiphertext(sealed), "\(plain) left the device unsealed")
            XCTAssertEqual(PatientFieldCrypto.decryptStringField(sealed, masterKey: Self.operatorKey), plain)
        }

        let reader = S6MockDataSource(
            details: ["p1": patient],
            services: [sealedService(id: "rx-sealed"), service(id: "rx-plain", date: Date(timeIntervalSince1970: 1_700_000_000), status: "prescribed", version: 1)],
            serviceItems: [sealedItem(id: "i-sealed", prescriptionId: "rx-sealed")],
            prosthetics: [sealedProsthetic(id: "pt-sealed"), prosthetic(id: "pt-plain", status: "prescribed", version: 1)]
        )
        let readerModel = await makeModel(source: reader)
        await readerModel.configurePairedOnlineForTests(masterKey: Self.operatorKey, selectedPatient: patient)
        await readerModel.loadSelectedPatientServicePrescriptions()
        await readerModel.loadSelectedPatientProstheticPrescriptions()
        let services = await readerModel.servicePrescriptions
        let items = await readerModel.servicePrescriptionItems
        let prosthetics = await readerModel.prostheticPrescriptions
        XCTAssertEqual(services.first { $0.id == "rx-sealed" }?.serviceName, "Prestazione sigillata")
        XCTAssertEqual(services.first { $0.id == "rx-sealed" }?.notes, "Nota sigillata")
        XCTAssertEqual(services.first { $0.id == "rx-plain" }?.serviceName, "Visita cardiologica")
        XCTAssertEqual(items.first { $0.id == "i-sealed" }?.serviceName, "Voce sigillata")
        XCTAssertEqual(prosthetics.first { $0.id == "pt-sealed" }?.description, "Ausilio sigillato")
        XCTAssertEqual(prosthetics.first { $0.id == "pt-sealed" }?.supplier, "Fornitore sigillato")
        XCTAssertEqual(prosthetics.first { $0.id == "pt-plain" }?.description, "Ausilio")
        let shown = services.map { $0.serviceName } + items.map { $0.serviceName } + prosthetics.map { $0.description }
        XCTAssertFalse(shown.contains { CryptoService.isCiphertext($0) })
    }

    func testPrescriptionCreateWithoutOperatorKeySendsNothing() async {
        let patient = detail(id: "p1")
        let source = S6MockDataSource(details: ["p1": patient])
        let model = await makeModel(source: source)
        await model.configurePairedOnlineForTests(selectedPatient: patient)
        await MainActor.run {
            model.newServiceName = "Prestazione sintetica"
            model.newProstheticDescription = "Ausilio sintetico"
        }
        await model.createServicePrescriptionForSelectedPatient()
        await model.createProstheticPrescriptionForSelectedPatient()
        let service = await source.lastServiceCreatePayload
        let prosthetic = await source.lastProstheticCreatePayload
        XCTAssertNil(service)
        XCTAssertNil(prosthetic)
    }

    func testFHIRExportValidationBranches() async throws {
        let patient = detail(id: "p1")
        let errorModel = await makeModel(source: S6MockDataSource(details: ["p1": patient], validation: Self.validation(errors: 2)))
        await errorModel.configurePairedOnlineForTests(selectedPatient: patient)
        await errorModel.prepareFHIRExport()
        let errorURL = await errorModel.patientFHIRExportURL
        let errorStatus = await errorModel.statusMessage
        XCTAssertNil(errorURL)
        XCTAssertEqual(errorStatus, "Export FHIR bloccato: 2 errori del controllo locale da correggere.")

        let warningModel = await makeModel(source: S6MockDataSource(details: ["p1": patient], validation: Self.validation(warnings: 3)))
        await warningModel.configurePairedOnlineForTests(selectedPatient: patient)
        await warningModel.prepareFHIRExport()
        let pendingWarning = await warningModel.pendingFHIRWarningValidation
        let warningURLBeforeConfirm = await warningModel.patientFHIRExportURL
        XCTAssertNotNil(pendingWarning)
        XCTAssertNil(warningURLBeforeConfirm)
        await warningModel.prepareFHIRExport(confirmWarnings: true)
        let warningURLAfterConfirm = await warningModel.patientFHIRExportURL
        XCTAssertNotNil(warningURLAfterConfirm)

        let cleanModel = await makeModel(source: S6MockDataSource(details: ["p1": patient], validation: Self.validation()))
        await cleanModel.configurePairedOnlineForTests(selectedPatient: patient)
        await cleanModel.prepareFHIRExport()
        let exportURL = await cleanModel.patientFHIRExportURL
        let url = try XCTUnwrap(exportURL)
        XCTAssertEqual(url.lastPathComponent, "patient-zcase-xdemo-fhir.json")
        XCTAssertTrue(FileManager.default.fileExists(atPath: url.path))
    }

    func testOldServerReturnReadsUnderTheSessionEveryTimeAndKeepsADraft() async {
        let patient = detail(id: "p1")
        let source = S6MockDataSource(details: ["p1": patient])
        let model = await makeModel(source: source)
        await model.configurePairedOnlineForTests(selectedPatient: patient)

        let first = await model.checkNetworkRevisionOnForeground()
        let afterFirst = await (source.fetchPatientCount, source.listReadCount)
        let status = await model.statusMessage
        XCTAssertTrue(first); XCTAssertEqual(afterFirst.0, 1); XCTAssertEqual(afterFirst.1, 1)
        XCTAssertEqual(status, "Dati aggiornati dal computer.")
        let second = await model.checkNetworkRevisionOnForeground()
        let afterSecond = await (source.fetchPatientCount, source.listReadCount)
        XCTAssertTrue(second); XCTAssertEqual(afterSecond.0, 2); XCTAssertEqual(afterSecond.1, 2)
        await MainActor.run { model.newEntryTitle = "Titolo sintetico" }
        let withDraft = await model.checkNetworkRevisionOnForeground()
        let afterDraft = await (source.fetchPatientCount, source.listReadCount)
        let title = await model.newEntryTitle
        XCTAssertTrue(withDraft); XCTAssertEqual(afterDraft.0, 2); XCTAssertEqual(afterDraft.1, 3)
        XCTAssertEqual(title, "Titolo sintetico")
    }

    @MainActor
    func testProfileRecoveryBelongsToWorkspaceAcrossSettingsRemounts() async {
        let source = S6MockDataSource(details: [:], profileError: .transport(.timeout))
        let workspace = makeModel(source: source)
        workspace.serverURL = "https://localhost:3443"
        await workspace.configurePairedOnlineForTests(operatorId: "operator-1")
        let firstMount = workspace.settingsProfileModel
        await firstMount.load(identity: workspace.operatorIdentity)
        firstMount.displayName = "Bozza conservata"
        await firstMount.save(identity: workspace.operatorIdentity)
        let remount = workspace.settingsProfileModel
        XCTAssertTrue(firstMount === remount)
        await remount.load(identity: workspace.operatorIdentity)
        await remount.save(identity: workspace.operatorIdentity)
        let reads = await source.profileReadCount
        let writes = await source.profileWriteCount
        XCTAssertEqual(reads, 1)
        XCTAssertEqual(writes, 1)
        XCTAssertTrue(remount.requiresRead)
        XCTAssertEqual(remount.displayName, "Bozza conservata")
        await remount.read(identity: workspace.operatorIdentity)
        XCTAssertFalse(remount.requiresRead)
    }

    @MainActor
    func testProfileIdentityOwnerAcceptsScopeChangeButRejectsRetiredAuthority() async {
        let source = S6MockDataSource(details: [:])
        let workspace = makeModel(source: source)
        workspace.serverURL = "https://localhost:3443"
        await workspace.configurePairedOnlineForTests(operatorId: "operator-1")
        let authority = workspace.nativeOperatorConnection!.accountIdentity
        let profile = HomeBaseAccountProfile(userId: "operator-1", username: ["synthetic", "profile"].joined(separator: "-"),
            displayName: "Nome host", ambulatoryName: "Studio host", profileVersion: "opaque", archiveGeneration: "synthetic-generation")
        workspace.ambulatoryId = "other-scope"
        workspace.noteProfileUpdated(profile, connection: authority)
        XCTAssertEqual(workspace.operatorIdentity?.displayName, "Nome host")
        workspace.serverURL = "https://127.0.0.1:3444"
        workspace.noteProfileUpdated(profile, connection: authority)
        XCTAssertNil(workspace.operatorIdentity)
    }

    @MainActor
    private func makeModel(source: S6MockDataSource) -> PairedPatientsWorkspaceModel {
        let suiteName = "PairedPatientsWorkspaceModelS6Tests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        let pairedStore = HomeBasePairedStore(
            userDefaults: defaults,
            keychainReader: { _, _ in .success(nil) },
            keychainWriter: { _, _, _ in .success(()) },
            keychainDeleter: { _, _ in .success(()) }
        )
        let cacheDirectory = FileManager.default.temporaryDirectory
            .appendingPathComponent("PairedPatientsWorkspaceModelS6Tests-\(UUID().uuidString)", isDirectory: true)
        let cacheStore = HomeBasePatientCacheStore(
            cacheDirectory: cacheDirectory,
            keyProvider: { SymmetricKey(data: Data(repeating: 9, count: 32)) }
        )
        return PairedPatientsWorkspaceModel(
            pairedStore: pairedStore,
            cacheStore: cacheStore,
            dataSourceFactory: { _ in source }
        )
    }
}

actor S6MockDataSource: HomeBasePatientsDataSource {
    struct ServiceUpdate {
        let id: String
        let payload: HomeBaseServicePrescriptionUpdatePayload
    }

    struct ItemUpdate {
        let id: String
        let payload: HomeBaseServicePrescriptionItemUpdatePayload
    }

    private let details: [String: HomeBasePatientDetail]
    private var services: [HomeBaseServicePrescriptionSummary]
    private var serviceItems: [HomeBaseServicePrescriptionItemSummary]
    private let prosthetics: [HomeBaseProstheticPrescriptionSummary]
    private let validationResponse: HomeBaseValidatePatientExportResponse
    private let scopedCheckups: [HomeBaseCheckupSummary]
    private let scopedEntries: [HomeBaseEntrySummary]
    private let capabilities: [NetworkCapability]
    private let shouldFail: Bool
    private let ambulatories: [NetworkAmbulatorySummary]
    private let ambulatoryMutationError: HomeBaseClientError?
    private let profileError: HomeBaseClientError?
    private let aiRuntime: HomeBaseNetworkAiRuntimeSummary?
    private(set) var lastServiceUpdate: ServiceUpdate?
    private(set) var itemUpdates: [ItemUpdate] = []
    private(set) var lastServiceCreatePayload: HomeBaseServicePrescriptionCreatePayload?
    private(set) var lastTherapyUpdatePayload: HomeBaseTherapyUpdatePayload?
    private(set) var lastServiceItemCreatePayload: HomeBaseServicePrescriptionItemCreatePayload?
    private(set) var lastProstheticCreatePayload: HomeBaseProstheticPrescriptionCreatePayload?
    private(set) var fetchPatientCount = 0
    private(set) var listReadCount = 0
    private(set) var fetchAmbulatoriesCount = 0
    private(set) var createAmbulatoryCount = 0
    private(set) var fetchAiRuntimeStatusCount = 0

    init(
        details: [String: HomeBasePatientDetail],
        services: [HomeBaseServicePrescriptionSummary] = [],
        serviceItems: [HomeBaseServicePrescriptionItemSummary] = [],
        prosthetics: [HomeBaseProstheticPrescriptionSummary] = [],
        validation: HomeBaseValidatePatientExportResponse = PairedPatientsWorkspaceModelS6Tests.validation(),
        scopedCheckups: [HomeBaseCheckupSummary] = [],
        scopedEntries: [HomeBaseEntrySummary] = [],
        capabilities: [NetworkCapability] = [],
        shouldFail: Bool = false,
        ambulatories: [NetworkAmbulatorySummary] = [],
        ambulatoryMutationError: HomeBaseClientError? = nil,
        profileError: HomeBaseClientError? = nil,
        aiRuntime: HomeBaseNetworkAiRuntimeSummary? = nil
    ) {
        self.details = details
        self.services = services
        self.serviceItems = serviceItems
        self.prosthetics = prosthetics
        self.validationResponse = validation
        self.scopedCheckups = scopedCheckups
        self.scopedEntries = scopedEntries
        self.capabilities = capabilities
        self.shouldFail = shouldFail
        self.ambulatories = ambulatories
        self.ambulatoryMutationError = ambulatoryMutationError
        self.profileError = profileError
        self.aiRuntime = aiRuntime
    }

    func login(username: String?, password: String, credentials: HomeBasePairedCredentials) async throws -> HomeBaseLoginResult {
        HomeBaseLoginResult(sessionCookie: "sid=test", encryptedMasterKey: nil, salt: nil)
    }

    func changePin(
        currentPin: String, newPin: String, encryptedMasterKey: String, salt: String,
        credentials: HomeBasePairedCredentials, sessionCookie: String
    ) async throws -> HomeBaseMutationAcknowledgement {
        return HomeBaseMutationAcknowledgement(success: true)
    }

    func logout(
        credentials: HomeBasePairedCredentials, sessionCookie: String
    ) async throws -> HomeBaseMutationAcknowledgement {
        HomeBaseMutationAcknowledgement(success: true)
    }

    var accountProfile = HomeBaseAccountProfile(userId: "operator-1", username: ["synthetic", "profile"].joined(separator: "-"),
        displayName: "Dott. Zsample", ambulatoryName: "Centro Salute",
        profileVersion: "opaque-initial", archiveGeneration: "synthetic-generation")
    var profileReadCount = 0
    var profileWriteCount = 0
    var profileReadError: HomeBaseClientError?
    var profileWriteError: HomeBaseClientError?
    var profileDelay: CheckedContinuation<Void, Never>?
    var holdProfileResponse = false
    var holdProfileRead = false
    var profileReadDelay: CheckedContinuation<Void, Never>?

    func configureProfile(error: HomeBaseClientError? = nil, hold: Bool = false) {
        profileWriteError = error
        holdProfileResponse = hold
    }
    func configureProfileRead(error: HomeBaseClientError? = nil, hold: Bool = false) {
        profileReadError = error
        holdProfileRead = hold
    }
    func releaseProfileRead() { profileReadDelay?.resume(); profileReadDelay = nil }
    func releaseProfile() { profileDelay?.resume(); profileDelay = nil }
    func fetchAccountProfile(credentials: HomeBasePairedCredentials, sessionCookie: String) async throws -> HomeBaseAccountProfile {
        profileReadCount += 1
        if holdProfileRead { await withCheckedContinuation { profileReadDelay = $0 } }
        if let profileReadError { throw profileReadError }
        return accountProfile
    }
    func updateProfile(
        expectedVersion: String, displayName: String?, ambulatoryName: String?, archiveGeneration: String,
        credentials: HomeBasePairedCredentials, sessionCookie: String
    ) async throws -> HomeBaseAccountProfile {
        profileWriteCount += 1
        if holdProfileResponse { await withCheckedContinuation { profileDelay = $0 } }
        if let error = profileWriteError ?? profileError { throw error }
        guard expectedVersion == accountProfile.profileVersion, archiveGeneration == accountProfile.archiveGeneration else {
            throw HomeBaseClientError.profileVersionConflict(accountProfile)
        }
        let normalizedName = displayName?.trimmingCharacters(in: .whitespacesAndNewlines)
        let normalizedClinic = ambulatoryName?.trimmingCharacters(in: .whitespacesAndNewlines)
        accountProfile = HomeBaseAccountProfile(userId: "operator-1", username: ["synthetic", "profile"].joined(separator: "-"),
            displayName: normalizedName?.isEmpty == false ? normalizedName : nil,
            ambulatoryName: normalizedClinic?.isEmpty == false ? normalizedClinic : nil,
            profileVersion: "opaque-updated", archiveGeneration: archiveGeneration, changed: true)
        return accountProfile
    }

    func createAmbulatory(
        payload: HomeBaseAmbulatoryCreatePayload,
        credentials: HomeBasePairedCredentials, sessionCookie: String
    ) async throws -> HomeBaseAmbulatoryMutationResponse {
        if let ambulatoryMutationError { throw ambulatoryMutationError }
        createAmbulatoryCount += 1
        return HomeBaseAmbulatoryMutationResponse(success: true, id: payload.id ?? "amb", version: 1)
    }

    func updateAmbulatory(
        id: String, payload: HomeBaseAmbulatoryUpdatePayload,
        credentials: HomeBasePairedCredentials, sessionCookie: String
    ) async throws -> HomeBaseAmbulatoryMutationResponse {
        if let ambulatoryMutationError { throw ambulatoryMutationError }
        return HomeBaseAmbulatoryMutationResponse(success: true, version: payload.expectedVersion + 1)
    }


    func fetchPatients(
        credentials: HomeBasePairedCredentials,
        sessionCookie: String,
        ambulatoryId: String?,
        includeDeleted: Bool
    ) async throws -> [HomeBasePatientSummary] {
        if shouldFail { throw HomeBaseClientError.contract }
        return details.values.map { detail in
            HomeBasePatientSummary(
                id: detail.id,
                firstName: detail.firstName,
                lastName: detail.lastName,
                birthDate: detail.birthDate,
                taxCode: detail.taxCode,
                isAdi: detail.isAdi,
                isArchived: detail.isArchived,
                version: detail.version,
                updatedAt: detail.updatedAt,
                deletedAt: detail.deletedAt,
                deletionReason: detail.deletionReason,
                diagnoses: detail.diagnoses
            )
        }
    }

    func fetchPatients(
        credentials: HomeBasePairedCredentials,
        sessionCookie: String,
        ambulatoryId: String?,
        includeDiagnoses: Bool
    ) async throws -> [HomeBasePatientSummary] {
        listReadCount += 1
        return try await fetchPatients(
            credentials: credentials, sessionCookie: sessionCookie,
            ambulatoryId: ambulatoryId, includeDeleted: false)
    }

    func fetchNetworkAmbulatories(
        credentials: HomeBasePairedCredentials,
        sessionCookie: String,
        ambulatoryId: String?
    ) async throws -> [NetworkAmbulatorySummary] {
        fetchAmbulatoriesCount += 1
        return ambulatories
    }

    func searchDrugs(
        query: String,
        limit: Int,
        credentials: HomeBasePairedCredentials,
        sessionCookie: String,
        ambulatoryId: String?
    ) async throws -> [HomeBaseDrugSummary] {
        []
    }

    func searchExemptions(
        query: String,
        limit: Int,
        credentials: HomeBasePairedCredentials,
        sessionCookie: String,
        ambulatoryId: String?
    ) async throws -> [HomeBaseExemptionSummary] {
        []
    }

    func searchTerminology(
        system: String,
        query: String,
        limit: Int,
        credentials: HomeBasePairedCredentials,
        sessionCookie: String,
        ambulatoryId: String?
    ) async throws -> [HomeBaseTerminologyItem] {
        []
    }

    func resolveTerminology(
        system: String,
        code: String,
        credentials: HomeBasePairedCredentials,
        sessionCookie: String,
        ambulatoryId: String?
    ) async throws -> HomeBaseTerminologyItem {
        throw HomeBaseClientError.httpStatus(404, "Not found")
    }

    func fetchTerminologySystems(
        credentials: HomeBasePairedCredentials,
        sessionCookie: String,
        ambulatoryId: String?
    ) async throws -> [HomeBaseTerminologyRegistryEntry] {
        []
    }

    func fetchPatient(
        id: String,
        credentials: HomeBasePairedCredentials,
        sessionCookie: String,
        ambulatoryId: String?
    ) async throws -> HomeBasePatientDetail {
        fetchPatientCount += 1
        guard let detail = details[id] else { throw HomeBaseClientError.httpStatus(404, "Not found") }
        return detail
    }

    func updatePatient(
        patientId: String,
        payload: HomeBasePatientUpdatePayload,
        credentials: HomeBasePairedCredentials,
        sessionCookie: String,
        ambulatoryId: String?
    ) async throws -> HomeBaseMutationAcknowledgement {
        HomeBaseMutationAcknowledgement(success: true)
    }

    func createPatient(
        payload: HomeBasePatientCreatePayload,
        credentials: HomeBasePairedCredentials,
        sessionCookie: String,
        ambulatoryId: String?
    ) async throws -> HomeBaseCreatedResource {
        HomeBaseCreatedResource(id: "created", version: 1)
    }

    func softDeletePatient(
        id: String,
        version: Int,
        sealedReason: String?,
        credentials: HomeBasePairedCredentials,
        sessionCookie: String,
        ambulatoryId: String?
    ) async throws -> HomeBaseCreatedResource {
        HomeBaseCreatedResource(id: id, version: version + 1)
    }

    func restorePatient(
        id: String,
        version: Int,
        credentials: HomeBasePairedCredentials,
        sessionCookie: String,
        ambulatoryId: String?
    ) async throws -> HomeBaseCreatedResource {
        HomeBaseCreatedResource(id: id, version: version + 1)
    }

    func fetchEntries(
        patientId: String,
        credentials: HomeBasePairedCredentials,
        sessionCookie: String,
        ambulatoryId: String?,
        limit: Int
    ) async throws -> [HomeBaseEntrySummary] {
        []
    }

    func createEntry(
        patientId: String,
        payload: HomeBaseEntryCreatePayload,
        credentials: HomeBasePairedCredentials,
        sessionCookie: String,
        ambulatoryId: String?
    ) async throws -> HomeBaseCreatedResource {
        HomeBaseCreatedResource(id: payload.id, version: 1)
    }

    func updateEntry(
        patientId: String,
        entryId: String,
        payload: HomeBaseEntryUpdatePayload,
        credentials: HomeBasePairedCredentials,
        sessionCookie: String,
        ambulatoryId: String?
    ) async throws -> HomeBaseMutationAcknowledgement {
        HomeBaseMutationAcknowledgement(success: true)
    }

    func fetchAttachments(
        patientId: String,
        credentials: HomeBasePairedCredentials, sessionCookie: String, ambulatoryId: String?
    ) async throws -> [HomeBaseAttachmentSummary] {
        []
    }

    func fetchAttachment(
        patientId: String, attachmentId: String,
        credentials: HomeBasePairedCredentials, sessionCookie: String, ambulatoryId: String?
    ) async throws -> HomeBaseAttachmentDetail {
        throw HomeBaseClientError.httpStatus(404, "Not found")
    }

    func createAttachment(
        patientId: String, payload: HomeBaseAttachmentCreatePayload,
        credentials: HomeBasePairedCredentials, sessionCookie: String, ambulatoryId: String?
    ) async throws -> HomeBaseCreatedResource {
        HomeBaseCreatedResource(id: "attachment", version: nil)
    }

    func computeVisitDraft(
        input: HomeBaseVisitDraftInput,
        credentials: HomeBasePairedCredentials, sessionCookie: String, ambulatoryId: String?
    ) async throws -> HomeBaseVisitDraftResponse {
        throw HomeBaseClientError.contract
    }

    func fetchAiRuntimeStatus(
        credentials: HomeBasePairedCredentials, sessionCookie: String, ambulatoryId: String?
    ) async throws -> HomeBaseNetworkAiRuntimeSummary {
        fetchAiRuntimeStatusCount += 1
        guard let aiRuntime else { throw HomeBaseClientError.contract }
        return aiRuntime
    }

    func fetchTherapies(
        patientId: String,
        credentials: HomeBasePairedCredentials,
        sessionCookie: String,
        ambulatoryId: String?,
        limit: Int
    ) async throws -> [HomeBaseTherapySummary] {
        []
    }

    func createTherapy(
        patientId: String,
        payload: HomeBaseTherapyCreatePayload,
        credentials: HomeBasePairedCredentials,
        sessionCookie: String,
        ambulatoryId: String?
    ) async throws -> HomeBaseCreatedResource {
        HomeBaseCreatedResource(id: "therapy", version: 1)
    }

    func updateTherapy(
        patientId: String,
        therapyId: String,
        payload: HomeBaseTherapyUpdatePayload,
        credentials: HomeBasePairedCredentials,
        sessionCookie: String,
        ambulatoryId: String?
    ) async throws -> HomeBaseMutationAcknowledgement {
        lastTherapyUpdatePayload = payload
        return HomeBaseMutationAcknowledgement(success: true)
    }

    func fetchCheckups(
        patientId: String,
        credentials: HomeBasePairedCredentials,
        sessionCookie: String,
        ambulatoryId: String?,
        limit: Int
    ) async throws -> [HomeBaseCheckupSummary] {
        []
    }

    func fetchScopedCheckups(dateFrom: Date?, dateTo: Date?, status: [String], limit: Int?, credentials: HomeBasePairedCredentials, sessionCookie: String, ambulatoryId: String?) async throws -> [HomeBaseCheckupSummary] {
        if shouldFail { throw HomeBaseClientError.contract }
        let found = scopedCheckups.filter { ($0.date >= dateFrom ?? .distantPast) && ($0.date <= dateTo ?? .distantFuture) && (status.isEmpty || status.contains($0.status)) }
        return Array(found.sorted { $0.date < $1.date }.prefix(limit ?? .max))
    }
    func fetchScopedEntries(type: String?, dateFrom: Date?, dateTo: Date?, limit: Int?, credentials: HomeBasePairedCredentials, sessionCookie: String, ambulatoryId: String?) async throws -> [HomeBaseEntrySummary] { if shouldFail { throw HomeBaseClientError.contract }; return scopedEntries }

    func createCheckup(
        patientId: String,
        payload: HomeBaseCheckupCreatePayload,
        credentials: HomeBasePairedCredentials,
        sessionCookie: String,
        ambulatoryId: String?
    ) async throws -> HomeBaseCreatedResource {
        HomeBaseCreatedResource(id: "checkup", version: 1)
    }

    func updateCheckup(
        patientId: String,
        checkupId: String,
        payload: HomeBaseCheckupUpdatePayload,
        credentials: HomeBasePairedCredentials,
        sessionCookie: String,
        ambulatoryId: String?
    ) async throws -> HomeBaseMutationAcknowledgement {
        HomeBaseMutationAcknowledgement(success: true)
    }

    func fetchObservations(
        patientId: String,
        credentials: HomeBasePairedCredentials,
        sessionCookie: String,
        ambulatoryId: String?,
        limit: Int
    ) async throws -> [HomeBaseObservationSummary] {
        []
    }

    func createObservation(
        patientId: String,
        payload: HomeBaseObservationCreatePayload,
        credentials: HomeBasePairedCredentials,
        sessionCookie: String,
        ambulatoryId: String?
    ) async throws -> HomeBaseCreatedResource {
        HomeBaseCreatedResource(id: "observation", version: 1)
    }

    func updateObservation(
        patientId: String,
        observationId: String,
        payload: HomeBaseObservationUpdatePayload,
        credentials: HomeBasePairedCredentials,
        sessionCookie: String,
        ambulatoryId: String?
    ) async throws -> HomeBaseMutationAcknowledgement {
        HomeBaseMutationAcknowledgement(success: true)
    }

    func fetchServicePrescriptions(
        patientId: String,
        credentials: HomeBasePairedCredentials,
        sessionCookie: String,
        ambulatoryId: String?
    ) async throws -> [HomeBaseServicePrescriptionSummary] {
        services
    }

    func createServicePrescription(
        payload: HomeBaseServicePrescriptionCreatePayload,
        credentials: HomeBasePairedCredentials,
        sessionCookie: String,
        ambulatoryId: String?
    ) async throws -> HomeBaseCreatedResource {
        lastServiceCreatePayload = payload
        lastServiceItemCreatePayload = payload.items?.first
        return HomeBaseCreatedResource(id: payload.id ?? "service", version: 1)
    }

    func updateServicePrescription(
        prescriptionId: String,
        payload: HomeBaseServicePrescriptionUpdatePayload,
        credentials: HomeBasePairedCredentials,
        sessionCookie: String,
        ambulatoryId: String?
    ) async throws -> HomeBaseMutationAcknowledgement {
        lastServiceUpdate = ServiceUpdate(id: prescriptionId, payload: payload)
        return HomeBaseMutationAcknowledgement(success: true)
    }

    func fetchServicePrescriptionItems(
        patientId: String?,
        prescriptionId: String?,
        credentials: HomeBasePairedCredentials,
        sessionCookie: String,
        ambulatoryId: String?
    ) async throws -> [HomeBaseServicePrescriptionItemSummary] {
        serviceItems.filter { patientId == nil || $0.patientId == patientId }
    }

    func createServicePrescriptionItem(
        payload: HomeBaseServicePrescriptionItemCreatePayload,
        credentials: HomeBasePairedCredentials,
        sessionCookie: String,
        ambulatoryId: String?
    ) async throws -> HomeBaseCreatedResource {
        lastServiceItemCreatePayload = payload
        return HomeBaseCreatedResource(id: "service-item", version: 1)
    }

    func updateServicePrescriptionItem(
        itemId: String,
        payload: HomeBaseServicePrescriptionItemUpdatePayload,
        credentials: HomeBasePairedCredentials,
        sessionCookie: String,
        ambulatoryId: String?
    ) async throws -> HomeBaseMutationAcknowledgement {
        itemUpdates.append(ItemUpdate(id: itemId, payload: payload))
        return HomeBaseMutationAcknowledgement(success: true)
    }

    func fetchServiceCatalog(
        query: String?,
        code: String?,
        limit: Int,
        credentials: HomeBasePairedCredentials,
        sessionCookie: String,
        ambulatoryId: String?
    ) async throws -> [HomeBaseServiceCatalogEntrySummary] {
        []
    }

    func fetchServiceCatalogCount(
        credentials: HomeBasePairedCredentials,
        sessionCookie: String,
        ambulatoryId: String?
    ) async throws -> HomeBaseCatalogCountResponse {
        HomeBaseCatalogCountResponse(count: 0)
    }

    func fetchProstheticPrescriptions(
        patientId: String,
        credentials: HomeBasePairedCredentials,
        sessionCookie: String,
        ambulatoryId: String?
    ) async throws -> [HomeBaseProstheticPrescriptionSummary] {
        prosthetics
    }

    func createProstheticPrescription(
        payload: HomeBaseProstheticPrescriptionCreatePayload,
        credentials: HomeBasePairedCredentials,
        sessionCookie: String,
        ambulatoryId: String?
    ) async throws -> HomeBaseCreatedResource {
        lastProstheticCreatePayload = payload
        return HomeBaseCreatedResource(id: "prosthetic", version: 1)
    }

    func updateProstheticPrescription(
        prescriptionId: String,
        payload: HomeBaseProstheticPrescriptionUpdatePayload,
        credentials: HomeBasePairedCredentials,
        sessionCookie: String,
        ambulatoryId: String?
    ) async throws -> HomeBaseMutationAcknowledgement {
        HomeBaseMutationAcknowledgement(success: true)
    }

    func fetchNetworkCapabilities(
        credentials: HomeBasePairedCredentials,
        sessionCookie: String,
        ambulatoryId: String?
    ) async throws -> NetworkCapabilitiesResponse {
        if shouldFail { throw HomeBaseClientError.contract }
        return NetworkCapabilitiesResponse(nodeId: "node", operatingMode: "network-home-base", protocolVersion: "1", capabilities: capabilities)
    }

    func fetchNetworkIdentity(
        credentials: HomeBasePairedCredentials,
        sessionCookie: String,
        ambulatoryId: String?
    ) async throws -> NetworkIdentitySummary {
        throw HomeBaseClientError.contract
    }

    func fetchNetworkNode(
        credentials: HomeBasePairedCredentials,
        sessionCookie: String,
        ambulatoryId: String?
    ) async throws -> NetworkNodeSummary {
        NetworkNodeSummary(
            nodeId: "node",
            displayName: "Mac",
            role: "home-base-candidate",
            operatingMode: "network-home-base",
            protocolVersion: "1",
            transport: NetworkNodeSummary.Transport(apiBasePath: "/api/v1", tlsRequired: true, localTlsPort: 3443)
        )
    }

    func fetchNetworkRevision(
        credentials: HomeBasePairedCredentials,
        sessionCookie: String,
        ambulatoryId: String?
    ) async throws -> NetworkRevisionSummary {
        NetworkRevisionSummary(revision: "1", sourceFingerprint: "src", fingerprint: "stable")
    }

    func fetchFseValidatePatient(
        patientId: String,
        credentials: HomeBasePairedCredentials,
        sessionCookie: String,
        ambulatoryId: String?
    ) async throws -> HomeBaseValidatePatientExportResponse {
        validationResponse
    }

    func validateFseDocument(
        payload: HomeBaseFseDocumentValidationPayload,
        credentials: HomeBasePairedCredentials,
        sessionCookie: String,
        ambulatoryId: String?
    ) async throws -> HomeBaseFseDocumentValidationResponse {
        HomeBaseFseDocumentValidationResponse(ok: true, profile: "test", errors: [], warnings: [])
    }
}

private func detail(id: String) -> HomeBasePatientDetail {
    HomeBasePatientDetail(
        id: id,
        firstName: "Xdemo",
        lastName: "Zcase",
        birthDate: nil,
        taxCode: demoIdentifier(1),
        address: nil,
        phone: nil,
        caregiver: nil,
        exemptions: nil,
        diagnoses: nil,
        monitoringProfile: nil,
        statusReason: nil,
        notes: nil,
        aiSummary: nil,
        documentInsights: nil,
        isAdi: false,
        isArchived: false,
        version: 1,
        ambulatoryId: "AMB-1",
        createdAt: nil,
        updatedAt: Date(timeIntervalSince1970: 1_750_000_000),
        deletedAt: nil,
        deletionReason: nil
    )
}

private func service(id: String, date: Date, status: String, version: Int) -> HomeBaseServicePrescriptionSummary {
    HomeBaseServicePrescriptionSummary(
        id: id,
        patientId: "p1",
        prescribedAt: date,
        status: status,
        category: "visit",
        priority: nil,
        codeSystem: nil,
        serviceCode: nil,
        serviceName: "Visita cardiologica",
        clinicalQuestion: nil,
        provider: nil,
        scheduledAt: nil,
        performedAt: nil,
        reportReceivedAt: nil,
        outcomeNote: nil,
        requestReference: nil,
        source: "manual",
        documentRefs: nil,
        notes: nil,
        version: version,
        createdAt: nil,
        updatedAt: nil
    )
}

private func item(id: String, prescriptionId: String, ordinal: Int, status: String, version: Int) -> HomeBaseServicePrescriptionItemSummary {
    HomeBaseServicePrescriptionItemSummary(
        id: id,
        patientId: "p1",
        prescriptionId: prescriptionId,
        ordinal: ordinal,
        status: status,
        category: nil,
        codeSystem: nil,
        serviceCode: nil,
        serviceName: "Voce",
        catalogEntryId: nil,
        catalogDisplayName: nil,
        matchStatus: "manual",
        confidence: nil,
        evidence: nil,
        notes: nil,
        scheduledAt: nil,
        performedAt: nil,
        reportReceivedAt: nil,
        outcomeNote: nil,
        version: version,
        createdAt: nil,
        updatedAt: nil
    )
}

private func prosthetic(id: String, status: String, version: Int) -> HomeBaseProstheticPrescriptionSummary {
    HomeBaseProstheticPrescriptionSummary(
        id: id,
        patientId: "p1",
        prescribedAt: Date(timeIntervalSince1970: 1_750_000_000),
        status: status,
        category: "standard",
        isoCode: nil,
        description: "Ausilio",
        measures: nil,
        clinicalReason: nil,
        regionalPrescriptionId: nil,
        supplier: nil,
        collaudoAt: nil,
        collaudoOutcome: nil,
        source: "manual",
        documentRefs: nil,
        notes: nil,
        version: version,
        createdAt: nil,
        updatedAt: nil
    )
}

private func sealedText(_ text: String) -> String {
    guard case .sealed(let value) = CryptoService.seal(text, masterKey: PairedPatientsWorkspaceModelS6Tests.operatorKey), let value else {
        preconditionFailure("synthetic seal failed")
    }
    return value
}

private func sealedService(id: String) -> HomeBaseServicePrescriptionSummary {
    HomeBaseServicePrescriptionSummary(id: id, patientId: "p1", prescribedAt: Date(timeIntervalSince1970: 1_750_000_000), status: "prescribed",
        category: "visit", priority: nil, codeSystem: nil, serviceCode: nil, serviceName: sealedText("Prestazione sigillata"),
        clinicalQuestion: sealedText("Quesito sigillato"), provider: nil, scheduledAt: nil, performedAt: nil, reportReceivedAt: nil,
        outcomeNote: nil, requestReference: nil, source: "manual", documentRefs: nil, notes: sealedText("Nota sigillata"),
        version: 1, createdAt: nil, updatedAt: nil)
}

private func sealedItem(id: String, prescriptionId: String) -> HomeBaseServicePrescriptionItemSummary {
    HomeBaseServicePrescriptionItemSummary(id: id, patientId: "p1", prescriptionId: prescriptionId, ordinal: 1, status: "prescribed",
        category: nil, codeSystem: nil, serviceCode: nil, serviceName: sealedText("Voce sigillata"), catalogEntryId: nil,
        catalogDisplayName: nil, matchStatus: "manual", confidence: nil, evidence: nil, notes: sealedText("Nota della voce sigillata"),
        scheduledAt: nil, performedAt: nil, reportReceivedAt: nil, outcomeNote: nil, version: 1, createdAt: nil, updatedAt: nil)
}

private func sealedProsthetic(id: String) -> HomeBaseProstheticPrescriptionSummary {
    HomeBaseProstheticPrescriptionSummary(id: id, patientId: "p1", prescribedAt: Date(timeIntervalSince1970: 1_750_000_000), status: "prescribed",
        category: "standard", isoCode: nil, description: sealedText("Ausilio sigillato"), measures: sealedText("Misure sigillate"),
        clinicalReason: nil, regionalPrescriptionId: nil, supplier: sealedText("Fornitore sigillato"), collaudoAt: nil,
        collaudoOutcome: nil, source: "manual", documentRefs: nil, notes: nil, version: 1, createdAt: nil, updatedAt: nil)
}

extension PairedPatientsWorkspaceModelS6Tests {
    static let operatorKey = SymmetricKey(data: Data(repeating: 7, count: 32))
}

private extension PairedPatientsWorkspaceModelS6Tests {
    static func validation(errors: Int = 0, warnings: Int = 0) -> HomeBaseValidatePatientExportResponse {
        HomeBaseValidatePatientExportResponse(
            patientId: "p1",
            hasErrors: errors > 0,
            hasWarnings: warnings > 0,
            therapyMedication: HomeBaseFseValidationSummary(
                total: 1,
                ok: errors == 0 && warnings == 0 ? 1 : 0,
                withErrors: errors > 0 ? 1 : 0,
                withWarnings: warnings > 0 ? 1 : 0,
                errorCount: errors,
                warningCount: warnings,
                items: []
            ),
            observationVitals: HomeBaseFseValidationSummary(
                total: 0,
                ok: 0,
                withErrors: 0,
                withWarnings: 0,
                errorCount: 0,
                warningCount: 0,
                items: []
            )
        )
    }
}

private func checkup(id: String, status: String) -> HomeBaseCheckupSummary {
    HomeBaseCheckupSummary(
        id: id, patientId: "p1", date: Date(timeIntervalSince1970: 1_750_000_000), title: "Controllo sintetico",
        notes: nil, status: status, source: "manual", version: 1,
        createdAt: nil, updatedAt: nil, deletedAt: nil, deletionReason: nil
    )
}

private func therapy(id: String, status: String, endDate: Date?, diagnosisCode: String? = nil, diagnosisName: String? = nil) -> HomeBaseTherapySummary {
    HomeBaseTherapySummary(
        id: id, patientId: "p1", drugName: "Farmaco sintetico", aic: nil, atc: nil, activePrinciple: nil,
        dosage: "1 cp", motivation: nil, diagnosisCode: diagnosisCode, diagnosisName: diagnosisName, status: status,
        startDate: Date(timeIntervalSince1970: 1_750_000_000), endDate: endDate, version: 1,
        createdAt: nil, updatedAt: nil, deletedAt: nil, deletionReason: nil
    )
}
