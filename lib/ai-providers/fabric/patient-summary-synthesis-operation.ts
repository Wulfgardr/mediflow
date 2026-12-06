import type { SummaryContext } from '../../patient-summary-context';
import {
    buildPatientSummarySynthesisRequest, parsePatientSummarySynthesisResponse,
    type PatientSummarySynthesisLimits, type PatientSummarySynthesisMoment, type PatientSummarySynthesisParseError,
    type PatientSummarySynthesisRequest,
} from '../../patient-summary-synthesis-contract';
import { patientSummarySynthesisPrompt } from '../../patient-summary-synthesis-prompt';
import { verifyPatientSummarySynthesis, type PatientSummarySynthesisVerification } from '../../patient-summary-synthesis-verifier';
import type { LocalProviderResolution } from '../registry';
import type { FabricExecutionPolicy, FabricProvenanceRecord, FabricResolutionReceipt } from './contract';
import { GENERATIVE_CAPABILITY_DESCRIPTORS } from './generative-catalog';
import { buildProvenanceRecord, resolveFabricCapabilityWithHostResolution } from './resolver';

export const PATIENT_SUMMARY_SYNTHESIS_MAX_TOKENS = 2_048;
export const PATIENT_SUMMARY_SYNTHESIS_CONTEXT_TOKENS = 16_384;

export type PatientSummarySynthesisOperationInput = Readonly<{
    requestId: string;
    context: SummaryContext;
    sourceSignature: string;
    moment: PatientSummarySynthesisMoment;
    limits?: PatientSummarySynthesisLimits;
    signal?: AbortSignal;
}>;

export type PatientSummarySynthesisOperationDependencies = Readonly<{
    readLaneEnabled: () => boolean | Promise<boolean>;
    hostResolution: () => LocalProviderResolution;
    currentSignature: () => string | Promise<string>;
    clock?: () => number;
}>;

type Traced = Readonly<{ receipt: FabricResolutionReceipt; provenance: FabricProvenanceRecord; request: PatientSummarySynthesisRequest }>;

export type PatientSummarySynthesisOperationOutcome =
    | Readonly<{ kind: 'lane_disabled' }>
    | Readonly<{ kind: 'abstained'; reason: 'no_lines' | 'too_large' | 'limits_invalid' }>
    | (Traced & Readonly<{ kind: 'provider_failed'; elapsedMs: number }>)
    | (Traced & Readonly<{ kind: 'response_invalid'; error: PatientSummarySynthesisParseError; elapsedMs: number }>)
    | (Traced & Readonly<{ kind: 'verified'; verification: PatientSummarySynthesisVerification; elapsedMs: number }>);

const descriptor = GENERATIVE_CAPABILITY_DESCRIPTORS.patient_summary_synthesis;

function executionPolicy(requestId: string): FabricExecutionPolicy {
    return Object.freeze({
        schemaVersion: 'mediflow.ai.execution-policy.v1',
        requestId,
        capability: descriptor.id,
        authorityPlane: 'clinical_application',
        operation: descriptor.operation,
        dataClass: descriptor.dataClass,
        allowedVenues: descriptor.venues,
        egressProfileId: descriptor.egressProfileId,
        consentRef: null,
        retention: 'not_persisted',
        review: descriptor.review,
        provenanceRequired: true,
        fallback: 'none',
    });
}

export async function runPatientSummarySynthesisOperation(
    dependencies: PatientSummarySynthesisOperationDependencies,
    input: PatientSummarySynthesisOperationInput,
): Promise<PatientSummarySynthesisOperationOutcome> {
    if (await dependencies.readLaneEnabled() !== true) return { kind: 'lane_disabled' };
    const built = buildPatientSummarySynthesisRequest(input.context, {
        sourceSignature: input.sourceSignature, moment: input.moment, ...(input.limits ? { limits: input.limits } : {}),
    });
    if (built.kind === 'abstained') return built;
    const resolution = resolveFabricCapabilityWithHostResolution(executionPolicy(input.requestId), {
        descriptor, venue: 'local_process', generative: dependencies.hostResolution(),
    });
    const traced: Traced = {
        receipt: resolution.receipt,
        provenance: buildProvenanceRecord(resolution, ['context_minimization', 'envelope_validation']),
        request: built.request,
    };
    const clock = dependencies.clock ?? Date.now;
    const started = clock();
    let content: string;
    try {
        const result = await resolution.generative!.adapter.chat(
            [{ role: 'user', content: patientSummarySynthesisPrompt(built.request) }],
            input.signal,
            PATIENT_SUMMARY_SYNTHESIS_MAX_TOKENS,
            { responseFormat: 'patient_summary_synthesis', numCtx: PATIENT_SUMMARY_SYNTHESIS_CONTEXT_TOKENS },
        );
        content = result.content;
    } catch {
        return { ...traced, kind: 'provider_failed', elapsedMs: clock() - started };
    }
    const elapsedMs = clock() - started;
    const parsed = parsePatientSummarySynthesisResponse(content);
    if (!parsed.ok) return { ...traced, kind: 'response_invalid', error: parsed.error, elapsedMs };
    const verification = verifyPatientSummarySynthesis({
        request: built.request, response: parsed.response, currentSignature: await dependencies.currentSignature(),
    });
    return { ...traced, kind: 'verified', verification, elapsedMs };
}
