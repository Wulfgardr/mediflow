import XCTest
@testable import MediFlowCore

final class FHIRBundleGeneratorTests: XCTestCase {
    func testTypedPatientIdentifiersAndEstimatedBirthYear() throws {
        let systems = ["cf": "urn:oid:2.16.840.1.113883.2.9.4.3.2", "stp": "urn:mediflow:identifier:stp", "eni": "urn:mediflow:identifier:eni", "passport": "urn:mediflow:identifier:foreign-document", "other": "urn:mediflow:identifier:other"]
        for type in ["cf", "stp", "eni", "passport", "other", "none"] {
            let input = FHIRBundleInput(generatedAt: "2026-11-05", patient: FHIRPatientInput(id: "synthetic", firstName: "Qax", lastName: "Sintetica", taxCode: type == "none" ? "" : "SYNTHETIC", identifierType: type, birthDatePrecision: "estimated", birthYear: 1982), entries: [], therapies: [], checkups: [], observations: [])
            guard case .object(let root) = FHIRBundleGenerator.generate(input: input),
                  case .array(let entries)? = root["entry"], case .object(let entry) = entries[0],
                  case .object(let patient)? = entry["resource"] else { return XCTFail("Missing synthetic Patient") }
            XCTAssertEqual(patient["birthDate"], .string("1982"))
            if type == "none" { XCTAssertNil(patient["identifier"]) }
            else {
                guard case .array(let identifiers)? = patient["identifier"], case .object(let identifier) = identifiers[0] else { return XCTFail("Missing identifier") }
                XCTAssertEqual(identifier["system"], systems[type].map(FHIRJSONValue.string))
            }
        }
    }

    func testObservationStoredWithACommaIsExportedAsAQuantity() throws {
        for (value, quantity) in [("1,875", 1.875), ("7,2", 7.2), ("7.2", 7.2), ("250.000", nil), ("+4.853", nil), ("4,8530", 4.853), ("assente", nil)] as [(String, Double?)] {
            let observation = FHIRObservationInput(id: "synthetic", patientId: "synthetic", code: "2339-0", display: "Misura sintetica", unitCode: "mg/dL", value: .string(value), observedAt: "2026-11-05")
            let input = FHIRBundleInput(generatedAt: "2026-11-05", patient: FHIRPatientInput(id: "synthetic", firstName: "Qax", lastName: "Sintetica", taxCode: "SYNTHETIC"), entries: [], therapies: [], checkups: [], observations: [observation])
            guard case .object(let root) = FHIRBundleGenerator.generate(input: input),
                  case .array(let entries)? = root["entry"], case .object(let entry)? = entries.last,
                  case .object(let resource)? = entry["resource"] else { return XCTFail("Missing observation for \(value)") }
            if let quantity, case .object(let measured)? = resource["valueQuantity"] {
                XCTAssertEqual(measured["value"], .number(quantity), value)
                XCTAssertNil(resource["valueString"], value)
            } else {
                XCTAssertNil(quantity, value)
                XCTAssertEqual(resource["valueString"], .string(value), value)
            }
        }
    }

    /// A record without a declared type (older home-base, older cache) falls back
    /// to the value. A fiscal code that starts with STP or ENI stays a fiscal code.
    func testUndeclaredTypeRecognisesStpAndEniOnlyWithThirteenDigits() throws {
        let fiscalTail = String(format: "XXX%02dA%02dX%03dZ", 80, 1, 0)
        let temporary = String(repeating: "0", count: 13)
        let cases: [(String, String)] = [
            ("STP" + fiscalTail, "urn:oid:2.16.840.1.113883.2.9.4.3.2"),
            ("ENI" + fiscalTail, "urn:oid:2.16.840.1.113883.2.9.4.3.2"),
            ("STP" + temporary, "urn:mediflow:identifier:stp"),
            (" eni" + temporary, "urn:mediflow:identifier:eni"),
        ]
        for (value, system) in cases {
            let input = FHIRBundleInput(generatedAt: "2026-11-05", patient: FHIRPatientInput(id: "synthetic", firstName: "Qax", lastName: "Sintetica", taxCode: value), entries: [], therapies: [], checkups: [], observations: [])
            guard case .object(let root) = FHIRBundleGenerator.generate(input: input),
                  case .array(let entries)? = root["entry"], case .object(let entry) = entries[0],
                  case .object(let patient)? = entry["resource"],
                  case .array(let identifiers)? = patient["identifier"], case .object(let identifier) = identifiers[0]
            else { return XCTFail("Missing identifier for \(value)") }
            XCTAssertEqual(identifier["system"], .string(system), value)
        }
    }

    private func nativeContractsDir() -> URL {
        URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("contracts")
    }

    private func loadGoldenInput() throws -> FHIRBundleInput {
        let data = try Data(contentsOf: nativeContractsDir().appendingPathComponent("fhir-golden-input.v1.json"))
        return try JSONDecoder().decode(FHIRBundleInput.self, from: data)
    }

    private func loadGoldenBundle() throws -> FHIRJSONValue {
        let data = try Data(contentsOf: nativeContractsDir().appendingPathComponent("fhir-golden-bundle.v1.json"))
        return try JSONDecoder().decode(FHIRJSONValue.self, from: data)
    }

    func testGoldenBundleMatchesTypeScriptReference() throws {
        let input = try loadGoldenInput()
        let expected = try loadGoldenBundle()

        XCTAssertEqual(FHIRBundleGenerator.generate(input: input), expected)
    }

    func testGoldenBundleIncludesScaleObservationFromEntryMetadata() throws {
        let bundle = FHIRBundleGenerator.generate(input: try loadGoldenInput())

        guard case .object(let root) = bundle,
              case .array(let entries)? = root["entry"] else {
            XCTFail("Expected bundle entries")
            return
        }

        let scaleObservation = entries.compactMap { value -> [String: FHIRJSONValue]? in
            guard case .object(let entry) = value,
                  case .object(let resource)? = entry["resource"],
                  resource["resourceType"] == .string("Observation"),
                  resource["id"] == .string("obs-entry-scale-adl-2026-02-05") else {
                return nil
            }
            return resource
        }.first

        XCTAssertEqual(scaleObservation?["valueInteger"], .number(6))
        XCTAssertEqual(scaleObservation?["code"], .object(["text": .string("ADL (Indice di Katz)")]))
    }

    func testDTOAdapterPassesEntryMetadataIntoScaleObservation() throws {
        let date = Date(timeIntervalSince1970: 1_751_961_600)
        let patient = HomeBasePatientDetail(
            id: "patient-scale",
            firstName: "Xinput",
            lastName: "Zsample",
            birthDate: nil,
            taxCode: "CF_TEST_00000039",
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
            ambulatoryId: nil,
            createdAt: nil,
            updatedAt: nil,
            deletedAt: nil,
            deletionReason: nil
        )
        let entry = HomeBaseEntrySummary(
            id: "entry-scale",
            patientId: "patient-scale",
            type: "scale",
            title: "Scala ADL",
            date: date,
            content: "Somministrata ADL.",
            setting: "home",
            metadata: #"{"title":"ADL (Indice di Katz)","score":6,"interpretation":"Autonomia Conservata"}"#,
            attachments: nil,
            deletedAt: nil,
            deletionReason: nil,
            version: 1,
            createdAt: nil,
            updatedAt: nil
        )

        let input = FHIRBundleDTOAdapter.input(
            patient: patient,
            entries: [entry],
            therapies: [],
            checkups: [],
            observations: [],
            generatedAt: "2026-07-08T09:00:00.000Z"
        )
        let bundle = FHIRBundleGenerator.generate(input: input)

        guard case .object(let root) = bundle,
              case .array(let entries)? = root["entry"] else {
            XCTFail("Expected bundle entries")
            return
        }
        let observationIds = entries.compactMap { value -> String? in
            guard case .object(let entry) = value,
                  case .object(let resource)? = entry["resource"],
                  resource["resourceType"] == .string("Observation"),
                  case .string(let id)? = resource["id"] else {
                return nil
            }
            return id
        }
        XCTAssertEqual(observationIds, ["obs-entry-scale"])
    }

    func testPatientWithoutExemptionsOrOptionalContactsOmitsOptionalFHIRFields() throws {
        let bundle = FHIRBundleGenerator.generate(input: FHIRBundleInput(
            generatedAt: "2026-07-08T09:00:00.000Z",
            patient: FHIRPatientInput(
                id: "patient-no-exemptions",
                firstName: "Xset",
                lastName: "Zcase",
                taxCode: "CF_TEST_00000102",
                birthDate: "1980-01-01T00:00:00.000Z",
                address: "",
                phone: "",
                isArchived: false,
                caregiver: nil,
                exemptions: nil,
                diagnoses: nil
            ),
            entries: [],
            therapies: [],
            checkups: [],
            observations: []
        ))

        guard case .object(let root) = bundle,
              case .array(let entries)? = root["entry"],
              case .object(let firstEntry) = entries[0],
              case .object(let patient)? = firstEntry["resource"] else {
            XCTFail("Expected patient resource")
            return
        }

        XCTAssertNil(patient["address"])
        XCTAssertNil(patient["telecom"])
        XCTAssertNil(patient["contact"])
        XCTAssertEqual(patient["active"], .bool(true))
    }

    func testEmptyObservationsDoNotAddStructuredObservationResources() throws {
        var input = try loadGoldenInput()
        input = FHIRBundleInput(
            generatedAt: input.generatedAt,
            patient: input.patient,
            entries: input.entries,
            therapies: input.therapies,
            checkups: input.checkups,
            observations: []
        )

        guard case .object(let root) = FHIRBundleGenerator.generate(input: input),
              case .array(let entries)? = root["entry"] else {
            XCTFail("Expected bundle entries")
            return
        }

        let structuredIds = entries.compactMap { value -> String? in
            guard case .object(let entry) = value,
                  case .object(let resource)? = entry["resource"],
                  case .string(let id)? = resource["id"],
                  id.hasPrefix("obs-structured-") else {
                return nil
            }
            return id
        }
        XCTAssertEqual(structuredIds, [])
    }

    func testDeletedEntriesAreSkippedButCheckupsDoNotEmitFHIRResourcesYet() throws {
        let input = FHIRBundleInput(
            generatedAt: "2026-07-08T09:00:00.000Z",
            patient: FHIRPatientInput(
                id: "patient-branches",
                firstName: "Qaqq",
                lastName: "Zrow",
                taxCode: "CF_TEST_00000089",
                diagnoses: []
            ),
            entries: [
                FHIRClinicalEntryInput(
                    id: "deleted-entry",
                    patientId: "patient-branches",
                    date: "2026-01-01T00:00:00.000Z",
                    type: "visit",
                    content: "Voce annullata",
                    deletedAt: "2026-01-02T00:00:00.000Z"
                )
            ],
            therapies: [],
            checkups: [
                FHIRCheckupInput(
                    id: "checkup-present-in-input",
                    patientId: "patient-branches",
                    date: "2026-01-03T00:00:00.000Z",
                    title: "Controllo presente in input",
                    status: "pending"
                )
            ],
            observations: []
        )

        guard case .object(let root) = FHIRBundleGenerator.generate(input: input),
              case .array(let entries)? = root["entry"] else {
            XCTFail("Expected bundle entries")
            return
        }

        XCTAssertEqual(entries.count, 1)
        guard case .object(let entry) = entries[0],
              case .object(let resource)? = entry["resource"] else {
            XCTFail("Expected patient resource only")
            return
        }
        XCTAssertEqual(resource["resourceType"], .string("Patient"))
    }
}
