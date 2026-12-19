import { isRecord } from '../../is-record';
import { PROVIDER_LIFECYCLE_STATES, snapshotProviderLifecycle } from './provider-lifecycle';

export const PROVIDER_DISCLOSURE_SCHEMA_VERSION = 'mediflow.ai.provider-disclosure.v1' as const;

export const PROVIDER_DISCLOSURE_IDS = Object.freeze(['ollama', 'openai', 'anthropic'] as const);

export type ProviderDisclosureId = typeof PROVIDER_DISCLOSURE_IDS[number];
export type ProviderDisclosureSources = Readonly<{ ollama: () => unknown }>;

const unavailableReasons = ['missing', 'corrupt', 'unavailable'] as const;
export const LOCAL_DISCLOSURE_STATES = [...PROVIDER_LIFECYCLE_STATES, ...unavailableReasons, 'invalid'] as const;
type LocalDisclosure = typeof LOCAL_DISCLOSURE_STATES[number];
export type ProviderDisclosureLifecycle = LocalDisclosure | 'not_applicable';

export type ProviderDisclosureRow = ReturnType<typeof localRow | typeof cloudRow>;
export type ProviderDisclosureSnapshot = ReturnType<typeof providerDisclosureFor>;

function hasExactKeys(value: object, expected: readonly string[]): boolean {
    const keys = Reflect.ownKeys(value);
    return keys.length === expected.length && expected.every((key) => keys.includes(key));
}

function readField(value: object, key: string): unknown {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !Object.hasOwn(descriptor, 'value')) throw new Error();
    return descriptor.value;
}

function readLocalLifecycle(read: () => unknown): LocalDisclosure {
    let value: unknown;
    try {
        value = read();
    } catch {
        return 'unavailable';
    }

    try {
        if (!isRecord(value)) return 'invalid';
        const status = readField(value, 'status');
        if (status === 'denied') {
            if (!hasExactKeys(value, ['status', 'reason'])) return 'invalid';
            const reason = readField(value, 'reason');
            return unavailableReasons.find(item => item === reason) ?? 'invalid';
        }
        if (status !== 'available' || !hasExactKeys(value, ['status', 'record'])) return 'invalid';
        const record = readField(value, 'record');
        if (!isRecord(record)) return 'invalid';
        const lifecycle = snapshotProviderLifecycle(readField(record, 'lifecycle'));
        if (lifecycle.provider !== 'ollama' || lifecycle.credentialClass !== 'local_model') return 'invalid';
        return lifecycle.status;
    } catch {
        return 'invalid';
    }
}

const localDeclaration = Object.freeze({
    lifecycle: 'host_managed', runtimeObservation: 'operation_receipt_required',
    venue: 'local_process', egress: 'none', credentialClass: 'local_model',
    executionDisposition: 'proposal_only_candidate', accessBoundary: 'not_applicable',
} as const);

const cloudDeclaration = Object.freeze({
    lifecycle: 'informational_only', runtimeObservation: 'disabled',
    venue: 'cloud', egress: 'disabled', credentialClass: 'separate_api_access_required',
    executionDisposition: 'execution_disabled', accessBoundary: 'consumer_subscription_is_not_api_access',
} as const);

const notObserved = Object.freeze({ runtimeObservation: 'not_observed', venue: null, egress: null } as const);

function localRow(lifecycle: LocalDisclosure) {
    const observed = PROVIDER_LIFECYCLE_STATES.some(state => state === lifecycle);
    const effective = Object.freeze({
        lifecycle, ...notObserved, credentialClass: observed ? 'local_model' as const : null,
        executionDisposition: lifecycle === 'available_unqualified' ? 'not_observed' as const : 'denied_by_contract' as const,
    });
    return Object.freeze({ id: 'ollama', label: 'Ollama', declared: localDeclaration, effective });
}

function cloudRow(id: 'openai' | 'anthropic', label: string) {
    const effective = Object.freeze({
        lifecycle: 'not_applicable', ...notObserved, credentialClass: null, executionDisposition: 'execution_disabled',
    } as const);
    return Object.freeze({ id, label, declared: cloudDeclaration, effective });
}

const openai = cloudRow('openai', 'OpenAI');
const anthropic = cloudRow('anthropic', 'Anthropic');

export function providerDisclosureFor(lifecycle: LocalDisclosure) {
    return Object.freeze({
        schemaVersion: PROVIDER_DISCLOSURE_SCHEMA_VERSION,
        providers: Object.freeze([localRow(lifecycle), openai, anthropic]),
    });
}

export function buildProviderDisclosureSnapshot(sources: ProviderDisclosureSources): ProviderDisclosureSnapshot {
    return providerDisclosureFor(readLocalLifecycle(sources.ollama));
}
