import type { PairingReconnectionClass } from '../../network-pairing-lifecycle';
import { ProviderRegistryError } from '../registry';
import { FABRIC_CAPABILITY_DESCRIPTORS } from './catalog';
import type { ProviderOnboardingState } from './onboarding';
import {
    admitProvider,
    ProviderLifecycleError,
    snapshotProviderLifecycle,
    type ProviderLifecycleState,
} from './provider-lifecycle';
import {
    FABRIC_VENUES,
    FabricPolicyError,
    type FabricCapabilityId,
    type FabricExecutionPolicy,
    type FabricResolutionReceipt,
    type FabricVenue,
} from './contract';
import {
    observeRequestedVenue,
    type VenueObservation,
} from './routing-observability';
import {
    resolveFabricCapability, resolveFabricCapabilityWithHostResolution,
    type FabricResolution,
    type HostResolvedFabricRequest,
} from './resolver';
import { isRecord } from '../../is-record';

type FabricResolutionRequest = Parameters<typeof resolveFabricCapability>[1];

export type CandidateRoutingDenialCode =
    | 'venue_offline'
    | 'venue_unknown'
    | 'venue_degraded'
    | 'paired_trust_denied'
    | 'provider_onboarding_required'
    | 'provider_lifecycle_invalid'
    | 'provider_lifecycle_unavailable'
    | 'provider_receipt_mismatch'
    | 'fabric_resolution_denied';

export type CandidateRoutingDecision = Readonly<{
    schemaVersion: 'mediflow.ai.candidate-routing.v1';
    requestId: string;
    capability: FabricCapabilityId;
    requestedVenue: FabricVenue;
    outcome: 'resolved' | 'denied';
    denialCode: CandidateRoutingDenialCode | null;
    fallback: 'denied_by_contract';
    observations: readonly VenueObservation[];
    receipt: FabricResolutionReceipt | null;
}>;

export type CandidateRoutingInput = Readonly<{
    policy: FabricExecutionPolicy;
    request: FabricResolutionRequest;
    observations: readonly VenueObservation[];
    onboarding?: ProviderOnboardingState;
    lifecycle?: ProviderLifecycleState;
    reconnection?: PairingReconnectionClass;
}>;

export type HostCandidateRoutingInput = Omit<CandidateRoutingInput, 'onboarding' | 'lifecycle'>;

export type HostResolvedCandidateRoutingInput = Readonly<{
    policy: FabricExecutionPolicy;
    request: HostResolvedFabricRequest;
    observations: readonly VenueObservation[];
    reconnection?: PairingReconnectionClass;
}>;

export type CandidateRoutingResult = Readonly<{
    decision: CandidateRoutingDecision;
    resolution: FabricResolution | null;
}>;

type AnyFabricRequest = FabricResolutionRequest | HostResolvedFabricRequest;
type CandidateGateInput<R extends AnyFabricRequest> = Readonly<{
    policy: FabricExecutionPolicy;
    request: R;
    observations: readonly VenueObservation[];
    reconnection?: PairingReconnectionClass;
}>;

const REQUEST_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const VENUE_VALUES: ReadonlySet<string> = new Set(FABRIC_VENUES);
const ONBOARDING_ERRORS: ReadonlySet<string> = new Set(['onboarding_not_enabled', 'credential_class_forbidden', 'egress_profile_unsatisfied']);

function assertRecords(...values: readonly unknown[]): void {
    if (!values.every(isRecord)) throw new FabricPolicyError('policy_invalid');
}

function snapshotGenerativeAdmission(onboarding: ProviderOnboardingState | undefined, state: ProviderLifecycleState | undefined): ProviderLifecycleState | null {
    if (!onboarding || !state) return null;
    const admitted = admitProvider(onboarding);
    const lifecycle = snapshotProviderLifecycle(state);
    return lifecycle.provider === admitted.provider && lifecycle.credentialClass === admitted.credentialClass
        && lifecycle.status === 'available_unqualified' ? lifecycle : null;
}

function snapshotPersistedGenerativeAdmission(value: unknown): ProviderLifecycleState | null {
    const lifecycle = snapshotProviderLifecycle(value);
    return lifecycle.credentialClass === 'local_model' && lifecycle.status === 'available_unqualified' ? lifecycle : null;
}

function routeWithAdmission<R extends AnyFabricRequest>(
    input: CandidateGateInput<R>,
    snapshotAdmission: () => ProviderLifecycleState | null,
    onboardingErrors: ReadonlySet<string>,
    resolve: (policy: FabricExecutionPolicy, request: R) => FabricResolution,
): CandidateRoutingResult {
    const { policy: rawPolicy, request: rawRequest, observations: rawObservations, reconnection } = input;
    assertRecords(rawPolicy, rawRequest);
    const policy = Object.freeze({ ...rawPolicy });
    const request = Object.freeze({ ...rawRequest });
    const { requestId, capability } = policy;
    const { venue: requestedVenue } = request;
    const validRequestId = typeof requestId === 'string' && REQUEST_ID_PATTERN.test(requestId);
    const descriptor = typeof capability === 'string' && Object.hasOwn(FABRIC_CAPABILITY_DESCRIPTORS, capability)
        ? FABRIC_CAPABILITY_DESCRIPTORS[capability]
        : undefined;
    if (![validRequestId, VENUE_VALUES.has(requestedVenue), Boolean(descriptor), isRecord(request.descriptor), request.descriptor === descriptor].every(Boolean)) {
        throw new FabricPolicyError('policy_invalid');
    }

    const { observations, denialCode: venueDenial } = observeRequestedVenue(requestedVenue, rawObservations);
    const decide = (denialCode: CandidateRoutingDenialCode | null, resolution: FabricResolution | null): CandidateRoutingResult => Object.freeze({
        decision: Object.freeze({
            schemaVersion: 'mediflow.ai.candidate-routing.v1', requestId, capability, requestedVenue,
            outcome: denialCode ? 'denied' : 'resolved', denialCode, fallback: 'denied_by_contract', observations,
            receipt: resolution?.receipt ?? null,
        }),
        resolution,
    });
    if (venueDenial) return decide(venueDenial, null);
    if (requestedVenue === 'home_base' && reconnection !== 'trusted') return decide('paired_trust_denied', null);

    const generative = descriptor.class === 'generative';
    let lifecycle: ProviderLifecycleState | null = null;
    try {
        if (generative) lifecycle = snapshotAdmission();
    } catch (error) {
        if (!(error instanceof ProviderLifecycleError)) throw error;
        return decide(onboardingErrors.has(error.code) ? 'provider_onboarding_required' : 'provider_lifecycle_invalid', null);
    }
    if (generative && !lifecycle) return decide('provider_lifecycle_unavailable', null);

    let resolution: FabricResolution;
    try {
        resolution = resolve(policy, request);
    } catch (error) {
        if (error instanceof FabricPolicyError || error instanceof ProviderRegistryError) return decide('fabric_resolution_denied', null);
        throw error;
    }
    const { provider, providerReceipt } = resolution.receipt;
    const coherent = !lifecycle || [provider, providerReceipt?.provider ?? provider].every(item => item === lifecycle.provider);
    return coherent ? decide(null, resolution) : decide('provider_receipt_mismatch', null);
}

/**
 * Candidate-only admission layer for ADR 0091. It composes the pure resolver
 * with provider lifecycle and paired trust, but introduces no provider call,
 * persistence, credential handling, or fallback selection.
 */
export function routeCandidateCapability(input: CandidateRoutingInput): CandidateRoutingResult {
    assertRecords(input);
    const { onboarding, lifecycle } = input;
    return routeWithAdmission(input, () => snapshotGenerativeAdmission(onboarding, lifecycle), ONBOARDING_ERRORS, resolveFabricCapability);
}

export function routeHostCandidateCapability(input: HostCandidateRoutingInput, lifecycle: ProviderLifecycleState): CandidateRoutingResult {
    assertRecords(input);
    return routeWithAdmission(input, () => snapshotPersistedGenerativeAdmission(lifecycle), new Set(), resolveFabricCapability);
}

export function routeHostResolvedCandidateCapability(input: HostResolvedCandidateRoutingInput, lifecycle: ProviderLifecycleState): CandidateRoutingResult {
    assertRecords(input);
    return routeWithAdmission(input, () => snapshotPersistedGenerativeAdmission(lifecycle), new Set(), resolveFabricCapabilityWithHostResolution);
}
