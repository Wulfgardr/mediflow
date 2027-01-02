import { isRecord } from '../../is-record';
import type { PairingReconnectionClass } from '../../network-pairing-lifecycle';
import { FABRIC_CAPABILITY_DESCRIPTORS } from './catalog';
import { FabricPolicyError, type FabricCapabilityDescriptor, type FabricCapabilityId, type FabricDataClass, type FabricVenue, type GenerativeCapabilityId } from './contract';
import { isCloudEgressOpen, isEgressProvider, ProviderEgressPortError, type FabricCloudEgressPort, type FabricCloudEgressRequest,
    type ProviderEgressDenial, type ProviderEgressFailure, type ProviderEgressStatusView } from './egress-port';
import { VENUE_OBSERVATION_STATES, type VenueObservationState } from './routing-observability';

export type ProviderId = string;
export type ProviderVenue = Exclude<FabricVenue, 'on_device'>;
export type ProviderRef = Readonly<{ provider: ProviderId; venue: ProviderVenue }>;
export type CapabilityRoute = ProviderRef & Readonly<{ model: string }>;
export type LocalProviderAdapter = Readonly<{
    provider: ProviderId;
    venue: Exclude<ProviderVenue, 'cloud'>;
    probe(signal: AbortSignal): Promise<VenueObservationState>;
    invoke(call: Readonly<{ capability: GenerativeCapabilityId; model: string; input: unknown; signal: AbortSignal }>): Promise<unknown>;
}>;
export type CapabilityRouteRegistry = Readonly<{
    routeFor(capability: FabricCapabilityId): CapabilityRoute | undefined;
    adapterFor(ref: ProviderRef): LocalProviderAdapter | undefined;
    cloudEgress: FabricCloudEgressPort | null;
}>;

export type LocalQualificationEvidence = Readonly<{
    runtimeVersion: string; weightsDigest: string; corpusDigest: string; bidirectionalCriticalCount: number;
    peakVramGb: number | null; swapDeltaMb: number | null;
}>;
export type CapabilityQualificationVerdict = Readonly<{ localEvidence?: LocalQualificationEvidence }> & (
    | Readonly<{ status: 'qualified'; measureRef: string; qualifiedAt: string }>
    | Readonly<{ status: 'available_unqualified'; reason: string }>
    | Readonly<{ status: 'hold' | 'rollback_required'; blockers: readonly string[] }>
    | Readonly<{ status: 'unmeasured' }>);
export type CapabilityQualification = CapabilityRoute & Readonly<{ capability: GenerativeCapabilityId; verdict: CapabilityQualificationVerdict }>;
export type CapabilityGates = Readonly<{
    killSwitches: Readonly<Partial<Record<string, 'enabled' | 'disabled'>>>;
    qualifications: readonly CapabilityQualification[];
    reconnection?: PairingReconnectionClass;
}>;
export type ReadinessObservation = ProviderRef & Readonly<{ state: VenueObservationState; observedAtMs: number; latencyMs: number }>;

const PROJECTED_STATES = Object.freeze({
    capability_unavailable: 'unavailable', capability_disabled: 'disabled', paired_trust_denied: 'provider_unavailable',
    egress_blocked: 'egress_blocked', provider_offline: 'provider_unavailable', provider_degraded: 'provider_unavailable',
    provider_unknown: 'provider_unavailable', model_unqualified: 'proposal_unqualified', model_rollback_required: 'proposal_unqualified',
} as const);
type GateDenial = keyof typeof PROJECTED_STATES;
export type CapabilityDenialCode = GateDenial | 'trial_data_forbidden' | 'egress_denied' | 'egress_failed' | 'provider_failed'
    | 'execution_timeout' | 'execution_aborted';
type DenialReason = ProviderEgressDenial | ProviderEgressFailure | null;
export type CapabilityAvailabilityState = 'deterministic_available' | 'proposal_qualified' | typeof PROJECTED_STATES[GateDenial];

const PROVIDER_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/;
const MAX_LATENCY_SAMPLES = 256;
const VERDICT_STATUSES = Object.freeze(['qualified', 'available_unqualified', 'hold', 'rollback_required', 'unmeasured'] as const);
const MODEL_DENIALS: Readonly<Record<CapabilityQualificationVerdict['status'], GateDenial | null>> = Object.freeze({
    qualified: null, available_unqualified: 'model_unqualified', rollback_required: 'model_rollback_required', hold: 'model_unqualified', unmeasured: 'model_unqualified',
});
const UNMEASURED: CapabilityQualificationVerdict = Object.freeze({ status: 'unmeasured' });
const INVALID_EVIDENCE: CapabilityQualificationVerdict = Object.freeze({ status: 'hold', blockers: Object.freeze(['qualification_evidence_invalid']) });
const refKey = ({ provider, venue }: ProviderRef) => `${venue}/${provider}`;
const egressOf = (venue: ProviderVenue) => venue === 'cloud' ? 'redacted_explicit_consent' as const : 'none' as const;
const all = (...checks: readonly boolean[]) => checks.every(Boolean);
const nonBlank = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
const validIsoDate = (value: unknown) => typeof value === 'string' && Number.isFinite(Date.parse(value));

export function createCapabilityRouteRegistry({ adapters = [], cloudEgress = null, routes = {} }: Readonly<{
    adapters?: readonly LocalProviderAdapter[]; cloudEgress?: FabricCloudEgressPort | null;
    routes?: Readonly<Partial<Record<GenerativeCapabilityId, CapabilityRoute>>>;
}> = {}): CapabilityRouteRegistry {
    const locals = new Map(adapters.map(adapter => [refKey(adapter), adapter]));
    const routeEntries = Object.entries(routes).filter((entry): entry is [string, CapabilityRoute] => entry[1] !== undefined);
    if (!routeEntries.every(([, route]) => isRecord(route))) throw new FabricPolicyError('policy_invalid');
    const table = new Map<string, CapabilityRoute>(routeEntries.map(([id, route]) => [id, Object.freeze({ ...route })]));
    const validAdapter = ({ provider, venue }: LocalProviderAdapter) => all(
        PROVIDER_PATTERN.test(provider), provider !== 'in_house', !isEgressProvider(provider), ['local_process', 'home_base'].includes(venue));
    const validRoute = ([id, route]: [string, CapabilityRoute]) => all(
        nonBlank(route.model),
        Object.values(FABRIC_CAPABILITY_DESCRIPTORS).some(row => all(row.id === id, row.class === 'generative')),
        route.venue === 'cloud' ? all(cloudEgress !== null, isEgressProvider(route.provider)) : locals.has(refKey(route)),
    );
    if (!all(locals.size === adapters.length, adapters.every(validAdapter), [...table].every(validRoute))) throw new FabricPolicyError('policy_invalid');
    return Object.freeze({ routeFor: capability => table.get(capability), adapterFor: ref => locals.get(refKey(ref)), cloudEgress });
}

export function resolveCapabilityRoute(registry: CapabilityRouteRegistry, capability: FabricCapabilityId) {
    if (typeof capability !== 'string' || !Object.hasOwn(FABRIC_CAPABILITY_DESCRIPTORS, capability)) return null;
    const descriptor = FABRIC_CAPABILITY_DESCRIPTORS[capability];
    if (descriptor.class === 'deterministic') return Object.freeze({
        capability, class: 'deterministic', provider: 'in_house', venue: 'local_process', model: null, egress: 'none',
        requiresQualification: false, fallback: 'none',
    } as const);
    if (descriptor.availabilityDisposition === 'unavailable') return null;
    const route = registry.routeFor(capability);
    return route ? Object.freeze({ capability, class: 'generative', ...route, egress: egressOf(route.venue), requiresQualification: true, fallback: 'none' } as const) : null;
}

export function summarizeLatencySamples(samplesMs: readonly number[]) {
    const sorted = samplesMs.filter(Number.isFinite).sort((a, b) => a - b);
    const rank = (quantile: number) => sorted[Math.ceil(quantile * sorted.length) - 1] ?? null;
    return Object.freeze({ count: sorted.length, p50Ms: rank(0.5), p95Ms: rank(0.95) });
}

function createLatencyWindow() {
    const samples: number[] = [];
    return {
        record(startedAt: number) {
            const latencyMs = performance.now() - startedAt;
            samples.push(latencyMs);
            samples.splice(0, samples.length - MAX_LATENCY_SAMPLES);
            return latencyMs;
        },
        summary: () => summarizeLatencySamples(samples),
    };
}

async function withinBudget<T>(budget: AbortSignal, run: () => Promise<T>): Promise<T> {
    budget.throwIfAborted();
    const stopped = Promise.withResolvers<never>();
    const stop = () => stopped.reject(budget.reason);
    budget.addEventListener('abort', stop, { once: true });
    try { return await Promise.race([stopped.promise, run()]); }
    finally { budget.removeEventListener('abort', stop); }
}

export function createReadinessCache({ ttlMs = 5_000, maxEntries = 16, probeTimeoutMs = 2_000, now = Date.now } = {}) {
    const entries = new Map<string, ReadinessObservation>();
    const pending = new Map<string, Promise<ReadinessObservation>>();
    const latency = createLatencyWindow();
    const fresh = ({ observedAtMs }: ReadinessObservation) => Math.abs(now() - observedAtMs) < ttlMs;
    async function probe(adapter: LocalProviderAdapter): Promise<ReadinessObservation> {
        const startedAt = performance.now();
        const budget = AbortSignal.timeout(probeTimeoutMs);
        const state = await withinBudget(budget, () => adapter.probe(budget)).then(
            observed => VENUE_OBSERVATION_STATES.find(item => item === observed) ?? 'unknown', () => 'offline' as const);
        return Object.freeze({ provider: adapter.provider, venue: adapter.venue, state, observedAtMs: now(), latencyMs: latency.record(startedAt) });
    }
    return Object.freeze({
        observe(adapter: LocalProviderAdapter): Promise<ReadinessObservation> {
            const key = refKey(adapter);
            const cached = entries.get(key);
            if (cached && fresh(cached)) return Promise.resolve(cached);
            const shared = pending.get(key);
            if (shared) return shared;
            const started = probe(adapter).then(observation => {
                if (pending.get(key) !== started) return observation;
                pending.delete(key);
                entries.delete(key);
                entries.set(key, observation);
                for (const oldest of [...entries.keys()].slice(0, -maxEntries)) entries.delete(oldest);
                return observation;
            });
            pending.set(key, started);
            return started;
        },
        snapshot: () => Object.freeze([...entries.values()].filter(fresh)),
        invalidateReadiness(ref: ProviderRef) {
            entries.delete(refKey(ref));
            pending.delete(refKey(ref));
        },
        latency: latency.summary,
    });
}

function validLocalEvidence(evidence: unknown): boolean {
    if (evidence === undefined) return true;
    return isRecord(evidence) && all(
        evidence.bidirectionalCriticalCount === 0,
        nonBlank(evidence.runtimeVersion),
        nonBlank(evidence.weightsDigest),
        nonBlank(evidence.corpusDigest),
    );
}

function verdictFor(qualifications: readonly CapabilityQualification[], capability: FabricCapabilityId, route: CapabilityRoute): CapabilityQualificationVerdict {
    const matches = qualifications.filter(row => all(row.capability === capability, refKey(row) === refKey(route), row.model === route.model));
    const verdict = matches.length === 1 ? matches[0]?.verdict : undefined;
    if (verdict === undefined) return UNMEASURED;
    if (!isRecord(verdict) || !VERDICT_STATUSES.some(status => status === verdict.status)) return INVALID_EVIDENCE;
    if (verdict.status !== 'qualified') return verdict;
    const proven = all(nonBlank(verdict.measureRef), validIsoDate(verdict.qualifiedAt), validLocalEvidence(verdict.localEvidence));
    return proven ? verdict : INVALID_EVIDENCE;
}

function modelDenial(verdict: CapabilityQualificationVerdict, trialRoute: boolean): GateDenial | null {
    if (trialRoute && verdict.status === 'available_unqualified') return null;
    return Object.hasOwn(MODEL_DENIALS, verdict.status) ? MODEL_DENIALS[verdict.status] : 'model_unqualified';
}

function assess(registry: CapabilityRouteRegistry, gates: CapabilityGates, descriptor: FabricCapabilityDescriptor, trial = false) {
    const route = registry.routeFor(descriptor.id);
    if (!route || descriptor.availabilityDisposition === 'unavailable') return { route: null, verdict: UNMEASURED, access: 'capability_unavailable', model: null } as const;
    const verdict = verdictFor(gates.qualifications, descriptor.id, route);
    const access = descriptor.killSwitch && gates.killSwitches[descriptor.killSwitch] !== 'enabled' ? 'capability_disabled'
        : route.venue === 'home_base' && gates.reconnection !== 'trusted' ? 'paired_trust_denied' : null;
    return { route, verdict, access, model: modelDenial(verdict, trial && route.venue !== 'cloud') } as const;
}

const readinessDenial = (state: VenueObservationState): GateDenial | null => state === 'available' ? null : `provider_${state}`;

export function projectFabricCapabilityAvailability({ registry, gates, readiness, egress }: Readonly<{
    registry: CapabilityRouteRegistry; gates: CapabilityGates; readiness: readonly ReadinessObservation[]; egress: ProviderEgressStatusView | null;
}>) {
    return Object.freeze(Object.values(FABRIC_CAPABILITY_DESCRIPTORS).map(descriptor => {
        const common = { capability: descriptor.id, class: descriptor.class, review: descriptor.review, apply: 'none' } as const;
        if (descriptor.class === 'deterministic') return Object.freeze({ ...common, state: 'deterministic_available', denialCode: null, route: null, qualification: null } as const);
        const { route, verdict, access, model } = assess(registry, gates, descriptor);
        const observed = route && readiness.find(row => refKey(row) === refKey(route))?.state;
        const closed = route?.venue === 'cloud' && !isCloudEgressOpen(egress, descriptor.id, route) ? 'egress_blocked' : null;
        const denialCode: GateDenial | null = access ?? closed ?? readinessDenial(observed ?? (route?.venue === 'cloud' ? 'available' : 'unknown')) ?? model;
        const state: CapabilityAvailabilityState = denialCode ? PROJECTED_STATES[denialCode] : 'proposal_qualified';
        return Object.freeze({ ...common, state, denialCode, route, qualification: verdict.status });
    }));
}

export type CapabilityExecutionRequest = Readonly<{
    capability: GenerativeCapabilityId; input?: unknown; signal?: AbortSignal; timeoutMs?: number;
    cloud?: Omit<FabricCloudEgressRequest, 'capability' | 'provider'> & Readonly<{ confirmedSha256: string }>;
}> & (Readonly<{ mode?: 'clinical'; dataClass: Extract<FabricDataClass, 'clinical' | 'synthetic_fixture'> }>
    | Readonly<{ mode: 'synthetic_trial'; dataClass: 'synthetic_fixture' }>);

type Invocation = Readonly<{ value: unknown; egressSha256: string | null }>;

class CapabilityDenial extends Error {
    constructor(readonly code: CapabilityDenialCode, readonly reason: DenialReason = null) {
        super(`Capability denied: ${code}`);
        this.name = 'CapabilityDenial';
    }
}

export function createCapabilityRouter({ registry, gates, readiness = createReadinessCache(), timeoutMs = 30_000 }: Readonly<{
    registry: CapabilityRouteRegistry; gates(): CapabilityGates; readiness?: ReturnType<typeof createReadinessCache>; timeoutMs?: number;
}>) {
    const executions = createLatencyWindow();
    async function execute(request: CapabilityExecutionRequest) {
        const { capability, dataClass, input, signal, cloud, mode = 'clinical', timeoutMs: requestTimeoutMs } = { ...request };
        const descriptor = typeof capability === 'string' && Object.hasOwn(FABRIC_CAPABILITY_DESCRIPTORS, capability)
            ? FABRIC_CAPABILITY_DESCRIPTORS[capability]
            : undefined;
        const trial = mode === 'synthetic_trial';
        const startedAt = performance.now();
        let budget: AbortSignal | null = null;
        const admit = () => {
            if (!descriptor) throw new CapabilityDenial('capability_unavailable');
            const { route, verdict, access, model } = assess(registry, gates(), descriptor, trial);
            const code = access ?? model;
            if (code || !route) throw new CapabilityDenial(code ?? 'capability_unavailable');
            return { descriptor, route, verdict };
        };
        const invokeCloud = async (route: CapabilityRoute, activeBudget: AbortSignal): Promise<Invocation> => {
            if (!cloud || !registry.cloudEgress || (dataClass !== 'synthetic_fixture' && cloud.payloadKind === 'synthetic_trial')) throw new CapabilityDenial('egress_denied', 'redaction_unproven');
            const { confirmedSha256, ...payload } = cloud;
            const outcome = registry.cloudEgress.evaluate({ ...payload, capability, provider: route.provider });
            if (outcome.kind === 'denied') throw new CapabilityDenial('egress_denied', outcome.reason);
            if (outcome.model !== route.model) throw new CapabilityDenial('egress_denied', 'model_unmeasured');
            const { content } = await outcome.execute(confirmedSha256, activeBudget);
            return { value: content, egressSha256: outcome.bodySha256 };
        };
        const recheck = (expectedStatus: CapabilityQualificationVerdict['status']) => {
            if (admit().verdict.status !== expectedStatus) throw new CapabilityDenial('model_unqualified');
        };
        const invokeLocal = async (adapter: LocalProviderAdapter, route: CapabilityRoute, expectedStatus: CapabilityQualificationVerdict['status'], activeBudget: AbortSignal): Promise<Invocation> => {
            const unready = readinessDenial((await readiness.observe(adapter)).state);
            if (unready) throw new CapabilityDenial(unready);
            activeBudget.throwIfAborted();
            recheck(expectedStatus);
            return { value: await adapter.invoke({ capability, model: route.model, input, signal: activeBudget }), egressSha256: null };
        };
        try {
            const effectiveTimeout = requestTimeoutMs ?? timeoutMs;
            if (!all(typeof effectiveTimeout === 'number', Number.isFinite(effectiveTimeout), effectiveTimeout > 0)) {
                throw new CapabilityDenial('execution_timeout');
            }
            budget = AbortSignal.any([AbortSignal.timeout(effectiveTimeout), ...(signal ? [signal] : [])]);
            if (trial && dataClass !== 'synthetic_fixture') throw new CapabilityDenial('trial_data_forbidden');
            const { descriptor: admittedDescriptor, route, verdict } = admit();
            const activeBudget = budget;
            const run = () => {
                if (route.venue === 'cloud') return invokeCloud(route, activeBudget);
                const adapter = registry.adapterFor(route);
                if (!adapter) throw new CapabilityDenial('capability_unavailable');
                return invokeLocal(adapter, route, verdict.status, activeBudget);
            };
            const { value, egressSha256 } = await withinBudget(activeBudget, run);
            recheck(verdict.status);
            const qualified = verdict.status === 'qualified';
            return Object.freeze({
                outcome: 'completed', value, qualification: qualified ? 'qualified' : 'unqualified_trial',
                receipt: Object.freeze({
                    schemaVersion: 'mediflow.ai.capability-route.v1', requestId: crypto.randomUUID(), capability, ...route,
                    egress: egressOf(route.venue), fallbackCount: 0,
                }),
                provenance: Object.freeze({
                    operation: admittedDescriptor.operation, dataClass, contractSchema: admittedDescriptor.contractSchema,
                    measureRef: qualified ? verdict.measureRef : null, egressSha256,
                }),
                reviewRequired: true, apply: 'none', clinicalWrites: 0, latencyMs: executions.record(startedAt),
            } as const);
        } catch (error) {
            const { code, reason } = signal?.aborted ? new CapabilityDenial('execution_aborted')
                : budget?.aborted ? new CapabilityDenial('execution_timeout')
                    : error instanceof CapabilityDenial ? error
                        : error instanceof ProviderEgressPortError ? new CapabilityDenial('egress_failed', error.code) : new CapabilityDenial('provider_failed');
            return Object.freeze({ outcome: 'denied', capability, denialCode: code, reason, fallback: 'none', clinicalWrites: 0 } as const);
        }
    }
    return Object.freeze({ execute, latency: () => Object.freeze({ probes: readiness.latency(), executions: executions.summary() }) });
}
