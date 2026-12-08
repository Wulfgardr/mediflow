import type { DocumentQualityLevel } from '../../db';
import type { ExtractedPatientData } from '../../pdf-service';
import type { SmartImportServicePrescriptionExtraction, TherapySuggestionState } from '../../ai-task-contracts';
import { applyPatientImportDecision, buildPatientImportDecision } from './patient-import-decision';

export type PatientDocumentReviewFieldKey =
    | 'firstName'
    | 'lastName'
    | 'taxCode'
    | 'birthDate'
    | 'address'
    | 'phone'
    | 'notes';

export interface PatientDocumentReviewField {
    key: PatientDocumentReviewFieldKey;
    label: string;
    value: string;
    included: boolean;
    kind: 'text' | 'date' | 'textarea';
    sourceLabel: string;
}

export interface PatientDocumentReviewDiagnosis {
    id: string;
    code: string;
    description: string;
    system: 'ICD-9' | 'ICD-10' | 'ICD-11';
    evidence?: string;
    confidence?: 'high' | 'medium' | 'low';
    blockedReason?: string;
    included: boolean;
}

export interface PatientDocumentReviewMedication {
    id: string;
    drugName: string;
    dosage?: string;
    activePrinciple?: string;
    motivation?: string;
    aic?: string;
    atc?: string;
    confidence?: 'high' | 'medium' | 'low';
    therapyState: TherapySuggestionState;
    matchType: 'catalog' | 'manual' | 'none';
    evidence?: string;
    blockedReason?: string;
    included: boolean;
    sourceLabel: string;
}

export interface PatientDocumentReviewServicePrescription {
    id: string;
    serviceName: string;
    category: SmartImportServicePrescriptionExtraction['category'];
    priority?: string;
    codeSystem?: string;
    serviceCode?: string;
    clinicalQuestion?: string;
    provider?: string;
    prescribedAt?: string;
    requestReference?: string;
    confidence?: SmartImportServicePrescriptionExtraction['confidence'];
    evidence?: string;
    included: boolean;
    sourceLabel: string;
    items?: Array<{
        id: string;
        serviceName: string;
        category?: SmartImportServicePrescriptionExtraction['category'];
        codeSystem?: string;
        serviceCode?: string;
        confidence?: SmartImportServicePrescriptionExtraction['confidence'];
        evidence?: string;
        included: boolean;
    }>;
}

export interface PatientDocumentReviewDraft {
    source: ExtractedPatientData['source'];
    confidence: number;
    sourceLabel: string;
    sourceExcerpt?: string;
    quality?: {
        level: DocumentQualityLevel;
        reason?: string;
    };
    fields: PatientDocumentReviewField[];
    diagnoses: PatientDocumentReviewDiagnosis[];
    medications: PatientDocumentReviewMedication[];
    servicePrescriptions?: PatientDocumentReviewServicePrescription[];
}

export interface ReviewedPatientImportDefaults {
    firstName?: string;
    lastName?: string;
    taxCode?: string;
    birthDate?: Date;
    address?: string;
    phone?: string;
    notes?: string;
    diagnoses?: Array<{
        code: string;
        description: string;
        system: 'ICD-9' | 'ICD-10' | 'ICD-11';
        date: Date;
    }>;
    therapies?: Array<{
        drugName: string;
        dosage: string;
        activePrinciple?: string;
        motivation?: string;
        aic?: string;
        atc?: string;
    }>;
    servicePrescriptions?: Array<{
        serviceName: string;
        category?: SmartImportServicePrescriptionExtraction['category'];
        priority?: string;
        codeSystem?: string;
        serviceCode?: string;
        clinicalQuestion?: string;
        provider?: string;
        prescribedAt?: string;
        requestReference?: string;
        evidence?: string;
        items?: Array<{
            serviceName: string;
            category?: SmartImportServicePrescriptionExtraction['category'];
            codeSystem?: string;
            serviceCode?: string;
            evidence?: string;
        }>;
    }>;
}

export function applyPatientDocumentReview(draft: PatientDocumentReviewDraft): ReviewedPatientImportDefaults {
    return applyPatientImportDecision(buildPatientImportDecision(draft));
}
