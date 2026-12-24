export type DocumentDecisionClassification =
    | 'identity_document'
    | 'medication_prescription'
    | 'specialist_service_prescription'
    | 'lab_prescription'
    | 'imaging_prescription'
    | 'screening_prescription_or_invitation'
    | 'specialist_report'
    | 'visit_transcript'
    | 'lab_report'
    | 'imaging_report'
    | 'exemption_document'
    | 'prosthetic_prescription'
    | 'administrative'
    | 'mute_or_scanned'
    | 'unknown';

export type DocumentDecisionConfidence = 'high' | 'medium' | 'low' | 'blocked';

export type DocumentDecisionIdentityRole =
    | 'patient_cf'
    | 'physician_cf'
    | 'prescriber_cf'
    | 'operator_cf'
    | 'facility_tax_code'
    | 'unknown_cf';

export interface DocumentDecisionEvidenceRef {
    id: string;
    sourceId: string;
    page?: number;
    sectionId?: string;
    fieldPath?: string;
    snippet: string;
}

export interface DocumentDecisionTaxCodeRole {
    identifierType?: import('../../patient-identity').PatientIdentifierType;
    value: string;
    role: DocumentDecisionIdentityRole;
    confidence: DocumentDecisionConfidence;
    evidenceRefs: string[];
}

export function createDocumentDecisionEvidenceRef(
    id: string,
    snippet: string,
    sourceId = 'document',
): DocumentDecisionEvidenceRef {
    return {
        id,
        sourceId,
        snippet,
    };
}
