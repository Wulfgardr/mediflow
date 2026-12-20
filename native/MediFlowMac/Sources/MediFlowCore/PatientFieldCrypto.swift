import Foundation
import Crypto  // swift-crypto: re-exports CryptoKit on Apple, BoringSSL on Linux/Windows (ADR 0071)

public enum PatientFieldCrypto {
    private static let lockedPlaceholders: Set<String> = [
        "[LOCKED DATA]",
        "Contenuto cifrato non leggibile con la chiave di questa sessione."
    ]

    public enum EditableField: Equatable, Sendable {
        case absent
        case plaintext(String)
        case locked(ciphertext: String)

        fileprivate var readable: String? {
            if case .plaintext(let text) = self { return text }
            return nil
        }

        public var isLocked: Bool {
            if case .locked = self { return true }
            return false
        }
    }

    public static func resolveStringField(_ value: String?, masterKey: SymmetricKey?) -> EditableField {
        resolveField(value, masterKey: masterKey) { CryptoService.jsonDecodeString($0) ?? $0 }
    }

    public static func resolveStructuredField(_ value: String?, masterKey: SymmetricKey?) -> EditableField {
        resolveField(value, masterKey: masterKey) { $0 }
    }

    public static func isLocked(_ value: String?, masterKey: SymmetricKey?) -> Bool {
        resolveStringField(value, masterKey: masterKey).isLocked
    }

    package static func isLockedPlaceholder(_ text: String) -> Bool {
        lockedPlaceholders.contains(text.trimmingCharacters(in: .whitespacesAndNewlines))
    }

    public static func decryptStringField(_ value: String?, masterKey: SymmetricKey?) -> String? {
        resolveStringField(value, masterKey: masterKey).readable
    }

    public static func decryptStructuredField(_ value: String?, masterKey: SymmetricKey?) -> String? {
        resolveStructuredField(value, masterKey: masterKey).readable
    }

    /// Return a copy of the summary with its ENCRYPTED_FIELDS decrypted. With no
    /// master key, ENC values become nil (hidden) and plaintext stays visible.
    public static func decryptSummary(_ summary: HomeBasePatientSummary, masterKey: SymmetricKey?) -> HomeBasePatientSummary {
        ReadProofLedger.note(summary.id, ["deletionReason": summary.deletionReason, "diagnoses": summary.diagnoses], masterKey: masterKey)
        return HomeBasePatientSummary(
            id: summary.id,
            firstName: summary.firstName,
            lastName: summary.lastName,
            birthDate: summary.birthDate,
            taxCode: summary.taxCode,
            isAdi: summary.isAdi,
            isArchived: summary.isArchived,
            version: summary.version,
            updatedAt: summary.updatedAt,
            deletedAt: summary.deletedAt,
            deletionReason: decryptStringField(summary.deletionReason, masterKey: masterKey),
            diagnoses: decryptStructuredField(summary.diagnoses, masterKey: masterKey),
            identifierType: summary.identifierType, birthDatePrecision: summary.birthDatePrecision, birthYear: summary.birthYear
        )
    }

    /// Return a copy of the detail with its ENCRYPTED_FIELDS decrypted. With no
    /// master key, ENC values become nil (hidden) and plaintext stays visible.
    public static func decryptDetail(_ detail: HomeBasePatientDetail, masterKey: SymmetricKey?) -> HomeBasePatientDetail {
        ReadProofLedger.note(detail.id, ["address": detail.address, "phone": detail.phone, "caregiver": detail.caregiver, "exemptions": detail.exemptions, "diagnoses": detail.diagnoses, "statusReason": detail.statusReason, "notes": detail.notes, "aiSummary": detail.aiSummary, "documentInsights": detail.documentInsights, "deletionReason": detail.deletionReason, "archiveReason": detail.archiveReason, "archiveNote": detail.archiveNote, "allergies": detail.allergies], masterKey: masterKey)
        return HomeBasePatientDetail(
            id: detail.id,
            firstName: detail.firstName,
            lastName: detail.lastName,
            birthDate: detail.birthDate,
            taxCode: detail.taxCode,
            address: decryptStringField(detail.address, masterKey: masterKey),
            phone: decryptStringField(detail.phone, masterKey: masterKey),
            caregiver: decryptStringField(detail.caregiver, masterKey: masterKey),
            exemptions: decryptStructuredField(detail.exemptions, masterKey: masterKey),
            diagnoses: decryptStructuredField(detail.diagnoses, masterKey: masterKey),
            monitoringProfile: detail.monitoringProfile,
            statusReason: decryptStringField(detail.statusReason, masterKey: masterKey),
            notes: decryptStringField(detail.notes, masterKey: masterKey),
            aiSummary: decryptStringField(detail.aiSummary, masterKey: masterKey),
            documentInsights: decryptStringField(detail.documentInsights, masterKey: masterKey),
            isAdi: detail.isAdi,
            isArchived: detail.isArchived,
            version: detail.version,
            ambulatoryId: detail.ambulatoryId,
            createdAt: detail.createdAt,
            updatedAt: detail.updatedAt,
            deletedAt: detail.deletedAt,
            deletionReason: decryptStringField(detail.deletionReason, masterKey: masterKey),
            // archive provenance is sealed JSON-string data, like notes.
            archiveReason: decryptStringField(detail.archiveReason, masterKey: masterKey),
            archiveNote: decryptStringField(detail.archiveNote, masterKey: masterKey),
            identifierType: detail.identifierType, birthDatePrecision: detail.birthDatePrecision, birthYear: detail.birthYear,
            allergies: decryptStructuredField(detail.allergies, masterKey: masterKey)
        )
    }

    public static func encryptedPatchValue(
        _ plaintext: String?, original: EditableField, masterKey: SymmetricKey, structured: Bool = false
    ) -> PatchValue<String> {
        guard !original.isLocked else { return .omit }
        guard let plaintext, !plaintext.isEmpty else { return .null }
        let value = structured ? plaintext : (CryptoService.jsonEncode(plaintext) ?? "")
        guard !value.isEmpty, let encrypted = CryptoService.encryptField(value, masterKey: masterKey) else {
            return .omit
        }
        return .value(encrypted)
    }

    private static func resolveField(
        _ value: String?, masterKey: SymmetricKey?, transform: (String) -> String
    ) -> EditableField {
        guard let value else { return .absent }
        let text: String
        if CryptoService.isCiphertext(value) {
            guard let masterKey, let decrypted = CryptoService.decryptField(value, masterKey: masterKey) else {
                return .locked(ciphertext: value)
            }
            text = transform(decrypted)
        } else {
            text = value
        }
        return isLockedPlaceholder(text) ? .locked(ciphertext: value) : .plaintext(text)
    }
}
