import CryptoKit
import XCTest
@testable import MediFlowCore
@testable import MediFlowAppleShared

// S7 (Wave 5): model-level coverage for the diary entry editor -- WYSIWYG via
// the transcoder (D11), attachment references validated before seal (D4), and
// the visit-draft compute/review/insert flow (D5). Payload-reale checks per
// spec trappole: assert on the real HomeBaseEntryCreatePayload/UpdatePayload
// the client actually builds, not a hand-constructed stand-in.
final class PairedPatientsWorkspaceModelS7Tests: XCTestCase {
    private let masterKey = SymmetricKey(data: Data(repeating: 5, count: 32))

    // MARK: - D11: transcoder is the only save path, 2000-char limit is gone

    func testCreateEntrySealsTranscoderRenderNotRawEditorState() async throws {
        let patient = detail(id: "p1")
        let source = S7MockDataSource(details: ["p1": patient])
        let model = await makeModel(source: source)
        await model.configurePairedOnlineForTests(masterKey: masterKey, selectedPatient: patient)

        await MainActor.run {
            model.newEntryEditorDocument.appendNewBlock(kind: .paragraph)
            let id = model.newEntryEditorDocument.blocks[0].id
            model.newEntryEditorDocument.updateText(id: id, text: "Quadro stabile")
            model.newEntryEditorDocument.toggleBold(id: id)
        }
        await model.createEntryForSelectedPatient()

        let payload = await source.lastCreateEntryPayload
        let unwrapped = try XCTUnwrap(payload)
        let decryptedContent = try XCTUnwrap(CryptoService.decryptField(unwrapped.content, masterKey: masterKey))
        let decodedContent = CryptoService.jsonDecodeString(decryptedContent)
        XCTAssertEqual(decodedContent, "<p><strong>Quadro stabile</strong></p>")
        // The saved HTML must itself be a transcoder fixed point (never raw
        // operator input bypassing ClinicalRichText.render).
        let stabilized = ClinicalRichText.render(document: ClinicalRichText.parse(html: decodedContent ?? ""))
        XCTAssertEqual(stabilized, decodedContent)
    }

    func testCreateEntryAllowsContentLongerThan2000CharsWebParity() async throws {
        let patient = detail(id: "p1")
        let source = S7MockDataSource(details: ["p1": patient])
        let model = await makeModel(source: source)
        await model.configurePairedOnlineForTests(masterKey: masterKey, selectedPatient: patient)

        let longText = String(repeating: "a", count: 2500)
        await MainActor.run {
            model.newEntryEditorDocument.appendNewBlock(kind: .paragraph)
            model.newEntryEditorDocument.updateText(id: model.newEntryEditorDocument.blocks[0].id, text: longText)
        }
        let canCreate = await model.canCreateEntry
        XCTAssertTrue(canCreate, "2000-char limit must be gone (D11 web parity)")

        await model.createEntryForSelectedPatient()
        let createCount = await source.createEntryCalls
        XCTAssertEqual(createCount, 1)
        let payload = await source.lastCreateEntryPayload
        let unwrapped = try XCTUnwrap(payload)
        let decryptedContent = try XCTUnwrap(CryptoService.decryptField(unwrapped.content, masterKey: masterKey))
        let decodedContent = try XCTUnwrap(CryptoService.jsonDecodeString(decryptedContent))
        XCTAssertTrue(decodedContent.count > 2000)
    }

    func testInsertNewEntrySOAPTemplateGoesThroughTranscoder() async {
        let patient = detail(id: "p1")
        let model = await makeModel(source: S7MockDataSource(details: ["p1": patient]))
        await model.configurePairedOnlineForTests(masterKey: masterKey, selectedPatient: patient)

        await MainActor.run { model.insertNewEntrySOAPTemplate() }

        let document = await model.newEntryEditorDocument
        XCTAssertEqual(document.blocks.count, 4)
        XCTAssertEqual(document.renderedHTML, ClinicalSOAPTemplate.html)
    }

    // MARK: - D4/ADR 0076 Classe B: attachment references validated before seal

    func testCreateEntrySealsValidatedAttachmentReferences() async throws {
        let patient = detail(id: "p1")
        let source = S7MockDataSource(
            details: ["p1": patient],
            attachments: [attachmentSummary(id: "a1", name: "referto.pdf", type: "application/pdf")]
        )
        let model = await makeModel(source: source)
        await model.configurePairedOnlineForTests(masterKey: masterKey, selectedPatient: patient)
        await model.loadSelectedPatientAttachments()

        await MainActor.run {
            model.newEntryEditorDocument.appendNewBlock(kind: .paragraph)
            model.newEntryEditorDocument.updateText(id: model.newEntryEditorDocument.blocks[0].id, text: "Vedi referto allegato")
            model.toggleNewEntryAttachmentReference("a1")
        }
        await model.createEntryForSelectedPatient()

        let lastCreateEntryPayload = await source.lastCreateEntryPayload
        let payload = try XCTUnwrap(lastCreateEntryPayload)
        let attachmentsField = try XCTUnwrap(payload.attachments)
        let decrypted = try XCTUnwrap(CryptoService.decryptField(attachmentsField, masterKey: masterKey))
        let ids = try JSONDecoder().decode([String].self, from: Data(decrypted.utf8))
        XCTAssertEqual(ids, ["a1"])
    }

    func testCreateEntryRejectsUnownedAttachmentReferenceBeforeSealing() async throws {
        let patient = detail(id: "p1")
        // "a1" is NOT in the patient's loaded attachment list: only "a2" is.
        let source = S7MockDataSource(
            details: ["p1": patient],
            attachments: [attachmentSummary(id: "a2", name: "altro.pdf", type: "application/pdf")]
        )
        let model = await makeModel(source: source)
        await model.configurePairedOnlineForTests(masterKey: masterKey, selectedPatient: patient)
        await model.loadSelectedPatientAttachments()

        await MainActor.run {
            model.newEntryEditorDocument.appendNewBlock(kind: .paragraph)
            model.newEntryEditorDocument.updateText(id: model.newEntryEditorDocument.blocks[0].id, text: "Contenuto")
            // Simulates a stale/foreign id reaching the model despite the picker
            // only listing loaded attachments (defense in depth, D4).
            model.toggleNewEntryAttachmentReference("a1")
        }
        await model.createEntryForSelectedPatient()

        let createCount = await source.createEntryCalls
        XCTAssertEqual(createCount, 0, "an unowned attachment id must block the write before it ever reaches the wire")
        let error = await model.errorMessage
        XCTAssertEqual(error, "Riferimenti allegato non appartenenti al paziente: a1")
    }

    func testChangingPatientClearsAttachmentCacheAndRejectsPreviousPatientReference() async {
        let patientA = detail(id: "p1")
        let patientB = detail(id: "p2")
        let source = S7MockDataSource(
            details: ["p1": patientA, "p2": patientB],
            attachments: [attachmentSummary(id: "a1", name: "referto-a.pdf", type: "application/pdf")]
        )
        let model = await makeModel(source: source)
        await model.configurePairedOnlineForTests(masterKey: masterKey, selectedPatient: patientA)
        await model.loadSelectedPatientAttachments()

        await MainActor.run {
            model.toggleNewEntryAttachmentReference("a1")
            model.startEditingEntry(
                entrySummary(id: "e1", content: "<p>Voce A</p>", attachments: "[\"a1\"]", version: 1)
            )
        }

        await model.loadPatient(summary(for: patientB))

        let cachedAttachments = await model.attachments
        let cachedPatientId = await model.attachmentsPatientId
        let newSelection = await model.newEntryAttachmentIds
        let editSelection = await model.editEntryAttachmentIds
        XCTAssertTrue(cachedAttachments.isEmpty)
        XCTAssertNil(cachedPatientId)
        XCTAssertTrue(newSelection.isEmpty)
        XCTAssertTrue(editSelection.isEmpty)

        await MainActor.run {
            model.newEntryEditorDocument.appendNewBlock(kind: .paragraph)
            model.newEntryEditorDocument.updateText(
                id: model.newEntryEditorDocument.blocks[0].id,
                text: "Voce B"
            )
            model.toggleNewEntryAttachmentReference("a1")
        }
        await model.createEntryForSelectedPatient()

        let createCount = await source.createEntryCalls
        let error = await model.errorMessage
        XCTAssertEqual(createCount, 0)
        XCTAssertEqual(error, "Carica i documenti del paziente corrente prima di collegarli alla voce.")
    }

    func testEveryScaleDraftKeepsItsPatientAfterSelectionChanges() async throws {
        for definition in ClinicalScales.all {
            let a = detail(id: "p1"), b = detail(id: "p2")
            let source = S7MockDataSource(details: ["p1": a, "p2": b])
            let model = await makeModel(source: source)
            await model.configurePairedOnlineForTests(masterKey: masterKey, selectedPatient: a)
            let captured = await model.makeScaleDraft(definition)
            let draft = try XCTUnwrap(captured)
            await model.loadPatient(summary(for: b))
            let selectedID = await model.selectedPatient?.id
            XCTAssertEqual(selectedID, b.id)
            let saved = await model.submitScale(draft, answers: Dictionary(uniqueKeysWithValues: definition.questions.map { ($0.id, 0) }))
            let target = await source.lastCreateEntryPatientID
            let currentEntries = await model.entries
            XCTAssertTrue(saved, definition.id)
            XCTAssertEqual(target, "p1", definition.id)
            XCTAssertEqual(draft.patientID, "p1")
            XCTAssertEqual(draft.patientVersion, 1)
            XCTAssertTrue(currentEntries.isEmpty, "La cartella B non deve ricevere le voci di A")
        }
    }

    func testScaleDraftRejectsRemovedArchivedDeletedAndWrongPatient() async throws {
        let a = detail(id: "p1")
        for state in ["removed", "archived", "deleted", "wrong-id"] {
            let source = S7MockDataSource(details: ["p1": a])
            let model = await makeModel(source: source)
            await model.configurePairedOnlineForTests(masterKey: masterKey, selectedPatient: a)
            let captured = await model.makeScaleDraft(ClinicalScales.adl)
            let draft = try XCTUnwrap(captured)
            let changed = detail(id: state == "wrong-id" ? "p2" : "p1",
                archived: state == "archived", deleted: state == "deleted", version: state == "version" ? 2 : 1)
            await source.replacePatient(id: "p1", with: state == "removed" ? nil : changed)
            let saved = await model.submitScale(draft, answers: Dictionary(uniqueKeysWithValues: ClinicalScales.adl.questions.map { ($0.id, 0) }))
            let calls = await source.createEntryCalls
            let error = await model.errorMessage
            XCTAssertFalse(saved, state)
            XCTAssertEqual(calls, 0, state)
            XCTAssertNotNil(error, state)
        }
    }

    func testScaleRetryReplaysIdenticalSealedPayloadAfterLostResponse() async throws {
        for definition in ClinicalScales.all {
            let patient = detail(id: "p1")
            let source = S7MockDataSource(details: ["p1": patient])
            await source.configureScaleCommit(replyLost: true)
            let model = await makeModel(source: source)
            await model.configurePairedOnlineForTests(masterKey: masterKey, selectedPatient: patient)
            let captured = await model.makeScaleDraft(definition)
            let draft = try XCTUnwrap(captured)
            let answers = Dictionary(uniqueKeysWithValues: definition.questions.map { ($0.id, 0) })
            let first = await model.submitScale(draft, answers: answers)
            XCTAssertFalse(first)
            let second = await model.submitScale(draft, answers: answers)
            let payloads = await source.scalePayloads
            let committed = await source.scaleCommitCount
            let status = await model.statusMessage
            XCTAssertTrue(second)
            XCTAssertEqual(payloads.count, 2)
            XCTAssertEqual(payloads.first?.id, payloads.last?.id)
            XCTAssertEqual(payloads.first?.date, payloads.last?.date)
            XCTAssertEqual(payloads.first?.title, payloads.last?.title)
            XCTAssertEqual(payloads.first?.content, payloads.last?.content)
            XCTAssertEqual(payloads.first?.metadata, payloads.last?.metadata)
            XCTAssertEqual(committed, 1)
            XCTAssertTrue(status?.contains("già registrata") == true)
        }
    }

    func testScaleRetryCannotChangeAlreadyPreparedAnswers() async throws {
        let patient = detail(id: "p1")
        let source = S7MockDataSource(details: ["p1": patient])
        await source.configureScaleCommit(replyLost: true)
        let model = await makeModel(source: source)
        await model.configurePairedOnlineForTests(masterKey: masterKey, selectedPatient: patient)
        let captured = await model.makeScaleDraft(ClinicalScales.adl)
        let draft = try XCTUnwrap(captured)
        let first = await model.submitScale(draft, answers: Dictionary(uniqueKeysWithValues: ClinicalScales.adl.questions.map { ($0.id, 0) }))
        XCTAssertFalse(first)
        let changed = await model.submitScale(draft, answers: Dictionary(uniqueKeysWithValues: ClinicalScales.adl.questions.map { ($0.id, 1) }))
        let calls = await source.createEntryCalls
        let error = await model.errorMessage
        XCTAssertFalse(changed)
        XCTAssertEqual(calls, 1)
        XCTAssertEqual(error, ClinicalScaleDraftError.answersChanged.localizedDescription)
    }

    func testScalePatientVersionChangeDoesNotBlockActivePatient() async throws {
        let patient = detail(id: "p1")
        let source = S7MockDataSource(details: ["p1": patient])
        let model = await makeModel(source: source)
        await model.configurePairedOnlineForTests(masterKey: masterKey, selectedPatient: patient)
        let captured = await model.makeScaleDraft(ClinicalScales.adl)
        let draft = try XCTUnwrap(captured)
        await source.replacePatient(id: "p1", with: detail(id: "p1", version: 7))
        let saved = await model.submitScale(draft, answers: Dictionary(uniqueKeysWithValues: ClinicalScales.adl.questions.map { ($0.id, 0) }))
        XCTAssertTrue(saved)
        let calls = await source.createEntryCalls
        XCTAssertEqual(calls, 1)
    }

    func testScaleConcurrentArchiveIsRejectedAtCommitAndPreservesDraft() async throws {
        let patient = detail(id: "p1")
        let source = S7MockDataSource(details: ["p1": patient])
        await source.configureScaleCommit(inactiveAtCommit: true)
        let model = await makeModel(source: source)
        await model.configurePairedOnlineForTests(masterKey: masterKey, selectedPatient: patient)
        let captured = await model.makeScaleDraft(ClinicalScales.adl)
        let draft = try XCTUnwrap(captured)
        let saved = await model.submitScale(draft, answers: Dictionary(uniqueKeysWithValues: ClinicalScales.adl.questions.map { ($0.id, 0) }))
        let error = await model.errorMessage
        let commits = await source.scaleCommitCount
        XCTAssertFalse(saved)
        XCTAssertEqual(commits, 0)
        XCTAssertEqual(error, HomeBaseScaleWriteError.patientInactive.localizedDescription)
        XCTAssertEqual(draft.patientID, "p1")
    }

    func testScaleDraftCannotMoveToAnotherSession() async throws {
        let patient = detail(id: "p1")
        let source = S7MockDataSource(details: ["p1": patient])
        let model = await makeModel(source: source)
        await model.configurePairedOnlineForTests(masterKey: masterKey, selectedPatient: patient)
        let captured = await model.makeScaleDraft(ClinicalScales.adl)
        let draft = try XCTUnwrap(captured)
        await model.configurePairedOnlineForTests(sessionCookie: "sid=changed", masterKey: masterKey, selectedPatient: patient)
        let saved = await model.submitScale(draft, answers: Dictionary(uniqueKeysWithValues: ClinicalScales.adl.questions.map { ($0.id, 0) }))
        let calls = await source.createEntryCalls
        let error = await model.errorMessage
        XCTAssertFalse(saved)
        XCTAssertEqual(calls, 0)
        XCTAssertEqual(error, ClinicalScaleDraftError.connectionChanged.localizedDescription)
    }

    func testScaleDraftTitleUsesReadableInstrumentName() async throws {
        let model = await makeModel(source: S7MockDataSource(details: [:]))
        await model.configurePairedOnlineForTests(masterKey: masterKey, selectedPatient: detail(id: "p1"))
        let adl = await model.makeScaleDraft(ClinicalScales.adl)
        let tinetti = await model.makeScaleDraft(ClinicalScales.tinettiPOMA28V1)
        XCTAssertEqual(adl?.title, "ADL · Zcase Xdemo")
        XCTAssertEqual(tinetti?.title, "Tinetti POMA-28 (v1) · Zcase Xdemo")
    }

    func testSubmitScaleSealsClinicalRichTextFixedPoint() async throws {
        let patient = detail(id: "p1")
        let source = S7MockDataSource(details: ["p1": patient])
        let model = await makeModel(source: source)
        await model.configurePairedOnlineForTests(masterKey: masterKey, selectedPatient: patient)

        // A new result persists the neutral wording and its version.
        let answers = Dictionary(uniqueKeysWithValues: ClinicalScales.mmse.questions.map { ($0.id, 0) })
        let interpretation = "Punteggio grezzo MMSE: 0/30. Screening cognitivo: il punteggio da solo non conferma né esclude una demenza. Definizione locale: edizione e variante italiana non identificate. Interpretazione clinica richiesta; nessuna correzione normativa applicata."
        let version = "mediflow.mmse.screening-limits.v2"
        await model.submitScale(ClinicalScaleDraft(definition: ClinicalScales.mmse, patient: patient, connectionIdentity: await model.clinicalWorkspaceConnection?.identity), answers: answers)

        let createCount = await source.createEntryCalls
        XCTAssertEqual(createCount, 1)
        let capturedPayload = await source.lastCreateEntryPayload
        let payload = try XCTUnwrap(capturedPayload)
        XCTAssertTrue(payload.content.hasPrefix("ENC:"))
        let decrypted = try XCTUnwrap(CryptoService.decryptField(payload.content, masterKey: masterKey))
        let content = try XCTUnwrap(CryptoService.jsonDecodeString(decrypted))
        let stabilized = ClinicalRichText.render(document: ClinicalRichText.parse(html: content))
        XCTAssertEqual(content, stabilized)
        XCTAssertEqual(content, "Valutazione MMSE (Folstein) completata.\nPunteggio: 0\nInterpretazione: \(interpretation)\nVersione interpretazione: \(version)")

        let sealedMetadata = try XCTUnwrap(payload.metadata)
        XCTAssertTrue(sealedMetadata.hasPrefix("ENC:"))
        let decryptedMetadata = try XCTUnwrap(CryptoService.decryptField(sealedMetadata, masterKey: masterKey))
        let metadata = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(decryptedMetadata.utf8)) as? [String: Any])
        XCTAssertEqual(metadata["scaleId"] as? String, "mmse")
        XCTAssertEqual(metadata["score"] as? Int, 0)
        XCTAssertEqual(metadata["answers"] as? [String: Int], answers)
        XCTAssertEqual(metadata["interpretation"] as? String, interpretation)
        XCTAssertEqual(metadata["interpretationVersion"] as? String, version)
        XCTAssertNil(metadata["instrument"])
    }

    func testLegacyScaleContentEscapingRemainsFixedPoint() {
        // Frozen synthetic legacy text: escaping must not depend on today's result policy.
        let legacy = "Valutazione MMSE (Folstein) completata.\nPunteggio: 0\nInterpretazione: Decadimento Grave (< 10)"
        let expected = "Valutazione MMSE (Folstein) completata.\nPunteggio: 0\nInterpretazione: Decadimento Grave (&lt; 10)"
        let rendered = ClinicalRichText.render(document: ClinicalRichText.parse(html: legacy))
        XCTAssertEqual(rendered, expected)
        XCTAssertEqual(ClinicalRichText.render(document: ClinicalRichText.parse(html: rendered)), expected)
    }

    // MF085-003: exercises the real paired model -> createEntry writer, not just the validator.
    func testInvalidScaleFormsNeverReachCreateEntry() async throws {
        let patient = detail(id: "p1")
        let source = S7MockDataSource(details: ["p1": patient])
        let model = await makeModel(source: source)
        await model.configurePairedOnlineForTests(masterKey: masterKey, selectedPatient: patient)
        for definition in ClinicalScales.all {
            let complete = Dictionary(uniqueKeysWithValues: definition.questions.map { ($0.id, 0) })
            let first = try XCTUnwrap(definition.questions.first)
            var partial = complete
            partial.removeValue(forKey: first.id)
            var foreign = complete
            foreign["foreignQuestion"] = 0
            var invalid = complete
            invalid[first.id] = (first.options.map(\.value).max() ?? 0) + 1
            for answers in [[:], partial, foreign, invalid] {
                await model.submitScale(ClinicalScaleDraft(definition: definition, patient: patient, connectionIdentity: await model.clinicalWorkspaceConnection?.identity), answers: answers)
                let calls = await source.createEntryCalls
                let payload = await source.lastCreateEntryPayload
                let error = await model.errorMessage
                let entries = await model.entries
                XCTAssertEqual(calls, 0, definition.id)
                XCTAssertNil(payload)
                XCTAssertNotNil(error)
                XCTAssertTrue(entries.isEmpty)
            }
        }
        await model.submitScale(ClinicalScaleDraft(definition: ClinicalScales.tinetti, patient: patient, connectionIdentity: await model.clinicalWorkspaceConnection?.identity), answers: [:])
        let calls = await source.createEntryCalls
        XCTAssertEqual(calls, 0)
    }

    func testCompleteExplicitZeroScaleFormsWriteCanonicalEncryptedMetadata() async throws {
        for definition in ClinicalScales.all {
            let patient = detail(id: "p1")
            let source = S7MockDataSource(details: ["p1": patient])
            let model = await makeModel(source: source)
            await model.configurePairedOnlineForTests(masterKey: masterKey, selectedPatient: patient)
            let answers = Dictionary(uniqueKeysWithValues: definition.questions.map { ($0.id, 0) })
            await model.submitScale(ClinicalScaleDraft(definition: definition, patient: patient, connectionIdentity: await model.clinicalWorkspaceConnection?.identity), answers: answers)
            let calls = await source.createEntryCalls
            let captured = await source.lastCreateEntryPayload
            let payload = try XCTUnwrap(captured)
            XCTAssertEqual(calls, 1)
            let sealed = try XCTUnwrap(payload.metadata)
            XCTAssertTrue(sealed.hasPrefix("ENC:"))
            let decrypted = try XCTUnwrap(CryptoService.decryptField(sealed, masterKey: masterKey))
            let json = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(decrypted.utf8)) as? [String: Any])
            XCTAssertEqual(json["scaleId"] as? String, definition.id)
            XCTAssertEqual(json["score"] as? Int, 0)
            XCTAssertEqual(json["answers"] as? [String: Int], answers)
            if definition.id == ClinicalScales.tinettiPOMA28ID {
                let instrument = try XCTUnwrap(json["instrument"] as? [String: Any])
                XCTAssertEqual(instrument["definitionVersion"] as? String, "mediflow.poma28.v1")
                XCTAssertEqual(instrument["riskClassification"] as? String, "not-classified")
            }
        }
    }

    func testUpdateEditingEntryOmitsAttachmentsFieldWhenSelectionUntouched() async throws {
        // Regression: model.attachments can legitimately be empty this session
        // (Documenti section never opened). Re-saving an entry that ALREADY
        // references attachments must not fail revalidation for ids the
        // operator never touched.
        let patient = detail(id: "p1")
        let source = S7MockDataSource(details: ["p1": patient])
        let model = await makeModel(source: source)
        await model.configurePairedOnlineForTests(masterKey: masterKey, selectedPatient: patient)

        let existingAttachmentIds = try encodedAttachmentIds(["a1", "a2"])
        let entry = entrySummary(id: "e1", content: "<p>Voce originale</p>", attachments: existingAttachmentIds, version: 3)

        await MainActor.run { model.startEditingEntry(entry) }
        let attachmentsLoaded = await model.attachments
        XCTAssertTrue(attachmentsLoaded.isEmpty, "attachments intentionally not loaded this session")

        await MainActor.run { model.editEntryTitle = "Titolo aggiornato" }
        await model.updateEditingEntry()

        let lastUpdateEntryPayload = await source.lastUpdateEntryPayload
        let payload = try XCTUnwrap(lastUpdateEntryPayload)
        let encoded = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(payload)) as? [String: Any])
        XCTAssertFalse(encoded.keys.contains("attachments"), "attachments field must be omitted when the selection was never touched")
    }

    func testUpdateEditingEntryReselsAttachmentsWhenSelectionChanges() async throws {
        let patient = detail(id: "p1")
        let source = S7MockDataSource(
            details: ["p1": patient],
            attachments: [
                attachmentSummary(id: "a1", name: "uno.pdf", type: "application/pdf"),
                attachmentSummary(id: "a2", name: "due.pdf", type: "application/pdf"),
            ]
        )
        let model = await makeModel(source: source)
        await model.configurePairedOnlineForTests(masterKey: masterKey, selectedPatient: patient)
        await model.loadSelectedPatientAttachments()

        let existingAttachmentIds = try encodedAttachmentIds(["a1"])
        let entry = entrySummary(id: "e1", content: "<p>Voce originale</p>", attachments: existingAttachmentIds, version: 3)
        await MainActor.run { model.startEditingEntry(entry) }
        await MainActor.run { model.toggleEditEntryAttachmentReference("a2") } // now {a1, a2}

        await model.updateEditingEntry()

        let lastUpdateEntryPayload = await source.lastUpdateEntryPayload
        let payload = try XCTUnwrap(lastUpdateEntryPayload)
        let encoded = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(payload)) as? [String: Any])
        let sealedAttachments = try XCTUnwrap(encoded["attachments"] as? String)
        let decrypted = try XCTUnwrap(CryptoService.decryptField(sealedAttachments, masterKey: masterKey))
        let ids = Set(try JSONDecoder().decode([String].self, from: Data(decrypted.utf8)))
        XCTAssertEqual(ids, ["a1", "a2"])
    }

    func testReferencedAttachmentsResolvesIdsAgainstLoadedList() async {
        let patient = detail(id: "p1")
        let source = S7MockDataSource(
            details: ["p1": patient],
            attachments: [
                attachmentSummary(id: "a1", name: "referto.pdf", type: "application/pdf"),
                attachmentSummary(id: "a2", name: "esami.jpg", type: "image/jpeg"),
            ]
        )
        let model = await makeModel(source: source)
        await model.configurePairedOnlineForTests(masterKey: masterKey, selectedPatient: patient)
        await model.loadSelectedPatientAttachments()

        let ids = try? encodedAttachmentIds(["a2", "unknown-id"])
        let entry = entrySummary(id: "e1", content: "<p>Voce</p>", attachments: ids ?? "[]", version: 1)

        let resolved = await model.referencedAttachments(for: entry)
        XCTAssertEqual(resolved.map(\.id), ["a2"], "an id that does not resolve must be omitted, not shown raw")
    }

    // MARK: - D5/ADR 0076 Classe E: visit draft, mandatory review gate

    func testRefusedVisitDraftRetainsTranscriptAndAllowsManualEditing() async {
        for (reason, message) in [
            ("Manual review required", "Controlla la trascrizione e compila la voce a mano."),
            ("Draft already divided", "Il testo è già diviso in sezioni. Riportalo nella voce a mano.")
        ] {
            let patient = detail(id: "p1")
            let source = S7MockDataSource(details: ["p1": patient], draftRefusal: reason)
            let model = await makeModel(source: source)
            await model.configurePairedOnlineForTests(masterKey: masterKey, selectedPatient: patient)
            let transcript = reason == "Manual review required" ? "Prima riga\nSeconda riga" : "S: Uno\nO: Due\nA: Tre\nP: Quattro"
            await MainActor.run {
                model.newEntryVisitTranscript = transcript
                model.newEntryEditorDocument.appendNewBlock(kind: .paragraph)
                model.newEntryEditorDocument.updateText(id: model.newEntryEditorDocument.blocks[0].id, text: "Inizio")
            }
            await model.computeVisitDraftForNewEntry()
            await MainActor.run {
                XCTAssertEqual(model.errorMessage, message)
                XCTAssertEqual(model.newEntryVisitTranscript, transcript)
                XCTAssertNil(model.newEntryVisitDraftResponse)
                XCTAssertFalse(model.canInsertVisitDraftIntoNewEntry)
                model.insertVisitDraftIntoNewEntry()
                XCTAssertEqual(model.newEntryEditorDocument.renderedHTML, "<p>Inizio</p>")
                model.newEntryEditorDocument.updateText(id: model.newEntryEditorDocument.blocks[0].id, text: "Manuale")
                XCTAssertEqual(model.newEntryEditorDocument.renderedHTML, "<p>Manuale</p>")
                model.newEntryVisitTranscript = transcript
                XCTAssertEqual(model.errorMessage, message)
                model.newEntryVisitTranscript = "B"
                XCTAssertNil(model.errorMessage)
                model.newEntryVisitTranscript = transcript
                XCTAssertNil(model.errorMessage)
                XCTAssertEqual(model.newEntryEditorDocument.renderedHTML, "<p>Manuale</p>")
            }
            let calls = await source.computeVisitDraftCalls
            let creates = await source.createEntryCalls
            let updates = await source.updateEntryCalls
            XCTAssertEqual(calls, 1)
            XCTAssertEqual(creates, 0)
            XCTAssertEqual(updates, 0)
        }
    }

    func testInsertVisitDraftIsBlockedWithoutReview() async {
        let patient = detail(id: "p1")
        let draft = visitDraftResponse(subjective: ["Tosse persistente"])
        let source = S7MockDataSource(details: ["p1": patient], visitDraft: draft)
        let model = await makeModel(source: source)
        await model.configurePairedOnlineForTests(masterKey: masterKey, selectedPatient: patient)

        await MainActor.run { model.newEntryVisitTranscript = "Il paziente riferisce tosse persistente da tre giorni." }
        await model.computeVisitDraftForNewEntry()

        let reviewedBeforeInsert = await model.newEntryVisitDraftReviewed
        XCTAssertFalse(reviewedBeforeInsert, "a fresh draft must never be pre-reviewed")
        let canInsertBefore = await model.canInsertVisitDraftIntoNewEntry
        XCTAssertFalse(canInsertBefore)

        await MainActor.run { model.insertVisitDraftIntoNewEntry() }
        let blockCount = await model.newEntryEditorDocument.blocks.count
        XCTAssertEqual(blockCount, 0, "insertion without the review checkbox must be a no-op, like the web")
    }

    func testInsertVisitDraftAppendsSectionParagraphsAfterReview() async {
        let patient = detail(id: "p1")
        let draft = visitDraftResponse(subjective: ["Tosse persistente"], plan: ["Controllo tra 7 giorni"])
        let source = S7MockDataSource(details: ["p1": patient], visitDraft: draft)
        let model = await makeModel(source: source)
        await model.configurePairedOnlineForTests(masterKey: masterKey, selectedPatient: patient)

        await MainActor.run { model.newEntryVisitTranscript = "Trascrizione della visita di controllo." }
        await model.computeVisitDraftForNewEntry()
        await MainActor.run { model.newEntryVisitDraftReviewed = true }
        let canInsert = await model.canInsertVisitDraftIntoNewEntry
        XCTAssertTrue(canInsert)

        await MainActor.run { model.insertVisitDraftIntoNewEntry() }

        let document = await model.newEntryEditorDocument
        XCTAssertEqual(document.blocks.count, 2)
        XCTAssertEqual(document.renderedHTML, "<p>S: Tosse persistente</p><p>P: Controllo tra 7 giorni</p>")
        let reviewedAfterInsert = await model.newEntryVisitDraftReviewed
        XCTAssertFalse(reviewedAfterInsert, "inserting consumes the draft; a later recompute must require a fresh review")
        let draftAfterInsert = await model.newEntryVisitDraftResponse
        XCTAssertNil(draftAfterInsert)
    }

    func testRecomputingVisitDraftResetsReviewFlag() async {
        let patient = detail(id: "p1")
        let draft = visitDraftResponse(subjective: ["Prima bozza"])
        let source = S7MockDataSource(details: ["p1": patient], visitDraft: draft)
        let model = await makeModel(source: source)
        await model.configurePairedOnlineForTests(masterKey: masterKey, selectedPatient: patient)

        await MainActor.run { model.newEntryVisitTranscript = "Prima trascrizione." }
        await model.computeVisitDraftForNewEntry()
        await MainActor.run { model.newEntryVisitDraftReviewed = true }

        await MainActor.run { model.newEntryVisitTranscript = "Seconda trascrizione, diversa dalla prima." }
        await model.computeVisitDraftForNewEntry()

        let reviewed = await model.newEntryVisitDraftReviewed
        XCTAssertFalse(reviewed, "a stale review must never authorize a different draft's insertion")
    }

    func testTranscriptMutationInvalidatesDraftReviewAndInsertionGate() async {
        let patient = detail(id: "p1")
        let draft = visitDraftResponse(subjective: ["Bozza della versione A"])
        let source = S7MockDataSource(details: ["p1": patient], visitDraft: draft)
        let model = await makeModel(source: source)
        await model.configurePairedOnlineForTests(masterKey: masterKey, selectedPatient: patient)

        await MainActor.run { model.newEntryVisitTranscript = "Trascrizione sintetica A." }
        await model.computeVisitDraftForNewEntry()
        await MainActor.run { model.newEntryVisitDraftReviewed = true }
        let canInsertBeforeMutation = await model.canInsertVisitDraftIntoNewEntry
        XCTAssertTrue(canInsertBeforeMutation)

        await MainActor.run { model.newEntryVisitTranscript = "Trascrizione sintetica B." }

        let responseAfterMutation = await model.newEntryVisitDraftResponse
        let reviewedAfterMutation = await model.newEntryVisitDraftReviewed
        let canInsertAfterMutation = await model.canInsertVisitDraftIntoNewEntry
        XCTAssertNil(responseAfterMutation)
        XCTAssertFalse(reviewedAfterMutation)
        XCTAssertFalse(canInsertAfterMutation)
    }

    @MainActor
    func testInFlightVisitDraftKeepsManualTextAndOnlyReportsCurrentResults() async {
        let patient = detail(id: "p1")
        let failures: [HomeBaseClientError?] = [nil, .httpStatus(400, "Rifiuto"), .httpStatus(500, nil), .contract]
        for failure in failures {
            for (intermediate, changed) in [("B", true), ("A\u{300}", true), ("À", false)] {
                let source = S7MockDataSource(details: ["p1": patient], visitDraft: visitDraftResponse(subjective: ["Bozza"]))
                let model = makeModel(source: source)
                model.configurePairedOnlineForTests(masterKey: masterKey, selectedPatient: patient)
                model.newEntryVisitTranscript = "À"
                await source.beforeVisitReply {
                    XCTAssertTrue(model.isWorking)
                    model.newEntryEditorDocument = .load(html: "<p>Manuale</p>")
                    model.newEntryVisitTranscript = intermediate
                    model.newEntryVisitTranscript = "À"
                    if let failure { throw failure }
                }
                await model.computeVisitDraftForNewEntry()
                let calls = await source.computeVisitDraftCalls
                XCTAssertEqual(calls, 1)
                XCTAssertFalse(model.isWorking)
                XCTAssertEqual(model.newEntryVisitTranscript, "À")
                XCTAssertEqual(model.errorMessage, changed ? nil : failure?.localizedDescription, String(describing: failure))
                let available = !changed && failure == nil
                XCTAssertEqual(model.newEntryVisitDraftResponse != nil, available)
                XCTAssertFalse(model.newEntryVisitDraftReviewed)
                XCTAssertFalse(model.canInsertVisitDraftIntoNewEntry)
                XCTAssertEqual(model.newEntryEditorDocument.renderedHTML, "<p>Manuale</p>")
                model.newEntryVisitDraftReviewed = true
                model.insertVisitDraftIntoNewEntry()
                XCTAssertEqual(model.newEntryEditorDocument.renderedHTML, available ? "<p>Manuale</p><p>S: Bozza</p>" : "<p>Manuale</p>")
            }
        }
    }

    @MainActor
    func testInFlightVisitDraftAfterEditPreservesAccessFailuresOnly() async {
        let patient = detail(id: "p1")
        for (code, reason) in [(401, "Unauthorized"), (403, "Forbidden"), (400, "Manual review required"), (400, "Draft already divided")] {
            let source = S7MockDataSource(details: ["p1": patient])
            let model = makeModel(source: source)
            model.configurePairedOnlineForTests(masterKey: masterKey, selectedPatient: patient)
            model.newEntryVisitTranscript = "A"
            let failure = HomeBaseClientError.httpStatus(code, reason)
            await source.beforeVisitReply {
                model.newEntryVisitTranscript = "B"
                model.newEntryVisitTranscript = "A"
                throw failure
            }
            await model.computeVisitDraftForNewEntry()
            XCTAssertEqual(model.selectedPatient?.id, code == 401 ? nil : "p1")
            XCTAssertEqual(model.canComputeVisitDraft, code != 401)
            XCTAssertNil(model.newEntryVisitDraftResponse)
            XCTAssertEqual(model.errorMessage, code == 400 ? nil : failure.localizedDescription)
            model.newEntryVisitTranscript = "C"
            XCTAssertEqual(model.errorMessage, code == 400 ? nil : failure.localizedDescription)
        }
    }

    @MainActor
    func testVisitDraftEditKeepsUnrelatedErrors() async {
        let patient = detail(id: "p1")
        for failure in [HomeBaseClientError.httpStatus(400, nil), .httpStatus(500, "Draft already divided"),
                        .httpStatus(400, "Controlla la trascrizione e compila la voce a mano.")] {
            let source = S7MockDataSource(details: ["p1": patient], draftRefusal: "Manual review required")
            let model = makeModel(source: source)
            model.configurePairedOnlineForTests(masterKey: masterKey, selectedPatient: patient)
            model.newEntryVisitTranscript = "A"
            await model.computeVisitDraftForNewEntry()
            await model.changePin(currentPin: "", newPin: "")
            model.newEntryVisitTranscript = "B"
            XCTAssertEqual(model.errorMessage, "Inserisci il PIN attuale.")
            await source.beforeVisitReply { throw failure }
            await model.computeVisitDraftForNewEntry()
            XCTAssertEqual(model.errorMessage, failure.localizedDescription)
            model.newEntryVisitTranscript = "C"
            XCTAssertEqual(model.errorMessage, failure.localizedDescription)
        }
    }

    func testVisitDraftRejectsUTF8OversizeBelowCharacterLimit() async {
        let patient = detail(id: "p1")
        let source = S7MockDataSource(
            details: ["p1": patient],
            visitDraft: visitDraftResponse(subjective: ["Non deve essere richiesta"])
        )
        let model = await makeModel(source: source)
        await model.configurePairedOnlineForTests(masterKey: masterKey, selectedPatient: patient)
        let oversizedSingleGrapheme = "a" + String(repeating: "\u{0301}", count: 140_000)
        let maxCharacters = await PairedPatientsWorkspaceModel.maxVisitDraftTranscriptChars
        XCTAssertLessThanOrEqual(oversizedSingleGrapheme.count, maxCharacters)
        XCTAssertGreaterThan(oversizedSingleGrapheme.utf8.count, PairedPatientsWorkspaceModel.maxVisitDraftTranscriptUTF8Bytes)

        await MainActor.run { model.newEntryVisitTranscript = oversizedSingleGrapheme }
        let canCompute = await model.canComputeVisitDraft
        XCTAssertFalse(canCompute)
        await model.computeVisitDraftForNewEntry()

        let computeCalls = await source.computeVisitDraftCalls
        let response = await model.newEntryVisitDraftResponse
        XCTAssertEqual(computeCalls, 0)
        XCTAssertNil(response)
    }

    func testVisitDraftNeverPersistsAnythingByItself() async {
        let patient = detail(id: "p1")
        let draft = visitDraftResponse(subjective: ["Riga"])
        let source = S7MockDataSource(details: ["p1": patient], visitDraft: draft)
        let model = await makeModel(source: source)
        await model.configurePairedOnlineForTests(masterKey: masterKey, selectedPatient: patient)

        await MainActor.run { model.newEntryVisitTranscript = "Trascrizione qualsiasi." }
        await model.computeVisitDraftForNewEntry()
        await MainActor.run { model.newEntryVisitDraftReviewed = true }
        await MainActor.run { model.insertVisitDraftIntoNewEntry() }

        let createEntryCalls = await source.createEntryCalls
        let updateEntryCalls = await source.updateEntryCalls
        XCTAssertEqual(createEntryCalls, 0)
        XCTAssertEqual(updateEntryCalls, 0)
    }

    func testChangingPatientClearsReviewedVisitDraftAndComposer() async {
        let firstPatient = detail(id: "p1")
        let secondPatient = detail(id: "p2")
        let draft = visitDraftResponse(subjective: ["Contenuto del primo paziente"])
        let source = S7MockDataSource(details: ["p1": firstPatient, "p2": secondPatient], visitDraft: draft)
        let model = await makeModel(source: source)
        await model.configurePairedOnlineForTests(masterKey: masterKey, selectedPatient: firstPatient)

        await MainActor.run { model.newEntryVisitTranscript = "Trascrizione del primo paziente." }
        await model.computeVisitDraftForNewEntry()
        await MainActor.run {
            model.newEntryVisitDraftReviewed = true
            model.insertVisitDraftIntoNewEntry()
        }
        let firstPatientBlockCount = await model.newEntryEditorDocument.blocks.count
        XCTAssertGreaterThan(firstPatientBlockCount, 0)

        await model.configurePairedOnlineForTests(masterKey: masterKey, selectedPatient: secondPatient)

        let secondPatientBlockCount = await model.newEntryEditorDocument.blocks.count
        let transcript = await model.newEntryVisitTranscript
        let response = await model.newEntryVisitDraftResponse
        let reviewed = await model.newEntryVisitDraftReviewed
        let canInsert = await model.canInsertVisitDraftIntoNewEntry
        XCTAssertEqual(secondPatientBlockCount, 0)
        XCTAssertEqual(transcript, "")
        XCTAssertNil(response)
        XCTAssertFalse(reviewed)
        XCTAssertFalse(canInsert)
    }

    func testInFlightVisitDraftDoesNotPublishAfterPatientChanges() async {
        let firstPatient = detail(id: "p1")
        let secondPatient = detail(id: "p2")
        let draft = visitDraftResponse(subjective: ["Bozza tardiva"])
        let source = S7MockDataSource(
            details: ["p1": firstPatient, "p2": secondPatient],
            visitDraft: draft,
            visitDraftDelayNanoseconds: 50_000_000
        )
        let model = await makeModel(source: source)
        await model.configurePairedOnlineForTests(masterKey: masterKey, selectedPatient: firstPatient)
        await MainActor.run { model.newEntryVisitTranscript = "Trascrizione in elaborazione." }

        let computation = Task { await model.computeVisitDraftForNewEntry() }
        for _ in 0..<100 {
            if await source.computeVisitDraftCalls > 0 { break }
            try? await Task.sleep(nanoseconds: 1_000_000)
        }
        let startedCalls = await source.computeVisitDraftCalls
        XCTAssertEqual(startedCalls, 1)

        await model.configurePairedOnlineForTests(masterKey: masterKey, selectedPatient: secondPatient)
        await computation.value

        let response = await model.newEntryVisitDraftResponse
        let reviewed = await model.newEntryVisitDraftReviewed
        let blockCount = await model.newEntryEditorDocument.blocks.count
        XCTAssertNil(response)
        XCTAssertFalse(reviewed)
        XCTAssertEqual(blockCount, 0)
    }

    // MARK: - Helpers

    @MainActor
    private func makeModel(source: S7MockDataSource) -> PairedPatientsWorkspaceModel {
        let defaults = InMemoryUserDefaults.make()
        let pairedStore = HomeBasePairedStore(
            userDefaults: defaults,
            keychainReader: { _, _ in .success(nil) },
            keychainWriter: { _, _, _ in .success(()) },
            keychainDeleter: { _, _ in .success(()) }
        )
        let cacheDirectory = FileManager.default.temporaryDirectory
            .appendingPathComponent("PairedPatientsWorkspaceModelS7Tests-\(UUID().uuidString)", isDirectory: true)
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

    private func encodedAttachmentIds(_ ids: [String]) throws -> String {
        String(decoding: try JSONEncoder().encode(ids), as: UTF8.self)
    }

    private func detail(id: String, archived: Bool = false, deleted: Bool = false, version: Int = 1) -> HomeBasePatientDetail {
        HomeBasePatientDetail(
            id: id, firstName: "Xdemo", lastName: "Zcase", birthDate: nil, taxCode: demoIdentifier(1),
            address: nil, phone: nil, caregiver: nil, exemptions: nil, diagnoses: nil, monitoringProfile: nil,
            statusReason: nil, notes: nil, aiSummary: nil, documentInsights: nil, isAdi: false, isArchived: archived,
            version: version, ambulatoryId: "AMB-1", createdAt: nil, updatedAt: Date(timeIntervalSince1970: 1_750_000_000),
            deletedAt: deleted ? Date(timeIntervalSince1970: 1) : nil, deletionReason: nil
        )
    }

    private func summary(for detail: HomeBasePatientDetail) -> HomeBasePatientSummary {
        HomeBasePatientSummary(
            id: detail.id, firstName: detail.firstName, lastName: detail.lastName,
            birthDate: detail.birthDate, taxCode: detail.taxCode, isAdi: detail.isAdi,
            isArchived: detail.isArchived, version: detail.version, updatedAt: detail.updatedAt,
            deletedAt: detail.deletedAt, deletionReason: detail.deletionReason,
            diagnoses: detail.diagnoses
        )
    }

    private func entrySummary(id: String, content: String, attachments: String?, version: Int) -> HomeBaseEntrySummary {
        HomeBaseEntrySummary(
            id: id, patientId: "p1", type: "note", title: sealedField("Titolo"),
            date: Date(timeIntervalSince1970: 1_750_000_000), content: content, setting: nil, metadata: nil,
            attachments: attachments, deletedAt: nil, deletionReason: nil, version: version, createdAt: nil, updatedAt: nil
        )
    }

    private func attachmentSummary(id: String, name: String, type: String) -> HomeBaseAttachmentSummary {
        HomeBaseAttachmentSummary(
            id: id, patientId: "p1", name: sealedField(name), type: type, size: 1024, path: sealedField("uploads/\(id)"),
            summarySnapshot: nil, parseEvidenceArtifactSnapshot: nil, ocrQueueState: nil, ocrQueueReason: nil,
            ocrQueueUpdatedAt: nil, ocrReplayArtifactSnapshot: nil, createdAt: Date(timeIntervalSince1970: 1_750_000_000)
        )
    }

    private func visitDraftResponse(
        subjective: [String] = [], objective: [String] = [], assessment: [String] = [], plan: [String] = []
    ) -> HomeBaseVisitDraftResponse {
        HomeBaseVisitDraftResponse(
            schemaVersion: "test",
            draftText: "",
            sections: .init(subjective: subjective, objective: objective, assessment: assessment, plan: plan),
            medications: [],
            session: .init(state: "idle", eventCount: 0, pauseCount: 0, resumeCount: 0, recordedMs: 0, pausedMs: 0, warnings: []),
            safety: .init(reviewRequired: true, forbiddenAutoWriteCount: 0, rawAudioPersisted: false, writesPerformed: [])
        )
    }
}

actor S7MockDataSource: HomeBasePatientsDataSource {
    private var details: [String: HomeBasePatientDetail]
    private let attachments: [HomeBaseAttachmentSummary]
    private let draftRefusal: String?
    private let visitDraft: HomeBaseVisitDraftResponse?
    private let visitDraftDelayNanoseconds: UInt64
    private var scaleCommitMode = false
    private var scaleReplyLost = false
    private var scaleInactiveAtCommit = false
    private var committedScalePayload: HomeBaseEntryCreatePayload?
    private(set) var scalePayloads: [HomeBaseEntryCreatePayload] = []
    private(set) var scaleCommitCount = 0
    func configureScaleCommit(replyLost: Bool = false, inactiveAtCommit: Bool = false) {
        scaleCommitMode = true
        scaleReplyLost = replyLost
        scaleInactiveAtCommit = inactiveAtCommit
    }
    private(set) var lastCreateEntryPatientID: String?
    func replacePatient(id: String, with patient: HomeBasePatientDetail?) { details[id] = patient }
    private(set) var lastCreateEntryPayload: HomeBaseEntryCreatePayload?
    private(set) var lastUpdateEntryPayload: HomeBaseEntryUpdatePayload?
    private(set) var createEntryCalls = 0
    private(set) var updateEntryCalls = 0
    private(set) var computeVisitDraftCalls = 0

    init(
        details: [String: HomeBasePatientDetail],
        attachments: [HomeBaseAttachmentSummary] = [],
        visitDraft: HomeBaseVisitDraftResponse? = nil,
        visitDraftDelayNanoseconds: UInt64 = 0,
        draftRefusal: String? = nil
    ) {
        self.details = details
        self.attachments = attachments
        self.draftRefusal = draftRefusal
        self.visitDraft = visitDraft
        self.visitDraftDelayNanoseconds = visitDraftDelayNanoseconds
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
        createEntryCalls += 1
        lastCreateEntryPatientID = patientId
        lastCreateEntryPayload = payload
        if scaleCommitMode {
            scalePayloads.append(payload)
            if scaleInactiveAtCommit { throw HomeBaseScaleWriteError.patientInactive }
            if let existing = committedScalePayload {
                guard existing.id == payload.id, existing.date == payload.date, existing.title == payload.title,
                      existing.content == payload.content, existing.metadata == payload.metadata else {
                    throw HomeBaseScaleWriteError.payloadConflict
                }
                return HomeBaseCreatedResource(id: payload.id, version: 1, idempotent: true)
            }
            committedScalePayload = payload
            scaleCommitCount += 1
            if scaleReplyLost {
                scaleReplyLost = false
                throw HomeBaseClientError.httpStatus(503, "Risposta persa dopo il commit sintetico")
            }
        }
        return HomeBaseCreatedResource(id: payload.id, version: 1)
    }

    func updateEntry(patientId: String, entryId: String, payload: HomeBaseEntryUpdatePayload, credentials: HomeBasePairedCredentials, sessionCookie: String, ambulatoryId: String?) async throws -> HomeBaseMutationAcknowledgement {
        updateEntryCalls += 1
        lastUpdateEntryPayload = payload
        return HomeBaseMutationAcknowledgement(success: true)
    }

    func fetchAttachments(patientId: String, credentials: HomeBasePairedCredentials, sessionCookie: String, ambulatoryId: String?) async throws -> [HomeBaseAttachmentSummary] {
        attachments
    }

    func fetchAttachment(patientId: String, attachmentId: String, credentials: HomeBasePairedCredentials, sessionCookie: String, ambulatoryId: String?) async throws -> HomeBaseAttachmentDetail {
        throw HomeBaseClientError.httpStatus(404, "Not found")
    }

    func createAttachment(patientId: String, payload: HomeBaseAttachmentCreatePayload, credentials: HomeBasePairedCredentials, sessionCookie: String, ambulatoryId: String?) async throws -> HomeBaseCreatedResource {
        HomeBaseCreatedResource(id: "attachment", version: nil)
    }

    private var beforeReply: (@MainActor @Sendable () throws -> Void)?

    func beforeVisitReply(_ edit: @escaping @MainActor @Sendable () throws -> Void) {
        beforeReply = edit
    }

    func computeVisitDraft(input: HomeBaseVisitDraftInput, credentials: HomeBasePairedCredentials, sessionCookie: String, ambulatoryId: String?) async throws -> HomeBaseVisitDraftResponse {
        computeVisitDraftCalls += 1
        let edit = beforeReply
        beforeReply = nil
        try await edit?()
        if visitDraftDelayNanoseconds > 0 {
            try await Task.sleep(nanoseconds: visitDraftDelayNanoseconds)
        }
        if let draftRefusal { throw HomeBaseClientError.httpStatus(400, draftRefusal) }
        guard let visitDraft else { throw HomeBaseClientError.contract }
        return visitDraft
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
        []
    }

    func fetchScopedCheckups(dateFrom: Date?, dateTo: Date?, status: [String], limit: Int?, credentials: HomeBasePairedCredentials, sessionCookie: String, ambulatoryId: String?) async throws -> [HomeBaseCheckupSummary] { [] }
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
        NetworkCapabilitiesResponse(nodeId: "node", operatingMode: "network-home-base", protocolVersion: "1", capabilities: [])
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
