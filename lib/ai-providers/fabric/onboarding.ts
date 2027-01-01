import { isEgressGateOpen } from '../../ai-egress-gate';
import { isRecord } from '../../is-record';
import type { CredentialClass } from './contract';

export const ONBOARDING_STEPS = Object.freeze(['declared', 'configured', 'credentialed', 'attested', 'enabled'] as const);

export type OnboardingStep = typeof ONBOARDING_STEPS[number];

export type CredentialClassProperties = Readonly<{
    grantsProviderAccess: boolean;
    requiresCredentialSecret: boolean;
    requiresLocalAttestation: boolean;
    cloudOnly: boolean;
}>;

const CLOUD_API = Object.freeze({ grantsProviderAccess: true, requiresCredentialSecret: true, requiresLocalAttestation: false, cloudOnly: true });
export const CREDENTIAL_CLASS_PROPERTIES: Readonly<Record<CredentialClass, CredentialClassProperties>> = Object.freeze({
    local_model: Object.freeze({ grantsProviderAccess: true, requiresCredentialSecret: false, requiresLocalAttestation: true, cloudOnly: false }),
    api_key: CLOUD_API,
    oauth: CLOUD_API,
    consumer_login: Object.freeze({ ...CLOUD_API, grantsProviderAccess: false }),
    subscription: Object.freeze({ ...CLOUD_API, grantsProviderAccess: false, requiresCredentialSecret: false }),
});

export type ProviderOnboardingState = Readonly<{
    schemaVersion: 'mediflow.ai.provider-onboarding.v1';
    provider: string;
    credentialClass: CredentialClass;
    step: OnboardingStep;
    attestation: 'none' | 'available_unqualified';
}>;

export type OnboardingErrorCode =
    | 'invalid_event'
    | 'step_order_violation'
    | 'credential_class_forbidden'
    | 'attestation_required'
    | 'egress_profile_unsatisfied';

export class OnboardingError extends Error {
    constructor(public readonly code: OnboardingErrorCode) {
        super(`Provider onboarding rejected: ${code}`);
        this.name = 'OnboardingError';
    }
}

const TRANSITIONS = Object.freeze({
    configure: { from: 'declared', to: 'configured', egressGated: false },
    credential_declared: { from: 'configured', to: 'credentialed', egressGated: false },
    attest_local: { from: 'credentialed', to: 'attested', egressGated: true },
    enable: { from: 'attested', to: 'enabled', egressGated: true },
} as const);

export type OnboardingEvent = Readonly<{ type: keyof typeof TRANSITIONS }>;

export function startOnboarding(provider: string, credentialClass: CredentialClass): ProviderOnboardingState {
    if (!isProviderName(provider)) throw new OnboardingError('invalid_event');
    if (!isCredentialClass(credentialClass)) throw new OnboardingError('credential_class_forbidden');
    return Object.freeze({ schemaVersion: 'mediflow.ai.provider-onboarding.v1', provider, credentialClass, step: 'declared', attestation: 'none' });
}

export function advanceOnboarding(state: ProviderOnboardingState, event: OnboardingEvent): ProviderOnboardingState {
    if (!isOnboardingState(state) || !isOnboardingEvent(event)) throw new OnboardingError('invalid_event');
    const { schemaVersion, provider, credentialClass, attestation } = state;
    const { from, to, egressGated } = TRANSITIONS[event.type];
    const properties = CREDENTIAL_CLASS_PROPERTIES[credentialClass];
    if (state.step !== from) throw new OnboardingError('step_order_violation');
    if (to === 'credentialed' && !properties.grantsProviderAccess) throw new OnboardingError('credential_class_forbidden');
    if (egressGated && properties.cloudOnly && !isEgressGateOpen()) throw new OnboardingError('egress_profile_unsatisfied');
    if (to === 'enabled' && properties.requiresLocalAttestation && attestation !== 'available_unqualified') {
        throw new OnboardingError('attestation_required');
    }
    const attested = to === 'attested' && properties.requiresLocalAttestation;
    return Object.freeze({ schemaVersion, provider, credentialClass, step: to, attestation: attested ? 'available_unqualified' : attestation });
}

function isProviderName(value: unknown): value is string {
    return typeof value === 'string' && value.trim().length > 0;
}

export function isCredentialClass(value: unknown): value is CredentialClass {
    return typeof value === 'string' && Object.hasOwn(CREDENTIAL_CLASS_PROPERTIES, value);
}

function isOnboardingState(value: unknown): value is ProviderOnboardingState {
    return isRecord(value)
        && value.schemaVersion === 'mediflow.ai.provider-onboarding.v1'
        && isProviderName(value.provider)
        && isCredentialClass(value.credentialClass)
        && ONBOARDING_STEPS.some(step => step === value.step)
        && ['none', 'available_unqualified'].some(attestation => attestation === value.attestation);
}

function isOnboardingEvent(value: unknown): value is OnboardingEvent {
    return isRecord(value) && typeof value.type === 'string' && Object.hasOwn(TRANSITIONS, value.type);
}
