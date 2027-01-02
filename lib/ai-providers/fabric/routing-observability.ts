import { z } from 'zod';
import { isInstalledOllamaModel } from '../../installed-ollama-models';
import { isLocalOllamaModelDescriptor } from '../ollama-locality';
import type { FunctionPreferenceRow } from './function-model-preferences';
import { FABRIC_VENUES, FabricPolicyError, VENUE_OBSERVATION_STATES, type FabricVenue, type VenueObservationState } from './contract';

export { VENUE_OBSERVATION_STATES, type VenueObservationState } from './contract';

export const VENUE_OBSERVATION_REASONS = Object.freeze([
    'target_invalid',
    'daemon_unreachable',
    'no_local_models',
    'configured_model_missing',
    'mode_disabled',
    'egress_profile_closed',
    'not_implemented',
    'not_probed',
] as const);

export type VenueObservationReason = typeof VENUE_OBSERVATION_REASONS[number];

export type VenueObservation = Readonly<{
    venue: FabricVenue;
    state: VenueObservationState;
    reason: VenueObservationReason | null;
}>;

export type FabricObservabilitySnapshot = Readonly<{
    schemaVersion: 'mediflow.ai.fabric-observability.v1';
    fallback: 'denied_by_contract';
    observations: readonly VenueObservation[];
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

const tagsPayload = z.object({ models: z.array(z.unknown()) });
const tagName = z.union([
    z.object({ model: z.string().trim().min(1) }).transform(tag => tag.model),
    z.object({ name: z.string().trim().min(1) }).transform(tag => tag.name),
]);

export const enabledFunctionModels = (functions: readonly FunctionPreferenceRow[]) => functions
    .filter(({ id, enabled }) => enabled && id !== 'treatment_reasoning')
    .map(({ options, defaultModelOptionId }) => options.find(({ modelOptionId }) => modelOptionId === defaultModelOptionId)?.label ?? '');

export function observeLocalOllamaTags(payload: unknown, configuredModels: readonly string[] | null): VenueObservation {
    const tags = tagsPayload.safeParse(payload);
    if (!tags.success) return observeVenue('local_process', 'offline', 'daemon_unreachable');
    const installed = tags.data.models.filter(isLocalOllamaModelDescriptor).map(tag => tagName.parse(tag));
    if (installed.length === 0) return observeVenue('local_process', 'degraded', 'no_local_models');
    if (!configuredModels) return observeVenue('local_process', 'unknown', 'not_probed');
    if (!configuredModels.every(model => isInstalledOllamaModel(installed, model))) return observeVenue('local_process', 'degraded', 'configured_model_missing');
    return observeVenue('local_process', 'available', null);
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
