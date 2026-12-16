import type { DeterministicCapabilityId, FabricCapabilityDescriptor } from './contract';

const venues = Object.freeze(['local_process', 'home_base'] as const);

function rule(id: DeterministicCapabilityId, operation: FabricCapabilityDescriptor['operation'],
    review: FabricCapabilityDescriptor['review'], entryPoint: string, contractSchema: string | null = null): FabricCapabilityDescriptor {
    return Object.freeze({
        id, class: 'deterministic', operation, authorityPlane: 'clinical_application', dataClass: 'clinical',
        venues, egressProfileId: 'local_only', review, availabilityDisposition: 'available', killSwitch: null, contractSchema, entryPoint,
    });
}

export const DETERMINISTIC_CAPABILITY_DESCRIPTORS: Readonly<Record<DeterministicCapabilityId, FabricCapabilityDescriptor>> = Object.freeze({
    icd_lookup: rule('icd_lookup', 'lookup', 'review_first', 'lib/icd-service.ts'),
    aifa_drug_search: rule('aifa_drug_search', 'lookup', 'review_first', 'lib/aifa-catalog.ts', 'mediflow.aifa-catalog-manifest.v1'),
    service_prescription_matching: rule('service_prescription_matching', 'matching', 'review_first', 'lib/service-prescription-write.ts'),
    evidence_absorption: rule('evidence_absorption', 'extraction', 'review_first', 'lib/domain/documents/evidence-queue-contract.ts', 'mediflow.evidence_queue.v1'),
    patient_open_loops: rule('patient_open_loops', 'projection', 'informational', 'lib/patient-open-loops.ts'),
    fhir_export: rule('fhir_export', 'export', 'informational', 'lib/fhir/bundle-generator.ts'),
    document_classification: rule('document_classification', 'classification', 'review_first', 'lib/domain/documents/document-class-router.ts'),
    document_identity_resolution: rule('document_identity_resolution', 'extraction', 'review_first', 'lib/domain/documents/document-identity-resolution.ts'),
    pii_redaction_layer1: rule('pii_redaction_layer1', 'redaction', 'informational', 'lib/ai-egress-gate.ts'),
    fse_document_validation: rule('fse_document_validation', 'validation', 'informational', 'lib/fse-validate-document.ts'),
    observation_range_classification: rule('observation_range_classification', 'classification', 'informational', 'lib/observation-range.ts'),
});
