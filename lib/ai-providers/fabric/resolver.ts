import { assertFunctionAvailableInRelease } from '../../ai-function-availability';
import { isEgressGateOpen } from '../../ai-egress-gate';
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
    DETERMINISTIC_CAPABILITY_IDS, EGRESS_PROFILES, FABRIC_PREPROCESSING_LABELS,
    FABRIC_VENUES, GENERATIVE_CAPABILITY_IDS, FabricPolicyError,
    type FabricCapabilityDescriptor, type FabricExecutionPolicy,
    type FabricPreprocessingLabel, type FabricProvenanceRecord,
    type FabricResolutionReceipt, type FabricVenue, type GenerativeCapabilityId,
} from './contract';

const PREPROCESSING_VOCABULARY: ReadonlySet<string> = new Set(FABRIC_PREPROCESSING_LABELS);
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


function isGenerative(id: string): id is GenerativeCapabilityId {
    return GENERATIVE_CAPABILITY_IDS.includes(id as GenerativeCapabilityId);
}

function isDeterministic(id: string): boolean {
    return DETERMINISTIC_CAPABILITY_IDS.includes(id as typeof DETERMINISTIC_CAPABILITY_IDS[number]);
}

type HostResolutionSnapshot = Readonly<{
    resolution: LocalProviderResolution;
    receipt: LocalProviderResolution['receipt'];
    task: LocalProviderResolution['receipt']['task'];
}>;

function snapshotHostResolution(value: unknown): HostResolutionSnapshot {
    let snapshot: Record<string, unknown>;
    try {
        const resolution = value as LocalProviderResolution;
        const adapter = resolution.adapter;
        const manifest = resolution.manifest;
        const receipt = resolution.receipt;
        const fallback = resolution.fallback;
        const getBaseUrl = adapter.getBaseUrl;
        const getModel = adapter.getModel;
        const adapterCapabilities = adapter.capabilities;
        const manifestCapabilities = manifest.capabilities;
        snapshot = {
            resolution, adapter, manifest, receipt, fallback,
            adapterId: adapter.id,
            adapterKind: adapter.kind,
            adapterModel: getModel.call(adapter),
            baseUrl: getBaseUrl.call(adapter),
            adapterCapabilities: Object.freeze({ ...adapterCapabilities }),
            manifestCapabilities: Object.freeze({ ...manifestCapabilities }),
            candidates: Array.isArray(fallback.candidates) ? Array.from(fallback.candidates) : null,
        };
    } catch {
        throw new ProviderRegistryError('provider_not_local');
    }

    const { resolution, adapter, manifest, receipt, fallback } = snapshot as {
        resolution: LocalProviderResolution;
        adapter: LocalProviderResolution['adapter'];
        manifest: LocalProviderResolution['manifest'];
        receipt: LocalProviderResolution['receipt'];
        fallback: LocalProviderResolution['fallback'];
    };
    if (
        receipt.schemaVersion !== 'mediflow.ai.provider-selection.v1'
        || receipt.authorityPlane !== 'clinical_application'
        || receipt.provider !== 'ollama'
        || manifest.provider !== receipt.provider
        || snapshot.adapterId !== receipt.provider
    ) {
        throw new ProviderRegistryError('provider_not_registered');
    }
    if (
        receipt.execution !== 'local'
        || receipt.endpointClass !== 'loopback'
        || receipt.egress !== 'none'
        || receipt.runtimeReadiness !== 'required'
        || receipt.fallbackCount !== 0
        || manifest.authorityPlane !== 'clinical_application'
        || manifest.execution !== 'local'
        || manifest.endpointClass !== 'loopback'
        || manifest.egress !== 'none'
        || manifest.retention !== 'not_persisted_by_registry'
        || manifest.capabilityEvidence !== 'provider_transport_only'
        || manifest.modelCapabilityReadiness !== 'runtime_attestation_required'
        || snapshot.adapterKind !== 'local'
        || fallback.strategy !== 'none'
        || !Array.isArray(snapshot.candidates)
        || snapshot.candidates.length !== 0
        || typeof adapter.chat !== 'function'
        || typeof adapter.listModels !== 'function'
        || JSON.stringify(snapshot.adapterCapabilities) !== JSON.stringify(snapshot.manifestCapabilities)
    ) {
        throw new ProviderRegistryError('provider_not_local');
    }
    try {
        assertLocalOllamaModelReference(receipt.model);
        if (receipt.model.trim() !== receipt.model || snapshot.adapterModel !== receipt.model) {
            throw new Error('invalid');
        }
    } catch {
        throw new ProviderRegistryError('invalid_model');
    }
    try {
        if (
            typeof snapshot.baseUrl !== 'string'
            || strictOllamaLoopbackBaseUrl(snapshot.baseUrl) !== snapshot.baseUrl
        ) {
            throw new Error('invalid');
        }
    } catch {
        throw new ProviderRegistryError('endpoint_not_local');
    }

    return Object.freeze({
        resolution,
        receipt,
        task: receipt.task,
    });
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

    // Snapshot unico e normale dell'array del chiamante: validazione e
    // membership successiva usano SOLO questa copia reale, mai i metodi
    // dell'oggetto originale (un includes ridefinito o un iteratore stateful
    // non devono poter mentire tra check e uso). Array.from normalizza anche
    // i buchi degli array sparsi in undefined, che falliscono la validazione.
    const { allowedVenues: rawVenues, requestId, consentRef } = policy;
    const allowedVenues = Array.isArray(rawVenues) ? Array.from(rawVenues) : null;
    // I tipi TypeScript non sono enforcement runtime: ogni campo della policy
    // viene convalidato qui, anche quelli oggi sempre nulli o costanti.
    if (
        policy.schemaVersion !== 'mediflow.ai.execution-policy.v1'
        || policy.provenanceRequired !== true
        || policy.fallback !== 'none'
        || policy.authorityPlane !== 'clinical_application'
        || typeof requestId !== 'string'
        || requestId.trim().length === 0
        || !RETENTION_VALUES.has(policy.retention)
        || !(consentRef === null
            || (typeof consentRef === 'string' && consentRef.trim().length > 0))
        || allowedVenues === null
        || allowedVenues.length === 0
        || !allowedVenues.every((venue) => VENUE_VALUES.has(venue))
    ) {
        throw new FabricPolicyError('policy_invalid');
    }

    const generativeCapability = isGenerative(descriptor.id);
    const deterministicCapability = isDeterministic(descriptor.id);
    if (policy.capability !== descriptor.id || (!generativeCapability && !deterministicCapability)) {
        throw new FabricPolicyError('capability_unknown');
    }

    // Solo il descriptor canonico del catalogo e' autorevole: un oggetto
    // fabbricato con lo stesso id ma venue, review o profili diversi viene
    // respinto per identita' di riferimento (i descrittori sono singleton
    // congelati).
    if (FABRIC_CAPABILITY_DESCRIPTORS[descriptor.id] !== descriptor) {
        throw new FabricPolicyError('capability_unknown');
    }
    if (descriptor.availabilityDisposition === 'unavailable') {
        throw new FabricPolicyError('venue_not_allowed');
    }

    if (descriptor.class !== (generativeCapability ? 'generative' : 'deterministic')) {
        throw new FabricPolicyError('class_mismatch');
    }
    if (policy.operation !== descriptor.operation || policy.dataClass !== descriptor.dataClass
        || policy.review !== descriptor.review || policy.egressProfileId !== descriptor.egressProfileId) {
        throw new FabricPolicyError('policy_invalid');
    }
    if (venue === 'cloud') throw new FabricPolicyError('cloud_not_authorized');
    if (!descriptor.venues.includes(venue) || !allowedVenues.includes(venue)) throw new FabricPolicyError('venue_not_allowed');
    const profile = EGRESS_PROFILES[descriptor.egressProfileId];
    if (!profile) throw new FabricPolicyError('egress_profile_unknown');
    if (profile.id === 'cloud_authorized_redacted' && !isEgressGateOpen()) throw new FabricPolicyError('egress_profile_unsatisfied');
    if (profile.id !== 'local_only' || profile.egress !== 'none') throw new FabricPolicyError('egress_profile_unsatisfied');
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
    if (!expectedTask || generative.task !== expectedTask) throw new ProviderRegistryError('invalid_task');
    return resolve(descriptor, venue, profile, generative.resolution, generative.receipt);
}

export function buildProvenanceRecord(resolution: FabricResolution, preprocessing: readonly string[]): FabricProvenanceRecord {
    // Solo il vocabolario chiuso del contratto: la forma sintattica non basta
    // a escludere contenuto clinico normalizzato (es. una diagnosi snake_case).
    // Una SOLA copia dell'input: validare e materializzare la stessa copia,
    // cosi' un iteratore stateful non puo' cambiare valori tra check e uso.
    if (!Array.isArray(preprocessing)) {
        throw new FabricPolicyError('provenance_label_invalid');
    }
    const labels = Array.from(preprocessing) as FabricPreprocessingLabel[];
    for (const label of labels) {
        if (!PREPROCESSING_VOCABULARY.has(label)) {
            throw new FabricPolicyError('provenance_label_invalid');
        }
    }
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
