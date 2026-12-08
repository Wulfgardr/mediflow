import 'server-only';
import { isOrdinaryFunctionSelected, executeOwnedOrdinaryProfile, ordinaryResultMetadata } from '../../chatgpt-product/ordinary-flow';
import { validateGenerativeJson } from '../../ai-providers/generative-json-validation';
import { createSmartImportOrdinaryTaskProfile } from '../../chatgpt-execution/ordinary-task-profile';
import type { OrdinaryRemoteReceipt, OrdinaryRemoteProvenance } from '../../chatgpt-product/ordinary-wire';
import { randomBytes } from 'node:crypto';
import type { SmartImportProjection } from '../../smart-import-projection';
import { readHostKillSwitchDenial, resolveHostLocalClinicalRoute, type HostLocalClinicalRouteDependencies } from '../../ai-providers/fabric/host-local-clinical-route';
import { runLocalGenerationAttempts } from '../../ai-providers/fabric/local-generation-attempts';
import { buildProvenanceRecord } from '../../ai-providers/fabric/resolver';
import type { FabricProvenanceRecord, FabricResolutionReceipt } from '../../ai-providers/fabric/contract';
import type { PatientSmartImportHostKillSwitchResult } from './patient-smart-import-host-kill-switch';
import {
    buildPatientSmartImportCapabilityPrompt,
    parsePatientSmartImportCapabilityProposal,
    smartImportResponseTokenLimit,
    type PatientSmartImportCapabilityProposal,
} from './patient-smart-import-capability-contract';
export type PatientSmartImportHostDenialCode =
    | 'input_invalid' | 'kill_switch_disabled' | 'kill_switch_unavailable'
    | 'projection_unavailable' | 'lifecycle_missing' | 'lifecycle_corrupt' | 'lifecycle_unavailable'
    | 'provider_binding_denied' | 'provider_unready' | 'model_unavailable' | 'fabric_denied' | 'source_invalid';
export type PatientSmartImportHostFailureCode = 'provider_failed' | 'proposal_invalid' | 'response_truncated';
type Common = Readonly<{ writesPerformed: 0; apply: 'denied' }>;
export type PatientSmartImportHostCapabilityResult =
    | (Common & Readonly<{ status: 'available'; code: null; proposal: PatientSmartImportCapabilityProposal;
        receipt: FabricResolutionReceipt | OrdinaryRemoteReceipt; provenance: FabricProvenanceRecord | OrdinaryRemoteProvenance; reviewRef: string }>)
    | (Common & Readonly<{ status: 'denied'; code: PatientSmartImportHostDenialCode; proposal: null;
        receipt: null; provenance: null; reviewRef: null }>)
    | (Common & Readonly<{ status: 'failed'; code: PatientSmartImportHostFailureCode; proposal: null;
        receipt: FabricResolutionReceipt | OrdinaryRemoteReceipt; provenance: FabricProvenanceRecord | OrdinaryRemoteProvenance; reviewRef: null }>);
type Sources = Readonly<{ clock: () => unknown; entropy: () => unknown }>;
type Dependencies = HostLocalClinicalRouteDependencies & Readonly<{
    killSwitch: Readonly<{ read(): Promise<PatientSmartImportHostKillSwitchResult> }>;
    broker: Readonly<{ consume(input: Readonly<{ handle: string; capability: 'smart_import'; requestId: string }>): SmartImportProjection }>;
    sources?: Sources;
}>;
const productionSources: Sources = Object.freeze({
    clock: () => new Date().toISOString(),
    entropy: () => randomBytes(16),
});
const common = Object.freeze({ writesPerformed: 0 as const, apply: 'denied' as const });
function deny(code: PatientSmartImportHostDenialCode): PatientSmartImportHostCapabilityResult {
    return Object.freeze({ ...common, status: 'denied', code, proposal: null, receipt: null, provenance: null, reviewRef: null });
}
function failed(code: PatientSmartImportHostFailureCode, receipt: FabricResolutionReceipt,
    provenance: FabricProvenanceRecord): PatientSmartImportHostCapabilityResult {
    return Object.freeze({ ...common, status: 'failed', code, proposal: null, receipt, provenance, reviewRef: null });
}
function input(value: unknown): Readonly<{ handle: string; requestId: string }> | null {
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype) return null;
    const keys = Reflect.ownKeys(value);
    if (keys.length !== 2 || !keys.includes('handle') || !keys.includes('requestId')) return null;
    const handle = Object.getOwnPropertyDescriptor(value, 'handle');
    const requestId = Object.getOwnPropertyDescriptor(value, 'requestId');
    if (!handle || !('value' in handle) || typeof handle.value !== 'string' || !/^prj_[0-9a-f]{32}$/u.test(handle.value)
        || !requestId || !('value' in requestId) || typeof requestId.value !== 'string'
        || !/^[A-Za-z][A-Za-z0-9._:-]{15,159}$/u.test(requestId.value)) return null;
    return Object.freeze({ handle: handle.value, requestId: requestId.value });
}
function reviewRef(sources: Sources): string {
    const bytes = sources.entropy();
    if (!(bytes instanceof Uint8Array) || bytes.byteLength < 16) throw new Error('invalid');
    return `review_${Array.from(bytes.slice(0, 16), (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}
function timestamp(sources: Sources): string {
    const value = sources.clock();
    if (typeof value !== 'string' || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString() !== value) throw new Error('invalid');
    return value;
}
export function createPatientSmartImportHostCapability(dependencies: Dependencies) {
    const sources = dependencies.sources ?? productionSources;
    async function permissionDenial() {
        const denial = await readHostKillSwitchDenial(() => dependencies.killSwitch.read());
        return denial ? deny(denial.code) : null;
    }
    return Object.freeze({
        async preview(value: unknown): Promise<PatientSmartImportHostCapabilityResult> {
            const request = input(value);
            if (!request) return deny('input_invalid');
            const killSwitchDenied = await permissionDenial(); if (killSwitchDenied) return killSwitchDenied;
            let projection: SmartImportProjection;
            try { projection = dependencies.broker.consume({ ...request, capability: 'smart_import' }); }
            catch { return deny('projection_unavailable'); }
            if (isOrdinaryFunctionSelected('smart_import')) {
                const generatedAt = timestamp(sources);
                const result = await executeOwnedOrdinaryProfile('smart_import', createSmartImportOrdinaryTaskProfile({ projection, generatedAt }), () => true);
                const denied = await permissionDenial(); if (denied) return denied;
                return Object.freeze({ ...common, status: 'available', code: null,
                    proposal: result.output as PatientSmartImportCapabilityProposal, ...ordinaryResultMetadata(result), reviewRef: reviewRef(sources) });
            }
            const route = await resolveHostLocalClinicalRoute(dependencies, 'smart_import', request.requestId);
            if (route.status !== 'resolved') return deny(route.code);
            const { resolution: routedResolution, binding: routedBinding } = route;
            const receipt = routedResolution.receipt;
            let generatedAt: string;
            let correlation: string;
            try { generatedAt = timestamp(sources); correlation = reviewRef(sources); }
            catch { return deny('source_invalid'); }
            let provenance: FabricProvenanceRecord;
            let prompt: string;
            try {
                provenance = buildProvenanceRecord(routedResolution, ['context_minimization', 'envelope_validation']);
                prompt = buildPatientSmartImportCapabilityPrompt(projection);
            } catch { return deny('fabric_denied'); }

            // Come il Quadro paziente: stesso prompt e stessa proiezione gia' consumata dal broker,
            // al massimo un secondo tentativo e solo sul modello locale.
            const outcome = await runLocalGenerationAttempts<PatientSmartImportCapabilityProposal, PatientSmartImportHostCapabilityResult>({
                venue: receipt.venue,
                attempt: async () => {
                    let response: string;
                    try {
                        // sourceId nello schema e' un enum delle fonti di questo prompt (ADR 0012); il controllo resta sotto.
                        const providerResult = await routedBinding.adapter.chat(
                            [{ role: 'user', content: prompt }], undefined, smartImportResponseTokenLimit(prompt),
                            { responseFormat: 'smart_import', sourceIds: projection.sources.map(({ id }) => id) },
                        );
                        if (typeof providerResult.content !== 'string') throw new Error('invalid');
                        // Una risposta tagliata dal tetto di token non si pubblica, anche se per caso fosse leggibile.
                        if (providerResult.stats?.truncated === true) return Object.freeze({ status: 'rejected', reason: 'truncated' });
                        response = providerResult.content;
                    } catch { return Object.freeze({ status: 'provider_failed' }); }
                    try {
                        validateGenerativeJson('smart_import', response);
                        return Object.freeze({ status: 'accepted', value: parsePatientSmartImportCapabilityProposal(response, projection, generatedAt) });
                    } catch { return Object.freeze({ status: 'rejected', reason: 'invalid' }); }
                },
                // Prima del secondo tentativo si rilegge il consenso (kill switch).
                between: permissionDenial,
            });
            if (outcome.status === 'stopped') return outcome.stop;
            if (outcome.status === 'provider_failed') return failed('provider_failed', receipt, provenance);
            // Decide l'ultimo tentativo, come proposal_unfaithful del Quadro (ADR 0189): una risposta troncata ha un codice suo.
            if (outcome.status === 'rejected') {
                return failed(outcome.rejections.at(-1) === 'truncated' ? 'response_truncated' : 'proposal_invalid', receipt, provenance);
            }
            const proposal = outcome.value;

            const denied = await permissionDenial(); if (denied) return denied;
            return Object.freeze({ ...common, status: 'available', code: null, proposal, receipt, provenance,
                reviewRef: correlation });
        },
    });
}
