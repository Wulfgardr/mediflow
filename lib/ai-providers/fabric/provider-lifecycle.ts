import { isEgressGateOpen } from '../../ai-egress-gate';
import { isRecord } from '../../is-record';
import { CREDENTIAL_CLASS_PROPERTIES, isCredentialClass, type ProviderOnboardingState } from './onboarding';
import type { CredentialClass } from './contract';

export const PROVIDER_LIFECYCLE_SCHEMA_VERSION = 'mediflow.ai.provider-lifecycle.v1' as const;

export const PROVIDER_LIFECYCLE_STATES = Object.freeze(['available_unqualified', 'degraded', 'revoked'] as const);

export type ProviderLifecycleStatus = typeof PROVIDER_LIFECYCLE_STATES[number];

export type ProviderLifecycleState = Readonly<{
    schemaVersion: typeof PROVIDER_LIFECYCLE_SCHEMA_VERSION;
    provider: string;
    credentialClass: CredentialClass;
    status: ProviderLifecycleStatus;
}>;

export type ProviderLifecycleEvent = 'degrade' | 'recover' | 'revoke';

export type ProviderLifecycleErrorCode =
    | 'onboarding_not_enabled'
    | 'credential_class_forbidden'
    | 'egress_profile_unsatisfied'
    | 'transition_invalid'
    | 'snapshot_invalid';

export class ProviderLifecycleError extends Error {
    constructor(public readonly code: ProviderLifecycleErrorCode) {
        super(`Provider lifecycle rejected: ${code}`);
        this.name = 'ProviderLifecycleError';
    }
}

const PROVIDER_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/;
const LIFECYCLE_KEYS = 'credentialClass,provider,schemaVersion,status';
const TRANSITIONS: ReadonlyMap<unknown, Readonly<Partial<Record<ProviderLifecycleStatus, ProviderLifecycleStatus>>>> = new Map([
    ['degrade', { available_unqualified: 'degraded' }],
    ['recover', { degraded: 'available_unqualified' }],
    ['revoke', { available_unqualified: 'revoked', degraded: 'revoked' }],
]);

function isProvider(value: unknown): value is string {
    return typeof value === 'string' && PROVIDER_PATTERN.test(value);
}

function freezeState(provider: string, credentialClass: CredentialClass, status: ProviderLifecycleStatus): ProviderLifecycleState {
    return Object.freeze({ schemaVersion: PROVIDER_LIFECYCLE_SCHEMA_VERSION, provider, credentialClass, status });
}

/**
 * Starts the operational lifecycle only from an already enabled onboarding
 * record. The lifecycle stores no broker material and never makes an egress
 * decision: it only records a local admission outcome.
 */
export function admitProvider(onboarding: ProviderOnboardingState): ProviderLifecycleState {
    if (!isRecord(onboarding)) throw new ProviderLifecycleError('onboarding_not_enabled');
    const { schemaVersion, provider, credentialClass, step, attestation } = onboarding;
    if (
        schemaVersion !== 'mediflow.ai.provider-onboarding.v1'
        || !isProvider(provider)
        || !isCredentialClass(credentialClass)
        || step !== 'enabled'
        || !['none', 'available_unqualified'].includes(attestation)
    ) throw new ProviderLifecycleError('onboarding_not_enabled');
    if (!CREDENTIAL_CLASS_PROPERTIES[credentialClass].grantsProviderAccess) throw new ProviderLifecycleError('credential_class_forbidden');
    if (!isEgressGateOpen() && credentialClass !== 'local_model') throw new ProviderLifecycleError('egress_profile_unsatisfied');
    return freezeState(provider, credentialClass, 'available_unqualified');
}

/**
 * Applies the only legal state transitions. Revocation is terminal; recovery
 * is intentionally possible only from degraded.
 */
export function transitionProviderLifecycle(state: ProviderLifecycleState, event: ProviderLifecycleEvent): ProviderLifecycleState {
    const { provider, credentialClass, status } = snapshotProviderLifecycle(state);
    const next = TRANSITIONS.get(event)?.[status];
    if (!next) throw new ProviderLifecycleError('transition_invalid');
    return freezeState(provider, credentialClass, next);
}

/**
 * Validates and copies an untrusted runtime value into the minimal,
 * serializable lifecycle shape. Extra fields are rejected so tokens,
 * endpoints, prompts, and payloads cannot cross this contract boundary.
 */
export function snapshotProviderLifecycle(value: unknown): ProviderLifecycleState {
    if (!isRecord(value)) throw new ProviderLifecycleError('snapshot_invalid');
    const keys = Object.keys(value);
    if (keys.length !== 4 || keys.sort().join() !== LIFECYCLE_KEYS) throw new ProviderLifecycleError('snapshot_invalid');
    const { schemaVersion, provider, credentialClass, status: rawStatus } = value;
    const status = PROVIDER_LIFECYCLE_STATES.find(item => item === rawStatus);
    if (schemaVersion !== PROVIDER_LIFECYCLE_SCHEMA_VERSION || !isProvider(provider) || !isCredentialClass(credentialClass) || !status) {
        throw new ProviderLifecycleError('snapshot_invalid');
    }
    return freezeState(provider, credentialClass, status);
}
