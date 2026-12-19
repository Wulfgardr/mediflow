import CryptoKit
import XCTest
@testable import MediFlowAppleShared

// S6 (Wave 5, ADR 0076): model-level coverage for the documents domain: list +
// on-demand detail load, upload with the ENC seal (payload-reale check per the
// spec trappole), follow-up projection dedup + prefill, and capability gating.
final class PairedPatientsWorkspaceModelDocumentsTests: XCTestCase {
    private let masterKey = SymmetricKey(data: Data(repeating: 3, count: 32))

    func testLoadSelectedPatientAttachmentsDecryptsListAndReportsEmptyState() async {
        let patient = detail(id: "p1")
        let emptySource = DocumentsMockDataSource(details: ["p1": patient])
        let emptyModel = await makeModel(source: emptySource)
        await emptyModel.configurePairedOnlineForTests(masterKey: masterKey, selectedPatient: patient)
        await emptyModel.loadSelectedPatientAttachments()
        let emptyStatus = await emptyModel.statusMessage
        XCTAssertEqual(emptyStatus, "Nessun documento caricato per questo paziente.")

        let sealedName = sealedField("referto.pdf")
        let source = DocumentsMockDataSource(
            details: ["p1": patient],
            attachments: [
                attachmentSummary(id: "a1", name: sealedName, ocrState: .pending, ocrReason: .pairedUpload),
            ]
        )
        let model = await makeModel(source: source)
        await model.configurePairedOnlineForTests(masterKey: masterKey, selectedPatient: patient)

        await model.loadSelectedPatientAttachments()

        let attachments = await model.attachments
        XCTAssertEqual(attachments.count, 1)
        XCTAssertEqual(attachments.first?.name, "referto.pdf")
        XCTAssertEqual(attachments.first?.ocrQueueState, .pending)
        XCTAssertEqual(attachments.first?.ocrQueueReason, .pairedUpload)
    }

    func testOpenAttachmentDetailFetchesAndDecryptsDataOnDemand() async {
        let patient = detail(id: "p1")
        let dataURL = "data:application/pdf;base64,\(Data("PDF-BYTES".utf8).base64EncodedString())"
        let source = DocumentsMockDataSource(
            details: ["p1": patient],
            attachments: [attachmentSummary(id: "a1", name: sealedField("referto.pdf"))],
            attachmentDetail: attachmentDetail(id: "a1", name: sealedField("referto.pdf"), data: sealedField(dataURL))
        )
        let model = await makeModel(source: source)
        await model.configurePairedOnlineForTests(masterKey: masterKey, selectedPatient: patient)
        await model.loadSelectedPatientAttachments()

        let summary = await model.attachments.first
        let unwrapped = try? XCTUnwrap(summary)
        guard let summary = unwrapped else { return XCTFail("expected loaded attachment summary") }
        await model.openAttachmentDetail(summary)

        let detail = await model.selectedAttachmentDetail
        XCTAssertEqual(detail?.name, "referto.pdf")
        XCTAssertEqual(detail?.data, dataURL)
        let fetchCount = await source.fetchAttachmentCount
        XCTAssertEqual(fetchCount, 1)
    }

    func testAttachmentDetailMustMatchBothThePatientAndTheRequestedDocument() async {
        let patient = detail(id: "p1")
        let summary = attachmentSummary(id: "a1", name: sealedField("referto.pdf"))
        for (patientId, documentId) in [("p2", "a1"), ("p1", "a2")] {
            let response = attachmentDetail(id: documentId, patientId: patientId,
                name: sealedField("altro.pdf"), data: sealedField("data:text/plain;base64,QQ=="))
            let source = DocumentsMockDataSource(details: ["p1": patient], attachments: [summary], attachmentDetail: response)
            let model = await makeModel(source: source)
            await model.configurePairedOnlineForTests(masterKey: masterKey, selectedPatient: patient)
            await model.openAttachmentDetail(summary)
            let shown = await model.selectedAttachmentDetail
            let error = await model.errorMessage
            XCTAssertNil(shown?.id, "Non mostrare un allegato diverso da quello richiesto")
            XCTAssertNotNil(error, "Segnala la risposta incoerente")
        }
    }

    func testInFlightAttachmentDetailDoesNotPublishAfterClosing() async {
        await checkDiscardedAttachment(closing: true)
    }

    func testInFlightAttachmentDetailDoesNotPublishAfterPatientChanges() async {
        await checkDiscardedAttachment(closing: false)
    }

    private func checkDiscardedAttachment(closing: Bool) async {
        let firstPatient = detail(id: "p1")
        let secondPatient = detail(id: "p2")
        let summary = attachmentSummary(id: "a1", name: sealedField("referto.pdf"))
        let source = DocumentsMockDataSource(
            details: ["p1": firstPatient, "p2": secondPatient],
            attachments: [summary],
            attachmentDetail: attachmentDetail(id: "a1", name: sealedField("referto.pdf"), data: sealedField("data:text/plain;base64,QQ==")),
            fetchAttachmentDelayNanoseconds: 50_000_000
        )
        let model = await makeModel(source: source)
        await model.configurePairedOnlineForTests(masterKey: masterKey, selectedPatient: firstPatient)

        let loading = Task { await model.openAttachmentDetail(summary) }
        for _ in 0..<100 {
            if await source.fetchAttachmentCount > 0 { break }
            try? await Task.sleep(nanoseconds: 1_000_000)
        }
        let startedCalls = await source.fetchAttachmentCount
        XCTAssertEqual(startedCalls, 1)

        if closing {
            await model.dismissAttachmentDetail()
        } else {
            await model.configurePairedOnlineForTests(masterKey: masterKey, selectedPatient: secondPatient)
        }
        await loading.value

        let detail = await model.selectedAttachmentDetail
        XCTAssertNil(detail?.id, "La richiesta conclusa in ritardo non deve riaprire il documento")
    }

    func testUploadAttachmentSealsPayloadAndExcludesServerControlledFields() async throws {
        let patient = detail(id: "p1")
        let source = DocumentsMockDataSource(details: ["p1": patient])
        let model = await makeModel(source: source)
        await model.configurePairedOnlineForTests(masterKey: masterKey, selectedPatient: patient, attachmentListLoaded: true)

        let rawBytes = Data("hello referto".utf8)
        let outcome = await model.uploadAttachmentForSelectedPatient(patientId: patient.id, fileName: "referto.pdf", mimeType: "application/pdf", rawData: rawBytes)
        if case .uploaded = outcome {} else { XCTFail("Expected a confirmed upload and refresh") }

        let payload = await source.lastCreatePayload
        let unwrapped = try XCTUnwrap(payload)
        // Payload-reale (spec trappole): the wire object created by the client
        // must carry ONLY the projection fields, all three sealed ENC.
        let encoded = try JSONSerialization.jsonObject(with: JSONEncoder().encode(unwrapped)) as? [String: Any]
        let keys = Set(try XCTUnwrap(encoded).keys)
        // The empty list on screen travels as the reviewed-collection precondition.
        XCTAssertEqual(keys, ["name", "path", "data", "type", "size", "expectedCollection"])
        XCTAssertEqual(unwrapped.expectedCollection, [])
        XCTAssertTrue(unwrapped.name.hasPrefix(CryptoService.encPrefix))
        XCTAssertTrue(unwrapped.path.hasPrefix(CryptoService.encPrefix))
        XCTAssertTrue(unwrapped.data.hasPrefix(CryptoService.encPrefix))
        XCTAssertEqual(unwrapped.type, "application/pdf")
        XCTAssertEqual(unwrapped.size, rawBytes.count)

        // Decrypting `data` back must recover the exact web-shaped data URL.
        let decryptedJSON = try XCTUnwrap(CryptoService.decryptField(unwrapped.data, masterKey: masterKey))
        let decryptedDataURL = CryptoService.jsonDecodeString(decryptedJSON)
        XCTAssertEqual(decryptedDataURL, HomeBaseAttachmentDataURL.encode(mimeType: "application/pdf", bytes: rawBytes))

        let createCount = await source.createAttachmentCalls
        XCTAssertEqual(createCount, 1)
        let createdPatientId = await source.lastCreatePatientId
        XCTAssertEqual(createdPatientId, patient.id)
        let status = await model.statusMessage
        XCTAssertEqual(status, "Documento caricato: in coda per elaborazione sul computer.")
    }

    func testUploadSendsTheListOnScreenAsTheCollectionPrecondition() async throws {
        let patient = detail(id: "p1")
        let shown = HomeBaseAttachmentCurrentness(sourceRef: String(repeating: "a", count: 64), revision: 2, freshnessEpoch: 1)
        let source = DocumentsMockDataSource(details: ["p1": patient])
        let model = await makeModel(source: source)
        await model.configurePairedOnlineForTests(masterKey: masterKey, selectedPatient: patient,
            attachments: [attachmentSummary(id: "a1", name: "referto.pdf", currentness: shown)])

        _ = await model.uploadAttachmentForSelectedPatient(patientId: patient.id, fileName: "nuovo.pdf", mimeType: "application/pdf", rawData: Data("sintetico".utf8))

        let lastPayload = await source.lastCreatePayload
        let payload = try XCTUnwrap(lastPayload)
        let encoded = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(payload)) as? [String: Any])
        let wire = try XCTUnwrap(encoded["expectedCollection"] as? [[String: Any]])
        XCTAssertEqual(wire.count, 1)
        XCTAssertEqual(wire.first?["id"] as? String, "a1")
        let currentness = try XCTUnwrap(wire.first?["currentness"] as? [String: Any])
        XCTAssertEqual(currentness["sourceRef"] as? String, shown.sourceRef)
        XCTAssertEqual(currentness["revision"] as? Int, 2)
        XCTAssertEqual(currentness["freshnessEpoch"] as? Int, 1)
    }

    func testUploadWithoutAListReadForThePatientNeverCallsCreate() async {
        let patient = detail(id: "p1")
        let source = DocumentsMockDataSource(details: ["p1": patient])
        let model = await makeModel(source: source)
        await model.configurePairedOnlineForTests(masterKey: masterKey, selectedPatient: patient)

        let outcome = await model.uploadAttachmentForSelectedPatient(patientId: patient.id, fileName: "nuovo.pdf", mimeType: "application/pdf", rawData: Data("sintetico".utf8))

        if case .unconfirmed = outcome {} else { XCTFail("No reviewed list, no write") }
        let calls = await source.createAttachmentCalls
        XCTAssertEqual(calls, 0)
        let error = await model.errorMessage
        XCTAssertEqual(error, "Elenco documenti non ancora letto: aggiornalo prima di caricare un documento.")
    }

    func testLegacyHomeBaseListWithoutCurrentnessOmitsThePrecondition() async throws {
        let patient = detail(id: "p1")
        let source = DocumentsMockDataSource(details: ["p1": patient])
        let model = await makeModel(source: source)
        await model.configurePairedOnlineForTests(masterKey: masterKey, selectedPatient: patient,
            attachments: [attachmentSummary(id: "a1", name: "referto.pdf")])

        _ = await model.uploadAttachmentForSelectedPatient(patientId: patient.id, fileName: "nuovo.pdf", mimeType: "application/pdf", rawData: Data("sintetico".utf8))

        let lastPayload = await source.lastCreatePayload
        let payload = try XCTUnwrap(lastPayload)
        let encoded = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(payload)) as? [String: Any])
        XCTAssertNil(encoded["expectedCollection"])
    }

    func testChangedCollectionIsReportedHonestlyAndRereadsTheList() async {
        let patient = detail(id: "p1")
        let current = HomeBaseAttachmentCurrentness(sourceRef: String(repeating: "b", count: 64), revision: 1, freshnessEpoch: 1)
        let reread = [attachmentSummary(id: "a1", name: sealedField("referto.pdf"), currentness: current),
                      attachmentSummary(id: "a2", name: sealedField("altro.pdf"), currentness: current)]
        let source = DocumentsMockDataSource(details: ["p1": patient], attachments: reread, collectionChangedOnCreate: true)
        let model = await makeModel(source: source)
        await model.configurePairedOnlineForTests(masterKey: masterKey, selectedPatient: patient,
            attachments: [attachmentSummary(id: "a1", name: "referto.pdf", currentness: current)])

        let outcome = await model.uploadAttachmentForSelectedPatient(patientId: patient.id, fileName: "nuovo.pdf", mimeType: "application/pdf", rawData: Data("sintetico".utf8))

        if case .listChanged = outcome {} else { XCTFail("A changed collection is a definite refusal, not an uncertain outcome") }
        let error = await model.errorMessage
        XCTAssertEqual(error, HomeBaseClientError.attachmentCollectionChanged.errorDescription)
        let rereads = await source.fetchAttachmentListCount
        XCTAssertEqual(rereads, 1)
        let listed = await model.attachments.map(\.id)
        XCTAssertEqual(listed, ["a1", "a2"])
        let createCalls = await source.createAttachmentCalls
        XCTAssertEqual(createCalls, 1, "no silent retry against the reread list")
    }

    func testUploadAttachmentRefusesOversizedFileAndNeverCallsCreate() async {
        let patient = detail(id: "p1")
        let source = DocumentsMockDataSource(details: ["p1": patient])
        let model = await makeModel(source: source)
        await model.configurePairedOnlineForTests(masterKey: masterKey, selectedPatient: patient)

        // Comfortably above HomeBaseAttachmentWirePrecheck.maxRecommendedRawBytes()
        // at the 25 MB default (~17.8 MB), without allocating a 25 MB fixture.
        let oversizedRawByteCount = 20 * 1024 * 1024
        let rawBytes = Data(count: oversizedRawByteCount)

        let outcome = await model.uploadAttachmentForSelectedPatient(patientId: patient.id, fileName: "scan.pdf", mimeType: "application/pdf", rawData: rawBytes)
        if case .unconfirmed = outcome {} else { XCTFail("Oversized document must not be acknowledged") }

        let createCount = await source.createAttachmentCalls
        XCTAssertEqual(createCount, 0)
        let error = await model.errorMessage
        XCTAssertEqual(
            error,
            HomeBaseAttachmentWirePrecheck.check(rawByteCount: oversizedRawByteCount).message
        )
    }

    func testUploadAttachmentRejectsCapturedPatientAfterSelectionChanges() async {
        let firstPatient = detail(id: "p1")
        let secondPatient = detail(id: "p2")
        let source = DocumentsMockDataSource(details: ["p1": firstPatient, "p2": secondPatient])
        let model = await makeModel(source: source)
        await model.configurePairedOnlineForTests(masterKey: masterKey, selectedPatient: firstPatient)

        let capturedPatientId = firstPatient.id
        await model.configurePairedOnlineForTests(masterKey: masterKey, selectedPatient: secondPatient)
        await model.uploadAttachmentForSelectedPatient(
            patientId: capturedPatientId,
            fileName: "referto.pdf",
            mimeType: "application/pdf",
            rawData: Data("documento".utf8)
        )

        let createCalls = await source.createAttachmentCalls
        let errorMessage = await model.errorMessage
        XCTAssertEqual(createCalls, 0)
        XCTAssertEqual(errorMessage, "Il paziente selezionato è cambiato: scegli di nuovo il documento.")
    }

    func testFollowupSuggestionsDedupAgainstExistingCheckupsAndPrefillSetsFormFields() async {
        let patient = detailWithInsights(id: "p1")
        let source = DocumentsMockDataSource(
            details: ["p1": patient],
            checkups: [checkup(id: "c1", title: "Controllo cardiologico")]
        )
        let model = await makeModel(source: source)
        await model.configurePairedOnlineForTests(masterKey: masterKey, selectedPatient: patient)
        await model.loadSelectedPatientCheckups()

        let suggestions = await model.followupSuggestions
        // "Controllo cardiologico" is excluded (already exists as a checkup,
        // case/whitespace-insensitive); "Controllo dermatologico" remains.
        XCTAssertEqual(suggestions.map(\.label), ["Controllo dermatologico"])

        let suggestion = try? XCTUnwrap(suggestions.first)
        guard let suggestion else { return XCTFail("expected one remaining suggestion") }
        await MainActor.run { model.prefillNewCheckupFromFollowup(suggestion) }

        let title = await model.newCheckupTitle
        let notes = await model.newCheckupNotes
        let source_ = await model.newCheckupSource
        XCTAssertEqual(title, "Controllo dermatologico")
        XCTAssertEqual(notes, "da rivalutare in ambulatorio\nSuggerito da referto-derma.pdf")
        XCTAssertEqual(source_, "ai_suggestion")
    }

    func testCapabilityGatingMessagesForNewDocumentCapabilities() async {
        let store = await ClinicalWorkspaceCapabilitiesStore()
        let source = DocumentsMockDataSource(
            details: [:],
            capabilities: [
                NetworkCapability(key: "network.replica.readonly-documents", status: "disabled", requiresPairing: true, description: "docs read"),
            ]
        )
        let connection = ClinicalWorkspaceConnection(
            dataSource: source,
            credentials: HomeBasePairedCredentials(clientId: "c", clientToken: "t"),
            sessionCookie: "sid=test",
            ambulatoryId: nil,
            masterKey: nil
        )
        await store.loadIfNeeded(using: connection)

        let hasReadonly = await store.hasCapability("network.replica.readonly-documents")
        let hasWrite = await store.hasCapability("network.replica.write-documents")
        XCTAssertFalse(hasReadonly)
        XCTAssertFalse(hasWrite)

        let readonlyMessage = await store.unavailableMessage(for: "network.replica.readonly-documents")
        let writeMessage = await store.unavailableMessage(for: "network.replica.write-documents")
        let repairStep = "Aggiorna MediFlow sul computer, poi ripeti l’abbinamento."
        XCTAssertTrue(readonlyMessage?.contains("archivio documenti") == true)
        XCTAssertTrue(readonlyMessage?.hasSuffix(repairStep) == true)
        XCTAssertTrue(writeMessage?.contains("caricamento documenti") == true)
        XCTAssertTrue(writeMessage?.hasSuffix(repairStep) == true)

        let visitDraftMessage = await store.unavailableMessage(for: "network.compute.visit-draft")
        XCTAssertTrue(visitDraftMessage?.contains("bozza visita") == true)
        XCTAssertTrue(visitDraftMessage?.hasSuffix(repairStep) == true)
    }

    @MainActor
    func testDiaryUploadLinksConfirmedIdWithoutReplacingTextOrExistingReferences() async {
        let patient = detail(id: "p1")
        let source = DocumentsMockDataSource(details: ["p1": patient])
        let model = makeModel(source: source)
        model.configurePairedOnlineForTests(masterKey: masterKey, selectedPatient: patient, attachmentListLoaded: true)
        model.newEntryTitle = "Bozza sintetica"
        model.newEntryEditorDocument = ClinicalRichTextEditorDocument(blocks: [
            ClinicalRichTextEditorBlock(kind: .paragraph, span: ClinicalRichTextTextRun(text: "Testo da mantenere"))
        ])
        let document = model.newEntryEditorDocument
        model.newEntryAttachmentIds = ["existing"]
        _ = await model.uploadAttachmentForNewEntryDraft(patientId: "p1", fileName: "nuovo.txt",
            mimeType: "text/plain", rawData: Data("sintetico".utf8), isCurrent: { true })
        XCTAssertEqual(model.newEntryAttachmentIds, ["existing", "attachment"])
        XCTAssertEqual(model.newEntryTitle, "Bozza sintetica")
        XCTAssertEqual(model.newEntryEditorDocument, document)
        let calls = await source.createAttachmentCalls
        XCTAssertEqual(calls, 1)
    }

    @MainActor
    func testDiaryUploadConfirmedReferenceIsSealedIntoTheExplicitEntryWrite() async throws {
        let patient = detail(id: "p1")
        let source = DocumentsMockDataSource(details: ["p1": patient],
            attachments: [attachmentSummary(id: "attachment", name: sealedField("nuovo.txt"))])
        let model = makeModel(source: source)
        model.configurePairedOnlineForTests(masterKey: masterKey, selectedPatient: patient, attachmentListLoaded: true)
        model.newEntryTitle = "Bozza sintetica"
        model.newEntryEditorDocument = ClinicalRichTextEditorDocument(blocks: [
            ClinicalRichTextEditorBlock(kind: .paragraph, span: ClinicalRichTextTextRun(text: "Testo da mantenere"))
        ])
        _ = await model.uploadAttachmentForNewEntryDraft(patientId: "p1", fileName: "nuovo.txt",
            mimeType: "text/plain", rawData: Data("sintetico".utf8), isCurrent: { true })
        let beforeExplicitSave = await source.lastEntryPayload
        XCTAssertNil(beforeExplicitSave)
        await model.createEntryForSelectedPatient()
        let payload = await source.lastEntryPayload
        let sealed = try XCTUnwrap(payload?.attachments)
        let json = try XCTUnwrap(CryptoService.decryptField(sealed, masterKey: masterKey))
        XCTAssertEqual(try JSONDecoder().decode([String].self, from: Data(json.utf8)), ["attachment"])
        XCTAssertTrue(model.newEntryAttachmentIds.isEmpty)
    }

    @MainActor
    func testDiaryUploadRefreshFailureKeepsConfirmedReferenceWithoutRetry() async {
        let patient = detail(id: "p1")
        let source = DocumentsMockDataSource(details: ["p1": patient], failAttachmentList: true)
        let model = makeModel(source: source)
        model.configurePairedOnlineForTests(masterKey: masterKey, selectedPatient: patient, attachmentListLoaded: true)
        let outcome = await model.uploadAttachmentForNewEntryDraft(patientId: "p1", fileName: "nuovo.txt",
            mimeType: "text/plain", rawData: Data("sintetico".utf8), isCurrent: { true })
        if case .uploadedNeedsRefresh = outcome {} else { XCTFail("Creation was acknowledged") }
        XCTAssertEqual(model.newEntryAttachmentIds, ["attachment"])
        let calls = await source.createAttachmentCalls
        XCTAssertEqual(calls, 1)
    }

    @MainActor
    func testDiaryUploadDeniedOrUncertainNeverLinksOrRetries() async {
        for denied in [true, false] {
            let patient = detail(id: "p1")
            let source = DocumentsMockDataSource(details: ["p1": patient], failCreate: true, denyCreate: denied)
            let model = makeModel(source: source)
            model.configurePairedOnlineForTests(masterKey: masterKey, selectedPatient: patient, attachmentListLoaded: true)
            model.newEntryAttachmentIds = ["existing"]
            let outcome = await model.uploadAttachmentForNewEntryDraft(patientId: "p1", fileName: "nuovo.txt",
                mimeType: "text/plain", rawData: Data("sintetico".utf8), isCurrent: { true })
            if case .unconfirmed = outcome {} else { XCTFail("No positive receipt") }
            XCTAssertEqual(model.newEntryAttachmentIds, ["existing"])
            let calls = await source.createAttachmentCalls
            XCTAssertEqual(calls, 1)
        }
    }

    @MainActor
    func testDiaryUploadLateAcknowledgementCannotAttachAfterPatientOrSessionChange() async {
        for changesSession in [false, true] {
            let patient = detail(id: "p1")
            let source = DocumentsMockDataSource(details: ["p1": patient], suspendCreate: true)
            let model = makeModel(source: source)
            model.configurePairedOnlineForTests(masterKey: masterKey, selectedPatient: patient, attachmentListLoaded: true)
            let uploading = Task { await model.uploadAttachmentForNewEntryDraft(patientId: "p1", fileName: "nuovo.txt",
                mimeType: "text/plain", rawData: Data("sintetico".utf8), isCurrent: { true }) }
            for _ in 0..<1000 { if await source.createAttachmentCalls > 0 { break }; await Task.yield() }
            if changesSession {
                model.configurePairedOnlineForTests(sessionCookie: "sid=replaced", masterKey: masterKey, selectedPatient: patient)
            } else {
                model.configurePairedOnlineForTests(masterKey: masterKey, selectedPatient: detail(id: "p2"))
            }
            await source.resumeCreate()
            _ = await uploading.value
            XCTAssertFalse(model.newEntryAttachmentIds.contains("attachment"))
        }
    }

    @MainActor
    func testDiaryUploadContextInvalidationSuppressesLateReceiptWhileVoluntaryStopKeepsIt() async {
        for invalidatesContext in [false, true] {
            let patient = detail(id: "p1")
            let source = DocumentsMockDataSource(details: ["p1": patient], suspendCreate: true)
            let model = makeModel(source: source)
            model.configurePairedOnlineForTests(masterKey: masterKey, selectedPatient: patient, attachmentListLoaded: true)
            var current = true
            let uploading = Task { await model.uploadAttachmentForNewEntryDraft(patientId: "p1", fileName: "nuovo.txt",
                mimeType: "text/plain", rawData: Data("sintetico".utf8), isCurrent: { current }) }
            for _ in 0..<1000 { if await source.createAttachmentCalls > 0 { break }; await Task.yield() }
            if invalidatesContext { current = false }
            uploading.cancel()
            await source.resumeCreate()
            _ = await uploading.value
            XCTAssertEqual(model.newEntryAttachmentIds.contains("attachment"), !invalidatesContext)
        }
    }

    @MainActor
    private func makeModel(source: DocumentsMockDataSource) -> PairedPatientsWorkspaceModel {
        let suiteName = "PairedPatientsWorkspaceModelDocumentsTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        let pairedStore = HomeBasePairedStore(
            userDefaults: defaults,
            keychainReader: { _, _ in .success(nil) },
            keychainWriter: { _, _, _ in .success(()) },
            keychainDeleter: { _, _ in .success(()) }
        )
        let cacheDirectory = FileManager.default.temporaryDirectory
            .appendingPathComponent("PairedPatientsWorkspaceModelDocumentsTests-\(UUID().uuidString)", isDirectory: true)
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

    private func sealedField(_ value: String) -> String {
        guard let json = CryptoService.jsonEncode(value), let sealed = CryptoService.encryptField(json, masterKey: masterKey) else {
            fatalError("fixture sealing must not fail")
        }
        return sealed
    }

    private func detail(id: String) -> HomeBasePatientDetail {
        HomeBasePatientDetail(
            id: id, firstName: "Xdemo", lastName: "Zcase", birthDate: nil, taxCode: "CF_TEST_00000001",
            address: nil, phone: nil, caregiver: nil, exemptions: nil, diagnoses: nil, monitoringProfile: nil,
            statusReason: nil, notes: nil, aiSummary: nil, documentInsights: nil, isAdi: false, isArchived: false,
            version: 1, ambulatoryId: "AMB-1", createdAt: nil, updatedAt: Date(timeIntervalSince1970: 1_750_000_000),
            deletedAt: nil, deletionReason: nil
        )
    }

    /// Two document insights, one with a follow-up matching an already-existing
    /// checkup title (must be excluded) and one that stays a live suggestion.
    private func detailWithInsights(id: String) -> HomeBasePatientDetail {
        let json = """
        [
            {
                "id": "insight-1",
                "fileName": "referto-cardio.pdf",
                "date": "2026-06-01T00:00:00.000Z",
                "summary": "Referto cardiologico di controllo.",
                "evidencePack": {
                    "schemaVersion": "mediflow.document_evidence_pack.v2",
                    "source": { "documentInsightId": "insight-1", "fileName": "referto-cardio.pdf", "documentDate": "2026-06-01T00:00:00.000Z" },
                    "facts": [
                        { "id": "f1", "kind": "followup", "label": "Controllo cardiologico", "excerpt": "da ripetere fra 6 mesi", "sourceId": "s1", "temporality": "planned", "status": "planned", "origin": "documented" }
                    ]
                }
            },
            {
                "id": "insight-2",
                "fileName": "referto-derma.pdf",
                "date": "2026-06-02T00:00:00.000Z",
                "summary": "Referto dermatologico.",
                "evidencePack": {
                    "schemaVersion": "mediflow.document_evidence_pack.v2",
                    "source": { "documentInsightId": "insight-2", "fileName": "referto-derma.pdf", "documentDate": "2026-06-02T00:00:00.000Z" },
                    "facts": [
                        { "id": "f2", "kind": "followup", "label": "Controllo dermatologico", "excerpt": "da rivalutare in ambulatorio", "sourceId": "s2", "temporality": "planned", "status": "planned", "origin": "documented" }
                    ]
                }
            }
        ]
        """
        return HomeBasePatientDetail(
            id: id, firstName: "Xdemo", lastName: "Zcase", birthDate: nil, taxCode: "CF_TEST_00000001",
            address: nil, phone: nil, caregiver: nil, exemptions: nil, diagnoses: nil, monitoringProfile: nil,
            statusReason: nil, notes: nil, aiSummary: nil, documentInsights: json, isAdi: false, isArchived: false,
            version: 1, ambulatoryId: "AMB-1", createdAt: nil, updatedAt: Date(timeIntervalSince1970: 1_750_000_000),
            deletedAt: nil, deletionReason: nil
        )
    }

    private func checkup(id: String, title: String) -> HomeBaseCheckupSummary {
        HomeBaseCheckupSummary(
            id: id, patientId: "p1", date: Date(timeIntervalSince1970: 1_750_000_000), title: title, notes: nil,
            status: "pending", source: "manual", version: 1, createdAt: nil, updatedAt: nil, deletedAt: nil, deletionReason: nil
        )
    }

    private func attachmentSummary(
        id: String, name: String, ocrState: HomeBaseDocumentOcrQueueState? = nil, ocrReason: HomeBaseDocumentOcrQueueReason? = nil,
        currentness: HomeBaseAttachmentCurrentness? = nil
    ) -> HomeBaseAttachmentSummary {
        HomeBaseAttachmentSummary(
            id: id, patientId: "p1", name: name, type: "application/pdf", size: 1024, path: sealedField("uploads/\(id)"),
            summarySnapshot: nil, parseEvidenceArtifactSnapshot: nil, ocrQueueState: ocrState, ocrQueueReason: ocrReason,
            ocrQueueUpdatedAt: nil, ocrReplayArtifactSnapshot: nil, createdAt: Date(timeIntervalSince1970: 1_750_000_000),
            currentness: currentness
        )
    }

    private func attachmentDetail(id: String, patientId: String = "p1", name: String, data: String) -> HomeBaseAttachmentDetail {
        HomeBaseAttachmentDetail(
            id: id, patientId: patientId, name: name, type: "application/pdf", size: 1024, path: sealedField("uploads/\(id)"),
            summarySnapshot: nil, parseEvidenceArtifactSnapshot: nil, ocrQueueState: nil, ocrQueueReason: nil,
            ocrQueueUpdatedAt: nil, ocrReplayArtifactSnapshot: nil, createdAt: Date(timeIntervalSince1970: 1_750_000_000),
            data: data
        )
    }
}

actor DocumentsMockDataSource: HomeBasePatientsDataSource {
    private let details: [String: HomeBasePatientDetail]
    private let attachments: [HomeBaseAttachmentSummary]
    private let attachmentDetailFixture: HomeBaseAttachmentDetail?
    private let checkups: [HomeBaseCheckupSummary]
    private let capabilitiesFixture: [NetworkCapability]
    private let fetchAttachmentDelayNanoseconds: UInt64
    private let fetchCapabilitiesDelayNanoseconds: UInt64
    private let failAttachmentList: Bool
    private let collectionChangedOnCreate: Bool
    private(set) var fetchAttachmentListCount = 0
    private let failCreate: Bool
    private let denyCreate: Bool
    private let suspendCreate: Bool
    private var createContinuation: CheckedContinuation<Void, Never>?
    private(set) var lastEntryPayload: HomeBaseEntryCreatePayload?
    private(set) var lastCreatePayload: HomeBaseAttachmentCreatePayload?
    private(set) var lastCreatePatientId: String?
    private(set) var createAttachmentCalls = 0
    private(set) var fetchAttachmentCount = 0

    init(
        details: [String: HomeBasePatientDetail],
        attachments: [HomeBaseAttachmentSummary] = [],
        attachmentDetail: HomeBaseAttachmentDetail? = nil,
        checkups: [HomeBaseCheckupSummary] = [],
        capabilities: [NetworkCapability] = [],
        fetchAttachmentDelayNanoseconds: UInt64 = 0,
        fetchCapabilitiesDelayNanoseconds: UInt64 = 0,
        failAttachmentList: Bool = false, failCreate: Bool = false, denyCreate: Bool = false,
        suspendCreate: Bool = false, collectionChangedOnCreate: Bool = false
    ) {
        self.collectionChangedOnCreate = collectionChangedOnCreate
        self.failAttachmentList = failAttachmentList
        self.failCreate = failCreate
        self.denyCreate = denyCreate
        self.suspendCreate = suspendCreate
        self.details = details
        self.attachments = attachments
        self.attachmentDetailFixture = attachmentDetail
        self.checkups = checkups
        self.capabilitiesFixture = capabilities
        self.fetchAttachmentDelayNanoseconds = fetchAttachmentDelayNanoseconds
        self.fetchCapabilitiesDelayNanoseconds = fetchCapabilitiesDelayNanoseconds
    }

    func login(username: String?, password: String, credentials: HomeBasePairedCredentials) async throws -> HomeBaseLoginResult {
        HomeBaseLoginResult(sessionCookie: "sid=test", encryptedMasterKey: nil, salt: nil)
    }

    func changePin(currentPin: String, newPin: String, encryptedMasterKey: String, salt: String, credentials: HomeBasePairedCredentials, sessionCookie: String) async throws -> HomeBaseMutationAcknowledgement {
        HomeBaseMutationAcknowledgement(success: true)
    }

    func logout(credentials: HomeBasePairedCredentials, sessionCookie: String) async throws -> HomeBaseMutationAcknowledgement {
        HomeBaseMutationAcknowledgement(success: true)
    }

    func fetchAccountProfile(credentials: HomeBasePairedCredentials, sessionCookie: String) async throws -> HomeBaseAccountProfile {
        throw HomeBaseClientError.contract
    }
    func updateProfile(
        expectedVersion: String, displayName: String?, ambulatoryName: String?, archiveGeneration: String,
        credentials: HomeBasePairedCredentials, sessionCookie: String
    ) async throws -> HomeBaseAccountProfile {
        throw HomeBaseClientError.contract
    }

    func createAmbulatory(payload: HomeBaseAmbulatoryCreatePayload, credentials: HomeBasePairedCredentials, sessionCookie: String) async throws -> HomeBaseAmbulatoryMutationResponse {
        HomeBaseAmbulatoryMutationResponse(success: true, id: payload.id ?? "amb", version: 1)
    }

    func updateAmbulatory(id: String, payload: HomeBaseAmbulatoryUpdatePayload, credentials: HomeBasePairedCredentials, sessionCookie: String) async throws -> HomeBaseAmbulatoryMutationResponse {
        HomeBaseAmbulatoryMutationResponse(success: true, version: payload.expectedVersion + 1)
    }


    func fetchPatients(credentials: HomeBasePairedCredentials, sessionCookie: String, ambulatoryId: String?, includeDeleted: Bool) async throws -> [HomeBasePatientSummary] {
        details.values.map {
            HomeBasePatientSummary(
                id: $0.id, firstName: $0.firstName, lastName: $0.lastName, birthDate: $0.birthDate, taxCode: $0.taxCode,
                isAdi: $0.isAdi, isArchived: $0.isArchived, version: $0.version, updatedAt: $0.updatedAt,
                deletedAt: $0.deletedAt, deletionReason: $0.deletionReason, diagnoses: $0.diagnoses
            )
        }
    }

    func fetchPatients(credentials: HomeBasePairedCredentials, sessionCookie: String, ambulatoryId: String?, includeDiagnoses: Bool) async throws -> [HomeBasePatientSummary] {
        try await fetchPatients(credentials: credentials, sessionCookie: sessionCookie, ambulatoryId: ambulatoryId, includeDeleted: false)
    }

    func fetchNetworkAmbulatories(credentials: HomeBasePairedCredentials, sessionCookie: String, ambulatoryId: String?) async throws -> [NetworkAmbulatorySummary] {
        []
    }

    func searchDrugs(query: String, limit: Int, credentials: HomeBasePairedCredentials, sessionCookie: String, ambulatoryId: String?) async throws -> [HomeBaseDrugSummary] {
        []
    }

    func searchExemptions(query: String, limit: Int, credentials: HomeBasePairedCredentials, sessionCookie: String, ambulatoryId: String?) async throws -> [HomeBaseExemptionSummary] {
        []
    }

    func searchTerminology(system: String, query: String, limit: Int, credentials: HomeBasePairedCredentials, sessionCookie: String, ambulatoryId: String?) async throws -> [HomeBaseTerminologyItem] {
        []
    }

    func resolveTerminology(system: String, code: String, credentials: HomeBasePairedCredentials, sessionCookie: String, ambulatoryId: String?) async throws -> HomeBaseTerminologyItem {
        throw HomeBaseClientError.httpStatus(404, "Not found")
    }

    func fetchTerminologySystems(credentials: HomeBasePairedCredentials, sessionCookie: String, ambulatoryId: String?) async throws -> [HomeBaseTerminologyRegistryEntry] {
        []
    }

    func fetchPatient(id: String, credentials: HomeBasePairedCredentials, sessionCookie: String, ambulatoryId: String?) async throws -> HomeBasePatientDetail {
        guard let detail = details[id] else { throw HomeBaseClientError.httpStatus(404, "Not found") }
        return detail
    }

    func updatePatient(patientId: String, payload: HomeBasePatientUpdatePayload, credentials: HomeBasePairedCredentials, sessionCookie: String, ambulatoryId: String?) async throws -> HomeBaseMutationAcknowledgement {
        HomeBaseMutationAcknowledgement(success: true)
    }

    func createPatient(payload: HomeBasePatientCreatePayload, credentials: HomeBasePairedCredentials, sessionCookie: String, ambulatoryId: String?) async throws -> HomeBaseCreatedResource {
        HomeBaseCreatedResource(id: "created", version: 1)
    }

    func softDeletePatient(id: String, version: Int, sealedReason: String?, credentials: HomeBasePairedCredentials, sessionCookie: String, ambulatoryId: String?) async throws -> HomeBaseCreatedResource {
        HomeBaseCreatedResource(id: id, version: version + 1)
    }

    func restorePatient(id: String, version: Int, credentials: HomeBasePairedCredentials, sessionCookie: String, ambulatoryId: String?) async throws -> HomeBaseCreatedResource {
        HomeBaseCreatedResource(id: id, version: version + 1)
    }

    func fetchEntries(patientId: String, credentials: HomeBasePairedCredentials, sessionCookie: String, ambulatoryId: String?, limit: Int) async throws -> [HomeBaseEntrySummary] {
        []
    }

    func createEntry(patientId: String, payload: HomeBaseEntryCreatePayload, credentials: HomeBasePairedCredentials, sessionCookie: String, ambulatoryId: String?) async throws -> HomeBaseCreatedResource {
        lastEntryPayload = payload
        return HomeBaseCreatedResource(id: payload.id, version: 1)
    }

    func updateEntry(patientId: String, entryId: String, payload: HomeBaseEntryUpdatePayload, credentials: HomeBasePairedCredentials, sessionCookie: String, ambulatoryId: String?) async throws -> HomeBaseMutationAcknowledgement {
        HomeBaseMutationAcknowledgement(success: true)
    }

    func fetchAttachments(patientId: String, credentials: HomeBasePairedCredentials, sessionCookie: String, ambulatoryId: String?) async throws -> [HomeBaseAttachmentSummary] {
        fetchAttachmentListCount += 1
        if failAttachmentList { throw URLError(.networkConnectionLost) }
        return attachments
    }

    func fetchAttachment(patientId: String, attachmentId: String, credentials: HomeBasePairedCredentials, sessionCookie: String, ambulatoryId: String?) async throws -> HomeBaseAttachmentDetail {
        fetchAttachmentCount += 1
        if fetchAttachmentDelayNanoseconds > 0 {
            try await Task.sleep(nanoseconds: fetchAttachmentDelayNanoseconds)
        }
        guard let attachmentDetailFixture else { throw HomeBaseClientError.httpStatus(404, "Not found") }
        return attachmentDetailFixture
    }

    func createAttachment(patientId: String, payload: HomeBaseAttachmentCreatePayload, credentials: HomeBasePairedCredentials, sessionCookie: String, ambulatoryId: String?) async throws -> HomeBaseCreatedResource {
        createAttachmentCalls += 1
        lastCreatePatientId = patientId
        lastCreatePayload = payload
        if suspendCreate { await withCheckedContinuation { createContinuation = $0 } }
        if collectionChangedOnCreate { throw HomeBaseClientError.attachmentCollectionChanged }
        if failCreate {
            if denyCreate { throw HomeBaseClientError.httpStatus(403, "Forbidden") }
            throw URLError(.networkConnectionLost)
        }
        return HomeBaseCreatedResource(id: "attachment", version: nil)
    }

    func resumeCreate() {
        createContinuation?.resume()
        createContinuation = nil
    }

    func computeVisitDraft(input: HomeBaseVisitDraftInput, credentials: HomeBasePairedCredentials, sessionCookie: String, ambulatoryId: String?) async throws -> HomeBaseVisitDraftResponse {
        throw HomeBaseClientError.contract
    }

    func fetchAiRuntimeStatus(credentials: HomeBasePairedCredentials, sessionCookie: String, ambulatoryId: String?) async throws -> HomeBaseNetworkAiRuntimeSummary {
        throw HomeBaseClientError.contract
    }

    func fetchTherapies(patientId: String, credentials: HomeBasePairedCredentials, sessionCookie: String, ambulatoryId: String?, limit: Int) async throws -> [HomeBaseTherapySummary] {
        []
    }

    func createTherapy(patientId: String, payload: HomeBaseTherapyCreatePayload, credentials: HomeBasePairedCredentials, sessionCookie: String, ambulatoryId: String?) async throws -> HomeBaseCreatedResource {
        HomeBaseCreatedResource(id: "therapy", version: 1)
    }

    func updateTherapy(patientId: String, therapyId: String, payload: HomeBaseTherapyUpdatePayload, credentials: HomeBasePairedCredentials, sessionCookie: String, ambulatoryId: String?) async throws -> HomeBaseMutationAcknowledgement {
        HomeBaseMutationAcknowledgement(success: true)
    }

    func fetchCheckups(patientId: String, credentials: HomeBasePairedCredentials, sessionCookie: String, ambulatoryId: String?, limit: Int) async throws -> [HomeBaseCheckupSummary] {
        checkups
    }

    func fetchScopedCheckups(dateFrom: Date?, dateTo: Date?, status: [String], limit: Int?, credentials: HomeBasePairedCredentials, sessionCookie: String, ambulatoryId: String?) async throws -> [HomeBaseCheckupSummary] { checkups }
    func fetchScopedEntries(type: String?, dateFrom: Date?, dateTo: Date?, limit: Int?, credentials: HomeBasePairedCredentials, sessionCookie: String, ambulatoryId: String?) async throws -> [HomeBaseEntrySummary] { [] }

    func createCheckup(patientId: String, payload: HomeBaseCheckupCreatePayload, credentials: HomeBasePairedCredentials, sessionCookie: String, ambulatoryId: String?) async throws -> HomeBaseCreatedResource {
        HomeBaseCreatedResource(id: "checkup", version: 1)
    }

    func updateCheckup(patientId: String, checkupId: String, payload: HomeBaseCheckupUpdatePayload, credentials: HomeBasePairedCredentials, sessionCookie: String, ambulatoryId: String?) async throws -> HomeBaseMutationAcknowledgement {
        HomeBaseMutationAcknowledgement(success: true)
    }

    func fetchObservations(patientId: String, credentials: HomeBasePairedCredentials, sessionCookie: String, ambulatoryId: String?, limit: Int) async throws -> [HomeBaseObservationSummary] {
        []
    }

    func createObservation(patientId: String, payload: HomeBaseObservationCreatePayload, credentials: HomeBasePairedCredentials, sessionCookie: String, ambulatoryId: String?) async throws -> HomeBaseCreatedResource {
        HomeBaseCreatedResource(id: "observation", version: 1)
    }

    func updateObservation(patientId: String, observationId: String, payload: HomeBaseObservationUpdatePayload, credentials: HomeBasePairedCredentials, sessionCookie: String, ambulatoryId: String?) async throws -> HomeBaseMutationAcknowledgement {
        HomeBaseMutationAcknowledgement(success: true)
    }

    func fetchServicePrescriptions(patientId: String, credentials: HomeBasePairedCredentials, sessionCookie: String, ambulatoryId: String?) async throws -> [HomeBaseServicePrescriptionSummary] {
        []
    }

    func createServicePrescription(payload: HomeBaseServicePrescriptionCreatePayload, credentials: HomeBasePairedCredentials, sessionCookie: String, ambulatoryId: String?) async throws -> HomeBaseCreatedResource {
        HomeBaseCreatedResource(id: "service", version: 1)
    }

    func updateServicePrescription(prescriptionId: String, payload: HomeBaseServicePrescriptionUpdatePayload, credentials: HomeBasePairedCredentials, sessionCookie: String, ambulatoryId: String?) async throws -> HomeBaseMutationAcknowledgement {
        HomeBaseMutationAcknowledgement(success: true)
    }

    func fetchServicePrescriptionItems(patientId: String?, prescriptionId: String?, credentials: HomeBasePairedCredentials, sessionCookie: String, ambulatoryId: String?) async throws -> [HomeBaseServicePrescriptionItemSummary] {
        []
    }

    func createServicePrescriptionItem(payload: HomeBaseServicePrescriptionItemCreatePayload, credentials: HomeBasePairedCredentials, sessionCookie: String, ambulatoryId: String?) async throws -> HomeBaseCreatedResource {
        HomeBaseCreatedResource(id: "service-item", version: 1)
    }

    func updateServicePrescriptionItem(itemId: String, payload: HomeBaseServicePrescriptionItemUpdatePayload, credentials: HomeBasePairedCredentials, sessionCookie: String, ambulatoryId: String?) async throws -> HomeBaseMutationAcknowledgement {
        HomeBaseMutationAcknowledgement(success: true)
    }

    func fetchServiceCatalog(query: String?, code: String?, limit: Int, credentials: HomeBasePairedCredentials, sessionCookie: String, ambulatoryId: String?) async throws -> [HomeBaseServiceCatalogEntrySummary] {
        []
    }

    func fetchServiceCatalogCount(credentials: HomeBasePairedCredentials, sessionCookie: String, ambulatoryId: String?) async throws -> HomeBaseCatalogCountResponse {
        HomeBaseCatalogCountResponse(count: 0)
    }

    func fetchProstheticPrescriptions(patientId: String, credentials: HomeBasePairedCredentials, sessionCookie: String, ambulatoryId: String?) async throws -> [HomeBaseProstheticPrescriptionSummary] {
        []
    }

    func createProstheticPrescription(payload: HomeBaseProstheticPrescriptionCreatePayload, credentials: HomeBasePairedCredentials, sessionCookie: String, ambulatoryId: String?) async throws -> HomeBaseCreatedResource {
        HomeBaseCreatedResource(id: "prosthetic", version: 1)
    }

    func updateProstheticPrescription(prescriptionId: String, payload: HomeBaseProstheticPrescriptionUpdatePayload, credentials: HomeBasePairedCredentials, sessionCookie: String, ambulatoryId: String?) async throws -> HomeBaseMutationAcknowledgement {
        HomeBaseMutationAcknowledgement(success: true)
    }

    func fetchNetworkCapabilities(credentials: HomeBasePairedCredentials, sessionCookie: String, ambulatoryId: String?) async throws -> NetworkCapabilitiesResponse {
        if fetchCapabilitiesDelayNanoseconds > 0 {
            try await Task.sleep(nanoseconds: fetchCapabilitiesDelayNanoseconds)
        }
        return NetworkCapabilitiesResponse(nodeId: "node", operatingMode: "network-home-base", protocolVersion: "1", capabilities: capabilitiesFixture)
    }

    func fetchNetworkIdentity(credentials: HomeBasePairedCredentials, sessionCookie: String, ambulatoryId: String?) async throws -> NetworkIdentitySummary {
        throw HomeBaseClientError.contract
    }

    func fetchNetworkNode(credentials: HomeBasePairedCredentials, sessionCookie: String, ambulatoryId: String?) async throws -> NetworkNodeSummary {
        NetworkNodeSummary(
            nodeId: "node", displayName: "Mac", role: "home-base-candidate", operatingMode: "network-home-base",
            protocolVersion: "1", transport: NetworkNodeSummary.Transport(apiBasePath: "/api/v1", tlsRequired: true, localTlsPort: 3443)
        )
    }

    func fetchNetworkRevision(credentials: HomeBasePairedCredentials, sessionCookie: String, ambulatoryId: String?) async throws -> NetworkRevisionSummary {
        NetworkRevisionSummary(revision: "1", sourceFingerprint: "src", fingerprint: "stable")
    }

    func fetchFseValidatePatient(patientId: String, credentials: HomeBasePairedCredentials, sessionCookie: String, ambulatoryId: String?) async throws -> HomeBaseValidatePatientExportResponse {
        HomeBaseValidatePatientExportResponse(
            patientId: patientId, hasErrors: false, hasWarnings: false,
            therapyMedication: HomeBaseFseValidationSummary(total: 0, ok: 0, withErrors: 0, withWarnings: 0, errorCount: 0, warningCount: 0, items: []),
            observationVitals: HomeBaseFseValidationSummary(total: 0, ok: 0, withErrors: 0, withWarnings: 0, errorCount: 0, warningCount: 0, items: [])
        )
    }

    func validateFseDocument(payload: HomeBaseFseDocumentValidationPayload, credentials: HomeBasePairedCredentials, sessionCookie: String, ambulatoryId: String?) async throws -> HomeBaseFseDocumentValidationResponse {
        HomeBaseFseDocumentValidationResponse(ok: true, profile: payload.profile, errors: [], warnings: [])
    }
}


@MainActor
final class PairedAttachmentImportBatchTests: XCTestCase {
    private let urls = ["one.pdf", "two.pdf", "three.pdf"].map { URL(fileURLWithPath: "/synthetic/" + $0) }
    private func settle(_ batch: PairedAttachmentImportBatch) async {
        for _ in 0..<1000 where batch.isRunning { await Task.yield() }
        XCTAssertFalse(batch.isRunning)
    }
    func testUploadsSequentiallyAndKeepsIndividualAcknowledgements() async {
        let batch = PairedAttachmentImportBatch()
        var calls: [String] = [], active = 0, maximumActive = 0
        batch.start(urls, isCurrent: { true }) { url in
            active += 1; maximumActive = max(maximumActive, active)
            calls.append(url.lastPathComponent)
            await Task.yield(); active -= 1
            return .uploaded
        }
        await settle(batch)
        XCTAssertEqual(calls, urls.map(\.lastPathComponent)); XCTAssertEqual(maximumActive, 1)
        XCTAssertEqual(batch.results.map(\.message), ["Caricato", "Caricato", "Caricato"])
    }
    func testUnconfirmedResultStopsBatchWithoutRetryOrCallingRemainingFiles() async {
        let batch = PairedAttachmentImportBatch(); var calls = 0
        batch.start(urls, isCurrent: { true }) { _ in calls += 1; return calls == 1 ? .uploaded : .unconfirmed }
        await settle(batch)
        XCTAssertEqual(calls, 2)
        XCTAssertEqual(batch.results[0].message, "Caricato")
        XCTAssertTrue(batch.results[1].message.contains("non confermato"))
        XCTAssertEqual(batch.results[2].message, "Non avviato")
    }
    func testChangedListStopsBatchAndSaysTheFileWasNotSaved() async {
        let batch = PairedAttachmentImportBatch(); var calls = 0
        batch.start(urls, isCurrent: { true }) { _ in calls += 1; return calls == 1 ? .uploaded : .listChanged }
        await settle(batch)
        XCTAssertEqual(calls, 2)
        XCTAssertEqual(batch.results[1].message, "Non caricato: l’elenco dei documenti è cambiato. Controlla l’elenco aggiornato, poi scegli di nuovo i file.")
        XCTAssertEqual(batch.results[2].message, "Non avviato")
    }
    func testAcknowledgedUploadWithRefreshFailureIsNotReportedAsUnconfirmedOrRetried() async {
        let batch = PairedAttachmentImportBatch(); var calls = 0
        batch.start(urls, isCurrent: { true }) { _ in calls += 1; return .uploadedNeedsRefresh }
        await settle(batch)
        XCTAssertEqual(calls, 1); XCTAssertTrue(batch.results[0].message.hasPrefix("Caricato;"))
        XCTAssertEqual(batch.results[1].message, "Non avviato")
    }
    func testCancellationClearsFilenamesAndLateCompletionCannotRestartOrPublish() async {
        let batch = PairedAttachmentImportBatch()
        var pending: CheckedContinuation<PairedAttachmentUploadOutcome, Never>?, calls = 0
        batch.start(urls, isCurrent: { true }) { _ in
            calls += 1
            return await withCheckedContinuation { pending = $0 }
        }
        for _ in 0..<1000 where pending == nil { await Task.yield() }
        XCTAssertNotNil(pending)
        batch.cancel()
        batch.start(urls, isCurrent: { true }) { _ in calls += 1; return .uploaded }
        XCTAssertTrue(batch.results.isEmpty); XCTAssertEqual(calls, 1)
        pending?.resume(returning: .uploaded)
        for _ in 0..<100 { await Task.yield() }
        XCTAssertTrue(batch.results.isEmpty); XCTAssertEqual(calls, 1)
    }
    func testVoluntaryStopPreservesFirstSuccessAndAcceptsOnlyUsefulLateAcknowledgement() async {
        for acknowledged in [false, true] {
            let batch = PairedAttachmentImportBatch()
            var pending: CheckedContinuation<PairedAttachmentUploadOutcome, Never>?, calls = 0
            batch.start(urls, isCurrent: { true }) { _ in
                calls += 1
                if calls == 1 { return .uploaded }
                return await withCheckedContinuation { pending = $0 }
            }
            for _ in 0..<1000 where pending == nil { await Task.yield() }
            XCTAssertEqual(calls, 2); XCTAssertNotNil(pending)
            batch.stop()
            XCTAssertEqual(batch.results[0].message, "Caricato")
            XCTAssertTrue(batch.results[1].message.contains("non ancora confermato"))
            XCTAssertEqual(batch.results[2].message, "Non avviato")
            XCTAssertTrue(batch.isRunning); XCTAssertTrue(batch.isStopping)
            batch.start(urls, isCurrent: { true }) { _ in calls += 1; return .uploaded }
            XCTAssertEqual(calls, 2)
            pending?.resume(returning: acknowledged ? .uploaded : .unconfirmed)
            await settle(batch)
            XCTAssertEqual(calls, 2); XCTAssertEqual(batch.results[0].message, "Caricato")
            if acknowledged { XCTAssertEqual(batch.results[1].message, "Caricato") }
            else { XCTAssertTrue(batch.results[1].message.contains("non confermato")) }
            XCTAssertEqual(batch.results[2].message, "Non avviato")
        }
    }
    func testContextChangeAfterUploadDiscardsResultsAndNeverStartsNextFile() async {
        let batch = PairedAttachmentImportBatch(); var current = true, calls = 0
        batch.start(urls, isCurrent: { current }) { _ in calls += 1; current = false; return .uploaded }
        await settle(batch)
        XCTAssertTrue(batch.results.isEmpty); XCTAssertEqual(calls, 1)
    }
}
