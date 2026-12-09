// Decrypts the ENCRYPTED_FIELDS of the clinical sub-resources (lib/db.ts) the same
// way PatientFieldCrypto does for the patient: ENC -> decrypt (+ JSON-unwrap for
// string fields), plaintext (API-direct / test seeds) passes through, and an
// undecryptable ENC value becomes empty/nil so ciphertext is never shown.
import Foundation
import Crypto  // swift-crypto: re-exports CryptoKit on Apple, BoringSSL on Linux/Windows (ADR 0071)

public enum HomeBaseAttachmentCryptoError: LocalizedError, Equatable {
    case attachmentNotOwned([String])
    case invalidSize
    case sealingFailed

    public var errorDescription: String? {
        switch self {
        case .attachmentNotOwned(let ids):
            return "Riferimenti allegato non appartenenti al paziente: \(ids.joined(separator: ", "))"
        case .invalidSize:
            return "La dimensione dell'allegato non puo essere negativa."
        case .sealingFailed:
            return "Cifratura dell'allegato non riuscita."
        }
    }
}

public struct HomeBaseSealedEntryAttachmentReferences: Equatable, Sendable {
    let encodedValue: String?

    public var isClear: Bool { encodedValue == nil }
}

public enum HomeBaseAttachmentReferenceValidator {
    @discardableResult
    public static func validate(
        patientAttachmentIds: Set<String>,
        referencedAttachmentIds: [String]
    ) throws -> [String] {
        let unknown = Array(Set(referencedAttachmentIds).subtracting(patientAttachmentIds)).sorted()
        guard unknown.isEmpty else {
            throw HomeBaseAttachmentCryptoError.attachmentNotOwned(unknown)
        }
        return referencedAttachmentIds
    }
}

public enum ClinicalFieldCrypto {
    private static func string(_ value: String?, _ key: SymmetricKey?) -> String? {
        PatientFieldCrypto.decryptStringField(value, masterKey: key)
    }

    private static func structured(_ value: String?, _ key: SymmetricKey?) -> String? {
        PatientFieldCrypto.decryptStructuredField(value, masterKey: key)
    }

    public static func sealAttachmentCreatePayload(
        name: String,
        path: String,
        data: String,
        type: String,
        size: Int,
        masterKey: SymmetricKey
    ) throws -> HomeBaseAttachmentCreatePayload {
        guard size >= 0 else { throw HomeBaseAttachmentCryptoError.invalidSize }
        return HomeBaseAttachmentCreatePayload(
            name: try sealString(name, masterKey: masterKey),
            path: try sealString(path, masterKey: masterKey),
            data: try sealString(data, masterKey: masterKey),
            type: type,
            size: size
        )
    }

    public static func sealEntryAttachmentReferences(
        patientAttachmentIds: Set<String>,
        referencedAttachmentIds: [String],
        masterKey: SymmetricKey
    ) throws -> HomeBaseSealedEntryAttachmentReferences {
        let validated = try HomeBaseAttachmentReferenceValidator.validate(
            patientAttachmentIds: patientAttachmentIds,
            referencedAttachmentIds: referencedAttachmentIds
        )
        guard !validated.isEmpty else {
            return HomeBaseSealedEntryAttachmentReferences(encodedValue: nil)
        }
        let jsonData = try JSONEncoder().encode(validated)
        guard let json = String(data: jsonData, encoding: .utf8),
              let sealed = CryptoService.encryptField(json, masterKey: masterKey) else {
            throw HomeBaseAttachmentCryptoError.sealingFailed
        }
        return HomeBaseSealedEntryAttachmentReferences(encodedValue: sealed)
    }

    private static func sealString(_ value: String, masterKey: SymmetricKey) throws -> String {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.withoutEscapingSlashes]
        guard let encoded = try? encoder.encode(value),
              let json = String(data: encoded, encoding: .utf8),
              let sealed = CryptoService.encryptField(json, masterKey: masterKey) else {
            throw HomeBaseAttachmentCryptoError.sealingFailed
        }
        return sealed
    }

    /// Undecryptable values still become empty strings — showing ciphertext to a
    /// clinician helps nobody — but the entry now records *that* they were
    /// withheld. Without that record an unreadable visit note was indistinguishable
    /// from a visit with no note, which is a clinical difference the interface has
    /// no right to erase.
    public static func decryptEntry(_ e: HomeBaseEntrySummary, masterKey: SymmetricKey?) -> HomeBaseEntrySummary {
        var locked: LockedClinicalFields = []
        if PatientFieldCrypto.isLocked(e.title, masterKey: masterKey) { locked.insert(.title) }
        if PatientFieldCrypto.isLocked(e.content, masterKey: masterKey) { locked.insert(.content) }
        ReadProofLedger.note(e.id, ["title": e.title, "content": e.content, "metadata": e.metadata, "attachments": e.attachments, "deletionReason": e.deletionReason], masterKey: masterKey)

        return HomeBaseEntrySummary(
            id: e.id, patientId: e.patientId, type: e.type,
            title: string(e.title, masterKey) ?? "",
            date: e.date,
            content: string(e.content, masterKey) ?? "",
            setting: e.setting,
            metadata: structured(e.metadata, masterKey),
            attachments: structured(e.attachments, masterKey),
            deletedAt: e.deletedAt,
            deletionReason: string(e.deletionReason, masterKey),
            version: e.version, createdAt: e.createdAt, updatedAt: e.updatedAt, recordedBy: e.recordedBy,
            lockedFields: locked
        )
    }

    public static func decryptTherapy(_ t: HomeBaseTherapySummary, masterKey: SymmetricKey?) -> HomeBaseTherapySummary {
        ReadProofLedger.note(t.id, ["motivation": t.motivation, "deletionReason": t.deletionReason], masterKey: masterKey)
        return HomeBaseTherapySummary(
            id: t.id, patientId: t.patientId, drugName: t.drugName, aic: t.aic, atc: t.atc,
            activePrinciple: t.activePrinciple, dosage: t.dosage,
            motivation: string(t.motivation, masterKey),
            diagnosisCode: t.diagnosisCode, diagnosisName: t.diagnosisName, status: t.status,
            startDate: t.startDate, endDate: t.endDate, version: t.version,
            createdAt: t.createdAt, updatedAt: t.updatedAt, deletedAt: t.deletedAt,
            deletionReason: string(t.deletionReason, masterKey),
            lockedFields: PatientFieldCrypto.isLocked(t.motivation, masterKey: masterKey) ? .motivation : []
        )
    }

    public static func decryptCheckup(_ c: HomeBaseCheckupSummary, masterKey: SymmetricKey?) -> HomeBaseCheckupSummary {
        ReadProofLedger.note(c.id, ["notes": c.notes, "deletionReason": c.deletionReason], masterKey: masterKey)
        return HomeBaseCheckupSummary(
            id: c.id, patientId: c.patientId, date: c.date, title: c.title,
            notes: string(c.notes, masterKey),
            status: c.status, source: c.source, version: c.version,
            createdAt: c.createdAt, updatedAt: c.updatedAt, deletedAt: c.deletedAt,
            deletionReason: string(c.deletionReason, masterKey),
            lockedFields: PatientFieldCrypto.isLocked(c.notes, masterKey: masterKey) ? .notes : []
        )
    }

    public static func decryptObservation(_ o: HomeBaseObservationSummary, masterKey: SymmetricKey?) -> HomeBaseObservationSummary {
        ReadProofLedger.note(o.id, ["notes": o.notes, "deletionReason": o.deletionReason], masterKey: masterKey)
        return HomeBaseObservationSummary(
            id: o.id, patientId: o.patientId, codeSystem: o.codeSystem, code: o.code,
            display: o.display, unitSystem: o.unitSystem, unitCode: o.unitCode, value: o.value,
            notes: string(o.notes, masterKey),
            observedAt: o.observedAt, source: o.source, version: o.version,
            createdAt: o.createdAt, updatedAt: o.updatedAt, deletedAt: o.deletedAt,
            deletionReason: string(o.deletionReason, masterKey),
            lockedFields: PatientFieldCrypto.isLocked(o.notes, masterKey: masterKey) ? .notes : []
        )
    }

    public static func decryptServicePrescription(_ p: HomeBaseServicePrescriptionSummary, masterKey: SymmetricKey?) -> HomeBaseServicePrescriptionSummary {
        ReadProofLedger.note(p.id, ["serviceName": p.serviceName, "clinicalQuestion": p.clinicalQuestion, "provider": p.provider, "outcomeNote": p.outcomeNote, "requestReference": p.requestReference, "documentRefs": p.documentRefs, "notes": p.notes], masterKey: masterKey)
        return HomeBaseServicePrescriptionSummary(
            id: p.id, patientId: p.patientId, prescribedAt: p.prescribedAt, status: p.status, category: p.category,
            priority: p.priority, codeSystem: p.codeSystem, serviceCode: p.serviceCode,
            serviceName: string(p.serviceName, masterKey) ?? "",
            clinicalQuestion: string(p.clinicalQuestion, masterKey), provider: string(p.provider, masterKey),
            scheduledAt: p.scheduledAt, performedAt: p.performedAt, reportReceivedAt: p.reportReceivedAt,
            outcomeNote: string(p.outcomeNote, masterKey), requestReference: string(p.requestReference, masterKey),
            source: p.source, documentRefs: string(p.documentRefs, masterKey), notes: string(p.notes, masterKey),
            version: p.version, createdAt: p.createdAt, updatedAt: p.updatedAt
        )
    }

    public static func decryptServicePrescriptionItem(_ i: HomeBaseServicePrescriptionItemSummary, masterKey: SymmetricKey?) -> HomeBaseServicePrescriptionItemSummary {
        ReadProofLedger.note(i.id, ["serviceName": i.serviceName, "catalogDisplayName": i.catalogDisplayName, "evidence": i.evidence, "notes": i.notes, "outcomeNote": i.outcomeNote], masterKey: masterKey)
        return HomeBaseServicePrescriptionItemSummary(
            id: i.id, patientId: i.patientId, prescriptionId: i.prescriptionId, ordinal: i.ordinal, status: i.status,
            category: i.category, codeSystem: i.codeSystem, serviceCode: i.serviceCode,
            serviceName: string(i.serviceName, masterKey) ?? "",
            catalogEntryId: i.catalogEntryId, catalogDisplayName: string(i.catalogDisplayName, masterKey), matchStatus: i.matchStatus,
            confidence: i.confidence, evidence: string(i.evidence, masterKey), notes: string(i.notes, masterKey),
            scheduledAt: i.scheduledAt, performedAt: i.performedAt, reportReceivedAt: i.reportReceivedAt,
            outcomeNote: string(i.outcomeNote, masterKey), version: i.version, createdAt: i.createdAt, updatedAt: i.updatedAt
        )
    }

    public static func decryptProstheticPrescription(_ p: HomeBaseProstheticPrescriptionSummary, masterKey: SymmetricKey?) -> HomeBaseProstheticPrescriptionSummary {
        ReadProofLedger.note(p.id, ["description": p.description, "measures": p.measures, "clinicalReason": p.clinicalReason, "regionalPrescriptionId": p.regionalPrescriptionId, "supplier": p.supplier, "collaudoOutcome": p.collaudoOutcome, "documentRefs": p.documentRefs, "notes": p.notes], masterKey: masterKey)
        return HomeBaseProstheticPrescriptionSummary(
            id: p.id, patientId: p.patientId, prescribedAt: p.prescribedAt, status: p.status, category: p.category,
            isoCode: p.isoCode, description: string(p.description, masterKey) ?? "",
            measures: string(p.measures, masterKey), clinicalReason: string(p.clinicalReason, masterKey),
            regionalPrescriptionId: string(p.regionalPrescriptionId, masterKey), supplier: string(p.supplier, masterKey),
            collaudoAt: p.collaudoAt, collaudoOutcome: string(p.collaudoOutcome, masterKey), source: p.source,
            documentRefs: string(p.documentRefs, masterKey), notes: string(p.notes, masterKey),
            version: p.version, createdAt: p.createdAt, updatedAt: p.updatedAt
        )
    }

    // S6 (Wave 5, ADR 0076 Classe A): attachments encrypt name/path/data/
    // summarySnapshot/parseEvidenceArtifactSnapshot (lib/db.ts ENCRYPTED_FIELDS);
    // type/size/ocrQueue*/ocrReplayArtifactSnapshot/createdAt stay plaintext, same
    // as the host (the queue state machine and the size limit both need to read
    // them without the operator key).
    public static func decryptAttachment(_ a: HomeBaseAttachmentSummary, masterKey: SymmetricKey?) -> HomeBaseAttachmentSummary {
        ReadProofLedger.note(a.id, ["name": a.name, "path": a.path, "summarySnapshot": a.summarySnapshot, "parseEvidenceArtifactSnapshot": a.parseEvidenceArtifactSnapshot], masterKey: masterKey)
        return HomeBaseAttachmentSummary(
            id: a.id, patientId: a.patientId,
            name: string(a.name, masterKey) ?? "",
            type: a.type, size: a.size,
            path: string(a.path, masterKey) ?? "",
            summarySnapshot: string(a.summarySnapshot, masterKey),
            parseEvidenceArtifactSnapshot: string(a.parseEvidenceArtifactSnapshot, masterKey),
            ocrQueueState: a.ocrQueueState, ocrQueueReason: a.ocrQueueReason, ocrQueueUpdatedAt: a.ocrQueueUpdatedAt,
            ocrReplayArtifactSnapshot: a.ocrReplayArtifactSnapshot,
            createdAt: a.createdAt,
            currentness: a.currentness
        )
    }

    public static func decryptAttachmentDetail(_ a: HomeBaseAttachmentDetail, masterKey: SymmetricKey?) -> HomeBaseAttachmentDetail {
        ReadProofLedger.note(a.id, ["name": a.name, "path": a.path, "summarySnapshot": a.summarySnapshot, "parseEvidenceArtifactSnapshot": a.parseEvidenceArtifactSnapshot], masterKey: masterKey)
        return HomeBaseAttachmentDetail(
            id: a.id, patientId: a.patientId,
            name: string(a.name, masterKey) ?? "",
            type: a.type, size: a.size,
            path: string(a.path, masterKey) ?? "",
            summarySnapshot: string(a.summarySnapshot, masterKey),
            parseEvidenceArtifactSnapshot: string(a.parseEvidenceArtifactSnapshot, masterKey),
            ocrQueueState: a.ocrQueueState, ocrQueueReason: a.ocrQueueReason, ocrQueueUpdatedAt: a.ocrQueueUpdatedAt,
            ocrReplayArtifactSnapshot: a.ocrReplayArtifactSnapshot,
            createdAt: a.createdAt,
            data: string(a.data, masterKey)
        )
    }
}
