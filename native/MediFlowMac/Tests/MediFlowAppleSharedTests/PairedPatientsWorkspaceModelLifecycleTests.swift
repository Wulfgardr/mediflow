import Combine
import CryptoKit
import XCTest
@testable import MediFlowAppleShared

final class PairedPatientsWorkspaceModelLifecycleTests: XCTestCase {
    private let masterKey = SymmetricKey(data: Data(repeating: 7, count: 32))

    func testADR0179CreateEmitsDeclaredIdentityAndBirthPrecision() async throws {
        let source = LifecycleMockDataSource()
        let model = await makeModel(source: source)
        await model.configurePairedOnlineForTests(masterKey: masterKey)
        await MainActor.run {
            model.startCreatingPatient()
            model.newPatientFirstName = "Qax"
            model.newPatientLastName = "Sintetica"
            model.newPatientTaxCode = demoIdentifier(1)
            model.newPatientHasBirthDate = true
            model.newPatientBirthDate = ISO8601DateFormatter().date(from: "1980-02-29T00:00:00Z")!
        }
        await model.createPatient()
        let payload = await source.lastCreate
        let json = try JSONSerialization.jsonObject(with: JSONEncoder().encode(XCTUnwrap(payload))) as! [String: Any]
        XCTAssertEqual(json["identifierType"] as? String, "cf")
        XCTAssertEqual(json["birthDatePrecision"] as? String, "exact")
        XCTAssertNil(json["birthYear"])
    }

    /* The picker opens on today: switching the date on is not a choice of date. */
    func testCreateWithBirthDateSwitchedOnButNotChosenIsRejected() async throws {
        let source = LifecycleMockDataSource()
        let model = await makeModel(source: source)
        await model.configurePairedOnlineForTests(masterKey: masterKey)
        let (blocked, message) = await MainActor.run { () -> (Bool, String?) in
            model.startCreatingPatient()
            model.newPatientFirstName = "Qax"
            model.newPatientLastName = "Sintetica"
            model.newPatientIdentifierType = "none"
            model.newPatientHasBirthDate = true
            return (!model.canCreatePatient, model.newPatientIdentityError)
        }
        XCTAssertTrue(blocked)
        XCTAssertEqual(message, "Scegli la data di nascita nel calendario.")
        await model.createPatient()
        let sent = await source.lastCreate
        XCTAssertNil(sent)
        await MainActor.run {
            model.newPatientBirthDate = ISO8601DateFormatter().date(from: "1974-02-28T00:00:00Z")!
        }
        await model.createPatient()
        let created = await source.lastCreate
        XCTAssertEqual(created?.birthDate, ISO8601DateFormatter().date(from: "1974-02-28T00:00:00Z"))
    }

    func testEditBirthDateSwitchedOnWithoutChoosingIsNotSavedAsToday() async throws {
        let patient = detail(id: "p1", archived: false, version: 4)
        let source = LifecycleMockDataSource(details: ["p1": patient])
        let model = await makeModel(source: source)
        await model.configurePairedOnlineForTests(masterKey: masterKey, selectedPatient: patient)
        await model.startEditingPatient()
        await model.setPatientBirthDatePresent(true)
        let message = await model.editPatientIdentityError
        XCTAssertEqual(message, "Scegli la data di nascita nel calendario.")
        await model.savePatient()
        let sent = await source.lastUpdate
        XCTAssertNil(sent)
        await MainActor.run {
            model.editPatientBirthDate = ISO8601DateFormatter().date(from: "1950-06-01T00:00:00Z")
        }
        await model.savePatient()
        let update = await source.lastUpdate
        let json = try encodedPatientUpdate(XCTUnwrap(update?.payload))
        XCTAssertEqual(json["birthDate"] as? String, "1950-06-01T00:00:00Z")
    }

    func testADR0179CreateRejectsMalformedCF() async {
        let model = await makeModel(source: LifecycleMockDataSource())
        await model.configurePairedOnlineForTests(masterKey: masterKey)
        let canCreate = await MainActor.run {
            model.startCreatingPatient()
            model.newPatientFirstName = "Qax"
            model.newPatientLastName = "Sintetica"
            model.newPatientTaxCode = "INVALIDO"
            return model.canCreatePatient
        }
        XCTAssertFalse(canCreate)
    }

    func testADR0179UnrelatedEditOmitsIdentityIncludingNoIdentifier() async throws {
        for (type, value) in [("passport", "Doc-Abc"), ("none", ""), ("cf", "CF-STORICO-ERRATO"),
                              ("stp", demoIdentifier(171)), ("eni", demoIdentifier(172)), ("other", "Altro-42")] {
            let patient = detail(id: "p1", archived: false, version: 4, taxCode: value,
                                 identifierType: type, birthDatePrecision: "estimated", birthYear: 1974)
            let source = LifecycleMockDataSource(details: ["p1": patient])
            let model = await makeModel(source: source)
            await model.configurePairedOnlineForTests(masterKey: masterKey, selectedPatient: patient)
            await model.startEditingPatient()
            await MainActor.run { model.editPatientNotes = "Nota sintetica aggiornata" }
            await model.savePatient()
            let update = await source.lastUpdate
            let json = try encodedPatientUpdate(XCTUnwrap(update?.payload))
            XCTAssertNil(json["taxCode"], type)
            XCTAssertNil(json["identifierType"], type)
            XCTAssertNil(json["birthDatePrecision"], type)
            XCTAssertNil(json["birthYear"], type)
        }
    }

    func testADR0179CreateAllIdentifierTypesWithEstimatedYear() async throws {
        for (type, code) in [("none", ""), ("stp", "\(demoIdentifier(171).lowercased())"), ("eni", "\(demoIdentifier(172).lowercased())"),
                             ("passport", "Doc-Abc"), ("other", "Identità-42")] {
            let source = LifecycleMockDataSource()
            let model = await makeModel(source: source)
            await model.configurePairedOnlineForTests(masterKey: masterKey)
            let valid = await MainActor.run {
                model.startCreatingPatient()
                model.newPatientFirstName = "Qax"
                model.newPatientLastName = "Sintetica"
                model.newPatientIdentifierType = type
                model.newPatientTaxCode = code
                model.newPatientHasEstimatedBirthYear = true
                model.newPatientBirthYear = "1974"
                return model.canCreatePatient
            }
            XCTAssertTrue(valid, type)
            await model.createPatient()
            let payload = await source.lastCreate
            let json = try JSONSerialization.jsonObject(with: JSONEncoder().encode(XCTUnwrap(payload))) as! [String: Any]
            XCTAssertEqual(json["taxCode"] as? String, ["stp", "eni"].contains(type) ? code.uppercased() : code)
            XCTAssertEqual(json["identifierType"] as? String, type)
            XCTAssertEqual(json["birthDatePrecision"] as? String, "estimated")
            XCTAssertEqual(json["birthYear"] as? Int, 1974)
            XCTAssertNil(json["birthDate"])
        }
    }

    func testADR0179NoIdentifierNeedsBirthAndCanBeCreatedWithExactDate() async throws {
        let source = LifecycleMockDataSource()
        let model = await makeModel(source: source)
        await model.configurePairedOnlineForTests(masterKey: masterKey)
        let invalid = await MainActor.run {
            model.startCreatingPatient()
            model.newPatientFirstName = "Qax"
            model.newPatientLastName = "Sintetica"
            model.newPatientIdentifierType = "none"
            return model.canCreatePatient
        }
        XCTAssertFalse(invalid)
        await MainActor.run {
            model.newPatientHasBirthDate = true
            model.newPatientBirthDate = ISO8601DateFormatter().date(from: "1974-02-28T00:00:00Z")!
        }
        await model.createPatient()
        let payload = await source.lastCreate
        XCTAssertEqual(payload?.taxCode, "")
        XCTAssertEqual(payload?.identifierType, "none")
        XCTAssertEqual(payload?.birthDatePrecision, "exact")
        XCTAssertNil(payload?.birthYear)
        XCTAssertEqual(payload?.birthDate, ISO8601DateFormatter().date(from: "1974-02-28T00:00:00Z"))
    }

    @MainActor
    func testADR0179IdentityValidationMatchesWebContract() {
        XCTAssertNil(PatientIdentityForm.identifierError(type: "cf", value: demoIdentifier(1)))
        XCTAssertNil(PatientIdentityForm.identifierError(type: "cf", value: demoIdentifier(3)))
        for code in [demoIdentifier(2), demoIdentifier(96), demoIdentifier(142), "à" + demoIdentifier(1).dropFirst()] {
            XCTAssertNotNil(PatientIdentityForm.identifierError(type: "cf", value: code), code)
        }
        XCTAssertNotNil(PatientIdentityForm.identifierError(type: "stp", value: "STP123"))
        XCTAssertNotNil(PatientIdentityForm.identifierError(type: "eni", value: demoIdentifier(171)))
        XCTAssertNil(PatientIdentityForm.identifierError(type: "passport", value: "INVALIDO"))
        XCTAssertNotNil(PatientIdentityForm.identifierError(type: "other", value: "A\nB"))
        XCTAssertNotNil(PatientIdentityForm.identifierError(type: "other", value: String(repeating: "a", count: 129)))
        XCTAssertNotNil(PatientIdentityForm.birthError(type: "none", precision: "unknown", date: nil, year: ""))
        XCTAssertNotNil(PatientIdentityForm.birthError(type: "none", precision: "estimated", date: nil, year: "1849"))
        XCTAssertNotNil(PatientIdentityForm.birthError(type: "none", precision: "estimated", date: nil, year: "9999"))
        XCTAssertNotNil(PatientIdentityForm.birthError(type: "cf", precision: "exact", date: Date().addingTimeInterval(86400), year: ""))
    }

    func testADR0179EditLoadsAndPreservesDeclaredIdentityThenChangesBirthPrecision() async throws {
        let patient = detail(id: "p1", archived: false, version: 4, taxCode: "Doc-Abc",
                             identifierType: "passport", birthDatePrecision: "estimated", birthYear: 1974)
        let source = LifecycleMockDataSource(details: ["p1": patient])
        let model = await makeModel(source: source)
        await model.configurePairedOnlineForTests(masterKey: masterKey, selectedPatient: patient)
        await model.startEditingPatient()
        let loaded = await MainActor.run { (model.editPatientIdentifierType, model.editPatientHasEstimatedBirthYear, model.editPatientBirthYear) }
        XCTAssertEqual(loaded.0, "passport")
        XCTAssertTrue(loaded.1)
        XCTAssertEqual(loaded.2, "1974")
        await MainActor.run {
            model.editPatientBirthYear = "1975"
            model.editPatientTaxCode = "Doc-Nuovo"
        }
        await model.savePatient()
        var update = await source.lastUpdate
        var json = try encodedPatientUpdate(XCTUnwrap(update?.payload))
        XCTAssertEqual(json["identifierType"] as? String, "passport")
        XCTAssertEqual(json["taxCode"] as? String, "Doc-Nuovo")
        XCTAssertEqual(json["birthDatePrecision"] as? String, "estimated")
        XCTAssertEqual(json["birthYear"] as? Int, 1975)
        XCTAssertTrue(json["birthDate"] is NSNull)
        let stored = await model.selectedPatient
        XCTAssertEqual(stored?.identifierType, "passport")
        XCTAssertEqual(stored?.birthYear, 1975)
        await model.startEditingPatient()
        await MainActor.run {
            model.editPatientHasEstimatedBirthYear = false
            model.editPatientBirthDate = ISO8601DateFormatter().date(from: "1975-02-28T00:00:00Z")!
        }
        await model.savePatient()
        update = await source.lastUpdate
        json = try encodedPatientUpdate(XCTUnwrap(update?.payload))
        XCTAssertEqual(json["birthDatePrecision"] as? String, "exact")
        XCTAssertTrue(json["birthYear"] is NSNull)
        XCTAssertEqual(json["birthDate"] as? String, "1975-02-28T00:00:00Z")
        XCTAssertNil(json["identifierType"])
        await model.startEditingPatient()
        await MainActor.run { model.editPatientBirthDate = nil }
        await model.savePatient()
        update = await source.lastUpdate
        json = try encodedPatientUpdate(XCTUnwrap(update?.payload))
        XCTAssertEqual(json["birthDatePrecision"] as? String, "unknown")
        XCTAssertTrue(json["birthDate"] is NSNull)
        XCTAssertTrue(json["birthYear"] is NSNull)
    }

    func testADR0179EditToNoIdentifierAndEstimatedYear() async throws {
        let patient = detail(id: "p1", archived: false, version: 4)
        let source = LifecycleMockDataSource(details: ["p1": patient])
        let model = await makeModel(source: source)
        await model.configurePairedOnlineForTests(masterKey: masterKey, selectedPatient: patient)
        await model.startEditingPatient()
        await MainActor.run {
            model.editPatientIdentifierType = "none"
            model.editPatientTaxCode = ""
            model.editPatientHasEstimatedBirthYear = true
            model.editPatientBirthYear = "1974"
        }
        await model.savePatient()
        let update = await source.lastUpdate
        let json = try encodedPatientUpdate(XCTUnwrap(update?.payload))
        XCTAssertEqual(json["identifierType"] as? String, "none")
        XCTAssertEqual(json["taxCode"] as? String, "")
        XCTAssertEqual(json["birthYear"] as? Int, 1974)
    }

    @MainActor
    func testProductionFactoryIgnoresRetiredLocalAuthorityValuesWithUnlockedKey() throws {
        let previous = ProcessInfo.processInfo.environment["MEDIFLOW_LOCAL_AUTHORITY"]
        defer {
            if let previous { setenv("MEDIFLOW_LOCAL_AUTHORITY", previous, 1) }
            else { unsetenv("MEDIFLOW_LOCAL_AUTHORITY") }
        }
        let model = makeProductionFactoryModel()
        model.configurePairedOnlineForTests(operatorId: "factory-operator", masterKey: masterKey)
        for value in ["1", "true", "yes"] {
            setenv("MEDIFLOW_LOCAL_AUTHORITY", value, 1)
            XCTAssertTrue(model.makeClient() is HomeBasePatientsClient, "retired value: \(value)")
        }
    }

    @MainActor
    private func makeProductionFactoryModel() -> PairedPatientsWorkspaceModel {
        let suite = "ProductionFactoryTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        let pairedStore = HomeBasePairedStore(userDefaults: defaults,
            keychainReader: { _, _ in .success(nil) },
            keychainWriter: { _, _, _ in .success(()) },
            keychainDeleter: { _, _ in .success(()) })
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(suite, isDirectory: true)
        let cache = HomeBasePatientCacheStore(cacheDirectory: directory,
            keyProvider: { SymmetricKey(data: Data(repeating: 8, count: 32)) })
        addTeardownBlock {
            defaults.removePersistentDomain(forName: suite)
            if FileManager.default.fileExists(atPath: directory.path) {
                try FileManager.default.removeItem(at: directory)
            }
        }
        return PairedPatientsWorkspaceModel(pairedStore: pairedStore, cacheStore: cache)
    }

    private struct CryptoFixture: Decodable {
        struct Inputs: Decodable {
            let pin: String
            let saltHex: String
            let rawMasterKeyHex: String
        }

        struct Vectors: Decodable {
            let wrappedMasterKeyB64: String
            let wrappedMasterKeyVersioned: String?
        }

        let version: Int
        let inputs: Inputs
        let vectors: Vectors
    }

    /* DOB is a nullable civil day, not an implicit default date. */
    func testPatientBirthDateUntouchedOmitsAbsentAndExistingValues() async throws {
        for original in [nil, ISO8601DateFormatter().date(from: "1980-02-29T16:30:00Z")] {
            let patient = detail(id: "p1", archived: false, version: 4, birthDate: original)
            let source = LifecycleMockDataSource(details: ["p1": patient])
            let model = await makeModel(source: source)
            await model.configurePairedOnlineForTests(masterKey: masterKey, selectedPatient: patient)
            await model.startEditingPatient()
            let editorDate = await model.editPatientBirthDate
            XCTAssertEqual(editorDate, original)
            await model.savePatient()
            let update = await source.lastUpdate
            let json = try encodedPatientUpdate(XCTUnwrap(update?.payload))
            XCTAssertNil(json["birthDate"])
            let reread = await model.selectedPatient?.birthDate
            XCTAssertEqual(reread, original)
        }
    }

    func testPatientBirthDateSetAndCorrectionEncodeUTCCivilDay() async throws {
        // Equivalent picker instants expressed in opposite offsets must keep
        // leap day; the control uses the same explicit Gregorian/UTC calendar.
        for picked in ["2000-02-29T14:00:00+14:00", "2000-02-28T12:00:00-12:00"] {
            let patient = detail(id: "p1", archived: false, version: 4)
            let source = LifecycleMockDataSource(details: ["p1": patient])
            let model = await makeModel(source: source)
            await model.configurePairedOnlineForTests(masterKey: masterKey, selectedPatient: patient)
            await model.startEditingPatient()
            await MainActor.run {
                model.editPatientBirthDate = ISO8601DateFormatter().date(from: picked)
            }
            await model.savePatient()
            var update = await source.lastUpdate
            var json = try encodedPatientUpdate(XCTUnwrap(update?.payload))
            XCTAssertEqual(json["birthDate"] as? String, "2000-02-29T00:00:00Z")
            await model.startEditingPatient()
            await MainActor.run {
                model.editPatientBirthDate = ISO8601DateFormatter().date(from: "2001-03-01T09:00:00Z")
            }
            await model.savePatient()
            update = await source.lastUpdate
            json = try encodedPatientUpdate(XCTUnwrap(update?.payload))
            XCTAssertEqual(json["birthDate"] as? String, "2001-03-01T00:00:00Z")
            XCTAssertEqual(json["version"] as? Int, 5)
        }
    }

    func testPatientBirthDateExplicitRemovalEncodesNull() async throws {
        let patient = detail(id: "p1", archived: false, version: 4,
            birthDate: ISO8601DateFormatter().date(from: "1980-02-29T00:00:00Z"))
        let source = LifecycleMockDataSource(details: ["p1": patient])
        let model = await makeModel(source: source)
        await model.configurePairedOnlineForTests(masterKey: masterKey, selectedPatient: patient)
        await model.startEditingPatient()
        await model.setPatientBirthDatePresent(false)
        await model.savePatient()
        let update = await source.lastUpdate
        let json = try encodedPatientUpdate(XCTUnwrap(update?.payload))
        XCTAssertTrue(json["birthDate"] is NSNull)
        let reread = await model.selectedPatient?.birthDate
        XCTAssertNil(reread)
    }

    func testPatientBirthDateFailureKeepsEditorAndOriginalVersion() async throws {
        let patient = detail(id: "p1", archived: false, version: 4)
        let conflict = await PairedPatientsWorkspaceModel.uiTestSeededConflict()
        let source = LifecycleMockDataSource(details: ["p1": patient], updateError: .versionConflict(conflict))
        let model = await makeModel(source: source)
        await model.configurePairedOnlineForTests(masterKey: masterKey, selectedPatient: patient)
        await model.startEditingPatient()
        let picked = ISO8601DateFormatter().date(from: "2000-02-29T00:00:00Z")
        await MainActor.run { model.editPatientBirthDate = picked }
        await model.savePatient()
        let state = await MainActor.run { (model.editPatientBirthDate, model.isEditingPatient, model.pendingConflict) }
        XCTAssertEqual(state.0, picked)
        XCTAssertTrue(state.1)
        XCTAssertEqual(state.2, conflict)
        let update = await source.lastUpdate
        XCTAssertEqual(update?.payload.version, 4)
    }

    func testPatientBirthDateLockClearsEditorAndRejectsLateSave() async throws {
        let patient = detail(id: "p1", archived: false, version: 4)
        let gate = LifecycleLoadGate(["update"])
        let source = LifecycleMockDataSource(details: ["p1": patient], loadGate: gate)
        let model = await makeModel(source: source)
        await model.configurePairedOnlineForTests(masterKey: masterKey, selectedPatient: patient)
        await model.startEditingPatient()
        await MainActor.run { model.editPatientBirthDate = ISO8601DateFormatter().date(from: "2000-02-29T00:00:00Z") }
        let save = Task { await model.savePatient() }
        await gate.wait(for: "update")
        await model.lockSessionNow()
        await gate.release("update")
        await save.value
        let state = await MainActor.run { (model.editPatientBirthDate, model.selectedPatient, model.isEditingPatient) }
        XCTAssertNil(state.0)
        XCTAssertNil(state.1)
        XCTAssertFalse(state.2)
    }

    private func encodedPatientUpdate(_ payload: HomeBasePatientUpdatePayload) throws -> [String: Any] {
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .iso8601
        return try XCTUnwrap(JSONSerialization.jsonObject(with: encoder.encode(payload)) as? [String: Any])
    }

    func testActiveListLoadRequestsAndDecryptsDiagnosisProjection() async throws {
        let raw = #"[{"code":"E11.9","description":"Diabete tipo 2"},{"code":"I10","description":"Ipertensione"}]"#
        let sealed = try XCTUnwrap(CryptoService.encryptField(raw, masterKey: masterKey))
        let source = LifecycleMockDataSource(
            summaries: [summary(id: "p1", archived: false, version: 1, diagnoses: sealed)])
        let model = await makeModel(source: source)
        await model.configurePairedOnlineForTests(masterKey: masterKey)

        await model.loadPatients()

        let projectedDiagnoses = await model.patients.first?.diagnoses
        let diagnoses = DiagnosesCodec.decode(projectedDiagnoses)
        XCTAssertEqual(diagnoses.map(\.displayText), [
            "E11.9 - Diabete tipo 2",
            "I10 - Ipertensione",
        ])
        let projectionRequests = await source.includeDiagnosesRequests
        XCTAssertEqual(projectionRequests, [true])
    }

    func testPatientArchiveUsesOneSealedVersionedProfileUpdate() async throws {
        for reason in ["assigned_mmg", "deceased", "other"] {
            let active = detail(id: "p1", archived: false, version: 4)
            let source = LifecycleMockDataSource(details: ["p1": active])
            let model = await makeModel(source: source)
            await model.configurePairedOnlineForTests(masterKey: masterKey, selectedPatient: active)
            await MainActor.run {
                model.startPatientArchive()
                model.editPatientArchiveReason = reason
                model.editPatientArchiveNote = reason == "other" ? "Trasferimento sintetico" : ""
            }
            let saved = await model.setSelectedPatientArchived(true)
            XCTAssertTrue(saved)
            let update = await source.lastUpdate
            let json = try encodedPatientUpdate(XCTUnwrap(update?.payload))
            XCTAssertEqual(Set(json.keys), reason == "other"
                ? ["version", "isArchived", "archiveReason", "archiveNote"]
                : ["version", "isArchived", "archiveReason"])
            XCTAssertEqual(json["version"] as? Int, 4)
            let sealedReason = try XCTUnwrap(json["archiveReason"] as? String)
            XCTAssertTrue(sealedReason.hasPrefix(CryptoService.encPrefix))
            XCTAssertEqual(PatientFieldCrypto.decryptStringField(sealedReason, masterKey: masterKey), reason)
            let reread = await model.selectedPatient
            XCTAssertEqual(reread?.isArchived, true)
            XCTAssertEqual(reread?.archiveReason, reason)
            XCTAssertEqual(reread?.archiveNote, reason == "other" ? "Trasferimento sintetico" : nil)
            let projectionRequests = await source.includeDiagnosesRequests
            XCTAssertEqual(projectionRequests, [true])
        }
    }

    func testArchiveSheetAndPatientEditorShareRequiredReasonAndOtherNotePolicy() async throws {
        for usesSheet in [true, false] {
            let active = detail(id: "p1", archived: false, version: 4)
            let source = LifecycleMockDataSource(details: ["p1": active])
            let model = await makeModel(source: source)
            await model.configurePairedOnlineForTests(masterKey: masterKey, selectedPatient: active)
            await MainActor.run {
                if usesSheet { model.startPatientArchive() } else {
                    model.startEditingPatient()
                    model.editPatientIsArchived = true
                }
            }
            for reason in ["", "future_reason", "other"] {
                await MainActor.run { model.editPatientArchiveReason = reason; model.editPatientArchiveNote = "  " }
                if usesSheet { await model.setSelectedPatientArchived(true) } else { await model.savePatient() }
                let update = await source.lastUpdate
                XCTAssertNil(update, "missing/unknown reason or missing other note must not write")
            }
            await MainActor.run { model.editPatientArchiveNote = "Motivazione sintetica" }
            if usesSheet { await model.setSelectedPatientArchived(true) } else { await model.savePatient() }
            let update = await source.lastUpdate
            XCTAssertEqual(update?.payload.isArchived, true)
            let json = try encodedPatientUpdate(XCTUnwrap(update?.payload))
            XCTAssertEqual(PatientFieldCrypto.decryptStringField(json["archiveNote"] as? String, masterKey: masterKey), "Motivazione sintetica")
        }
    }

    func testUnchangedUnknownOrUnreadableArchiveFieldsAreOmittedDuringProfileEdit() async throws {
        let locked = try XCTUnwrap(CryptoService.encryptField(CryptoService.jsonEncode("other")!,
            masterKey: SymmetricKey(data: Data(repeating: 9, count: 32))))
        for reason in ["future_reason", locked] {
            let archived = detail(id: "p1", archived: true, version: 4, archiveReason: reason, archiveNote: reason)
            let source = LifecycleMockDataSource(details: ["p1": archived])
            let model = await makeModel(source: source)
            await model.configurePairedOnlineForTests(masterKey: masterKey)
            await model.loadPatient(summary(id: "p1", archived: true, version: 4))
            await model.startEditingPatient()
            let lockedFields = await model.lockedPatientFields
            XCTAssertEqual(lockedFields.contains(.archiveReason), reason == locked)
            XCTAssertEqual(lockedFields.contains(.archiveNote), reason == locked)
            await model.savePatient()
            let update = await source.lastUpdate
            let json = try encodedPatientUpdate(XCTUnwrap(update?.payload))
            XCTAssertNil(json["archiveReason"])
            XCTAssertNil(json["archiveNote"])
            XCTAssertNil(json["isArchived"], "unrelated edit must not replay the archive transition")
            let raw = await source.storedDetail("p1")
            XCTAssertEqual(raw?.archiveReason, reason)
            XCTAssertEqual(raw?.archiveNote, reason)
        }
    }

    func testArchiveReappearanceRetainsDraftAndBlocksAnIncomingNavigationIntent() async {
        let active = detail(id: "p1", archived: false, version: 4)
        let model = await makeModel(source: LifecycleMockDataSource(details: ["p1": active]))
        await model.configurePairedOnlineForTests(masterKey: masterKey, selectedPatient: active)
        await MainActor.run {
            model.startPatientArchive()
            model.editPatientArchiveReason = "other"
            model.editPatientArchiveNote = "Bozza conservata alla riapertura"
            model.startPatientArchive()
            XCTAssertEqual(model.editPatientArchiveReason, "other")
            XCTAssertEqual(model.editPatientArchiveNote, "Bozza conservata alla riapertura")
            XCTAssertEqual(model.navigationAvailability, .busy)
            model.cancelPatientArchive()
            XCTAssertEqual(model.editPatientArchiveNote, "")
            XCTAssertFalse(model.isEditingPatientArchive)
        }
    }

    func testArchiveConflictAndTransportFailureKeepSheetDraftOpen() async throws {
        let conflict = await PairedPatientsWorkspaceModel.uiTestSeededConflict()
        for error in [HomeBaseClientError.versionConflict(conflict), .httpStatus(500, "Synthetic failure")] {
            let active = detail(id: "p1", archived: false, version: 4)
            let source = LifecycleMockDataSource(details: ["p1": active], updateError: error)
            let model = await makeModel(source: source)
            await model.configurePairedOnlineForTests(masterKey: masterKey, selectedPatient: active)
            await MainActor.run {
                model.startPatientArchive()
                model.editPatientArchiveReason = "other"
                model.editPatientArchiveNote = "Conserva questo input"
            }
            let saved = await model.setSelectedPatientArchived(true)
            XCTAssertFalse(saved)
            let state = await MainActor.run {
                (model.isEditingPatientArchive, model.editPatientArchiveReason, model.editPatientArchiveNote, model.selectedPatient?.version)
            }
            XCTAssertTrue(state.0)
            XCTAssertEqual(state.1, "other")
            XCTAssertEqual(state.2, "Conserva questo input")
            XCTAssertEqual(state.3, 4)
        }
    }

    func testArchiveLockRejectsLateAcknowledgementAndRereadWithoutRestoringFields() async throws {
        for suspension in ["update", "patient:1"] {
            let active = detail(id: "p1", archived: false, version: 4)
            let gate = LifecycleLoadGate([suspension])
            let source = LifecycleMockDataSource(details: ["p1": active], loadGate: gate)
            let model = await makeModel(source: source)
            await model.configurePairedOnlineForTests(masterKey: masterKey, selectedPatient: active)
            await MainActor.run {
                model.startPatientArchive()
                model.editPatientArchiveReason = "other"
                model.editPatientArchiveNote = "Nota sintetica"
            }
            let save = Task { await model.setSelectedPatientArchived(true) }
            await gate.wait(for: suspension)
            await model.lockSessionNow()
            await gate.release(suspension)
            let saved = await save.value
            XCTAssertFalse(saved)
            let state = await MainActor.run {
                (model.selectedPatient, model.editPatientArchiveReason, model.editPatientArchiveNote, model.isEditingPatientArchive)
            }
            XCTAssertNil(state.0)
            XCTAssertEqual(state.1, "")
            XCTAssertEqual(state.2, "")
            XCTAssertFalse(state.3)
        }
    }

    func testArchiveRevocationClearsTheDraftAndUnarchiveUsesExistingClearSemantics() async throws {
        for revoked in [true, false] {
            let archived = detail(id: "p1", archived: true, version: 4, archiveReason: "other", archiveNote: "Nota sintetica")
            let source = LifecycleMockDataSource(details: ["p1": archived], updateError: revoked ? .httpStatus(401, "Unauthorized") : nil)
            let model = await makeModel(source: source)
            await model.configurePairedOnlineForTests(masterKey: masterKey, selectedPatient: archived)
            await model.startPatientArchive()
            let saved = await model.setSelectedPatientArchived(false)
            XCTAssertEqual(saved, !revoked)
            let state = await MainActor.run {
                (model.selectedPatient, model.editPatientArchiveReason, model.editPatientArchiveNote, model.isEditingPatientArchive)
            }
            if revoked { XCTAssertNil(state.0) } else {
                XCTAssertEqual(state.0?.isArchived, false)
                XCTAssertNil(state.0?.archiveReason)
                XCTAssertNil(state.0?.archiveNote)
            }
            XCTAssertEqual(state.1, "")
            XCTAssertEqual(state.2, "")
            XCTAssertFalse(state.3)
        }
    }

    func testPatientUnarchiveGuardRequiresArchivedActivePatient() async {
        let archived = detail(id: "p1", archived: true, version: 2)
        let active = detail(id: "p2", archived: false, version: 2)
        let deleted = detail(id: "p3", archived: true, version: 2, deleted: true)

        let model = await makeModel(source: LifecycleMockDataSource(details: [:]))
        await model.configurePairedOnlineForTests(selectedPatient: archived)
        let canUnarchiveArchived = await model.canUnarchivePatient
        XCTAssertTrue(canUnarchiveArchived)

        await model.configurePairedOnlineForTests(selectedPatient: active)
        let canUnarchiveActive = await model.canUnarchivePatient
        XCTAssertFalse(canUnarchiveActive)

        await model.configurePairedOnlineForTests(selectedPatient: deleted)
        let canUnarchiveDeleted = await model.canUnarchivePatient
        XCTAssertFalse(canUnarchiveDeleted)
    }

    func testSoftDeleteWithReasonRequiresUnlockedFieldCrypto() async throws {
        let active = detail(id: "p1", archived: false, version: 3)
        let source = LifecycleMockDataSource(details: ["p1": active])
        let model = await makeModel(source: source)
        await model.configurePairedOnlineForTests(selectedPatient: active)

        await model.softDeleteSelectedPatient(reason: "doppione")

        let softDeleteCalls = await source.softDeleteCalls
        let errorMessage = await model.errorMessage
        XCTAssertEqual(softDeleteCalls, 0)
        XCTAssertEqual(
            errorMessage,
            "Cifratura non disponibile: riaccedi con il PIN operatore oppure lascia vuota la motivazione."
        )
    }

    func testSoftDeleteSealsReasonAndReloadsTrash() async throws {
        let active = detail(id: "p1", archived: false, version: 3)
        let source = LifecycleMockDataSource(details: ["p1": active])
        let model = await makeModel(source: source)
        await model.configurePairedOnlineForTests(masterKey: masterKey, selectedPatient: active)

        await model.softDeleteSelectedPatient(reason: "doppione")

        let delete = await source.lastSoftDelete
        XCTAssertEqual(delete?.id, "p1")
        XCTAssertEqual(delete?.version, 3)
        XCTAssertTrue(delete?.sealedReason?.hasPrefix(CryptoService.encPrefix) == true)
        let selectedPatient = await model.selectedPatient
        XCTAssertNil(selectedPatient)
        let patients = await model.patients
        XCTAssertEqual(patients.filter { $0.deletedAt != nil }.map(\.id), ["p1"])
        XCTAssertEqual(patients.first?.deletionReason, "doppione")
    }

    /* non-cooperative completions at both create suspension points. */
    func testCreatePatientRejectsLatePublicationAfterLifecycleChanges() async throws {
        for stage in ["create", "create-list"] {
            for transition in ["lock", "relogin", "cancel", "reopen", "dismiss", "task-cancel"] {
                let gate = LifecycleLoadGate([stage])
                let source = LifecycleMockDataSource(
                    summaries: [summary(id: "stale-created", archived: false, version: 1)], loadGate: gate)
                let model = await makeModel(source: source)
                await model.configurePairedOnlineForTests(masterKey: masterKey)
                await prepareCreateDraft(model)
                let save = Task { await model.createPatient() }
                await gate.wait(for: stage)
                switch transition {
                case "lock": await model.lockSessionNow()
                case "relogin":
                    await model.lockSessionNow()
                    // Same credentials/cookie still constitute a new session epoch.
                    await model.configurePairedOnlineForTests(masterKey: masterKey)
                    await prepareCreateDraft(model)
                case "cancel": await model.cancelCreatingPatient()
                case "dismiss": await MainActor.run { model.isCreatingPatient = false }
                case "reopen":
                    await model.cancelCreatingPatient()
                    await prepareCreateDraft(model)
                default: save.cancel()
                }
                let before = await MainActor.run {
                    (model.patients.map(\.id), model.isCreatingPatient,
                     model.newPatientFirstName, model.statusMessage, model.errorMessage)
                }
                await gate.release(stage)
                await save.value
                let after = await MainActor.run {
                    (model.patients.map(\.id), model.isCreatingPatient,
                     model.newPatientFirstName, model.statusMessage, model.errorMessage)
                }
                let context = "\(stage): \(transition)"
                XCTAssertEqual(after.0, before.0, context)
                XCTAssertEqual(after.1, before.1, context)
                XCTAssertEqual(after.2, before.2, context)
                XCTAssertEqual(after.3, before.3, context)
                XCTAssertEqual(after.4, before.4, context)
                let reads = await source.includeDiagnosesRequests
                XCTAssertEqual(reads.count, stage == "create" ? 0 : 1, context)
            }
        }
    }

    func testCreatePatientKeepsLaterManualDraftEditsAtBothSuspensions() async throws {
        for stage in ["create", "create-list"] {
            let gate = LifecycleLoadGate([stage])
            let source = LifecycleMockDataSource(
                summaries: [summary(id: "created", archived: false, version: 1)], loadGate: gate)
            let model = await makeModel(source: source)
            await model.configurePairedOnlineForTests(masterKey: masterKey)
            await prepareCreateDraft(model)
            let save = Task { await model.createPatient() }
            await gate.wait(for: stage)
            await MainActor.run { model.newPatientPhone = "Updated synthetic draft" }
            await gate.release(stage)
            await save.value
            let state = await MainActor.run {
                (model.isCreatingPatient, model.newPatientPhone, model.patients.map(\.id), model.statusMessage)
            }
            XCTAssertTrue(state.0)
            XCTAssertEqual(state.1, "Updated synthetic draft")
            XCTAssertEqual(state.2, ["created"])
            let message = try XCTUnwrap(state.3)
            XCTAssertTrue(message.contains("non sono state salvate"))
            let payload = await source.lastCreate
            XCTAssertNil(payload?.phone, "later edit must not alter the submitted snapshot")
        }
    }

    func testCreatePatientLateFailureDoesNotOverwriteReopenedForm() async throws {
        let gate = LifecycleLoadGate(["create"])
        let source = LifecycleMockDataSource(createError: .httpStatus(500, "Synthetic failure"), loadGate: gate)
        let model = await makeModel(source: source)
        await model.configurePairedOnlineForTests(masterKey: masterKey)
        await prepareCreateDraft(model)
        let save = Task { await model.createPatient() }
        await gate.wait(for: "create")
        await model.cancelCreatingPatient()
        await prepareCreateDraft(model)
        let status = await model.statusMessage
        await gate.release("create")
        await save.value
        let state = await MainActor.run { (model.isCreatingPatient, model.statusMessage, model.errorMessage) }
        XCTAssertTrue(state.0)
        XCTAssertEqual(state.1, status)
        XCTAssertNil(state.2)
    }

    func testCreatePatientCurrentFailureRetainsManualDraft() async throws {
        let source = LifecycleMockDataSource(createError: .httpStatus(500, "Synthetic failure"))
        let model = await makeModel(source: source)
        await model.configurePairedOnlineForTests(masterKey: masterKey)
        await prepareCreateDraft(model)
        await model.createPatient()
        let state = await MainActor.run { (model.isCreatingPatient, model.newPatientFirstName, model.errorMessage) }
        XCTAssertTrue(state.0)
        XCTAssertEqual(state.1, "Synthetic")
        XCTAssertNotNil(state.2)
    }

    func testCreatePatientRefreshFailureClosesOnlyTheSavedDraft() async throws {
        for editDuringRefresh in [false, true] {
            let gate = LifecycleLoadGate(["create-list"])
            let source = LifecycleMockDataSource(createListError: .httpStatus(500, "Synthetic refresh failure"), loadGate: gate)
            let model = await makeModel(source: source)
            await model.configurePairedOnlineForTests(masterKey: masterKey)
            await prepareCreateDraft(model)
            let save = Task { await model.createPatient() }
            await gate.wait(for: "create-list")
            if editDuringRefresh {
                await MainActor.run { model.newPatientPhone = "Later draft" }
            }
            await gate.release("create-list")
            await save.value
            let state = await MainActor.run { (model.isCreatingPatient, model.errorMessage, model.newPatientPhone) }
            XCTAssertEqual(state.0, editDuringRefresh)
            XCTAssertNotNil(state.1)
            XCTAssertEqual(state.2, editDuringRefresh ? "Later draft" : "")
        }
    }

    @MainActor
    private func prepareCreateDraft(_ model: PairedPatientsWorkspaceModel) {
        model.startCreatingPatient()
        model.newPatientFirstName = "Synthetic"
        model.newPatientLastName = "Create fixture"
        model.newPatientTaxCode = "SYNTHETIC-CREATE"
        model.newPatientIdentifierType = "other"
    }

    func testCreatePatientSealsSensitiveFieldsBeforeLeavingTheModel() async throws {
        // Regressione review Wave 2b: il boundary rifiuta con 400 i campi sensibili
        // non ENC:, quindi il model deve sigillarli prima di costruire il payload.
        let source = LifecycleMockDataSource(details: [:])
        let model = await makeModel(source: source)
        await model.configurePairedOnlineForTests(masterKey: masterKey)
        await MainActor.run {
            model.startCreatingPatient()
            model.newPatientFirstName = "Qax"
            model.newPatientLastName = "Zexample"
            model.newPatientTaxCode = demoIdentifier(146)
            model.newPatientIdentifierType = "other"
            model.newPatientAddress = "Via Demo 1"
            model.newPatientPhone = "+39 00 000 0006"
            model.newPatientCaregiver = "Caregiver Test"
        }

        await model.createPatient()

        let success = await MainActor.run { (model.isCreatingPatient, model.statusMessage, model.errorMessage) }
        XCTAssertFalse(success.0)
        XCTAssertEqual(success.1, "Paziente creato sul computer (id created).")
        XCTAssertNil(success.2)
        let capturedCreate = await source.lastCreate
        let payload = try XCTUnwrap(capturedCreate)
        XCTAssertEqual(payload.firstName, "Qax")
        for (field, plaintext) in [
            (payload.address, "Via Demo 1"),
            (payload.phone, "+39 00 000 0006"),
            (payload.caregiver, "Caregiver Test"),
        ] {
            let sealed = try XCTUnwrap(field)
            XCTAssertTrue(sealed.hasPrefix(CryptoService.encPrefix), "sensitive create field must be sealed")
            let decryptedJSON = try XCTUnwrap(CryptoService.decryptField(sealed, masterKey: masterKey))
            XCTAssertEqual(CryptoService.jsonDecodeString(decryptedJSON), plaintext)
        }
        let projectionRequests = await source.includeDiagnosesRequests
        XCTAssertEqual(projectionRequests, [true])
    }

    /// The patient diary used to say "Nessuna voce diario caricata." both when
    /// the entries had not been read and when the read returned nothing. The
    /// two are different facts about the chart and must read differently.
    func testPatientDiaryTellsAnUnreadDiaryApartFromAnEmptyOne() async throws {
        let remote = detail(id: "p1", archived: false, version: 1)
        let source = LifecycleMockDataSource(details: ["p1": remote])
        let model = await makeModel(source: source)
        await model.configurePairedOnlineForTests(masterKey: masterKey, selectedPatient: remote)
        let content: () async -> PairedPatientDiaryListContent = {
            await MainActor.run {
                PairedPatientDiaryListContent(
                    isRead: model.selectedPatientEntriesRead,
                    hasEntries: !model.entries.isEmpty,
                    hasFilteredEntries: !model.entries.isEmpty
                )
            }
        }

        let beforeRead = await content()
        XCTAssertEqual(beforeRead, .message("Diario non ancora letto."))

        await model.loadPatient(summary(id: "p1", archived: false, version: 1))
        let afterRead = await content()
        let entries = await model.entries
        XCTAssertTrue(entries.isEmpty, "the synthetic host has no entries for this patient")
        XCTAssertEqual(afterRead, .message("Nessuna voce di diario."))
    }

    func testPhoneOmitsDiagnoses() async throws {
        let raw = #"[{"code":"I10","description":"Asma","future":true}]"#
        let sealed = try XCTUnwrap(CryptoService.encryptField(raw, masterKey: masterKey))
        let remote = detail(id: "p1", archived: false, version: 1, encryptedValue: sealed)
        let source = LifecycleMockDataSource(details: ["p1": remote])
        let model = await makeModel(source: source)
        await model.configurePairedOnlineForTests(masterKey: masterKey)
        await model.loadPatient(summary(id: "p1", archived: false, version: 1))
        await model.startEditingPatient()
        await MainActor.run { model.editPatientPhone = "123456" }
        await model.savePatient()
        let update = await source.lastUpdate
        let payload = try XCTUnwrap(update?.payload)
        guard case .omit = payload.diagnoses else { return XCTFail("Telefono senza riscrivere le diagnosi") }
    }

    func testUnreadableStructuredPatientFieldsSurviveAnUnrelatedEdit() async throws {
        let raw = #"[{"code":"I10","description":7}]"#
        let sealed = try XCTUnwrap(CryptoService.encryptField(raw, masterKey: masterKey))
        let remote = detail(id: "p1", archived: false, version: 1, encryptedValue: sealed)
        let source = LifecycleMockDataSource(details: ["p1": remote])
        let model = await makeModel(source: source)
        await model.configurePairedOnlineForTests(masterKey: masterKey)
        await model.loadPatient(summary(id: "p1", archived: false, version: 1))
        let loaded = await MainActor.run { (model.selectedPatient?.diagnoses, model.isPatientFieldLocked(.diagnoses)) }
        XCTAssertEqual(loaded.0, raw)
        XCTAssertFalse(loaded.1, "The key is valid; only the structured schema is unreadable")
        await model.startEditingPatient()
        await MainActor.run { model.editPatientFirstName = "Nome aggiornato" }
        await model.savePatient()
        let update = await source.lastUpdate
        let payload = try XCTUnwrap(update?.payload)
        XCTAssertEqual(payload.firstName, "Nome aggiornato")
        for field in [payload.diagnoses, payload.exemptions] {
            guard case .omit = field else { return XCTFail("Unreadable structured data must remain unchanged on the host") }
        }
    }

    func testLockedPatientFieldsStayEmptyAndAreOmittedFromUpdate() async throws {
        let locked = try XCTUnwrap(CryptoService.encryptField(
            CryptoService.jsonEncode("dato protetto")!, masterKey: SymmetricKey(size: .bits256)))
        let remote = detail(id: "p1", archived: false, version: 1, encryptedValue: locked)
        let source = LifecycleMockDataSource(details: ["p1": remote])
        let model = await makeModel(source: source)
        await model.configurePairedOnlineForTests(masterKey: masterKey)

        await model.loadPatient(summary(id: "p1", archived: false, version: 1))
        await model.startEditingPatient()

        let expected: Set<PairedPatientsWorkspaceModel.EncryptedPatientField> = [
            .address, .phone, .caregiver, .notes, .diagnoses, .exemptions,
        ]
        let lockedFields = await model.lockedPatientFields
        XCTAssertEqual(lockedFields, expected)
        let address = await model.editPatientAddress
        XCTAssertTrue(address.isEmpty)

        await model.savePatient()
        let capturedUpdate = await source.lastUpdate
        let payload = try XCTUnwrap(capturedUpdate?.payload)
        for field in [payload.address, payload.phone, payload.caregiver, payload.notes, payload.diagnoses, payload.exemptions] {
            guard case .omit = field else { return XCTFail("every locked encrypted field must be omitted") }
        }
    }

    @MainActor
    func testTherapyDraftClearsBeforeAnotherPatientOpens() async throws {
        let a = summary(id: "synthetic-a", archived: false, version: 1)
        let b = summary(id: "synthetic-b", archived: false, version: 1)
        let gate = LifecycleLoadGate(["patient:3"])
        let source = LifecycleMockDataSource(details: [
            a.id: detail(id: a.id, archived: false, version: 1),
            b.id: detail(id: b.id, archived: false, version: 1)
        ], loadGate: gate)
        let model = makeModel(source: source)
        model.configurePairedOnlineForTests(masterKey: masterKey)
        await model.loadPatient(a)
        XCTAssertEqual(model.selectedPatient?.id, a.id)
        model.newTherapyDrugName = "Farmaco sintetico A"
        model.newTherapyDosage = "Posologia sintetica A"
        await model.loadPatient(a)
        XCTAssertTrue(model.canCreateTherapy)
        XCTAssertEqual(model.newTherapyDrugName, "Farmaco sintetico A")
        await model.createTherapyForSelectedPatient()

        model.newTherapyDrugName = "Bozza sintetica di A"
        model.newTherapyDosage = "Posologia della bozza di A"
        model.newTherapyAIC = "TEST-AIC"
        model.newTherapyMotivation = "Motivo sintetico"
        model.newTherapyHasEndDate = true
        XCTAssertTrue(model.canCreateTherapy)
        let switchPatient = Task { await model.loadPatient(b) }
        await gate.wait(for: "patient:3")
        XCTAssertNil(model.selectedPatient)
        XCTAssertTrue(model.newTherapyDrugName.isEmpty)
        XCTAssertTrue(model.newTherapyDosage.isEmpty)
        XCTAssertTrue(model.newTherapyAIC.isEmpty)
        XCTAssertTrue(model.newTherapyMotivation.isEmpty)
        XCTAssertFalse(model.newTherapyHasEndDate)
        await gate.release("patient:3")
        await switchPatient.value
        XCTAssertEqual(model.selectedPatient?.id, b.id)
        XCTAssertFalse(model.canCreateTherapy)
        await model.createTherapyForSelectedPatient()

        model.newTherapyDrugName = "Farmaco sintetico B"
        model.newTherapyDosage = "Posologia sintetica B"
        await model.createTherapyForSelectedPatient()
        let submitted = await source.therapyCreates
        XCTAssertEqual(submitted.map(\.patientId), [a.id, b.id])
        XCTAssertEqual(submitted.map(\.payload.drugName), ["Farmaco sintetico A", "Farmaco sintetico B"])
        if let output = ProcessInfo.processInfo.environment["MEDIFLOW_THERAPY_SWITCH_TRACE"] {
            let encoder = JSONEncoder()
            encoder.dateEncodingStrategy = .iso8601
            try encoder.encode(submitted).write(to: URL(fileURLWithPath: output))
        }
    }

    @MainActor
    func testCheckupDraftClearsOnPatientChange() async {
        await assertClinicalFormClearsOnPatientChange(
            fields: [\.newCheckupTitle, \.newCheckupNotes], canSubmit: \.canCreateCheckup)
    }

    @MainActor
    func testObservationDraftClearsOnPatientChange() async {
        await assertClinicalFormClearsOnPatientChange(
            fields: [\.newObservationDisplay, \.newObservationCode, \.newObservationValue,
                     \.newObservationUnitCode, \.newObservationNotes], canSubmit: \.canCreateObservation)
    }

    @MainActor
    func testServicePrescriptionDraftClearsOnPatientChange() async {
        await assertClinicalFormClearsOnPatientChange(
            fields: [\.newServiceName, \.newServiceNotes, \.newServiceItemsText],
            canSubmit: \.canCreateServicePrescription)
    }

    @MainActor
    func testProstheticPrescriptionDraftClearsOnPatientChange() async {
        await assertClinicalFormClearsOnPatientChange(
            fields: [\.newProstheticDescription, \.newProstheticMeasures, \.newProstheticClinicalReason],
            canSubmit: \.canCreateProstheticPrescription)
    }

    @MainActor
    private func assertClinicalFormClearsOnPatientChange(
        fields: [ReferenceWritableKeyPath<PairedPatientsWorkspaceModel, String>],
        canSubmit: KeyPath<PairedPatientsWorkspaceModel, Bool>,
        file: StaticString = #filePath, line: UInt = #line
    ) async {
        let a = summary(id: "synthetic-a", archived: false, version: 1)
        let b = summary(id: "synthetic-b", archived: false, version: 1)
        let source = LifecycleMockDataSource(details: [
            a.id: detail(id: a.id, archived: false, version: 1),
            b.id: detail(id: b.id, archived: false, version: 1)
        ])
        let model = makeModel(source: source)
        model.configurePairedOnlineForTests(masterKey: masterKey)
        await model.loadPatient(a)
        XCTAssertEqual(model.selectedPatient?.id, a.id, file: file, line: line)
        for field in fields { model[keyPath: field] = "Bozza sintetica A" }
        await model.loadPatient(a)
        XCTAssertTrue(fields.allSatisfy { model[keyPath: $0] == "Bozza sintetica A" }, file: file, line: line)
        XCTAssertTrue(model[keyPath: canSubmit], file: file, line: line)
        await model.loadPatient(b)
        XCTAssertEqual(model.selectedPatient?.id, b.id, file: file, line: line)
        XCTAssertTrue(fields.allSatisfy { model[keyPath: $0].isEmpty }, file: file, line: line)
        XCTAssertFalse(model[keyPath: canSubmit], file: file, line: line)
    }

    @MainActor
    func testDiaryDraftClearsOnPatientChange() async {
        let a = summary(id: "synthetic-a", archived: false, version: 1)
        let b = summary(id: "synthetic-b", archived: false, version: 1)
        let source = LifecycleMockDataSource(details: [
            a.id: detail(id: a.id, archived: false, version: 1),
            b.id: detail(id: b.id, archived: false, version: 1)
        ])
        let model = makeModel(source: source)
        model.configurePairedOnlineForTests(masterKey: masterKey)
        await model.loadPatient(a)
        XCTAssertEqual(model.selectedPatient?.id, a.id)
        model.newEntryTitle = "Bozza sintetica A"
        model.newEntryEditorDocument = ClinicalRichTextEditorDocument.load(html: "<p>Testo sintetico A</p>")
        XCTAssertTrue(model.hasNewEntryDraft)
        await model.loadPatient(b)
        XCTAssertEqual(model.selectedPatient?.id, b.id)
        XCTAssertFalse(model.hasNewEntryDraft)
    }

    @MainActor
    func testScopeChangeClearsPatientPresentationBeforeAndAfter401() async throws {
        try await assertScopeChangeClearsPatientPresentation(denial: 401)
    }

    @MainActor
    func testScopeChangeClearsPatientPresentationBeforeAndAfter403() async throws {
        try await assertScopeChangeClearsPatientPresentation(denial: 403)
    }

    @MainActor
    private func assertScopeChangeClearsPatientPresentation(
        denial: Int, file: StaticString = #filePath, line: UInt = #line
    ) async throws {
        let row = summary(id: "synthetic-a", archived: false, version: 1)
        let chart = detail(id: row.id, archived: false, version: 1)
        let oldScope = "synthetic-scope-a"
        let newScope = "synthetic-scope-b"
        let gate = LifecycleLoadGate(["denied-scope-patients"])
        let source = LifecycleMockDataSource(summaries: [row], details: [row.id: chart], loadGate: gate)
        await source.denyPatientsList(scope: newScope, with: denial)
        let model = makeModel(source: source)
        model.ambulatoryId = oldScope
        model.configurePairedOnlineForTests(masterKey: masterKey)
        await model.loadPatients()
        await model.loadPatient(row)
        XCTAssertEqual(model.patients.map(\.id), [row.id], file: file, line: line)
        XCTAssertEqual(model.selectedPatient?.id, row.id, file: file, line: line)

        model.selectAmbulatory(newScope)
        XCTAssertEqual(model.ambulatoryId, newScope, file: file, line: line)
        XCTAssertTrue(model.patients.isEmpty, "Prima della richiesta", file: file, line: line)
        XCTAssertNil(model.selectedPatient, file: file, line: line)
        XCTAssertNil(model.selectedPatientID, file: file, line: line)

        await gate.wait(for: "denied-scope-patients")
        XCTAssertTrue(model.patients.isEmpty, "Durante la richiesta", file: file, line: line)
        XCTAssertNil(model.selectedPatient, file: file, line: line)
        await gate.release("denied-scope-patients")
        let deadline = ContinuousClock.now.advanced(by: .seconds(5))
        while model.isWorking && ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(5))
        }

        XCTAssertFalse(model.isWorking, file: file, line: line)
        XCTAssertNotNil(model.errorMessage, file: file, line: line)
        XCTAssertTrue(model.patients.isEmpty, "Dopo il diniego", file: file, line: line)
        XCTAssertNil(model.selectedPatient, file: file, line: line)
        XCTAssertNil(model.selectedPatientID, file: file, line: line)
    }

    func testOlderPatientLoadCannotReplaceNewerSelection() async {
        let gate = LifecycleLoadGate(["patient:1"])
        let source = LifecycleMockDataSource(details: ["a": detail(id: "a", archived: false, version: 1), "b": detail(id: "b", archived: false, version: 1)], loadGate: gate)
        let model = await makeModel(source: source)
        await model.configurePairedOnlineForTests()
        let older = Task { await model.loadPatient(summary(id: "a", archived: false, version: 1)) }
        await gate.wait(for: "patient:1")
        await model.loadPatient(summary(id: "b", archived: false, version: 1))
        await gate.release("patient:1"); await older.value
        let state = await MainActor.run { (model.selectedPatientID, model.selectedPatient?.id, model.isWorking) }
        XCTAssertEqual(state.0, "b"); XCTAssertEqual(state.1, "b"); XCTAssertFalse(state.2)
    }

    func testStaleFailureCannotFinishNewerLoadAndContextDriftClosesItsOwner() async {
        let gate = LifecycleLoadGate(["patient:1", "patient:2"])
        let source = LifecycleMockDataSource(details: ["b": detail(id: "b", archived: false, version: 1)], loadGate: gate)
        let model = await makeModel(source: source); await model.configurePairedOnlineForTests()
        let stale = Task { await model.loadPatient(summary(id: "a", archived: false, version: 1)) }
        await gate.wait(for: "patient:1")
        let current = Task { await model.loadPatient(summary(id: "b", archived: false, version: 1)) }
        await gate.wait(for: "patient:2"); await gate.release("patient:1"); await stale.value
        let during = await MainActor.run { (model.selectedPatientID, model.isWorking, model.errorMessage, model.statusMessage) }
        XCTAssertEqual(during.0, "b"); XCTAssertTrue(during.1); XCTAssertNil(during.2); XCTAssertNil(during.3)
        await model.configurePairedOnlineForTests(credentials: .init(clientId: "other", clientToken: "other"))
        await gate.release("patient:2"); await current.value
        let after = await MainActor.run { (model.selectedPatient, model.isWorking, model.errorMessage) }
        XCTAssertNil(after.0); XCTAssertFalse(after.1); XCTAssertNil(after.2)
    }

    func testSamePatientLatestRequestTokenWins() async {
        let gate = LifecycleLoadGate(["patient:1", "patient:2"])
        let source = LifecycleMockDataSource(details: ["p": detail(id: "p", archived: false, version: 1)], loadGate: gate)
        let model = await makeModel(source: source); await model.configurePairedOnlineForTests()
        let first = Task { await model.loadPatient(summary(id: "p", archived: false, version: 1)) }
        await gate.wait(for: "patient:1"); await source.setDetail(detail(id: "p", archived: false, version: 2))
        let second = Task { await model.loadPatient(summary(id: "p", archived: false, version: 2)) }
        await gate.wait(for: "patient:2"); await gate.release("patient:2"); await second.value
        await gate.release("patient:1"); await first.value
        let state = await MainActor.run { (model.selectedPatient?.version, model.isWorking) }
        XCTAssertEqual(state.0, 2); XCTAssertFalse(state.1)
    }

    func testPatientWorkspacePublishesAtomicallyWithCapturedKeyAndClearsOnChildFailure() async throws {
        let sealed = try XCTUnwrap(CryptoService.encryptField(CryptoService.jsonEncode("Nota B")!, masterKey: masterKey))
        let entry = HomeBaseEntrySummary(id: "e", patientId: "b", type: "note", title: sealed, date: .distantPast, content: sealed, setting: nil, metadata: nil, attachments: nil, deletedAt: nil, deletionReason: nil, version: 1, createdAt: nil, updatedAt: nil)
        let gate = LifecycleLoadGate(["prosthetic:b"])
        let source = LifecycleMockDataSource(details: ["b": detail(id: "b", archived: false, version: 1), "c": detail(id: "c", archived: false, version: 1)], loadGate: gate, entriesByPatient: ["b": [entry]], entryErrorsByPatient: ["c": .httpStatus(500, "child failed")])
        let model = await makeModel(source: source); await model.configurePairedOnlineForTests(masterKey: masterKey)
        let load = Task { await model.loadPatient(summary(id: "b", archived: false, version: 1)) }
        await gate.wait(for: "prosthetic:b")
        let pending = await MainActor.run { (model.selectedPatientID, model.selectedPatient, model.entries, model.isWorking) }
        XCTAssertEqual(pending.0, "b"); XCTAssertNil(pending.1); XCTAssertTrue(pending.2.isEmpty); XCTAssertTrue(pending.3)
        await model.configurePairedOnlineForTests(masterKey: SymmetricKey(data: Data(repeating: 9, count: 32)))
        await gate.release("prosthetic:b"); await load.value
        let loaded = await MainActor.run { (model.selectedPatient?.id, model.entries.first?.title) }
        XCTAssertEqual(loaded.0, "b"); XCTAssertEqual(loaded.1, "Nota B")
        await model.loadPatient(summary(id: "c", archived: false, version: 1))
        let failed = await MainActor.run { (model.selectedPatientID, model.selectedPatient, model.entries, model.errorMessage, model.isWorking) }
        XCTAssertEqual(failed.0, "c"); XCTAssertNil(failed.1); XCTAssertTrue(failed.2.isEmpty)
        XCTAssertTrue(failed.3?.contains("child failed") == true); XCTAssertFalse(failed.4)
    }

    func testLockInvalidatesPatientLoadBeforeRemoteLogoutCompletes() async {
        let gate = LifecycleLoadGate(["patient:1", "logout"])
        let source = LifecycleMockDataSource(
            details: ["a": detail(id: "a", archived: false, version: 1)], loadGate: gate)
        let model = await makeModel(source: source); await model.configurePairedOnlineForTests()
        let load = Task { await model.loadPatient(summary(id: "a", archived: false, version: 1)) }
        await gate.wait(for: "patient:1")
        let lock = Task { await model.lockSessionNow() }
        await gate.wait(for: "logout")
        await gate.release("patient:1"); await load.value
        let duringLock = await MainActor.run {
            (model.selectedPatient, model.isWorking, model.canChangePatientSelection)
        }
        XCTAssertNil(duringLock.0); XCTAssertTrue(duringLock.1); XCTAssertFalse(duringLock.2)
        await gate.release("logout"); await lock.value
        let locked = await MainActor.run {
            (model.selectedPatient, model.connectionState, model.isWorking, model.canChangePatientSelection)
        }
        XCTAssertNil(locked.0); XCTAssertEqual(locked.1, .sessionExpired)
        XCTAssertFalse(locked.2); XCTAssertTrue(locked.3)
    }

    func testLoginLoadsArchiveBeforeReportingOnline() async {
        let source = LifecycleMockDataSource(summaries: [summary(id: "synthetic-p1", archived: false, version: 1)])
        let model = await makeModel(source: source)
        await MainActor.run {
            model.password = String(repeating: "2", count: 4); model.pairedClientId = "synthetic-client"; model.pairedClientToken = "synthetic-token"
        }
        await model.login()
        await MainActor.run {
            XCTAssertEqual(model.connectionState, .pairedOnline)
            XCTAssertEqual(model.patients.map(\.id), ["synthetic-p1"])
            XCTAssertNil(model.errorMessage)
        }
        let requests = await source.includeDiagnosesRequests
        XCTAssertEqual(requests, [true])
    }

    func testLoginReadFailuresNeverReportEmptyArchiveOrOnlineSuccess() async {
        let failures: [HomeBaseClientError] = [.httpStatus(401, "expired"), .httpStatus(403, "denied"),
            .transport(.tlsHandshakeFailed), .httpStatus(503, "archive unavailable"), .contract]
        for failure in failures {
            let source = LifecycleMockDataSource(createListError: failure)
            let model = await makeModel(source: source)
            await MainActor.run {
                model.password = String(repeating: "2", count: 4); model.pairedClientId = "synthetic-client"; model.pairedClientToken = "synthetic-token"
            }
            await model.login()
            await MainActor.run {
                XCTAssertNotEqual(model.connectionState, .pairedOnline)
                XCTAssertNotEqual(model.connectionState, .cached)
                XCTAssertEqual(model.errorMessage, failure.localizedDescription)
                if case .httpStatus(401, _) = failure {
                    XCTAssertEqual(model.statusMessage, "Sessione operatore scaduta. Accedi di nuovo per continuare.")
                } else if case .httpStatus(403, _) = failure {
                    XCTAssertEqual(model.statusMessage, "Operazione non autorizzata nello scope paired corrente.")
                }
                XCTAssertFalse(model.statusMessage?.contains("Nessun paziente") == true)
                XCTAssertTrue(model.patients.isEmpty)
                XCTAssertNil(model.cacheMetadata)
            }
            let requests = await source.includeDiagnosesRequests
            XCTAssertEqual(requests, [true])
        }
    }

    func testLoginUnreachableOrTimeoutWithoutCacheFinishesWithReadFailureMessage() async {
        for failure: HomeBaseClientError in [.transport(.unreachable), .transport(.timeout)] {
            let source = LifecycleMockDataSource(createListError: failure)
            let model = await makeModel(source: source)
            await MainActor.run {
                model.password = String(repeating: "2", count: 4)
                model.pairedClientId = "synthetic-client"
                model.pairedClientToken = "synthetic-token"
            }
            await model.login()
            await MainActor.run {
                XCTAssertEqual(model.connectionState, .pairedOfflineDegraded)
                XCTAssertEqual(model.statusMessage, "Sessione operatore attiva. Lettura dell’archivio non riuscita.", "\(failure)")
                XCTAssertEqual(model.errorMessage, failure.localizedDescription)
                XCTAssertFalse(model.isWorking)
                XCTAssertTrue(model.patients.isEmpty)
                XCTAssertNil(model.cacheMetadata)
            }
            let requests = await source.includeDiagnosesRequests
            XCTAssertEqual(requests, [true])
        }
    }

    func testLoginDeniedDoesNotReadArchive() async {
        for failure: HomeBaseClientError in [.httpStatus(401, "denied"), .transport(.tlsHandshakeFailed)] {
            let source = LifecycleMockDataSource(loginErrors: [failure])
            let model = await makeModel(source: source)
            await MainActor.run {
                model.password = String(repeating: "2", count: 4); model.pairedClientId = "synthetic-client"; model.pairedClientToken = "synthetic-token"
            }
            await model.login()
            let requests = await source.includeDiagnosesRequests
            XCTAssertTrue(requests.isEmpty)
            let error = await model.errorMessage
            XCTAssertEqual(error, failure.localizedDescription)
        }
    }

    func testLatePostLoginReadCannotPublishAfterLockOrContextChange() async {
        for contextChange in ["lock", "host", "scope"] {
            for failure: HomeBaseClientError? in [nil, .httpStatus(401, "stale") , .transport(.tlsHandshakeFailed)] {
                let gate = LifecycleLoadGate(["create-list"])
                let source = LifecycleMockDataSource(
                    summaries: [summary(id: "synthetic-late", archived: false, version: 1)],
                    createListError: failure, loadGate: gate)
                let model = await makeModel(source: source)
                await MainActor.run {
                    model.password = String(repeating: "2", count: 4); model.pairedClientId = "synthetic-client"; model.pairedClientToken = "synthetic-token"
                }
                let login = Task { await model.login() }
                await gate.wait(for: "create-list")
                await MainActor.run {
                    XCTAssertNotEqual(model.connectionState, .pairedOnline, "Authentication alone does not prove a read")
                }
                if contextChange == "host" { await MainActor.run { model.serverURL = "https://localhost:3444" } }
                else if contextChange == "scope" { await MainActor.run { model.ambulatoryId = "synthetic-replacement-scope" } }
                else { await model.lockSessionNow() }
                let retired = await MainActor.run { (model.connectionState, model.statusMessage, model.errorMessage) }
                await gate.release("create-list")
                await login.value
                await MainActor.run {
                    XCTAssertEqual(model.connectionState, retired.0)
                    XCTAssertEqual(model.statusMessage, retired.1)
                    XCTAssertEqual(model.errorMessage, retired.2)
                    XCTAssertTrue(model.patients.isEmpty)
                    if contextChange != "scope" { XCTAssertNil(model.operatorIdentity) }
                }
            }
        }
    }

    func testNativeConfigurationConnectionSurvivesPatientReadFailureAndClearsOnLock() async {
        let source = LifecycleMockDataSource(loginResult: HomeBaseLoginResult(
            sessionCookie: "mediflow_session=synthetic-native", encryptedMasterKey: nil, salt: nil, id: "synthetic-admin"),
            createListError: .contract)
        let model = await makeModel(source: source)
        await MainActor.run {
            XCTAssertNil(model.nativeOperatorConnection)
            model.password = String(repeating: "2", count: 4); model.pairedClientId = "synthetic-mac"; model.pairedClientToken = "synthetic-token"
        }
        await model.login()
        await MainActor.run {
            XCTAssertNotNil(model.nativeOperatorConnection)
            XCTAssertNil(model.clinicalWorkspaceConnection, "Clinical writers retain their existing pairedOnline gate")
            XCTAssertEqual(model.connectionState, .notLoaded)
        }
        await model.lockSessionNow()
        await MainActor.run { XCTAssertNil(model.nativeOperatorConnection) }
    }

    func testActiveNativeSessionRetiresWhenAuthorityBindingChanges() async {
        for binding in ["serverURL", "tlsPin", "pairedClientId", "pairedClientToken"] {
            let source = LifecycleMockDataSource()
            let model = await makeModel(source: source)
            let patient = detail(id: "synthetic-patient", archived: false, version: 1)
            await model.configurePairedOnlineForTests(
                operatorId: "synthetic-operator",
                masterKey: masterKey,
                patients: [summary(id: "synthetic-patient", archived: false, version: 1)],
                selectedPatient: patient
            )
            await MainActor.run {
                model.password = String(repeating: "1", count: 4)
                XCTAssertNotNil(model.nativeOperatorConnection, binding)
                let invalidation = model.clinicalWorkspaceInvalidations.sink { _ in
                    XCTAssertNil(model.nativeOperatorConnection, "Invalidation exposed retired authority: \(binding)")
                }
                defer { invalidation.cancel() }

                switch binding {
                case "serverURL": model.serverURL = "https://localhost:3444"
                case "tlsPin": model.tlsPin = "sha256/synthetic-replacement"
                case "pairedClientId": model.pairedClientId = "replacement-client"
                default: model.pairedClientToken = "replacement-token"
                }

                XCTAssertNil(model.nativeOperatorConnection, binding)
                XCTAssertNil(model.clinicalWorkspaceConnection, binding)
                XCTAssertNil(model.operatorIdentity, binding)
                XCTAssertNil(model.selectedPatient, binding)
                XCTAssertTrue(model.patients.isEmpty, binding)
                XCTAssertTrue(model.password.isEmpty, binding)
                XCTAssertEqual(model.connectionState, .sessionExpired, binding)
            }
            let logoutCalls = await source.logoutCalls
            XCTAssertEqual(logoutCalls, 0, "Authority changes retire locally without a network logout: \(binding)")
        }
    }

    func testLateLoginAfterPairingClearCannotRestoreOperatorState() async {
        let gate = LifecycleLoadGate(["login:1"])
        let source = LifecycleMockDataSource(
            loginResult: HomeBaseLoginResult(
                sessionCookie: "sid=stale", encryptedMasterKey: nil, salt: nil, id: "stale-user"),
            loadGate: gate
        )
        let model = await makeModel(source: source)
        await MainActor.run {
            model.password = String(repeating: "1", count: 4)
            model.pairedClientId = "paired-client"
            model.pairedClientToken = "paired-token"
        }

        let login = Task { await model.login() }
        await gate.wait(for: "login:1")
        await model.clearPairing()
        await gate.release("login:1")
        await login.value

        let state = await MainActor.run { (model.operatorIdentity, model.connectionState, model.clinicalWorkspaceConnection) }
        XCTAssertNil(state.0)
        XCTAssertEqual(state.1, .notLoaded)
        XCTAssertNil(state.2)
    }

    func testLateLoginAfterConnectionChangeCannotInstallOperatorState() async {
        let gate = LifecycleLoadGate(["login:1"])
        let source = LifecycleMockDataSource(
            loginResult: HomeBaseLoginResult(
                sessionCookie: "sid=stale", encryptedMasterKey: nil, salt: nil, id: "stale-user"),
            loadGate: gate
        )
        let model = await makeModel(source: source)
        await MainActor.run {
            model.password = String(repeating: "1", count: 4)
            model.pairedClientId = "paired-client"
            model.pairedClientToken = "paired-token"
        }

        let login = Task { await model.login() }
        await gate.wait(for: "login:1")
        await MainActor.run { model.serverURL = "https://localhost:3444" }
        await gate.release("login:1")
        await login.value

        let state = await MainActor.run { (model.operatorIdentity, model.clinicalWorkspaceConnection) }
        XCTAssertNil(state.0)
        XCTAssertNil(state.1)
    }

    func testOlderLoginCannotReplaceNewerOperatorState() async {
        let gate = LifecycleLoadGate(["login:1"])
        let source = LifecycleMockDataSource(
            loginResults: [
                HomeBaseLoginResult(sessionCookie: "sid=old", encryptedMasterKey: nil, salt: nil, id: "old-user"),
                HomeBaseLoginResult(sessionCookie: "sid=new", encryptedMasterKey: nil, salt: nil, id: "new-user"),
            ],
            loadGate: gate
        )
        let model = await makeModel(source: source)
        await MainActor.run {
            model.password = String(repeating: "1", count: 4)
            model.pairedClientId = "paired-client"
            model.pairedClientToken = "paired-token"
        }

        let older = Task { await model.login() }
        await gate.wait(for: "login:1")
        await model.login()
        await gate.release("login:1")
        await older.value

        let identity = await model.operatorIdentity
        XCTAssertEqual(identity?.userId, "new-user")
    }

    func testStaleLoginFailuresCannotClearNewerState() async throws {
        let pin = String(repeating: "1", count: 4)
        let key = SymmetricKey(data: Data(repeating: 3, count: 32))
        let salt = Data(repeating: 4, count: 16)
        let wrapped = try XCTUnwrap(CryptoService.wrapMasterKeyVersioned(
            key, pin: pin, salt: salt, version: CryptoService.currentKdfVersion))
        for staleFailure in [HomeBaseClientError.httpStatus(401, "stale"), .transport(.timeout)] {
            let gate = LifecycleLoadGate(["login:1"])
            let source = LifecycleMockDataSource(
                loginResults: [
                    HomeBaseLoginResult(sessionCookie: "sid=old", encryptedMasterKey: nil, salt: nil, id: "old-user"),
                    HomeBaseLoginResult(sessionCookie: "sid=new", encryptedMasterKey: wrapped, salt: salt.base64EncodedString(), id: "new-user"),
                ], loginErrors: [staleFailure, nil], loadGate: gate)
            let model = await makeModel(source: source)
            await MainActor.run {
                model.password = pin; model.pairedClientId = "paired-client"; model.pairedClientToken = "paired-token"
            }
            let older = Task { await model.login() }
            await gate.wait(for: "login:1")
            await model.login()
            await gate.release("login:1"); await older.value
            let identity = await model.operatorIdentity?.userId
            await model.changePin(currentPin: pin, newPin: "2222")
            let loginCalls = await source.loginCalls
            let logoutCalls = await source.logoutCalls
            let pinChangeCalls = await source.pinChangeCalls
            XCTAssertEqual(identity, "new-user")
            XCTAssertEqual(loginCalls, 2)
            XCTAssertEqual(logoutCalls, 0)
            XCTAssertEqual(pinChangeCalls.count, 1)
        }
    }

    func testCurrentLogin401StillClearsAuthState() async {
        let source = LifecycleMockDataSource(loginErrors: [.httpStatus(401, "current")])
        let model = await makeModel(source: source)
        await MainActor.run {
            model.password = String(repeating: "1", count: 4)
            model.pairedClientId = "paired-client"; model.pairedClientToken = "paired-token"
        }
        await model.configurePairedOnlineForTests(
            masterKey: SymmetricKey(data: Data(repeating: 9, count: 32)))
        let connectionBeforeLogin = await model.clinicalWorkspaceConnection
        XCTAssertNotNil(connectionBeforeLogin)
        await model.login()
        let identity = await model.operatorIdentity
        let state = await model.connectionState
        let connection = await model.clinicalWorkspaceConnection
        await model.changePin(currentPin: "1111", newPin: "2222")
        let pinChangeCalls = await source.pinChangeCalls
        XCTAssertNil(identity)
        XCTAssertEqual(state, .sessionExpired)
        XCTAssertNil(connection)
        XCTAssertTrue(pinChangeCalls.isEmpty)
    }

    func testScopeRoundTripInvalidatesCapturedPatientLoad() async {
        let gate = LifecycleLoadGate(["patient:1"])
        let source = LifecycleMockDataSource(
            details: ["a": detail(id: "a", archived: false, version: 1)], loadGate: gate)
        let model = await makeModel(source: source); await model.configurePairedOnlineForTests()
        await MainActor.run { model.ambulatoryId = "AMB-A" }
        let load = Task { await model.loadPatient(summary(id: "a", archived: false, version: 1)) }
        await gate.wait(for: "patient:1")
        await MainActor.run { model.ambulatoryId = "AMB-B"; model.ambulatoryId = "AMB-A" }
        let invalidated = await MainActor.run {
            (model.selectedPatientID, model.selectedPatient, model.isWorking, model.canChangePatientSelection)
        }
        XCTAssertNil(invalidated.0); XCTAssertNil(invalidated.1)
        XCTAssertFalse(invalidated.2); XCTAssertTrue(invalidated.3)
        await gate.release("patient:1"); await load.value
        let state = await MainActor.run {
            (model.selectedPatientID, model.selectedPatient, model.isWorking, model.canChangePatientSelection)
        }
        XCTAssertNil(state.0); XCTAssertNil(state.1); XCTAssertFalse(state.2); XCTAssertTrue(state.3)
    }

    func testOverlappingExclusiveTasksKeepSelectionDisabledUntilLastOwnerFinishes() async {
        let gate = LifecycleLoadGate(["pin:1", "pin:2"])
        let initial = detail(id: "a", archived: false, version: 1)
        let source = LifecycleMockDataSource(details: ["a": initial, "b": detail(id: "b", archived: false, version: 1)], loadGate: gate)
        let model = await makeModel(source: source)
        await model.configurePairedOnlineForTests(masterKey: masterKey, selectedPatient: initial)
        let first = Task { await model.changePin(currentPin: "1357", newPin: "2468") }
        await gate.wait(for: "pin:1")
        let second = Task { await model.changePin(currentPin: "1357", newPin: "8642") }
        await gate.wait(for: "pin:2")
        await model.loadPatient(summary(id: "b", archived: false, version: 1))
        let overlapping = await MainActor.run {
            (model.selectedPatientID, model.isWorking, model.canChangePatientSelection)
        }
        XCTAssertEqual(overlapping.0, "a"); XCTAssertTrue(overlapping.1); XCTAssertFalse(overlapping.2)
        await gate.release("pin:1"); await first.value
        let oneOwner = await MainActor.run { (model.isWorking, model.canChangePatientSelection) }
        XCTAssertTrue(oneOwner.0); XCTAssertFalse(oneOwner.1)
        await gate.release("pin:2"); await second.value
        let finished = await MainActor.run { (model.isWorking, model.canChangePatientSelection) }
        XCTAssertFalse(finished.0); XCTAssertTrue(finished.1)
    }

    func testDataRevisionSupersededBySelectionLeavesSignalRetryable() async {
        let oldA = detail(id: "a", archived: false, version: 1)
        let gate = LifecycleLoadGate(["data:a:2"])
        let source = LifecycleMockDataSource(
            summaries: [summary(id: "a", archived: false, version: 2), summary(id: "b", archived: false, version: 1)],
            details: ["a": detail(id: "a", archived: false, version: 2), "b": detail(id: "b", archived: false, version: 1)],
            loadGate: gate, dataRevisions: ["a": ["r1", "r2"], "list": ["l1", "l1"], "b": ["r3"]])
        let model = await makeModel(source: source)
        await model.configurePairedOnlineForTests(
            patients: [summary(id: "a", archived: false, version: 1), summary(id: "b", archived: false, version: 1)],
            selectedPatient: oldA)
        await model.checkNetworkRevisionOnForeground()
        let stale = Task { await model.checkNetworkRevisionOnForeground() }
        await gate.wait(for: "data:a:2"); await model.loadPatient(summary(id: "b", archived: false, version: 1))
        await gate.release("data:a:2"); let shown = await stale.value
        let state = await MainActor.run { (model.selectedPatient?.id, model.statusMessage, model.isWorking) }
        XCTAssertTrue(shown)
        XCTAssertEqual(state.0, "b"); XCTAssertEqual(state.1, "Dettaglio Zcase aperto."); XCTAssertFalse(state.2)
        let lists = await source.listFetchCount
        XCTAssertEqual(lists, 1)
    }

    func testForegroundRevisionDoesNotSupersedeActivePatientLoad() async {
        let b = detail(id: "b", archived: false, version: 1)
        let gate = LifecycleLoadGate(["patient:1"])
        let source = LifecycleMockDataSource(details: ["b": b], loadGate: gate)
        let model = await makeModel(source: source); await model.configurePairedOnlineForTests()
        let load = Task { await model.loadPatient(summary(id: "b", archived: false, version: 1)) }
        await gate.wait(for: "patient:1"); await model.checkNetworkRevisionOnForeground()
        var state = await MainActor.run { (model.selectedPatientID, model.selectedPatient?.id, model.isWorking) }
        XCTAssertEqual(state.0, "b"); XCTAssertNil(state.1); XCTAssertTrue(state.2)
        await gate.release("patient:1"); await load.value
        state = await MainActor.run { (model.selectedPatientID, model.selectedPatient?.id, model.isWorking) }
        XCTAssertEqual(state.0, "b"); XCTAssertEqual(state.1, "b"); XCTAssertFalse(state.2)
    }

    func testDataRefreshPublishesAtomicallyWithoutFlashingWorkOrMovingSection() async {
        let oldA = detail(id: "a", archived: false, version: 1)
        let gate = LifecycleLoadGate(["data-list"])
        let source = LifecycleMockDataSource(
            summaries: [summary(id: "a", archived: false, version: 2)],
            details: ["a": detail(id: "a", archived: false, version: 2)], loadGate: gate,
            dataRevisions: ["a": ["r1"], "list": ["l1"]])
        let model = await makeModel(source: source)
        await model.configurePairedOnlineForTests(
            patients: [summary(id: "a", archived: false, version: 1)], selectedPatient: oldA)
        await MainActor.run { model.activePatientSection = .therapies }
        let refresh = Task { await model.checkNetworkRevisionOnForeground() }
        await gate.wait(for: "data-list")
        var state = await MainActor.run { (model.patients.first?.version, model.selectedPatient?.version, model.isWorking) }
        XCTAssertEqual(state.0, 1); XCTAssertEqual(state.1, 1); XCTAssertFalse(state.2)
        await gate.release("data-list"); await refresh.value
        state = await MainActor.run { (model.patients.first?.version, model.selectedPatient?.version, model.isWorking) }
        XCTAssertEqual(state.0, 2); XCTAssertEqual(state.1, 2); XCTAssertFalse(state.2)
        let section = await MainActor.run { (model.activePatientSection, model.statusMessage) }
        XCTAssertEqual(section.0, .therapies); XCTAssertEqual(section.1, "Dati aggiornati dal computer.")
        await model.checkNetworkRevisionOnForeground()
        let lists = await source.listFetchCount
        XCTAssertEqual(lists, 1)
    }

    func testUnchangedDataSignalNeverReloadsTheList() async {
        let source = LifecycleMockDataSource(
            summaries: [summary(id: "a", archived: false, version: 1)], dataRevisions: ["list": ["l1"]])
        let model = await makeModel(source: source)
        await model.configurePairedOnlineForTests(patients: [summary(id: "a", archived: false, version: 1)])
        await model.checkNetworkRevisionOnForeground()
        await model.checkNetworkRevisionOnForeground()
        await model.checkNetworkRevisionOnForeground()
        let counts = await (source.listFetchCount, source.dataRevisionCalls.count)
        XCTAssertEqual(counts.0, 1); XCTAssertEqual(counts.1, 3)
    }

    func testOldServerForegroundReadsOnceAndAutomaticObservationStopsRequesting() async {
        let source = LifecycleMockDataSource(summaries: [summary(id: "a", archived: false, version: 2)])
        let model = await makeModel(source: source)
        await model.configurePairedOnlineForTests(patients: [summary(id: "a", archived: false, version: 1)])
        await MainActor.run { model.patientDataPollInterval = 0.01 }
        await model.checkNetworkRevisionOnForeground()
        var version = await MainActor.run { model.patients.first?.version }
        XCTAssertEqual(version, 2)
        let observer = Task { await model.observePatientData() }
        try? await Task.sleep(nanoseconds: 100_000_000)
        observer.cancel(); await observer.value
        let counts = await (source.listFetchCount, source.dataRevisionCalls.count)
        XCTAssertEqual(counts.0, 1); XCTAssertEqual(counts.1, 1)
        await model.checkNetworkRevisionOnForeground()
        version = await MainActor.run { model.patients.first?.version }
        let afterForeground = await (source.listFetchCount, source.dataRevisionCalls.count)
        XCTAssertEqual(version, 2); XCTAssertEqual(afterForeground.0, 2); XCTAssertEqual(afterForeground.1, 1)
    }

    func testDataRefreshNeverOverwritesADraftStartedDuringTheRead() async {
        let oldA = detail(id: "a", archived: false, version: 1)
        let gate = LifecycleLoadGate(["data-list"])
        let source = LifecycleMockDataSource(
            summaries: [summary(id: "a", archived: false, version: 2)],
            details: ["a": detail(id: "a", archived: false, version: 2)], loadGate: gate,
            dataRevisions: ["a": ["r2"], "list": ["l2"]])
        let model = await makeModel(source: source)
        await model.configurePairedOnlineForTests(
            patients: [summary(id: "a", archived: false, version: 1)], selectedPatient: oldA)
        let refresh = Task { await model.refreshPatientData() }
        await gate.wait(for: "data-list")
        await MainActor.run { model.newCheckupTitle = "Bozza sintetica" }
        await gate.release("data-list"); await refresh.value
        let state = await MainActor.run { (model.patients.first?.version, model.selectedPatient?.version, model.newCheckupTitle) }
        XCTAssertEqual(state.0, 1); XCTAssertEqual(state.1, 1); XCTAssertEqual(state.2, "Bozza sintetica")
        await model.refreshPatientData()
        let blocked = await MainActor.run { (model.statusMessage, model.patients.first?.version) }
        XCTAssertEqual(blocked.0, "Salva o chiudi la modifica in corso, poi aggiorna."); XCTAssertEqual(blocked.1, 1)
    }

    func testSlowListAfterAConfirmedSessionReopensTheChartAndUpdatesItLater() async {
        for error in [HomeBaseClientError.transport(.timeout), .transport(.unreachable)] {
            let source = LifecycleMockDataSource(
                summaries: [summary(id: "a", archived: false, version: 2)],
                details: ["a": detail(id: "a", archived: false, version: 2)], dataRevisions: ["a": ["r1"], "list": ["l1"]])
            await source.failNextLists([error])
            let model = await makeModel(source: source)
            await model.configurePairedOnlineForTests(
                patients: [summary(id: "a", archived: false, version: 1)], selectedPatient: detail(id: "a", archived: false, version: 1))
            await MainActor.run { model.patientDataPollInterval = 0.01 }
            let shown = await model.checkNetworkRevisionOnForeground()
            let before = await MainActor.run { (model.selectedPatient?.version, model.errorMessage, model.patientDataRefreshPending) }
            let calls = await source.dataRevisionCalls
            XCTAssertTrue(shown); XCTAssertEqual(before.0, 1); XCTAssertNil(before.1); XCTAssertTrue(before.2); XCTAssertEqual(calls, ["a", nil, nil])
            let observer = Task { await model.observePatientData() }
            var version = before.0
            for _ in 0..<300 where version != 2 {
                try? await Task.sleep(nanoseconds: 10_000_000)
                version = await MainActor.run { model.selectedPatient?.version }
            }
            observer.cancel(); await observer.value
            let pending = await MainActor.run { model.patientDataRefreshPending }
            XCTAssertEqual(version, 2); XCTAssertFalse(pending)
        }
    }

    func testForegroundStaysClosedWhenTheMacStopsAnsweringAfterTheFirstReply() async {
        let source = LifecycleMockDataSource(
            summaries: [summary(id: "a", archived: false, version: 2)], dataRevisions: ["list": ["l1"]])
        await source.failNextLists([.transport(.timeout)], thenRevisions: true)
        let model = await makeModel(source: source)
        await model.configurePairedOnlineForTests(patients: [summary(id: "a", archived: false, version: 1)])
        let shown = await model.checkNetworkRevisionOnForeground()
        XCTAssertFalse(shown)
    }

    @MainActor
    func testInterruptedAutomaticCheckSaysTheDataAreNotCurrent() async {
        let source = LifecycleMockDataSource(
            summaries: [summary(id: "a", archived: false, version: 2)], dataRevisions: ["list": ["l1"]])
        await source.failNextLists(Array(repeating: .transport(.timeout), count: 40))
        let model = makeModel(source: source)
        model.configurePairedOnlineForTests(patients: [summary(id: "a", archived: false, version: 1)])
        model.patientDataPollInterval = 0.01
        let observer = Task { await model.observePatientData() }
        for _ in 0..<300 where !model.patientDataRefreshPending { try? await Task.sleep(nanoseconds: 10_000_000) }
        observer.cancel(); await observer.value
        XCTAssertTrue(model.patientDataRefreshPending); XCTAssertNil(model.errorMessage)
    }

    func testForegroundStaysClosedWhenTheOpenChartIsGoneAndTheListDoesNotArrive() async {
        let source = LifecycleMockDataSource(
            summaries: [summary(id: "b", archived: false, version: 1)], dataRevisions: ["list": ["l1"]])
        await source.failNextLists([.transport(.timeout)])
        await source.withdraw("a")
        let model = await makeModel(source: source)
        await model.configurePairedOnlineForTests(
            patients: [summary(id: "a", archived: false, version: 1)], selectedPatient: detail(id: "a", archived: false, version: 1))
        let shown = await model.checkNetworkRevisionOnForeground()
        XCTAssertFalse(shown)
    }

    @MainActor
    func testUpdatingFromTheListNeverDropsAReducedDraft() async {
        for failure in [nil, HomeBaseClientError.transport(.timeout)] {
            let source = LifecycleMockDataSource(
                summaries: [summary(id: "a", archived: false, version: 2)], dataRevisions: ["a": ["r1"], "list": ["l1"]])
            await source.failNextLists([failure].compactMap { $0 })
            let model = makeModel(source: source)
            model.configurePairedOnlineForTests(
                patients: [summary(id: "a", archived: false, version: 1)], selectedPatient: detail(id: "a", archived: false, version: 1))
            model.newEntryTitle = "Titolo sintetico"
            await model.updatePatients()
            XCTAssertEqual(model.newEntryTitle, "Titolo sintetico"); XCTAssertEqual(model.selectedPatient?.id, "a")
            XCTAssertEqual(model.statusMessage, "Salva o chiudi la modifica in corso, poi aggiorna.")
        }
    }

    @MainActor
    func testUpdatingAgainClearsTheFailedUpdate() async {
        let source = LifecycleMockDataSource(
            summaries: [summary(id: "a", archived: false, version: 2)], details: ["a": detail(id: "a", archived: false, version: 2)],
            dataRevisions: ["a": ["r1"], "list": ["l1"]])
        await source.failNextLists([.transport(.timeout), .transport(.timeout)])
        let model = makeModel(source: source)
        model.configurePairedOnlineForTests(
            patients: [summary(id: "a", archived: false, version: 1)], selectedPatient: detail(id: "a", archived: false, version: 1))
        await model.updatePatients()
        XCTAssertNotNil(model.errorMessage); XCTAssertTrue(model.chartAwaitsPatientData)
        model.newEntryTitle = "Titolo sintetico"
        await model.updatePatients()
        XCTAssertNil(model.errorMessage); XCTAssertEqual(model.newEntryTitle, "Titolo sintetico")
        XCTAssertEqual(model.statusMessage, "Salva o chiudi la modifica in corso, poi aggiorna.")
        model.newEntryTitle = ""
        await model.updatePatients()
        XCTAssertNotNil(model.errorMessage)
        await model.updatePatients()
        XCTAssertNil(model.errorMessage); XCTAssertEqual(model.selectedPatient?.version, 2); XCTAssertFalse(model.chartAwaitsPatientData)
    }

    @MainActor
    func testAnEmptyComposerDoesNotStopTheUpdate() async {
        for open in [false, true] {
            let source = LifecycleMockDataSource(
                summaries: [summary(id: "a", archived: false, version: 2)], details: ["a": detail(id: "a", archived: false, version: 2)],
                dataRevisions: ["a": ["r1"], "list": ["l1"]])
            let model = makeModel(source: source)
            model.configurePairedOnlineForTests(
                patients: [summary(id: "a", archived: false, version: 1)], selectedPatient: detail(id: "a", archived: false, version: 1))
            model.isDiaryComposerOpen = true
            model.newEntryEditorDocument.appendNewBlock(kind: .paragraph)
            let shown = await model.checkNetworkRevisionOnForeground()
            XCTAssertTrue(shown); XCTAssertEqual(model.selectedPatient?.version, 1); XCTAssertTrue(model.isDiaryComposerOpen)
            XCTAssertThrowsError(try model.requireMobileVisitReviewAvailability())
            model.isDiaryComposerOpen = open
            await model.updatePatients()
            XCTAssertEqual(model.selectedPatient?.version, 2); XCTAssertFalse(model.isDiaryComposerOpen)
            XCTAssertEqual(model.statusMessage, "Dati aggiornati.")
        }
    }

    @MainActor
    func testUpdatingWaitsForANewPatientBeingWritten() async {
        let source = LifecycleMockDataSource(summaries: [summary(id: "a", archived: false, version: 1)], dataRevisions: ["list": ["l1"]])
        let model = makeModel(source: source)
        model.configurePairedOnlineForTests(patients: [])
        model.startCreatingPatient()
        model.newPatientFirstName = "Sintetico"
        await model.updatePatients()
        let calls = await source.listFetchCount
        XCTAssertEqual(calls, 0); XCTAssertEqual(model.newPatientFirstName, "Sintetico"); XCTAssertTrue(model.isCreatingPatient)
        XCTAssertEqual(model.statusMessage, "Salva o chiudi la modifica in corso, poi aggiorna.")
    }

    @MainActor
    func testAnAbandonedAccessKeepsTheChartOutdated() async {
        let source = LifecycleMockDataSource(
            summaries: [summary(id: "a", archived: false, version: 2)], dataRevisions: ["a": ["r1"], "list": ["l1"]])
        await source.failNextLists([.transport(.timeout)])
        let model = makeModel(source: source)
        model.configurePairedOnlineForTests(
            patients: [summary(id: "a", archived: false, version: 1)], selectedPatient: detail(id: "a", archived: false, version: 1))
        _ = await model.checkNetworkRevisionOnForeground()
        model.retireMobileVisitAuthentication()
        XCTAssertTrue(model.chartAwaitsPatientData)
        await model.lockSessionNow()
        XCTAssertNil(model.selectedPatient); XCTAssertFalse(model.patientDataRefreshPending)
    }

    @MainActor
    func testAChartToReloadDoesNotKeepTheListWaiting() async {
        let source = LifecycleMockDataSource(
            summaries: [summary(id: "a", archived: false, version: 2)], dataRevisions: ["a": ["r1"], "list": ["l1"]])
        let model = makeModel(source: source)
        model.configurePairedOnlineForTests(
            patients: [summary(id: "a", archived: false, version: 1)], selectedPatient: detail(id: "a", archived: false, version: 1))
        await model.loadPatients()
        XCTAssertNil(model.selectedPatient); XCTAssertEqual(model.selectedPatientID, "a")
        for update in [model.refreshPatientData, model.updatePatients] {
            let shown = await model.checkNetworkRevisionOnForeground()
            XCTAssertTrue(shown); XCTAssertTrue(model.patientDataRefreshPending)
            await update()
            XCTAssertFalse(model.patientDataRefreshPending); XCTAssertEqual(model.connectionState, .pairedOnline)
        }
    }

    @MainActor
    func testAChartJustReadIsNotCalledOutdated() async {
        let source = LifecycleMockDataSource(
            summaries: [summary(id: "a", archived: false, version: 2), summary(id: "b", archived: false, version: 1)],
            details: ["b": detail(id: "b", archived: false, version: 1)], dataRevisions: ["a": ["r1"], "list": ["l1"]])
        await source.failNextLists([.transport(.timeout)])
        let model = makeModel(source: source)
        model.configurePairedOnlineForTests(
            patients: [summary(id: "a", archived: false, version: 1), summary(id: "b", archived: false, version: 1)],
            selectedPatient: detail(id: "a", archived: false, version: 1))
        _ = await model.checkNetworkRevisionOnForeground()
        XCTAssertTrue(model.chartAwaitsPatientData)
        await model.loadPatient(summary(id: "b", archived: false, version: 1))
        XCTAssertEqual(model.selectedPatient?.id, "b")
        XCTAssertFalse(model.chartAwaitsPatientData); XCTAssertTrue(model.patientDataRefreshPending)
    }

    @MainActor
    func testClosingTheReviewDuringAccessRestoresTheEndOfSession() async {
        let gate = LifecycleLoadGate(["login:1"])
        let source = LifecycleMockDataSource(loadGate: gate)
        let model = makeModel(source: source)
        model.password = String(repeating: "2", count: 4); model.pairedClientId = "synthetic-client"; model.pairedClientToken = "synthetic-token"
        model.configurePairedOnlineForTests(masterKey: SymmetricKey(data: Data(repeating: 9, count: 32)))
        var closed = 0
        let watcher = model.sessionEnded.sink { closed += 1 }
        let access = Task { try? await model.authenticateMobileVisit() }
        await gate.wait(for: "login:1")
        model.retireMobileVisitAuthentication()
        await model.lockSessionNow()
        XCTAssertEqual(closed, 1)
        await gate.release("login:1"); await access.value
        watcher.cancel()
    }

    @MainActor
    func testRefusedAccessKeepsItsReasonAndClosesOnlyOtherSheets() async {
        for visit in [false, true] {
            let source = LifecycleMockDataSource(loginErrors: [.httpStatus(401, "Tentativi rimasti: 2.")])
            let model = makeModel(source: source)
            model.password = String(repeating: "2", count: 4); model.pairedClientId = "synthetic-client"; model.pairedClientToken = "synthetic-token"
            model.configurePairedOnlineForTests(masterKey: SymmetricKey(data: Data(repeating: 9, count: 32)))
            var closed = 0
            let watcher = model.sessionEnded.sink { closed += 1 }
            if visit { try? await model.authenticateMobileVisit() } else { await model.login() }
            XCTAssertEqual(model.connectionState, .sessionExpired)
            XCTAssertEqual(model.errorMessage, "Tentativi rimasti: 2.")
            XCTAssertEqual(closed, visit ? 0 : 1)
            model.configurePairedOnlineForTests(masterKey: SymmetricKey(data: Data(repeating: 9, count: 32)))
            await model.lockSessionNow()
            XCTAssertEqual(closed, visit ? 1 : 2)
            watcher.cancel()
        }
    }

    @MainActor
    func testUnchangedDataSignalDoesNotRedrawTheChart() async {
        let source = LifecycleMockDataSource(
            summaries: [summary(id: "a", archived: false, version: 1)], dataRevisions: ["list": ["l1"]])
        let model = makeModel(source: source)
        model.configurePairedOnlineForTests(patients: [summary(id: "a", archived: false, version: 1)])
        _ = await model.checkNetworkRevisionOnForeground()
        var redraws = 0
        let watcher = model.objectWillChange.sink { redraws += 1 }
        let shown = await model.checkNetworkRevisionOnForeground()
        watcher.cancel()
        XCTAssertTrue(shown); XCTAssertEqual(redraws, 0)
    }

    @MainActor
    func testPreparingAVisitWithoutAnAmbulatorySaysWhatIsMissing() async {
        let model = makeModel(source: LifecycleMockDataSource())
        model.configurePairedOnlineForTests()
        model.ambulatoryId = ""
        XCTAssertThrowsError(try model.mobileVisitReader()) { XCTAssertEqual($0 as? MobileVisitError, .missingAmbulatory) }
        await model.lockSessionNow()
        XCTAssertThrowsError(try model.mobileVisitReader()) { XCTAssertEqual($0 as? MobileVisitError, .denied) }
    }

    func testRevokedScopeOnAutomaticCheckClearsTheChart() async {
        let a = detail(id: "a", archived: false, version: 1)
        let source = LifecycleMockDataSource(details: ["a": a], dataRevisionError: .httpStatus(403, "Synthetic revoked"))
        let model = await makeModel(source: source)
        await model.configurePairedOnlineForTests(patients: [summary(id: "a", archived: false, version: 1)], selectedPatient: a)
        let shown = await model.checkNetworkRevisionOnForeground()
        let state = await MainActor.run { (model.patients.isEmpty, model.selectedPatient, model.statusMessage) }
        XCTAssertTrue(shown); XCTAssertTrue(state.0); XCTAssertNil(state.1)
        XCTAssertEqual(state.2, "Operazione non autorizzata nello scope paired corrente.")
    }

    func testDiaryDraftSurvivesAValidReturnAndTheRefreshResumesAfterIt() async {
        let a = detail(id: "a", archived: false, version: 1)
        let blockID = UUID()
        let source = LifecycleMockDataSource(
            summaries: [summary(id: "a", archived: false, version: 2)],
            details: ["a": detail(id: "a", archived: false, version: 2)],
            dataRevisions: ["a": ["r1"], "list": ["l1"]])
        let model = await makeModel(source: source)
        await model.configurePairedOnlineForTests(patients: [summary(id: "a", archived: false, version: 1)], selectedPatient: a)
        await MainActor.run {
            model.patientDataPollInterval = 0.01
            model.isDiaryComposerOpen = true
            model.newEntryTitle = "Titolo sintetico"
            model.newEntryEditorDocument = ClinicalRichTextEditorDocument(blocks: [ClinicalRichTextEditorBlock(
                id: blockID, kind: .paragraph, span: ClinicalRichTextTextRun(text: "Testo sintetico"))])
        }
        let shown = await model.checkNetworkRevisionOnForeground()
        let observer = Task { await model.observePatientData() }
        try? await Task.sleep(nanoseconds: 100_000_000)
        let draft = await MainActor.run {
            (model.selectedPatient?.version, model.newEntryTitle, model.isDiaryComposerOpen,
             model.newEntryEditorDocument.blocks == [ClinicalRichTextEditorBlock(
                id: blockID, kind: .paragraph, span: ClinicalRichTextTextRun(text: "Testo sintetico"))])
        }
        let duringDraft = await (source.listFetchCount, source.dataRevisionCalls)
        XCTAssertTrue(shown); XCTAssertEqual(draft.0, 1); XCTAssertEqual(draft.1, "Titolo sintetico")
        XCTAssertTrue(draft.2); XCTAssertTrue(draft.3); XCTAssertEqual(duringDraft.0, 0); XCTAssertEqual(duringDraft.1, [nil])
        await MainActor.run {
            model.isDiaryComposerOpen = false
            model.newEntryTitle = ""
            model.newEntryEditorDocument = ClinicalRichTextEditorDocument()
        }
        var version = draft.0
        for _ in 0..<300 where version != 2 {
            try? await Task.sleep(nanoseconds: 10_000_000)
            version = await MainActor.run { model.selectedPatient?.version }
        }
        try? await Task.sleep(nanoseconds: 50_000_000)
        observer.cancel(); await observer.value
        let lists = await source.listFetchCount
        XCTAssertEqual(version, 2); XCTAssertEqual(lists, 1)
    }

    func testForegroundVerifiesTheSessionWhileAnEarlierReadIsInFlight() async {
        let a = detail(id: "a", archived: false, version: 1)
        let gate = LifecycleLoadGate(["data-list"])
        let source = LifecycleMockDataSource(
            summaries: [summary(id: "a", archived: false, version: 2)],
            details: ["a": detail(id: "a", archived: false, version: 2)], loadGate: gate,
            dataRevisions: ["a": ["r1"], "list": ["l1"]])
        let model = await makeModel(source: source)
        await model.configurePairedOnlineForTests(patients: [summary(id: "a", archived: false, version: 1)], selectedPatient: a)
        let manual = Task { await model.refreshPatientData() }
        await gate.wait(for: "data-list")
        let shown = await model.checkNetworkRevisionOnForeground()
        let calls = await source.dataRevisionCalls
        XCTAssertTrue(shown); XCTAssertEqual(calls, ["a", nil, nil])
        await gate.release("data-list"); await manual.value
        let version = await MainActor.run { model.selectedPatient?.version }
        XCTAssertEqual(version, 2)
    }

    func testForegroundRevocationClosesAnOpenDiaryDraftWithoutKeepingItsText() async {
        let a = detail(id: "a", archived: false, version: 1)
        let source = LifecycleMockDataSource(details: ["a": a], dataRevisionError: .httpStatus(401, "Unauthorized"))
        let model = await makeModel(source: source)
        await model.configurePairedOnlineForTests(patients: [summary(id: "a", archived: false, version: 1)], selectedPatient: a)
        await MainActor.run { model.isDiaryComposerOpen = true; model.newEntryTitle = "Titolo sintetico" }
        let shown = await model.checkNetworkRevisionOnForeground()
        let state = await MainActor.run {
            (model.connectionState, model.selectedPatient, model.patients.isEmpty, model.newEntryTitle, model.isDiaryComposerOpen, model.errorMessage)
        }
        XCTAssertTrue(shown); XCTAssertEqual(state.0, .sessionExpired); XCTAssertNil(state.1); XCTAssertTrue(state.2)
        XCTAssertEqual(state.3, ""); XCTAssertFalse(state.4); XCTAssertEqual(state.5, HomeBaseClientError.sessionExpiredMessage)
    }

    func testForegroundReportsUncertaintyOnlyForAnOnlinePairedSession() async {
        let a = detail(id: "a", archived: false, version: 1)
        let source = LifecycleMockDataSource(details: ["a": a], dataRevisionError: .transport(.unreachable))
        let model = await makeModel(source: source)
        let unpaired = await model.checkNetworkRevisionOnForeground()
        await model.configurePairedOnlineForTests(patients: [summary(id: "a", archived: false, version: 1)], selectedPatient: a)
        let offline = await model.checkNetworkRevisionOnForeground()
        await MainActor.run { model.newEntryTitle = "Titolo sintetico" }
        let offlineWithDraft = await model.checkNetworkRevisionOnForeground()
        let state = await MainActor.run { (model.connectionState, model.selectedPatient?.id, model.newEntryTitle) }
        XCTAssertTrue(unpaired); XCTAssertFalse(offline); XCTAssertFalse(offlineWithDraft)
        XCTAssertEqual(state.0, .pairedOnline); XCTAssertEqual(state.1, "a"); XCTAssertEqual(state.2, "Titolo sintetico")
    }

    func testTrashListKeepsTheDataRefreshRunningAfterLeavingTheFilter() async {
        let source = LifecycleMockDataSource(
            summaries: [summary(id: "a", archived: false, version: 2), summary(id: "d", archived: false, version: 1, deleted: true)],
            dataRevisions: ["list": ["l1", "l2"]])
        let model = await makeModel(source: source)
        await model.configurePairedOnlineForTests()
        await model.loadPatientTrash()
        let first = await model.checkNetworkRevisionOnForeground()
        let second = await model.checkNetworkRevisionOnForeground()
        let state = await MainActor.run { (model.patients.map(\.id).sorted(), model.statusMessage) }
        let calls = await source.dataRevisionCalls
        XCTAssertTrue(first); XCTAssertTrue(second); XCTAssertEqual(calls, [nil, nil])
        XCTAssertEqual(state.0, ["a", "d"]); XCTAssertEqual(state.1, "Dati aggiornati dal computer.")
    }

    func testVisibleAttachmentsRefreshTogetherWithTheChart() async {
        let a = detail(id: "a", archived: false, version: 1)
        let source = LifecycleMockDataSource(
            summaries: [summary(id: "a", archived: false, version: 2)],
            details: ["a": detail(id: "a", archived: false, version: 2)],
            attachmentRows: [attachment("nuovo")], dataRevisions: ["a": ["r1"], "list": ["l1"]])
        let model = await makeModel(source: source)
        await model.configurePairedOnlineForTests(
            patients: [summary(id: "a", archived: false, version: 1)], selectedPatient: a, attachments: [attachment("vecchio")])
        let shown = await model.checkNetworkRevisionOnForeground()
        let state = await MainActor.run { (model.selectedPatient?.version, model.attachments.map(\.id), model.attachmentsPatientId) }
        XCTAssertTrue(shown); XCTAssertEqual(state.0, 2); XCTAssertEqual(state.1, ["nuovo"]); XCTAssertEqual(state.2, "a")
    }

    @MainActor
    func testDataRefreshKeepsOnlyAShareFromTheSameDocumentRevision() async throws {
        let v1 = HomeBaseAttachmentCurrentness(sourceRef: "source", revision: 1, freshnessEpoch: 1)
        let v2 = HomeBaseAttachmentCurrentness(sourceRef: "source", revision: 2, freshnessEpoch: 2)
        let renewed = HomeBaseAttachmentCurrentness(sourceRef: "source", revision: 1, freshnessEpoch: 2)
        let replaced = HomeBaseAttachmentCurrentness(sourceRef: "other", revision: 1, freshnessEpoch: 1)
        let initial = attachment("doc", currentness: v1)
        let legacy = attachment("doc")
        let cases: [(HomeBaseAttachmentSummary, [HomeBaseAttachmentSummary], Bool)] = [
            (initial, [initial], true), (initial, [attachment("doc", currentness: v2)], false),
            (initial, [attachment("doc", currentness: renewed)], false),
            (initial, [attachment("doc", currentness: replaced)], false), (initial, [], false),
            (initial, [legacy], false), (legacy, [legacy], false)
        ]
        for (shown, rows, keep) in cases {
            let source = LifecycleMockDataSource(
                summaries: [summary(id: "a", archived: false, version: 2)],
                details: ["a": detail(id: "a", archived: false, version: 2)],
                attachmentRows: rows, dataRevisions: ["a": ["r2"], "list": ["l2"]])
            let model = makeModel(source: source)
            model.configurePairedOnlineForTests(
                patients: [summary(id: "a", archived: false, version: 1)],
                selectedPatient: detail(id: "a", archived: false, version: 1), attachments: [shown])
            await model.openAttachmentDetail(shown)
            model.prepareAttachmentShareFile()
            let url = try XCTUnwrap(model.attachmentShareURL)
            defer { try? FileManager.default.removeItem(at: url.deletingLastPathComponent()) }
            XCTAssertEqual(try Data(contentsOf: url), Data([65]))
            let checked = await model.checkNetworkRevisionOnForeground()
            XCTAssertTrue(checked)
            XCTAssertEqual(model.selectedPatient?.version, 2)
            XCTAssertEqual(model.attachments, rows)
            XCTAssertEqual(model.selectedAttachmentDetail?.id, keep ? "doc" : nil, "Anteprima dopo il rientro")
            XCTAssertEqual(model.attachmentShareURL, keep ? url : nil, "Condivisione dopo il rientro")
        }
    }

    func testDataRefreshInvalidatesPreparedReportAndFHIRExportOnlyWhenTheChartChanges() async {
        let a = detail(id: "a", archived: false, version: 1)
        let source = LifecycleMockDataSource(
            summaries: [summary(id: "a", archived: false, version: 2)],
            details: ["a": detail(id: "a", archived: false, version: 2)],
            dataRevisions: ["a": ["r1", "r1", "r2"], "list": ["l1", "l1", "l2"]])
        let model = await makeModel(source: source)
        await model.configurePairedOnlineForTests(patients: [summary(id: "a", archived: false, version: 1)], selectedPatient: a)
        let first = await model.checkNetworkRevisionOnForeground()
        await MainActor.run { model.generatePatientReportPDF() }
        await model.prepareFHIRExport()
        let prepared = await MainActor.run { (model.patientReportURL, model.patientFHIRExportURL) }
        XCTAssertTrue(first); XCTAssertNotNil(prepared.0); XCTAssertNotNil(prepared.1)
        let unchanged = await model.checkNetworkRevisionOnForeground()
        var state = await MainActor.run { (model.patientReportURL, model.patientFHIRExportURL, model.pendingFHIRWarningValidation) }
        XCTAssertTrue(unchanged); XCTAssertEqual(state.0, prepared.0); XCTAssertEqual(state.1, prepared.1)
        let refreshed = await model.checkNetworkRevisionOnForeground()
        state = await MainActor.run { (model.patientReportURL, model.patientFHIRExportURL, model.pendingFHIRWarningValidation) }
        let status = await MainActor.run { model.statusMessage }
        XCTAssertTrue(refreshed); XCTAssertEqual(status, "Dati aggiornati dal computer.")
        XCTAssertNil(state.0); XCTAssertNil(state.1); XCTAssertNil(state.2)
    }

    func testReloadSupersededBySelectionCannotOverwriteNewerConflictState() async {
        let conflict = await PairedPatientsWorkspaceModel.uiTestSeededConflict()
        let a = detail(id: "a", archived: false, version: 1)
        let b = detail(id: "b", archived: false, version: 1)
        let gate = LifecycleLoadGate(["patient:1"])
        let source = LifecycleMockDataSource(
            details: ["a": a, "b": b], pinChangeError: .versionConflict(conflict), loadGate: gate)
        let model = await makeModel(source: source)
        await model.configurePairedOnlineForTests(masterKey: masterKey, selectedPatient: a)
        let reload = Task { await model.reloadAfterConflict() }
        await gate.wait(for: "patient:1"); await model.loadPatient(summary(id: "b", archived: false, version: 1))
        await model.changePin(currentPin: "1357", newPin: "2468")
        await gate.release("patient:1"); await reload.value
        let state = await MainActor.run {
            (model.selectedPatient?.id, model.pendingConflict, model.statusMessage, model.errorMessage, model.isWorking)
        }
        XCTAssertEqual(state.0, "b"); XCTAssertEqual(state.1, conflict)
        XCTAssertEqual(state.2, HomeBaseClientError.versionConflict(conflict).localizedDescription)
        XCTAssertNil(state.3); XCTAssertFalse(state.4)
    }

    func testRestoreUsesTombstoneVersionAndReloadsTrash() async throws {
        let deleted = summary(id: "p1", archived: false, version: 5, deleted: true, reason: "web-delete")
        let source = LifecycleMockDataSource(summaries: [deleted])
        let model = await makeModel(source: source)
        await model.configurePairedOnlineForTests(patients: [deleted])

        let canRestore = await model.canRestorePatient(deleted)
        XCTAssertTrue(canRestore)
        await model.restorePatient(deleted)

        let restore = await source.lastRestore
        XCTAssertEqual(restore?.id, "p1")
        XCTAssertEqual(restore?.version, 5)
        let patients = await model.patients
        XCTAssertTrue(patients.filter { $0.deletedAt != nil }.isEmpty)
    }

    func testARefusedRestoreKeepsTheReasonGivenByTheComputer() async throws {
        let deleted = summary(id: "p1", archived: false, version: 5, deleted: true, reason: "web-delete")
        let reason = "La scheda di Paziente Sintetico ha già questo identificativo."
        let source = LifecycleMockDataSource(summaries: [deleted])
        await source.refuseRestores(with: .httpStatus(409, reason))
        let model = await makeModel(source: source)
        await model.configurePairedOnlineForTests(patients: [deleted])
        await model.restorePatient(deleted)
        let state = await MainActor.run { (model.errorMessage, model.patients.first?.deletedAt, model.connectionState) }
        XCTAssertEqual(state.0, reason)
        XCTAssertNotNil(state.1)
        XCTAssertEqual(state.2, .pairedOnline)
    }

    func testTrashCountsAsReadOnlyAfterASuccessfulRead() async throws {
        let source = LifecycleMockDataSource(summaries: [])
        let model = await makeModel(source: source)
        await model.loadPatientTrash()
        let refused = await MainActor.run { (model.patientListIncludesDeleted, model.errorMessage) }
        XCTAssertFalse(refused.0)
        XCTAssertNotNil(refused.1)
        await model.configurePairedOnlineForTests(patients: [])
        await model.loadPatientTrash()
        let read = await model.patientListIncludesDeleted
        XCTAssertTrue(read)
    }

    func testUnlockVersionedV1GoldenFixtureRotatesToV2WithIdenticalMasterKeyBytes() async throws {
        try await assertGoldenFixtureUnlockAndRotation(version: 1)
    }

    func testUnlockVersionedV2GoldenFixtureRotatesWithIdenticalMasterKeyBytes() async throws {
        try await assertGoldenFixtureUnlockAndRotation(version: 2)
    }

    // ADR 0106 retires local clinical authority after confirmed rotation.
    func testChangePinSuccessClearsSessionPresentationAndRequiresExplicitLogin() async {
        let source = LifecycleMockDataSource()
        let patient = detail(id: "p1", archived: false, version: 4)
        let model = await makeModel(source: source)
        await model.configurePairedOnlineForTests(
            operatorId: "synthetic-operator", masterKey: masterKey,
            patients: [summary(id: "p1", archived: false, version: 4)], selectedPatient: patient)
        await MainActor.run {
            model.newEntryTitle = "Synthetic unsaved note"
            model.newEntryVisitTranscript = "Synthetic transcript"
            model.newTherapyDrugName = "Synthetic therapy"
            model.password = String(repeating: "1", count: 4)
        }
        await model.changePin(currentPin: "1357", newPin: "2468")
        await MainActor.run {
            XCTAssertEqual(model.connectionState, .sessionExpired)
            XCTAssertNil(model.clinicalWorkspaceConnection)
            XCTAssertNil(model.operatorIdentity)
            XCTAssertNil(model.selectedPatient)
            XCTAssertTrue(model.patients.isEmpty)
            XCTAssertTrue(model.newEntryTitle.isEmpty)
            XCTAssertTrue(model.newEntryVisitTranscript.isEmpty)
            XCTAssertTrue(model.newTherapyDrugName.isEmpty)
            XCTAssertTrue(model.password.isEmpty)
            XCTAssertEqual(model.statusMessage, "PIN aggiornato. Accedi di nuovo con il nuovo PIN.")
            XCTAssertEqual(model.pairedClientId, "test-client")
            XCTAssertEqual(model.pairedClientToken, "test-token")
        }
        // No implicit login/logout; the retired key cannot authorize another rotation.
        await model.changePin(currentPin: "2468", newPin: "8642")
        let calls = await source.pinChangeCalls
        let logins = await source.loginCalls
        let logouts = await source.logoutCalls
        XCTAssertEqual(calls.count, 1)
        XCTAssertEqual(logins, 0)
        XCTAssertEqual(logouts, 0)
    }

    func testChangePinFailsClosedWithoutMasterKey() async {
        let source = LifecycleMockDataSource()
        let model = await makeModel(source: source)
        await model.configurePairedOnlineForTests(masterKey: nil)

        await model.changePin(currentPin: "1357", newPin: "2468")

        let calls = await source.pinChangeCalls
        let errorMessage = await model.errorMessage
        XCTAssertTrue(calls.isEmpty)
        XCTAssertEqual(
            errorMessage,
            "Cifratura non disponibile: riaccedi con il PIN operatore prima di cambiarlo."
        )
    }

    // a 409 can follow the credential CAS when retirement is unconfirmed.
    func testChangePinAmbiguousOutcomesClearSessionAndDraftsWithoutRetry() async {
        let errors: [HomeBaseClientError] = [
            .transport(.timeout), .transport(.unreachable), .contract,
            .httpStatus(409, "Retirement unconfirmed"), .httpStatus(500, nil)
        ]
        for error in errors {
            let source = LifecycleMockDataSource(pinChangeError: error)
            let model = await makeModel(source: source)
            await model.configurePairedOnlineForTests(
                operatorId: "synthetic-operator", masterKey: masterKey,
                selectedPatient: detail(id: "p1", archived: false, version: 4))
            await MainActor.run { model.newEntryTitle = "Synthetic draft" }
            await model.changePin(currentPin: "1357", newPin: "2468")
            await MainActor.run {
                XCTAssertEqual(model.connectionState, .sessionExpired, "\(error)")
                XCTAssertNil(model.clinicalWorkspaceConnection)
                XCTAssertNil(model.selectedPatient)
                XCTAssertNil(model.operatorIdentity)
                XCTAssertTrue(model.newEntryTitle.isEmpty)
                XCTAssertEqual(model.statusMessage,
                    "Esito del cambio PIN non confermato. Sessione bloccata: accedi di nuovo.")
                XCTAssertNil(model.errorMessage)
            }
            await model.changePin(currentPin: "1357", newPin: "8642")
            let calls = await source.pinChangeCalls
            XCTAssertEqual(calls.count, 1)
        }
    }

    func testChangePinCancellationAfterDispatchClearsLocalAuthority() async {
        let source = LifecycleMockDataSource(pinChangeCancelled: true)
        let model = await makeModel(source: source)
        await model.configurePairedOnlineForTests(masterKey: masterKey)
        await model.changePin(currentPin: "1357", newPin: "2468")
        let state = await model.connectionState
        let connection = await model.clinicalWorkspaceConnection
        XCTAssertEqual(state, .sessionExpired)
        XCTAssertNil(connection)
    }

    func testLatePinSuccessOrFailureCannotClearNewerSession() async {
        for error: HomeBaseClientError? in [nil, .transport(.timeout), .httpStatus(401, "stale")] {
            let gate = LifecycleLoadGate(["pin:1"])
            let source = LifecycleMockDataSource(pinChangeError: error, loadGate: gate)
            let model = await makeModel(source: source)
            await model.configurePairedOnlineForTests(masterKey: masterKey)
            let rotation = Task { await model.changePin(currentPin: "1357", newPin: "2468") }
            await gate.wait(for: "pin:1")
            await model.lockSessionNow()
            await model.configurePairedOnlineForTests(
                sessionCookie: "sid=new", operatorId: "new-operator", masterKey: masterKey,
                selectedPatient: detail(id: "new-patient", archived: false, version: 1))
            await MainActor.run { model.newEntryTitle = "New session draft" }
            let newerSessionStatus = await model.statusMessage
            await gate.release("pin:1")
            await rotation.value
            await MainActor.run {
                XCTAssertEqual(model.connectionState, .pairedOnline)
                XCTAssertNotNil(model.clinicalWorkspaceConnection)
                XCTAssertEqual(model.operatorIdentity?.userId, "new-operator")
                XCTAssertEqual(model.selectedPatient?.id, "new-patient")
                XCTAssertEqual(model.newEntryTitle, "New session draft")
                XCTAssertEqual(model.statusMessage, newerSessionStatus)
                XCTAssertNil(model.errorMessage)
            }
        }
    }

    func testPinValidationBeforeDispatchPreservesSessionAndDraft() async {
        let source = LifecycleMockDataSource()
        let model = await makeModel(source: source)
        await model.configurePairedOnlineForTests(masterKey: masterKey)
        await MainActor.run { model.newEntryTitle = "Synthetic draft" }
        for invalid in ["012345678", "AbC!09", "１２３４"] {
            await model.changePin(currentPin: "Archivio09", newPin: invalid)
            let message = await model.errorMessage
            XCTAssertEqual(message, "Il PIN richiede da 4 a 8 cifre.")
        }
        await model.changePin(currentPin: "1357", newPin: "1357")
        let calls = await source.pinChangeCalls
        let connection = await model.clinicalWorkspaceConnection
        let title = await model.newEntryTitle
        XCTAssertTrue(calls.isEmpty)
        XCTAssertNotNil(connection)
        XCTAssertEqual(title, "Synthetic draft")
    }

    func testChangePinSurfacesDedicatedConflictWithoutReplacingMasterKey() async throws {
        let source = LifecycleMockDataSource(
            pinChangeError: .pinChangeConflict(
                "Il PIN e stato modificato da un'altra sessione. Ricarica e riprova."))
        let model = await makeModel(source: source)
        await model.configurePairedOnlineForTests(masterKey: masterKey)

        await model.changePin(currentPin: "1357", newPin: "2468")
        await model.changePin(currentPin: "1357", newPin: "8642")

        let calls = await source.pinChangeCalls
        let statusMessage = await model.statusMessage
        let errorMessage = await model.errorMessage
        XCTAssertEqual(calls.count, 2, "a conflict must not replace or discard the in-memory master key")
        XCTAssertEqual(statusMessage, "Il PIN e stato modificato da un'altra sessione. Ricarica e riprova.")
        XCTAssertNil(errorMessage)
    }

    func testChangePin401UsesExistingSessionExpiredFlow() async {
        let source = LifecycleMockDataSource(pinChangeError: .httpStatus(401, "PIN non valido"))
        let model = await makeModel(source: source)
        await model.configurePairedOnlineForTests(masterKey: masterKey)

        await model.changePin(currentPin: "1357", newPin: "2468")

        let state = await model.connectionState
        let connection = await model.clinicalWorkspaceConnection
        XCTAssertEqual(state, .sessionExpired)
        XCTAssertNil(connection)
    }

    func testLockSessionNowClearsLocalSessionAndMasterKeyWhenLogoutFails() async {
        let source = LifecycleMockDataSource(logoutError: .transport(.timeout))
        let model = await makeModel(source: source)
        await model.configurePairedOnlineForTests(masterKey: masterKey)

        await model.lockSessionNow()
        await model.changePin(currentPin: "1357", newPin: "2468")

        let logoutCalls = await source.logoutCalls
        let pinChangeCalls = await source.pinChangeCalls
        let state = await model.connectionState
        let statusMessage = await model.statusMessage
        let errorMessage = await model.errorMessage
        XCTAssertEqual(logoutCalls, 1)
        XCTAssertTrue(pinChangeCalls.isEmpty)
        XCTAssertEqual(state, .sessionExpired)
        XCTAssertTrue(statusMessage?.contains("Logout remoto non confermato") == true)
        XCTAssertEqual(
            errorMessage,
            "Cifratura non disponibile: riaccedi con il PIN operatore prima di cambiarlo."
        )
    }

    func testChangePinDoesNotPersistToUserDefaultsOrPairedStore() async {
        let suiteName = "PairedPatientsWorkspaceModelLifecycleTests.persistence.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        defer { defaults.removePersistentDomain(forName: suiteName) }
        let keychainWrites = Counter()
        let pairedStore = HomeBasePairedStore(
            userDefaults: defaults,
            keychainReader: { _, _ in .success(nil) },
            keychainWriter: { _, _, _ in
                keychainWrites.value += 1
                return .success(())
            },
            keychainDeleter: { _, _ in .success(()) }
        )
        let source = LifecycleMockDataSource()
        let cacheStore = HomeBasePatientCacheStore(
            cacheDirectory: FileManager.default.temporaryDirectory
                .appendingPathComponent("PairedPatientsWorkspaceModelLifecycleTests-\(UUID().uuidString)"),
            keyProvider: { SymmetricKey(data: Data(repeating: 8, count: 32)) }
        )
        let model = await MainActor.run {
            PairedPatientsWorkspaceModel(
                pairedStore: pairedStore,
                cacheStore: cacheStore,
                dataSourceFactory: { _ in source }
            )
        }
        await model.configurePairedOnlineForTests(masterKey: masterKey)
        let defaultsBefore = defaults.persistentDomain(forName: suiteName) ?? [:]

        await model.changePin(currentPin: "1357", newPin: "2468")

        let defaultsAfter = defaults.persistentDomain(forName: suiteName) ?? [:]
        let persistedCalls = await source.pinChangeCalls
        XCTAssertEqual(defaultsAfter as NSDictionary, defaultsBefore as NSDictionary)
        XCTAssertEqual(keychainWrites.value, 0)
        XCTAssertEqual(persistedCalls.count, 1)
    }

    private func assertGoldenFixtureUnlockAndRotation(version: Int) async throws {
        let fixture = try loadCryptoFixture(version: version)
        let blob = version == 1
            ? fixture.vectors.wrappedMasterKeyB64
            : try XCTUnwrap(fixture.vectors.wrappedMasterKeyVersioned)
        let loginResult = HomeBaseLoginResult(
            sessionCookie: "sid=test",
            encryptedMasterKey: blob,
            salt: data(hex: fixture.inputs.saltHex).base64EncodedString()
        )
        let source = LifecycleMockDataSource(loginResult: loginResult)
        let model = await makeModel(source: source)
        await MainActor.run {
            model.username = "doctor"
            model.password = fixture.inputs.pin
            model.pairedClientId = "test-client"
            model.pairedClientToken = "test-token"
        }

        await model.login()
        await model.changePin(currentPin: fixture.inputs.pin, newPin: "2468")

        let pinChangeCalls = await source.pinChangeCalls
        let call = try XCTUnwrap(pinChangeCalls.last)
        let rotatedSalt = try XCTUnwrap(Data(base64Encoded: call.salt))
        let rotatedMasterKey = try XCTUnwrap(CryptoService.unwrapMasterKeyVersioned(
            blob: call.encryptedMasterKey,
            pin: call.newPin,
            salt: rotatedSalt
        ))
        let rotatedBytes = rotatedMasterKey.withUnsafeBytes { Data($0) }
        XCTAssertEqual(CryptoService.kdfVersion(of: call.encryptedMasterKey), CryptoService.currentKdfVersion)
        XCTAssertEqual(rotatedSalt.count, 16)
        XCTAssertEqual(rotatedBytes, data(hex: fixture.inputs.rawMasterKeyHex))

        // cryptographic bytes are preserved on the host; local access is
        // retired and a second mutation requires a new explicit login (ADR 0106).
        await model.changePin(currentPin: "2468", newPin: "8642")
        let callsAfterSuccess = await source.pinChangeCalls
        let connection = await model.clinicalWorkspaceConnection
        XCTAssertEqual(callsAfterSuccess.count, 1)
        XCTAssertNil(connection)
    }

    private func loadCryptoFixture(version: Int) throws -> CryptoFixture {
        let nativeDirectory = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent()
        let url = nativeDirectory
            .appendingPathComponent("contracts")
            .appendingPathComponent("crypto-golden-vectors.v\(version).json")
        return try JSONDecoder().decode(CryptoFixture.self, from: Data(contentsOf: url))
    }

    private func data(hex: String) -> Data {
        var result = Data(capacity: hex.count / 2)
        var index = hex.startIndex
        while index < hex.endIndex {
            let next = hex.index(index, offsetBy: 2)
            result.append(UInt8(hex[index..<next], radix: 16)!)
            index = next
        }
        return result
    }

    @MainActor
    private func makeModel(source: LifecycleMockDataSource) -> PairedPatientsWorkspaceModel {
        let suiteName = "PairedPatientsWorkspaceModelLifecycleTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        let pairedStore = HomeBasePairedStore(
            userDefaults: defaults,
            keychainReader: { _, _ in .success(nil) },
            keychainWriter: { _, _, _ in .success(()) },
            keychainDeleter: { _, _ in .success(()) }
        )
        let cacheDirectory = FileManager.default.temporaryDirectory
            .appendingPathComponent("PairedPatientsWorkspaceModelLifecycleTests-\(UUID().uuidString)", isDirectory: true)
        let cacheStore = HomeBasePatientCacheStore(
            cacheDirectory: cacheDirectory,
            keyProvider: { SymmetricKey(data: Data(repeating: 8, count: 32)) }
        )
        return PairedPatientsWorkspaceModel(
            pairedStore: pairedStore,
            cacheStore: cacheStore,
            dataSourceFactory: { _ in source }
        )
    }

    private func summary(
        id: String,
        archived: Bool,
        version: Int,
        deleted: Bool = false,
        reason: String? = nil,
        diagnoses: String? = nil
    ) -> HomeBasePatientSummary {
        HomeBasePatientSummary(
            id: id,
            firstName: "Xdemo",
            lastName: "Zcase",
            birthDate: nil,
            taxCode: demoIdentifier(1),
            isAdi: false,
            isArchived: archived,
            version: version,
            updatedAt: Date(timeIntervalSince1970: 1_750_000_000),
            deletedAt: deleted ? Date(timeIntervalSince1970: 1_750_000_100) : nil,
            deletionReason: reason,
            diagnoses: diagnoses
        )
    }

    private func detail(
        id: String,
        archived: Bool,
        version: Int,
        deleted: Bool = false,
        encryptedValue: String? = nil,
        birthDate: Date? = nil,
        taxCode: String = demoIdentifier(1),
        identifierType: String? = nil,
        birthDatePrecision: String? = nil,
        birthYear: Int? = nil,
        archiveReason: String? = nil,
        archiveNote: String? = nil
    ) -> HomeBasePatientDetail {
        HomeBasePatientDetail(
            id: id,
            firstName: "Xdemo",
            lastName: "Zcase",
            birthDate: birthDate,
            taxCode: taxCode,
            address: encryptedValue,
            phone: encryptedValue,
            caregiver: encryptedValue,
            exemptions: encryptedValue,
            diagnoses: encryptedValue,
            monitoringProfile: nil,
            statusReason: nil,
            notes: encryptedValue,
            aiSummary: nil,
            documentInsights: nil,
            isAdi: false,
            isArchived: archived,
            version: version,
            ambulatoryId: "AMB-1",
            createdAt: nil,
            updatedAt: Date(timeIntervalSince1970: 1_750_000_000),
            deletedAt: deleted ? Date(timeIntervalSince1970: 1_750_000_100) : nil,
            deletionReason: deleted ? "web-delete" : nil,
            archiveReason: archiveReason, archiveNote: archiveNote,
            identifierType: identifierType, birthDatePrecision: birthDatePrecision, birthYear: birthYear
        )
    }

    private func attachment(_ id: String, currentness: HomeBaseAttachmentCurrentness? = nil) -> HomeBaseAttachmentSummary {
        HomeBaseAttachmentSummary(id: id, patientId: "a", name: "Documento sintetico", type: "text/plain", size: 12,
            path: "synthetic", summarySnapshot: nil, parseEvidenceArtifactSnapshot: nil, ocrQueueState: nil,
            ocrQueueReason: nil, ocrQueueUpdatedAt: nil, ocrReplayArtifactSnapshot: nil, createdAt: nil, currentness: currentness)
    }
}

private final class Counter {
    var value = 0
}

private actor LifecycleLoadGate {
    private let keys: Set<String>
    private var reached: Set<String> = []
    private var blocks: [String: CheckedContinuation<Void, Never>] = [:]
    private var waiters: [String: [CheckedContinuation<Void, Never>]] = [:]

    init(_ keys: Set<String>) { self.keys = keys }

    func pause(_ key: String) async {
        guard keys.contains(key) else { return }
        await withCheckedContinuation { continuation in
            blocks[key] = continuation
            reached.insert(key)
            waiters.removeValue(forKey: key)?.forEach { $0.resume() }
        }
    }

    func wait(for key: String) async {
        guard !reached.contains(key) else { return }
        await withCheckedContinuation { waiters[key, default: []].append($0) }
    }

    func release(_ key: String) { blocks.removeValue(forKey: key)?.resume() }
}

private actor LifecycleMockDataSource: HomeBasePatientsDataSource {
    struct PinChangeCall {
        let currentPin: String
        let newPin: String
        let encryptedMasterKey: String
        let salt: String
    }

    struct UpdateCall {
        let patientId: String
        let payload: HomeBasePatientUpdatePayload
    }

    struct DeleteCall {
        let id: String
        let version: Int
        let sealedReason: String?
    }

    struct RestoreCall {
        let id: String
        let version: Int
    }

    private var summaries: [HomeBasePatientSummary]
    private var details: [String: HomeBasePatientDetail]
    private let loadGate: LifecycleLoadGate?
    private let entriesByPatient: [String: [HomeBaseEntrySummary]]
    private let entryErrorsByPatient: [String: HomeBaseClientError]
    private var patientFetchCount = 0
    private let attachmentRows: [HomeBaseAttachmentSummary]
    private var dataRevisions: [String: [String?]]
    private let dataRevisionError: HomeBaseClientError?
    private(set) var dataRevisionCalls: [String?] = []
    private(set) var listFetchCount = 0
    private let loginResults: [HomeBaseLoginResult]
    private let pinChangeError: HomeBaseClientError?
    private let pinChangeCancelled: Bool
    private let loginErrors: [HomeBaseClientError?]
    private let logoutError: HomeBaseClientError?
    private let updateError: HomeBaseClientError?
    private let createError: HomeBaseClientError?
    private let createListError: HomeBaseClientError?
    struct TherapyCreateCall: Encodable {
        let patientId: String
        let payload: HomeBaseTherapyCreatePayload
    }

    private(set) var therapyCreates: [TherapyCreateCall] = []
    private var patientListDenial: (scope: String, status: Int)?

    func denyPatientsList(scope: String, with status: Int) {
        patientListDenial = (scope, status)
    }

    private var listFailures: [HomeBaseClientError] = []
    private var stopsAnsweringAfterList = false

    func failNextLists(_ errors: [HomeBaseClientError], thenRevisions: Bool = false) {
        listFailures = errors
        stopsAnsweringAfterList = thenRevisions
    }

    private var withdrawnPatients: Set<String> = []
    func withdraw(_ id: String) { withdrawnPatients.insert(id) }

    private(set) var lastUpdate: UpdateCall?
    private(set) var lastCreate: HomeBasePatientCreatePayload?
    private(set) var lastSoftDelete: DeleteCall?
    private(set) var lastRestore: RestoreCall?
    private var restoreError: HomeBaseClientError?
    func refuseRestores(with error: HomeBaseClientError) { restoreError = error }
    private(set) var softDeleteCalls = 0
    private(set) var includeDiagnosesRequests: [Bool] = []
    private(set) var pinChangeCalls: [PinChangeCall] = []
    private(set) var logoutCalls = 0
    private(set) var loginCalls = 0

    init(
        summaries: [HomeBasePatientSummary] = [],
        details: [String: HomeBasePatientDetail] = [:],
        loginResult: HomeBaseLoginResult = HomeBaseLoginResult(
            sessionCookie: "sid=test", encryptedMasterKey: nil, salt: nil),
        loginResults: [HomeBaseLoginResult] = [],
        loginErrors: [HomeBaseClientError?] = [],
        pinChangeError: HomeBaseClientError? = nil,
        pinChangeCancelled: Bool = false,
        logoutError: HomeBaseClientError? = nil,
        updateError: HomeBaseClientError? = nil,
        createError: HomeBaseClientError? = nil,
        createListError: HomeBaseClientError? = nil,
        loadGate: LifecycleLoadGate? = nil,
        entriesByPatient: [String: [HomeBaseEntrySummary]] = [:],
        entryErrorsByPatient: [String: HomeBaseClientError] = [:],
        attachmentRows: [HomeBaseAttachmentSummary] = [],
        dataRevisions: [String: [String?]] = [:],
        dataRevisionError: HomeBaseClientError? = nil
    ) {
        self.dataRevisions = dataRevisions
        self.dataRevisionError = dataRevisionError
        self.summaries = summaries
        self.details = details
        self.loginResults = loginResults.isEmpty ? [loginResult] : loginResults
        self.loginErrors = loginErrors
        self.pinChangeError = pinChangeError
        self.pinChangeCancelled = pinChangeCancelled
        self.logoutError = logoutError
        self.updateError = updateError
        self.createError = createError
        self.createListError = createListError
        self.loadGate = loadGate
        self.entriesByPatient = entriesByPatient
        self.entryErrorsByPatient = entryErrorsByPatient
        self.attachmentRows = attachmentRows
        if summaries.isEmpty {
            self.summaries = details.values.map {
                HomeBasePatientSummary(
                    id: $0.id,
                    firstName: $0.firstName,
                    lastName: $0.lastName,
                    birthDate: $0.birthDate,
                    taxCode: $0.taxCode,
                    isAdi: $0.isAdi,
                    isArchived: $0.isArchived,
                    version: $0.version,
                    updatedAt: $0.updatedAt,
                    deletedAt: $0.deletedAt,
                    deletionReason: $0.deletionReason
                )
            }
        }
    }

    func login(username: String?, password: String, credentials: HomeBasePairedCredentials) async throws -> HomeBaseLoginResult {
        let index = min(loginCalls, loginResults.count - 1)
        loginCalls += 1
        let result = loginResults[index]
        await loadGate?.pause("login:\(loginCalls)")
        if loginErrors.indices.contains(index), let error = loginErrors[index] { throw error }
        return result
    }

    func changePin(
        currentPin: String, newPin: String, encryptedMasterKey: String, salt: String,
        credentials: HomeBasePairedCredentials, sessionCookie: String
    ) async throws -> HomeBaseMutationAcknowledgement {
        pinChangeCalls.append(PinChangeCall(
            currentPin: currentPin,
            newPin: newPin,
            encryptedMasterKey: encryptedMasterKey,
            salt: salt
        ))
        await loadGate?.pause("pin:\(pinChangeCalls.count)")
        if pinChangeCancelled { throw CancellationError() }
        if let pinChangeError { throw pinChangeError }
        return HomeBaseMutationAcknowledgement(success: true)
    }

    func logout(
        credentials: HomeBasePairedCredentials, sessionCookie: String
    ) async throws -> HomeBaseMutationAcknowledgement {
        logoutCalls += 1
        await loadGate?.pause("logout")
        if let logoutError { throw logoutError }
        return HomeBaseMutationAcknowledgement(success: true)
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

    func createAmbulatory(
        payload: HomeBaseAmbulatoryCreatePayload,
        credentials: HomeBasePairedCredentials, sessionCookie: String
    ) async throws -> HomeBaseAmbulatoryMutationResponse {
        HomeBaseAmbulatoryMutationResponse(success: true, id: payload.id ?? "amb", version: 1)
    }

    func updateAmbulatory(
        id: String, payload: HomeBaseAmbulatoryUpdatePayload,
        credentials: HomeBasePairedCredentials, sessionCookie: String
    ) async throws -> HomeBaseAmbulatoryMutationResponse {
        HomeBaseAmbulatoryMutationResponse(success: true, version: payload.expectedVersion + 1)
    }


    func fetchPatients(
        credentials: HomeBasePairedCredentials,
        sessionCookie: String,
        ambulatoryId: String?,
        includeDeleted: Bool
    ) async throws -> [HomeBasePatientSummary] {
        includeDeleted ? summaries : summaries.filter { $0.deletedAt == nil }
    }

    func fetchPatients(
        credentials: HomeBasePairedCredentials,
        sessionCookie: String,
        ambulatoryId: String?,
        includeDiagnoses: Bool
    ) async throws -> [HomeBasePatientSummary] {
        if let denial = patientListDenial, ambulatoryId == denial.scope {
            await loadGate?.pause("denied-scope-patients")
            throw HomeBaseClientError.httpStatus(denial.status, "Synthetic denied scope")
        }
        includeDiagnosesRequests.append(includeDiagnoses)
        listFetchCount += 1
        if !listFailures.isEmpty { throw listFailures.removeFirst() }
        await loadGate?.pause("data-list")
        await loadGate?.pause("create-list")
        if let createListError { throw createListError }
        return try await fetchPatients(
            credentials: credentials, sessionCookie: sessionCookie,
            ambulatoryId: ambulatoryId, includeDeleted: false)
    }

    func fetchNetworkAmbulatories(
        credentials: HomeBasePairedCredentials,
        sessionCookie: String,
        ambulatoryId: String?
    ) async throws -> [NetworkAmbulatorySummary] {
        []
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
        patientFetchCount += 1
        let detail = details[id]
        await loadGate?.pause("patient:\(patientFetchCount)")
        guard let detail else { throw HomeBaseClientError.httpStatus(404, "Not found") }
        return detail
    }

    func setDetail(_ detail: HomeBasePatientDetail) { details[detail.id] = detail }
    func storedDetail(_ id: String) -> HomeBasePatientDetail? { details[id] }

    func updatePatient(
        patientId: String,
        payload: HomeBasePatientUpdatePayload,
        credentials: HomeBasePairedCredentials,
        sessionCookie: String,
        ambulatoryId: String?
    ) async throws -> HomeBaseMutationAcknowledgement {
        lastUpdate = UpdateCall(patientId: patientId, payload: payload)
        await loadGate?.pause("update")
        if let updateError { throw updateError }
        guard let current = details[patientId] else { throw HomeBaseClientError.httpStatus(404, "Not found") }
        let birthDate: Date?
        switch payload.birthDate {
        case .omit: birthDate = current.birthDate
        case .null: birthDate = nil
        case .value(let value): birthDate = value
        }
        func applying(_ patch: PatchValue<String>, to original: String?) -> String? {
            switch patch {
            case .omit: return original
            case .null: return nil
            case .value(let value): return value
            }
        }
        let updated = HomeBasePatientDetail(
            id: current.id,
            firstName: current.firstName,
            lastName: current.lastName,
            birthDate: birthDate,
            taxCode: payload.taxCode ?? current.taxCode,
            address: current.address,
            phone: current.phone,
            caregiver: current.caregiver,
            exemptions: current.exemptions,
            diagnoses: current.diagnoses,
            monitoringProfile: current.monitoringProfile,
            statusReason: current.statusReason,
            notes: current.notes,
            aiSummary: current.aiSummary,
            documentInsights: current.documentInsights,
            isAdi: payload.isAdi ?? current.isAdi,
            isArchived: payload.isArchived ?? current.isArchived,
            version: current.version + 1,
            ambulatoryId: current.ambulatoryId,
            createdAt: current.createdAt,
            updatedAt: Date(timeIntervalSince1970: 1_750_000_200),
            deletedAt: current.deletedAt,
            deletionReason: current.deletionReason,
            archiveReason: payload.isArchived == false ? nil : applying(payload.archiveReason, to: current.archiveReason),
            archiveNote: payload.isArchived == false ? nil : applying(payload.archiveNote, to: current.archiveNote),
            identifierType: payload.identifierType ?? current.identifierType,
            birthDatePrecision: payload.birthDatePrecision ?? current.birthDatePrecision,
            birthYear: { switch payload.birthYear { case .omit: return current.birthYear; case .null: return nil; case .value(let year): return year } }()
        )
        details[patientId] = updated
        summaries = summaries.map { summary in
            summary.id == patientId
                ? HomeBasePatientSummary(
                    id: updated.id,
                    firstName: updated.firstName,
                    lastName: updated.lastName,
                    birthDate: updated.birthDate,
                    taxCode: updated.taxCode,
                    isAdi: updated.isAdi,
                    isArchived: updated.isArchived,
                    version: updated.version,
                    updatedAt: updated.updatedAt,
                    deletedAt: updated.deletedAt,
                    deletionReason: updated.deletionReason
                )
                : summary
        }
        return HomeBaseMutationAcknowledgement(success: true)
    }

    func createPatient(
        payload: HomeBasePatientCreatePayload,
        credentials: HomeBasePairedCredentials,
        sessionCookie: String,
        ambulatoryId: String?
    ) async throws -> HomeBaseCreatedResource {
        lastCreate = payload
        await loadGate?.pause("create")
        if let createError { throw createError }
        return HomeBaseCreatedResource(id: "created", version: 1)
    }

    func softDeletePatient(
        id: String,
        version: Int,
        sealedReason: String?,
        credentials: HomeBasePairedCredentials,
        sessionCookie: String,
        ambulatoryId: String?
    ) async throws -> HomeBaseCreatedResource {
        softDeleteCalls += 1
        lastSoftDelete = DeleteCall(id: id, version: version, sealedReason: sealedReason)
        let deletedAt = Date(timeIntervalSince1970: 1_750_000_300)
        summaries = summaries.map { summary in
            summary.id == id
                ? HomeBasePatientSummary(
                    id: summary.id,
                    firstName: summary.firstName,
                    lastName: summary.lastName,
                    birthDate: summary.birthDate,
                    taxCode: summary.taxCode,
                    isAdi: summary.isAdi,
                    isArchived: summary.isArchived,
                    version: summary.version + 1,
                    updatedAt: deletedAt,
                    deletedAt: deletedAt,
                    deletionReason: sealedReason
                )
                : summary
        }
        return HomeBaseCreatedResource(id: id, version: version + 1)
    }

    func restorePatient(
        id: String,
        version: Int,
        credentials: HomeBasePairedCredentials,
        sessionCookie: String,
        ambulatoryId: String?
    ) async throws -> HomeBaseCreatedResource {
        lastRestore = RestoreCall(id: id, version: version)
        if let restoreError { throw restoreError }
        summaries = summaries.map { summary in
            summary.id == id
                ? HomeBasePatientSummary(
                    id: summary.id,
                    firstName: summary.firstName,
                    lastName: summary.lastName,
                    birthDate: summary.birthDate,
                    taxCode: summary.taxCode,
                    isAdi: summary.isAdi,
                    isArchived: summary.isArchived,
                    version: summary.version + 1,
                    updatedAt: Date(timeIntervalSince1970: 1_750_000_400),
                    deletedAt: nil,
                    deletionReason: nil
                )
                : summary
        }
        return HomeBaseCreatedResource(id: id, version: version + 1)
    }

    func fetchEntries(
        patientId: String,
        credentials: HomeBasePairedCredentials,
        sessionCookie: String,
        ambulatoryId: String?,
        limit: Int
    ) async throws -> [HomeBaseEntrySummary] {
        if let error = entryErrorsByPatient[patientId] { throw error }
        return entriesByPatient[patientId] ?? []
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
        attachmentRows
    }

    func fetchAttachment(
        patientId: String, attachmentId: String,
        credentials: HomeBasePairedCredentials, sessionCookie: String, ambulatoryId: String?
    ) async throws -> HomeBaseAttachmentDetail {
        guard attachmentId == "doc", patientId == "a" else { throw HomeBaseClientError.httpStatus(404, "Not found") }
        return HomeBaseAttachmentDetail(id: attachmentId, patientId: patientId, name: "documento.txt", type: "text/plain",
            size: 1, path: "synthetic", summarySnapshot: nil, parseEvidenceArtifactSnapshot: nil, ocrQueueState: nil,
            ocrQueueReason: nil, ocrQueueUpdatedAt: nil, ocrReplayArtifactSnapshot: nil, createdAt: nil,
            data: "data:text/plain;base64,QQ==")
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
        throw HomeBaseClientError.contract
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
        therapyCreates.append(TherapyCreateCall(patientId: patientId, payload: payload))
        return HomeBaseCreatedResource(id: "therapy", version: 1)
    }

    func updateTherapy(
        patientId: String,
        therapyId: String,
        payload: HomeBaseTherapyUpdatePayload,
        credentials: HomeBasePairedCredentials,
        sessionCookie: String,
        ambulatoryId: String?
    ) async throws -> HomeBaseMutationAcknowledgement {
        HomeBaseMutationAcknowledgement(success: true)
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

    func fetchScopedCheckups(dateFrom: Date?, dateTo: Date?, status: [String], limit: Int?, credentials: HomeBasePairedCredentials, sessionCookie: String, ambulatoryId: String?) async throws -> [HomeBaseCheckupSummary] { [] }
    func fetchScopedEntries(type: String?, dateFrom: Date?, dateTo: Date?, limit: Int?, credentials: HomeBasePairedCredentials, sessionCookie: String, ambulatoryId: String?) async throws -> [HomeBaseEntrySummary] { [] }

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
        []
    }

    func createServicePrescription(
        payload: HomeBaseServicePrescriptionCreatePayload,
        credentials: HomeBasePairedCredentials,
        sessionCookie: String,
        ambulatoryId: String?
    ) async throws -> HomeBaseCreatedResource {
        HomeBaseCreatedResource(id: "service", version: 1)
    }

    func updateServicePrescription(
        prescriptionId: String,
        payload: HomeBaseServicePrescriptionUpdatePayload,
        credentials: HomeBasePairedCredentials,
        sessionCookie: String,
        ambulatoryId: String?
    ) async throws -> HomeBaseMutationAcknowledgement {
        HomeBaseMutationAcknowledgement(success: true)
    }

    func fetchServicePrescriptionItems(
        patientId: String?,
        prescriptionId: String?,
        credentials: HomeBasePairedCredentials,
        sessionCookie: String,
        ambulatoryId: String?
    ) async throws -> [HomeBaseServicePrescriptionItemSummary] {
        []
    }

    func createServicePrescriptionItem(
        payload: HomeBaseServicePrescriptionItemCreatePayload,
        credentials: HomeBasePairedCredentials,
        sessionCookie: String,
        ambulatoryId: String?
    ) async throws -> HomeBaseCreatedResource {
        HomeBaseCreatedResource(id: "service-item", version: 1)
    }

    func updateServicePrescriptionItem(
        itemId: String,
        payload: HomeBaseServicePrescriptionItemUpdatePayload,
        credentials: HomeBasePairedCredentials,
        sessionCookie: String,
        ambulatoryId: String?
    ) async throws -> HomeBaseMutationAcknowledgement {
        HomeBaseMutationAcknowledgement(success: true)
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
        await loadGate?.pause("prosthetic:\(patientId)")
        return []
    }

    func createProstheticPrescription(
        payload: HomeBaseProstheticPrescriptionCreatePayload,
        credentials: HomeBasePairedCredentials,
        sessionCookie: String,
        ambulatoryId: String?
    ) async throws -> HomeBaseCreatedResource {
        HomeBaseCreatedResource(id: "prosthetic", version: 1)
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
        NetworkCapabilitiesResponse(nodeId: "node", operatingMode: "network-home-base", protocolVersion: "1", capabilities: [])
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

    func fetchPatientDataRevision(
        patientId: String?, credentials: HomeBasePairedCredentials, sessionCookie: String, ambulatoryId: String?
    ) async throws -> String? {
        dataRevisionCalls.append(patientId)
        let key = patientId ?? "list"
        let count = dataRevisionCalls.filter { $0 == patientId }.count
        await loadGate?.pause("data:\(key):\(count)")
        if let dataRevisionError { throw dataRevisionError }
        if withdrawnPatients.contains(key) { throw HomeBaseClientError.httpStatus(404, nil) }
        if stopsAnsweringAfterList, listFetchCount > 0 { throw HomeBaseClientError.transport(.timeout) }
        guard var queue = dataRevisions[key], !queue.isEmpty else { return nil }
        let value = queue.count > 1 ? queue.removeFirst() : queue[0]
        dataRevisions[key] = queue
        return value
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
        let empty = HomeBaseFseValidationSummary(total: 0, ok: 0, withErrors: 0, withWarnings: 0, errorCount: 0, warningCount: 0, items: [])
        return HomeBaseValidatePatientExportResponse(
            patientId: patientId,
            hasErrors: false,
            hasWarnings: false,
            therapyMedication: empty,
            observationVitals: empty
        )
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
