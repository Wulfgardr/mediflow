import type { DeterministicCapabilityId, FabricCapabilityDescriptor } from './contract';

const venues = Object.freeze(['local_process', 'home_base'] as const);

function rule({ id, operation, review, entryPoint, contractSchema = null }: Pick<FabricCapabilityDescriptor, 'operation' | 'review' | 'entryPoint'> &
    { id: DeterministicCapabilityId; contractSchema?: string | null }): FabricCapabilityDescriptor {
    return Object.freeze({
        id, class: 'deterministic', operation, authorityPlane: 'clinical_application', dataClass: 'clinical',
        venues, egressProfileId: 'local_only', review, availabilityDisposition: 'available', killSwitch: null, contractSchema, entryPoint,
    });
}

export const DETERMINISTIC_CAPABILITY_DESCRIPTORS: Readonly<Record<DeterministicCapabilityId, FabricCapabilityDescriptor>> = Object.freeze({
    icd_lookup: rule({ id: 'icd_lookup', operation: 'lookup', review: 'review_first', entryPoint: 'lib/icd-service.ts' }),
    aifa_drug_search: rule({ id: 'aifa_drug_search', operation: 'lookup', review: 'review_first', entryPoint: 'lib/aifa-catalog.ts', contractSchema: 'mediflow.aifa-catalog-manifest.v1' }),
    service_prescription_matching: rule({ id: 'service_prescription_matching', operation: 'matching', review: 'review_first', entryPoint: 'lib/service-prescription-write.ts' }),
    evidence_absorption: rule({ id: 'evidence_absorption', operation: 'extraction', review: 'review_first', entryPoint: 'lib/domain/documents/evidence-queue-contract.ts', contractSchema: 'mediflow.evidence_queue.v1' }),
    patient_open_loops: rule({ id: 'patient_open_loops', operation: 'projection', review: 'informational', entryPoint: 'lib/patient-open-loops.ts' }),
    fhir_export: rule({ id: 'fhir_export', operation: 'export', review: 'informational', entryPoint: 'lib/fhir/bundle-generator.ts' }),
    document_classification: rule({ id: 'document_classification', operation: 'classification', review: 'review_first', entryPoint: 'lib/domain/documents/document-class-router.ts' }),
    document_identity_resolution: rule({ id: 'document_identity_resolution', operation: 'extraction', review: 'review_first', entryPoint: 'lib/domain/documents/document-identity-resolution.ts' }),
    pii_redaction_layer1: rule({ id: 'pii_redaction_layer1', operation: 'redaction', review: 'informational', entryPoint: 'lib/ai-egress-gate.ts' }),
    fse_document_validation: rule({ id: 'fse_document_validation', operation: 'validation', review: 'informational', entryPoint: 'lib/fse-validate-document.ts' }),
    observation_range_classification: rule({ id: 'observation_range_classification', operation: 'classification', review: 'informational', entryPoint: 'lib/observation-range.ts' }),
});
