import 'server-only';
import type { HostLocalProviderBindingResult } from '../host-local-provider-binding';
import type { HostLocalProviderReadinessResult } from '../host-local-provider-readiness';
import type { LocalProviderResolution } from '../registry';
import type { routeHostResolvedCandidateCapability, HostResolvedCandidateRoutingInput } from './candidate-router';
import type { FabricExecutionPolicy } from './contract';
import { GENERATIVE_CAPABILITY_DESCRIPTORS } from './generative-catalog';
import type { ProviderLifecycleRead } from './provider-lifecycle-service';

type HostClinicalCapability = 'smart_import' | 'patient_insight';
type KillSwitchState = Readonly<{ status: 'enabled' }> | Readonly<{ status: 'denied'; code: 'disabled' | 'unavailable' }>;
export type HostLocalClinicalRouteDependencies = Readonly<{
    lifecycle: Readonly<{ read(): ProviderLifecycleRead }>;
    binding: Readonly<{ readClinical(): Promise<HostLocalProviderBindingResult> }>;
    readiness: Readonly<{ observeClinical(resolution: LocalProviderResolution): Promise<HostLocalProviderReadinessResult> }>;
    route: typeof routeHostResolvedCandidateCapability;
}>;
type RoutedResolution = NonNullable<ReturnType<typeof routeHostResolvedCandidateCapability>['resolution']>;
export type HostLocalClinicalRoute =
    | Readonly<{ status: 'denied'; code: 'lifecycle_missing' | 'lifecycle_corrupt' | 'lifecycle_unavailable'
        | 'provider_binding_denied' | 'provider_unready' | 'model_unavailable' | 'fabric_denied'; cause?: unknown }>
    | Readonly<{ status: 'resolved'; resolution: RoutedResolution; binding: LocalProviderResolution }>;

export type HostKillSwitchDenial = Readonly<{ code: 'kill_switch_disabled' | 'kill_switch_unavailable'; cause?: unknown }>;

export async function readHostKillSwitchDenial(readKillSwitch: () => Promise<KillSwitchState>): Promise<HostKillSwitchDenial | null> {
    try {
        const state = await readKillSwitch();
        if (state.status !== 'enabled') return Object.freeze({ code: state.code === 'disabled' ? 'kill_switch_disabled' : 'kill_switch_unavailable' });
    } catch (cause) { return Object.freeze({ code: 'kill_switch_unavailable', cause }); }
    return null;
}

function clinicalExecutionPolicy(capability: HostClinicalCapability, requestId: string): FabricExecutionPolicy {
    const descriptor = GENERATIVE_CAPABILITY_DESCRIPTORS[capability];
    return Object.freeze({ schemaVersion: 'mediflow.ai.execution-policy.v1', requestId, capability,
        authorityPlane: 'clinical_application', operation: descriptor.operation, dataClass: descriptor.dataClass,
        allowedVenues: Object.freeze(['local_process'] as const), egressProfileId: descriptor.egressProfileId,
        consentRef: null, retention: 'not_persisted', review: descriptor.review, provenanceRequired: true, fallback: 'none' });
}

export async function resolveHostLocalClinicalRoute(dependencies: HostLocalClinicalRouteDependencies,
    capability: HostClinicalCapability, requestId: string): Promise<HostLocalClinicalRoute> {
    const denied = (code: Extract<HostLocalClinicalRoute, { status: 'denied' }>['code'], cause?: unknown): HostLocalClinicalRoute =>
        Object.freeze(cause === undefined ? { status: 'denied', code } : { status: 'denied', code, cause });
    let lifecycleState: Extract<ProviderLifecycleRead, { status: 'available' }>;
    try {
        const lifecycle = dependencies.lifecycle.read();
        if (lifecycle.status !== 'available') return denied(lifecycle.reason === 'missing' ? 'lifecycle_missing'
            : lifecycle.reason === 'corrupt' ? 'lifecycle_corrupt' : 'lifecycle_unavailable');
        lifecycleState = lifecycle;
    } catch (cause) { return denied('lifecycle_unavailable', cause); }
    let binding: LocalProviderResolution;
    try {
        const result = await dependencies.binding.readClinical();
        if (result.status !== 'available') return denied('provider_binding_denied');
        binding = result.resolution;
    } catch (cause) { return denied('provider_binding_denied', cause); }
    let observation: HostLocalProviderReadinessResult['observation'];
    try {
        const readiness = await dependencies.readiness.observeClinical(binding);
        if (readiness.status !== 'available') return denied(readiness.code === 'model_unavailable' ? 'model_unavailable' : 'provider_unready');
        observation = readiness.observation;
    } catch (cause) { return denied('provider_unready', cause); }
    let routed: ReturnType<typeof routeHostResolvedCandidateCapability>;
    try {
        const routeInput: HostResolvedCandidateRoutingInput = Object.freeze({
            policy: clinicalExecutionPolicy(capability, requestId),
            request: Object.freeze({ descriptor: GENERATIVE_CAPABILITY_DESCRIPTORS[capability], venue: 'local_process', generative: binding }),
            observations: Object.freeze([observation]),
        });
        routed = dependencies.route(routeInput, lifecycleState.record.lifecycle);
    } catch (cause) { return denied('fabric_denied', cause); }
    const resolution = routed.resolution;
    if (routed.decision.outcome !== 'resolved' || !routed.decision.receipt || !resolution
        || routed.decision.receipt !== resolution.receipt || resolution.generative !== binding) return denied('fabric_denied');
    return Object.freeze({ status: 'resolved', resolution, binding });
}
