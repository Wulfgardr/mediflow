import type { FabricCapabilityDescriptor, GenerativeCapabilityId } from './contract';

const GENERATIVE_VENUES = Object.freeze(['local_process', 'home_base'] as const);
const NO_VENUES = Object.freeze([] as const);

function descriptor(
    id: GenerativeCapabilityId,
    operation: FabricCapabilityDescriptor['operation'],
    availabilityDisposition: FabricCapabilityDescriptor['availabilityDisposition'],
    killSwitch: string,
    contractSchema: string | null,
    entryPoint: string,
): FabricCapabilityDescriptor {
    return Object.freeze({
        id,
        class: 'generative',
        operation,
        authorityPlane: 'clinical_application',
        dataClass: 'clinical',
        venues: GENERATIVE_VENUES,
        egressProfileId: 'local_only',
        review: 'review_first',
        availabilityDisposition,
        killSwitch,
        contractSchema,
        entryPoint,
    });
}

export const GENERATIVE_CAPABILITY_DESCRIPTORS: Readonly<
    Record<GenerativeCapabilityId, FabricCapabilityDescriptor>
> = Object.freeze({
    patient_insight: descriptor('patient_insight', 'synthesis', 'proposal_only', 'aiPatientInsightKillSwitch',
        'mediflow.ai.extract.v1', 'app/api/ai/patient-insight/preview/route.ts'),
    smart_import: descriptor('smart_import', 'extraction', 'proposal_only', 'aiSmartImportKillSwitch',
        'mediflow.ai.extract.v1', 'app/api/ai/smart-import/preview/route.ts'),
    document_synthesis: descriptor('document_synthesis', 'synthesis', 'proposal_only', 'aiDocumentSynthesisKillSwitch',
        'mediflow.ai.extract.v1', 'app/api/ai/document-synthesis/preview/route.ts'),
    ocr: Object.freeze({
        id: 'ocr',
        class: 'generative',
        operation: 'ocr',
        authorityPlane: 'clinical_application',
        dataClass: 'clinical',
        venues: NO_VENUES,
        egressProfileId: 'local_only',
        review: 'review_first',
        availabilityDisposition: 'unavailable',
        killSwitch: null,
        contractSchema: null,
        entryPoint: null,
    }),
    treatment_reasoning: Object.freeze({
        id: 'treatment_reasoning',
        class: 'generative',
        operation: 'reasoning',
        authorityPlane: 'clinical_application',
        dataClass: 'clinical',
        venues: NO_VENUES,
        egressProfileId: 'local_only',
        review: 'review_first',
        availabilityDisposition: 'unavailable',
        killSwitch: 'aiTreatmentReasoningKillSwitch',
        contractSchema: 'mediflow.treatment_reasoning.v1',
        entryPoint: null,
    }),
    dossier_step_entries: Object.freeze({
        id: 'dossier_step_entries',
        class: 'generative',
        operation: 'extraction',
        authorityPlane: 'clinical_application',
        dataClass: 'clinical',
        venues: GENERATIVE_VENUES,
        egressProfileId: 'local_only',
        review: 'review_first',
        availabilityDisposition: 'proposal_only',
        killSwitch: null,
        contractSchema: 'mediflow.dossier.step-entries.response.v1',
        entryPoint: 'lib/ai-providers/fabric/dossier-step-entries-operation.ts',
    }),
    patient_summary_synthesis: Object.freeze({
        id: 'patient_summary_synthesis',
        class: 'generative',
        operation: 'synthesis',
        authorityPlane: 'clinical_application',
        dataClass: 'clinical',
        venues: GENERATIVE_VENUES,
        egressProfileId: 'local_only',
        review: 'review_first',
        availabilityDisposition: 'proposal_only',
        killSwitch: null,
        contractSchema: 'mediflow.patient-summary.synthesis.response.v1',
        entryPoint: 'lib/ai-providers/fabric/patient-summary-synthesis-operation.ts',
    }),
});
