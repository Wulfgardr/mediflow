import {
    buildDossierStepEntriesRequest, parseDossierStepEntriesResponse,
    type DossierStepEntriesParseError, type DossierStepEntriesRequest,
} from '../../domain/documents/dossier-step-entries-contract';
import { dossierStepEntriesPrompt } from '../../domain/documents/dossier-step-entries-prompt';
import { verifyDossierStepEntries, type DossierStepEntriesVerification } from '../../domain/documents/dossier-step-entries-verifier';
import type { DossierStepMap } from '../../domain/documents/dossier-step-map';
import type { LocalProviderResolution } from '../registry';
import type { FabricExecutionPolicy, FabricProvenanceRecord, FabricResolutionReceipt } from './contract';
import { GENERATIVE_CAPABILITY_DESCRIPTORS } from './generative-catalog';
import { buildProvenanceRecord, resolveFabricCapabilityWithHostResolution } from './resolver';

export const DOSSIER_STEP_ENTRIES_MAX_TOKENS = 8_192;
export const DOSSIER_STEP_ENTRIES_CONTEXT_TOKENS = 32_768;

export type DossierStepEntriesOperationInput = Readonly<{
    requestId: string;
    currentSourceSha256: string;
    map: DossierStepMap;
    documentType?: string | null;
    verifiedDocumentDate?: string | null;
    signal?: AbortSignal;
}>;

export type DossierStepEntriesOperationDependencies = Readonly<{
    readLaneEnabled: () => boolean | Promise<boolean>;
    hostResolution: () => LocalProviderResolution;
    clock?: () => number;
}>;

type Traced = Readonly<{ receipt: FabricResolutionReceipt; provenance: FabricProvenanceRecord; request: DossierStepEntriesRequest }>;

export type DossierStepEntriesOperationOutcome =
    | Readonly<{ kind: 'lane_disabled' }>
    | Readonly<{ kind: 'abstained'; reason: 'map_unavailable' | 'no_steps' | 'too_large' | 'map_not_current' }>
    | (Traced & Readonly<{ kind: 'provider_failed'; elapsedMs: number }>)
    | (Traced & Readonly<{ kind: 'response_invalid'; error: DossierStepEntriesParseError; elapsedMs: number }>)
    | (Traced & Readonly<{ kind: 'verified'; verification: DossierStepEntriesVerification; elapsedMs: number }>);

const descriptor = GENERATIVE_CAPABILITY_DESCRIPTORS.dossier_step_entries;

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

export async function runDossierStepEntriesOperation(
    dependencies: DossierStepEntriesOperationDependencies,
    input: DossierStepEntriesOperationInput,
): Promise<DossierStepEntriesOperationOutcome> {
    if (await dependencies.readLaneEnabled() !== true) return { kind: 'lane_disabled' };
    if (input.map.sourceSha256 !== input.currentSourceSha256) return { kind: 'abstained', reason: 'map_not_current' };
    const built = buildDossierStepEntriesRequest(input.map, {
        documentType: input.documentType ?? null,
        verifiedDocumentDate: input.verifiedDocumentDate ?? null,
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
            [{ role: 'user', content: dossierStepEntriesPrompt(built.request) }],
            input.signal,
            DOSSIER_STEP_ENTRIES_MAX_TOKENS,
            { responseFormat: 'dossier_step_entries', numCtx: DOSSIER_STEP_ENTRIES_CONTEXT_TOKENS },
        );
        content = result.content;
    } catch {
        return { ...traced, kind: 'provider_failed', elapsedMs: clock() - started };
    }
    const elapsedMs = clock() - started;
    const parsed = parseDossierStepEntriesResponse(content);
    if (!parsed.ok) return { ...traced, kind: 'response_invalid', error: parsed.error, elapsedMs };
    const verification = verifyDossierStepEntries({
        map: input.map,
        currentSourceSha256: input.currentSourceSha256,
        response: parsed.response,
        verifiedDocumentDate: built.request.documentDate,
    });
    return { ...traced, kind: 'verified', verification, elapsedMs };
}
