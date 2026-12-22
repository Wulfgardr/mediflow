import type { FabricCapabilityDescriptor, GenerativeCapabilityId } from './contract';

const GENERATIVE_VENUES = Object.freeze(['local_process', 'home_base'] as const);
const NO_VENUES = Object.freeze([] as const);

function descriptor(
    id: GenerativeCapabilityId,
    operation: FabricCapabilityDescriptor['operation'],
    policy: Pick<FabricCapabilityDescriptor, 'availabilityDisposition' | 'killSwitch' | 'contractSchema' | 'entryPoint'>,
): FabricCapabilityDescriptor {
    return Object.freeze({
        id,
        class: 'generative',
        operation,
        authorityPlane: 'clinical_application',
        dataClass: 'clinical',
        venues: policy.entryPoint ? GENERATIVE_VENUES : NO_VENUES,
        egressProfileId: 'local_only',
        review: 'review_first',
        ...policy,
    });
}

export const GENERATIVE_CAPABILITY_DESCRIPTORS: Readonly<
    Record<GenerativeCapabilityId, FabricCapabilityDescriptor>
> = Object.freeze({
    patient_insight: descriptor('patient_insight', 'synthesis', {
        availabilityDisposition: 'proposal_only', killSwitch: 'aiPatientInsightKillSwitch',
        contractSchema: 'mediflow.ai.extract.v1', entryPoint: 'lib/ai-providers/fabric/patient-insight-authenticated-preview-production.ts',
    }),
    smart_import: descriptor('smart_import', 'extraction', {
        availabilityDisposition: 'proposal_only', killSwitch: 'aiSmartImportKillSwitch',
        contractSchema: 'mediflow.ai.extract.v1', entryPoint: 'lib/security/server-session-authenticated-smart-import-preview-production.ts',
    }),
    document_synthesis: descriptor('document_synthesis', 'synthesis', {
        availabilityDisposition: 'proposal_only', killSwitch: 'aiDocumentSynthesisKillSwitch',
        contractSchema: 'mediflow.ai.extract.v1', entryPoint: 'lib/ai-providers/fabric/document-synthesis-production-operation.ts',
    }),
    ocr: descriptor('ocr', 'ocr', {
        availabilityDisposition: 'unavailable', killSwitch: null, contractSchema: null, entryPoint: null,
    }),
    treatment_reasoning: descriptor('treatment_reasoning', 'reasoning', {
        availabilityDisposition: 'unavailable', killSwitch: 'aiTreatmentReasoningKillSwitch', contractSchema: null, entryPoint: null,
    }),
    dossier_step_entries: descriptor('dossier_step_entries', 'extraction', {
        availabilityDisposition: 'proposal_only', killSwitch: null,
        contractSchema: 'mediflow.dossier.step-entries.response.v1', entryPoint: 'lib/ai-providers/fabric/dossier-step-entries-operation.ts',
    }),
    patient_summary_synthesis: descriptor('patient_summary_synthesis', 'synthesis', {
        availabilityDisposition: 'proposal_only', killSwitch: null,
        contractSchema: 'mediflow.patient-summary.synthesis.response.v1', entryPoint: 'lib/ai-providers/fabric/patient-summary-synthesis-operation.ts',
    }),
});
