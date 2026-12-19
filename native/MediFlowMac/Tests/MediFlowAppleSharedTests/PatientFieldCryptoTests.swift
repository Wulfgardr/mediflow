import XCTest
import CryptoKit
@testable import MediFlowAppleShared

final class PatientFieldCryptoTests: XCTestCase {
    // Web vector: ENC of JSON.stringify("Referto: quadro stabile") under key bytes 0..31.
    private let rawKeyB64 = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8="
    private let encString = "ENC:ZGVmZ2hpamtsbW5v:akm7ABybIvEEQi6duwEYkmKxcmvpBZ8Xhf/mV+9XRjK5m/MiBpaG3SU="

    private var key: SymmetricKey { SymmetricKey(data: Data(base64Encoded: rawKeyB64)!) }

    private func detail(address: String?, diagnoses: String?, notes: String?, archiveReason: String? = nil, archiveNote: String? = nil, allergies: String? = nil) -> HomeBasePatientDetail {
        HomeBasePatientDetail(
            id: "p1", firstName: "Xdemo", lastName: "Zcase", birthDate: nil, taxCode: "ZCSXDM",
            address: address, phone: nil, caregiver: nil, exemptions: nil, diagnoses: diagnoses,
            monitoringProfile: nil, statusReason: nil, notes: notes, aiSummary: nil,
            documentInsights: nil, isAdi: false, isArchived: false, version: 1,
            ambulatoryId: "AMB-1", createdAt: nil, updatedAt: nil,
            archiveReason: archiveReason, archiveNote: archiveNote, allergies: allergies
        )
    }

    func testStoredPlaceholdersLockDiaryTherapyAndProfile() throws {
        for marker in ["[LOCKED DATA]", "Contenuto cifrato non leggibile con la chiave di questa sessione."] {
            let value = " \t\(marker)\n"
            let text = "  Nota: \(marker)  "
            let entry = ClinicalFieldCrypto.decryptEntry(.init(
                id: "e1", patientId: "p1", type: "note", title: value, date: .distantPast,
                content: text, setting: nil, metadata: nil, attachments: nil,
                deletedAt: nil, deletionReason: nil, version: 1, createdAt: nil, updatedAt: nil
            ), masterKey: nil)
            XCTAssertEqual(entry.title, "")
            XCTAssertEqual(entry.lockedFields, [.title])
            XCTAssertEqual(entry.content, text)
            let therapy = ClinicalFieldCrypto.decryptTherapy(.init(
                id: "t1", patientId: "p1", drugName: "A", aic: nil, atc: nil, activePrinciple: nil,
                dosage: "1", motivation: value, diagnosisCode: nil, diagnosisName: nil,
                status: "active", startDate: .distantPast, endDate: nil, version: 1,
                createdAt: nil, updatedAt: nil, deletedAt: nil, deletionReason: nil
            ), masterKey: key)
            XCTAssertNil(therapy.motivation)
            XCTAssertEqual(therapy.lockedFields, [.motivation])
            let raw = detail(address: text, diagnoses: value, notes: value)
            let profile = PatientFieldCrypto.decryptDetail(raw, masterKey: key)
            XCTAssertNil(profile.notes)
            XCTAssertNil(profile.diagnoses)
            XCTAssertEqual(profile.address, text)
            XCTAssertTrue(PatientFieldCrypto.resolveStructuredField(value, masterKey: key).isLocked)
            let original = PatientFieldCrypto.resolveStringField(value, masterKey: key)
            XCTAssertTrue(original.isLocked)
            guard case .omit = PatientFieldCrypto.encryptedPatchValue(nil, original: original, masterKey: key) else {
                XCTFail("Locked notes must be omitted")
                continue
            }
            let sealed = try XCTUnwrap(CryptoService.encryptField(try XCTUnwrap(CryptoService.jsonEncode(value)), masterKey: key))
            XCTAssertTrue(PatientFieldCrypto.isLocked(sealed, masterKey: key))
            XCTAssertNil(PatientFieldCrypto.decryptStringField(sealed, masterKey: key))
        }
    }

    func testAllergiesDecodeFromOptionalPatientDTOAndDecryptAsStructuredData() throws {
        let json = #"[{"id":"allergy-1","substance":"Amoxicillina","reaction":"Orticaria","severity":"moderate"}]"#
        let encrypted = try XCTUnwrap(CryptoService.encryptField(json, masterKey: key))
        let raw = detail(address: nil, diagnoses: nil, notes: "Nessuna deduzione dalle note", allergies: encrypted)
        let wire = try JSONEncoder().encode(raw)
        let decoded = try JSONDecoder().decode(HomeBasePatientDetail.self, from: wire)
        XCTAssertEqual(decoded.allergies, encrypted)
        XCTAssertEqual(PatientFieldCrypto.decryptDetail(decoded, masterKey: key).allergies, json)
        XCTAssertEqual(PatientAllergiesCodec.decodeResult(json).values?.map(\.substance), ["Amoxicillina"])
        let encoded = try JSONEncoder().encode(XCTUnwrap(PatientAllergiesCodec.decodeResult(json).values))
        XCTAssertTrue(String(decoding: encoded, as: UTF8.self).contains(#""id":"allergy-1""#))
        for unavailableKey in [nil, SymmetricKey(data: Data(repeating: 9, count: 32))] {
            XCTAssertNil(PatientFieldCrypto.decryptDetail(decoded, masterKey: unavailableKey).allergies)
            XCTAssertTrue(PatientFieldCrypto.isLocked(decoded.allergies, masterKey: unavailableKey))
        }
        var legacy = try XCTUnwrap(JSONSerialization.jsonObject(with: wire) as? [String: Any])
        legacy.removeValue(forKey: "allergies")
        XCTAssertNil(try JSONDecoder().decode(HomeBasePatientDetail.self, from: JSONSerialization.data(withJSONObject: legacy)).allergies)
    }

    func testAllergiesDistinguishMissingAndUnreadableWithoutParsingNotes() {
        XCTAssertEqual(PatientAllergiesCodec.decodeResult(nil), .absent)
        XCTAssertEqual(PatientAllergiesCodec.decodeResult("[]"), .absent)
        for invalid in ["Allergia nelle note", "ENC:corrupt:value", "{}", #"[{"reaction":"Orticaria"}]"#,
                        #"[{"substance":" "}]"#, #"[{"substance":"Amoxicillina","severity":"unknown"}]"#] {
            XCTAssertEqual(PatientAllergiesCodec.decodeResult(invalid), .unreadable)
        }
    }

    func testArchiveDetailDecryptsJSONStringFieldsAndHidesUnreadableValues() throws {
        let reason = try XCTUnwrap(CryptoService.encryptField(CryptoService.jsonEncode("other")!, masterKey: key))
        let note = try XCTUnwrap(CryptoService.encryptField(CryptoService.jsonEncode("Trasferimento sintetico")!, masterKey: key))
        let raw = detail(address: nil, diagnoses: nil, notes: nil, archiveReason: reason, archiveNote: note)
        let decrypted = PatientFieldCrypto.decryptDetail(raw, masterKey: key)
        XCTAssertEqual(decrypted.archiveReason, "other")
        XCTAssertEqual(decrypted.archiveNote, "Trasferimento sintetico")
        for unavailableKey in [nil, SymmetricKey(data: Data(repeating: 9, count: 32))] {
            let hidden = PatientFieldCrypto.decryptDetail(raw, masterKey: unavailableKey)
            XCTAssertNil(hidden.archiveReason)
            XCTAssertNil(hidden.archiveNote)
            XCTAssertEqual(PatientFieldCrypto.resolveStringField(raw.archiveReason, masterKey: unavailableKey), .locked(ciphertext: reason))
        }
        XCTAssertEqual(PatientFieldCrypto.decryptDetail(
            detail(address: nil, diagnoses: nil, notes: nil, archiveReason: "future_reason", archiveNote: "Nota storica"),
            masterKey: key).archiveReason, "future_reason")
    }

    func testDecryptStringFieldDecryptsEncAndUnwrapsJson() {
        XCTAssertEqual(PatientFieldCrypto.decryptStringField(encString, masterKey: key), "Referto: quadro stabile")
    }

    func testPlaintextStringFieldPassesThrough() {
        XCTAssertEqual(PatientFieldCrypto.decryptStringField("Via Demo 1", masterKey: key), "Via Demo 1")
    }

    func testEncFieldWithoutKeyIsHidden() {
        XCTAssertNil(PatientFieldCrypto.decryptStringField(encString, masterKey: nil),
                     "ciphertext must never be shown when the key is unavailable")
    }

    func testEditableFieldResolvesAbsentPlaintextAndLockedByteExactly() {
        XCTAssertEqual(PatientFieldCrypto.resolveStringField(nil, masterKey: key), .absent)
        XCTAssertEqual(
            PatientFieldCrypto.resolveStringField("Via Demo 1", masterKey: key),
            .plaintext("Via Demo 1"))

        let wrongKey = SymmetricKey(size: .bits256)
        let locked = PatientFieldCrypto.resolveStringField(encString, masterKey: wrongKey)
        XCTAssertEqual(locked, .locked(ciphertext: encString))
        XCTAssertEqual(
            PatientFieldCrypto.resolveStringField("ENC:corrupt:value", masterKey: key),
            .locked(ciphertext: "ENC:corrupt:value"))
    }

    func testLockedEditableFieldEncodesAsOmit() {
        let wrongKey = SymmetricKey(size: .bits256)
        let locked = PatientFieldCrypto.resolveStringField(encString, masterKey: wrongKey)
        guard case .omit = PatientFieldCrypto.encryptedPatchValue(
            "", original: locked, masterKey: wrongKey) else {
            return XCTFail("locked fields must be omitted")
        }
    }

    func testStructuredFieldRoundTripsArrayJson() {
        let arrayJSON = "[{\"code\":\"E11.9\",\"description\":\"Diabete\",\"system\":\"ICD-10\",\"date\":\"2026-01-01T00:00:00.000Z\"}]"
        let enc = CryptoService.encryptField(arrayJSON, masterKey: key)!
        let decrypted = PatientFieldCrypto.decryptStructuredField(enc, masterKey: key)
        XCTAssertEqual(decrypted, arrayJSON, "a structured field decrypts back to its array JSON")
        // And the codec can parse it.
        XCTAssertEqual(DiagnosesCodec.decode(decrypted).first?.code, "E11.9")
    }

    func testPlaintextStructuredFieldPassesThrough() {
        let arrayJSON = "[{\"code\":\"I10\",\"description\":\"Ipertensione\"}]"
        XCTAssertEqual(PatientFieldCrypto.decryptStructuredField(arrayJSON, masterKey: key), arrayJSON)
    }

    func testDecryptDetailDecryptsEncryptedFieldsAndLeavesPlaintext() {
        let arrayJSON = "[{\"code\":\"E11.9\",\"description\":\"Diabete\",\"system\":\"ICD-10\",\"date\":\"2026-01-01T00:00:00.000Z\"}]"
        let encDiagnoses = CryptoService.encryptField(arrayJSON, masterKey: key)!
        let input = detail(address: "Via Demo 1", diagnoses: encDiagnoses, notes: encString)
        let result = PatientFieldCrypto.decryptDetail(input, masterKey: key)

        XCTAssertEqual(result.firstName, "Xdemo", "non-encrypted fields are untouched")
        XCTAssertEqual(result.taxCode, "ZCSXDM")
        XCTAssertEqual(result.address, "Via Demo 1", "plaintext field stays")
        XCTAssertEqual(result.notes, "Referto: quadro stabile", "ENC string field is decrypted + unwrapped")
        XCTAssertEqual(DiagnosesCodec.decode(result.diagnoses).first?.code, "E11.9", "ENC structured field is decrypted")
    }
}
