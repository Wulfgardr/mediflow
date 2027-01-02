import { assertFunctionAvailableInRelease } from '../../ai-function-availability';
import {
    localProviderRegistry,
    ProviderRegistryError,
    type LocalProviderBindingInput,
    type LocalProviderResolution,
} from '../registry';
import {
    assertLocalOllamaModelReference,
    strictOllamaLoopbackBaseUrl,
} from '../ollama-locality';
import { FABRIC_CAPABILITY_DESCRIPTORS } from './catalog';
import {
    EGRESS_PROFILES, FABRIC_PREPROCESSING_LABELS,
    FABRIC_VENUES, FabricPolicyError,
    type FabricCapabilityDescriptor, type FabricExecutionPolicy,
    type FabricPreprocessingLabel, type FabricProvenanceRecord,
    type FabricResolutionReceipt, type FabricVenue, type GenerativeCapabilityId,
} from './contract';

const VENUE_VALUES: ReadonlySet<string> = new Set(FABRIC_VENUES);
const RETENTION_VALUES: ReadonlySet<string> = new Set(['not_persisted', 'local_only']);

export interface FabricResolution {
    readonly receipt: FabricResolutionReceipt;
    readonly descriptor: FabricCapabilityDescriptor;
    readonly generative: LocalProviderResolution | null;
}

const GENERATIVE_TASKS: Readonly<Record<Exclude<GenerativeCapabilityId, 'treatment_reasoning'>, LocalProviderBindingInput['task']>> = {
    patient_insight: 'clinical',
    smart_import: 'clinical',
    document_synthesis: 'reasoning',
    ocr: 'ocr',
    dossier_step_entries: 'clinical',
    patient_summary_synthesis: 'clinical',
};

function matches<T extends object>(value: T, expected: Readonly<Partial<T>>): boolean {
    return Object.entries(expected).every(([key, item]) => Reflect.get(value, key) === item);
}

function snapshotHostAdapter({ adapter, manifest, receipt, fallback }: LocalProviderResolution) {
    const { getBaseUrl, getModel } = adapter;
    return {
        adapter, manifest, receipt, fallback,
        id: adapter.id, kind: adapter.kind, model: getModel.call(adapter), baseUrl: getBaseUrl.call(adapter),
        sameCapabilities: JSON.stringify({ ...adapter.capabilities }) === JSON.stringify({ ...manifest.capabilities }),
        noCandidates: Array.isArray(fallback.candidates) && fallback.candidates.length === 0,
    };
}

function snapshotHostResolution(resolution: LocalProviderResolution) {
    let snapshot: ReturnType<typeof snapshotHostAdapter>;
    try { snapshot = snapshotHostAdapter(resolution); }
    catch { throw new ProviderRegistryError('provider_not_local'); }
    const { adapter, manifest, receipt, fallback } = snapshot;
    if (!matches(receipt, { schemaVersion: 'mediflow.ai.provider-selection.v1', authorityPlane: 'clinical_application', provider: 'ollama' })
        || manifest.provider !== receipt.provider || snapshot.id !== receipt.provider) {
        throw new ProviderRegistryError('provider_not_registered');
    }
    if (
        !matches(receipt, { execution: 'local', endpointClass: 'loopback', egress: 'none', runtimeReadiness: 'required', fallbackCount: 0 })
        || !matches(manifest, {
            authorityPlane: 'clinical_application', execution: 'local', endpointClass: 'loopback', egress: 'none',
            retention: 'not_persisted_by_registry', capabilityEvidence: 'provider_transport_only',
            modelCapabilityReadiness: 'runtime_attestation_required',
        })
        || !matches(snapshot, { kind: 'local', sameCapabilities: true, noCandidates: true })
        || fallback.strategy !== 'none'
        || typeof adapter.chat !== 'function'
        || typeof adapter.listModels !== 'function'
    ) {
        throw new ProviderRegistryError('provider_not_local');
    }
    try {
        const receiptModel = receipt.model;
        assertLocalOllamaModelReference(receiptModel);
        if (receiptModel.trim() !== receiptModel || snapshot.model !== receiptModel) throw new ProviderRegistryError('invalid_model');
    } catch { throw new ProviderRegistryError('invalid_model'); }
    let loopbackUrl: string;
    try { loopbackUrl = strictOllamaLoopbackBaseUrl(snapshot.baseUrl); }
    catch { throw new ProviderRegistryError('endpoint_not_local'); }
    if (loopbackUrl !== snapshot.baseUrl) throw new ProviderRegistryError('endpoint_not_local');
    return { resolution, receipt };
}

type FabricRequest = Readonly<{
    descriptor: FabricCapabilityDescriptor;
    venue: FabricVenue;
    generative?: LocalProviderBindingInput | undefined;
}>;
export type HostResolvedFabricRequest = Readonly<{
    descriptor: FabricCapabilityDescriptor;
    venue: FabricVenue;
    generative: LocalProviderResolution;
}>;

function authorize(policy: FabricExecutionPolicy, descriptor: FabricCapabilityDescriptor, venue: FabricVenue) {
    assertFunctionAvailableInRelease(descriptor.id);

    const { allowedVenues: rawVenues, requestId, consentRef } = policy;
    const allowedVenues = Array.isArray(rawVenues) ? Array.from(rawVenues) : [];
    if (
        !matches(policy, { schemaVersion: 'mediflow.ai.execution-policy.v1', provenanceRequired: true, fallback: 'none', authorityPlane: 'clinical_application' })
        || typeof requestId !== 'string'
        || requestId.trim().length === 0
        || !RETENTION_VALUES.has(policy.retention)
        || !(consentRef === null
            || (typeof consentRef === 'string' && consentRef.trim().length > 0))
        || allowedVenues.length === 0
        || !allowedVenues.every((venue) => VENUE_VALUES.has(venue))
    ) {
        throw new FabricPolicyError('policy_invalid');
    }

    if (policy.capability !== descriptor.id || FABRIC_CAPABILITY_DESCRIPTORS[descriptor.id] !== descriptor) {
        throw new FabricPolicyError('capability_unknown');
    }
    if (descriptor.availabilityDisposition === 'unavailable') {
        throw new FabricPolicyError('venue_not_allowed');
    }
    const { operation, dataClass, review, egressProfileId } = descriptor;
    if (!matches(policy, { operation, dataClass, review, egressProfileId })) throw new FabricPolicyError('policy_invalid');
    if (venue === 'cloud') throw new FabricPolicyError('cloud_not_authorized');
    if (!descriptor.venues.includes(venue) || !allowedVenues.includes(venue)) throw new FabricPolicyError('venue_not_allowed');
    const profile = EGRESS_PROFILES[egressProfileId];
    if (profile.egress !== 'none') throw new FabricPolicyError('egress_profile_unsatisfied');
    return Object.freeze({ id: profile.id, version: profile.version, egress: profile.egress });
}

function resolve(descriptor: FabricCapabilityDescriptor, venue: FabricVenue, egressProfile: FabricResolutionReceipt['egressProfile'],
    generative: LocalProviderResolution | null, providerReceipt: FabricResolutionReceipt['providerReceipt']): FabricResolution {
    const receipt: FabricResolutionReceipt = Object.freeze({
        schemaVersion: 'mediflow.ai.fabric-resolution.v1', capability: descriptor.id, class: descriptor.class, venue, egressProfile,
        provider: providerReceipt?.provider ?? 'in_house', model: providerReceipt?.model ?? null, providerReceipt, fallbackCount: 0,
    });
    return Object.freeze({ receipt, descriptor, generative });
}

export function resolveFabricCapability(policy: FabricExecutionPolicy, request: FabricRequest): FabricResolution {
    const { descriptor, venue } = request;
    const profile = authorize(policy, descriptor, venue);
    const binding = request.generative;
    if ((descriptor.class === 'generative') !== Boolean(binding)) throw new FabricPolicyError('class_mismatch');
    const generative = binding ? localProviderRegistry.resolve({
        ...binding, task: GENERATIVE_TASKS[descriptor.id as Exclude<GenerativeCapabilityId, 'treatment_reasoning'>],
    }) : null;
    return resolve(descriptor, venue, profile, generative, generative?.receipt ?? null);
}

export function resolveFabricCapabilityWithHostResolution(policy: FabricExecutionPolicy, request: HostResolvedFabricRequest): FabricResolution {
    const { descriptor, venue } = request;
    const profile = authorize(policy, descriptor, venue);
    if (descriptor.class !== 'generative') throw new FabricPolicyError('policy_invalid');
    const generative = snapshotHostResolution(request.generative);
    const expectedTask = GENERATIVE_TASKS[descriptor.id as Exclude<GenerativeCapabilityId, 'treatment_reasoning'>];
    if (!expectedTask || generative.receipt.task !== expectedTask) throw new ProviderRegistryError('invalid_task');
    return resolve(descriptor, venue, profile, generative.resolution, generative.receipt);
}

export function buildProvenanceRecord(resolution: FabricResolution, preprocessing: readonly string[]): FabricProvenanceRecord {
    if (!Array.isArray(preprocessing)) {
        throw new FabricPolicyError('provenance_label_invalid');
    }
    const labels = Array.from<unknown, FabricPreprocessingLabel>(preprocessing, label => {
        const known = FABRIC_PREPROCESSING_LABELS.find(item => item === label);
        if (!known) throw new FabricPolicyError('provenance_label_invalid');
        return known;
    });
    return Object.freeze({
        schemaVersion: 'mediflow.ai.fabric-provenance.v1',
        capability: resolution.receipt.capability,
        venue: resolution.receipt.venue,
        provider: resolution.receipt.provider,
        model: resolution.receipt.model,
        preprocessing: Object.freeze(labels),
        receipt: resolution.receipt,
    });
}
