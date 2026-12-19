import {
    FABRIC_VENUES,
    FabricPolicyError,
    type FabricCapabilityId,
    type FabricExecutionPolicy,
    type FabricPolicyErrorCode,
    type FabricResolutionReceipt,
    type FabricVenue,
} from './contract';
import {
    ProviderRegistryError,
    type ProviderRegistryErrorCode,
} from '../registry';
import {
    resolveFabricCapability,
    type FabricResolution,
} from './resolver';

export const VENUE_OBSERVATION_REASONS = Object.freeze([
    'target_invalid',
    'daemon_unreachable',
    'mode_disabled',
    'egress_profile_closed',
    'not_implemented',
    'not_probed',
] as const);

export type VenueObservationReason = typeof VENUE_OBSERVATION_REASONS[number];
export const VENUE_OBSERVATION_STATES = ['available', 'degraded', 'offline', 'unknown'] as const;
export type VenueObservationState = typeof VENUE_OBSERVATION_STATES[number];

export type VenueObservation = Readonly<{
    venue: FabricVenue;
    state: VenueObservationState;
    reason: VenueObservationReason | null;
}>;

export type RoutingDecision = Readonly<{
    schemaVersion: 'mediflow.ai.routing-decision.v1';
    requestId: string;
    capability: FabricCapabilityId;
    requestedVenue: FabricVenue;
    outcome: 'resolved' | 'denied';
    denialCode:
        | FabricPolicyErrorCode
        | ProviderRegistryErrorCode
        | 'venue_offline'
        | 'venue_unknown'
        | 'venue_degraded'
        | null;
    fallback: 'denied_by_contract';
    observations: readonly VenueObservation[];
    receipt: FabricResolutionReceipt | null;
}>;

export type FabricObservabilitySnapshot = Readonly<{
    schemaVersion: 'mediflow.ai.fabric-observability.v1';
    fallback: 'denied_by_contract';
    observations: readonly VenueObservation[];
}>;

type FabricResolutionRequest = Parameters<typeof resolveFabricCapability>[1];

export type ObserveAndResolveResult = Readonly<{
    decision: RoutingDecision;
    resolution: FabricResolution | null;
    error: unknown | null;
}>;

const VENUE_VALUES: ReadonlySet<string> = new Set(FABRIC_VENUES);
const OBSERVATION_STATE_VALUES: ReadonlySet<string> = new Set(VENUE_OBSERVATION_STATES);
const OBSERVATION_REASON_VALUES: ReadonlySet<string> = new Set(VENUE_OBSERVATION_REASONS);
const VENUE_ORDER: ReadonlyMap<FabricVenue, number> = new Map(
    FABRIC_VENUES.map((venue, index) => [venue, index]),
);

export function observeVenue(
    venue: FabricVenue,
    state: VenueObservationState,
    reason: VenueObservationReason | null,
): VenueObservation {
    const hasValidReason = reason === null || OBSERVATION_REASON_VALUES.has(reason);
    const requiresReason = state === 'offline' || state === 'unknown';
    if (
        !VENUE_VALUES.has(venue)
        || !OBSERVATION_STATE_VALUES.has(state)
        || !hasValidReason
        || (requiresReason && reason === null)
    ) {
        throw new FabricPolicyError('policy_invalid');
    }

    return Object.freeze({ venue, state, reason });
}

/* WUL-674: an enabled mode is configuration, not a network observation. */
export function observeHomeBaseConfiguration(enabled: boolean): VenueObservation {
    return enabled ? observeVenue('home_base', 'unknown', 'not_probed')
        : observeVenue('home_base', 'offline', 'mode_disabled');
}

function snapshotObservations(observations: readonly VenueObservation[]): VenueObservation[] {
    if (!Array.isArray(observations)) {
        throw new FabricPolicyError('policy_invalid');
    }

    const snapshot = Array.from(observations);
    const venues = new Set<FabricVenue>();
    return snapshot.map((observation) => {
        if (!observation || typeof observation !== 'object') {
            throw new FabricPolicyError('policy_invalid');
        }
        const normalized = observeVenue(observation.venue, observation.state, observation.reason);
        if (venues.has(normalized.venue)) {
            throw new FabricPolicyError('policy_invalid');
        }
        venues.add(normalized.venue);
        return normalized;
    });
}

function orderedObservations(observations: readonly VenueObservation[], requested?: FabricVenue) {
    const ordered = snapshotObservations(observations);
    if (requested !== undefined && !ordered.some(row => row.venue === requested)) {
        ordered.push(observeVenue(requested, 'unknown', 'not_probed'));
    }
    return Object.freeze(ordered.sort((a, b) => VENUE_ORDER.get(a.venue)! - VENUE_ORDER.get(b.venue)!));
}

export function buildObservabilitySnapshot(observations: readonly VenueObservation[]): FabricObservabilitySnapshot {
    return Object.freeze({
        schemaVersion: 'mediflow.ai.fabric-observability.v1',
        fallback: 'denied_by_contract',
        observations: orderedObservations(observations),
    });
}

export function observeRequestedVenue(venue: FabricVenue, input: readonly VenueObservation[]) {
    const observations = orderedObservations(input, venue);
    const requested = observations.find(row => row.venue === venue);
    if (!requested) throw new FabricPolicyError('policy_invalid');
    const denialCode = requested.state === 'available' ? null : `venue_${requested.state}` as const;
    return { observations, denialCode };
}

export function observeAndResolve(
    policy: FabricExecutionPolicy,
    request: FabricResolutionRequest,
    observations: readonly VenueObservation[],
): ObserveAndResolveResult {
    const venue = request.venue;
    const observed = observeRequestedVenue(venue, observations);
    const snapshot = { ...policy };
    function result(denialCode: RoutingDecision['denialCode'], resolution: FabricResolution | null, error: unknown = null) {
        const decision: RoutingDecision = Object.freeze({
            schemaVersion: 'mediflow.ai.routing-decision.v1', requestId: snapshot.requestId, capability: snapshot.capability,
            requestedVenue: venue, outcome: resolution ? 'resolved' : 'denied', denialCode, fallback: 'denied_by_contract',
            observations: observed.observations, receipt: resolution?.receipt ?? null,
        });
        return Object.freeze({ decision, resolution, error });
    }
    if (observed.denialCode) return result(observed.denialCode, null);
    try {
        return result(null, resolveFabricCapability(snapshot, {
            venue, descriptor: request.descriptor, get generative() { return request.generative; },
        }));
    } catch (error) {
        if (error instanceof FabricPolicyError || error instanceof ProviderRegistryError) return result(error.code, null, error);
        throw error;
    }
}
