import 'server-only';

import { executeAnthropicMessagesV2, type AnthropicMessagesExecutionInputV2, type AnthropicMessagesTransportV2 } from './anthropic-messages-adapter';
import {
    ANTHROPIC_WORKSPACE_AUTHORITY_V1_SCHEMA, anthropicWorkspaceAuthorityValid, createAnthropicMessagesOfficialHttpsTransport,
} from './anthropic-messages-official-transport';
import { executeOpenAIResponsesV2, type OpenAIResponsesExecutionInputV2, type OpenAIResponsesTransportV2 } from './openai-responses-adapter';
import { createOpenAIResponsesOfficialHttpsTransport } from './openai-responses-official-transport';
import { createAbsentProviderLifecycleV2, transitionProviderLifecycleV2, type ProviderLifecycleV2 } from './provider-lifecycle';
import type { ProviderOperationReceiptV2 } from './provider-operation-policy';
import { CLOUD_DATA_USE_PROFILES, qualifiedOperationModel, type QualifiedCloudDataUse, type QualifiedCloudOperation, type QualifiedCloudProvider } from './provider-qualified-models';
import { createProviderSecretBrokerV2 } from './provider-secret-broker';

export { ANTHROPIC_WORKSPACE_AUTHORITY_V1_SCHEMA };

export type OfficialProviderFetch = (url: string, init: RequestInit) => Promise<Response>;
export type OfficialProviderSources = Readonly<{ now(): unknown; readEnv(name: string): unknown; fetch: OfficialProviderFetch }>;
export type OfficialProviderComposition = Readonly<{
    provider: QualifiedCloudProvider;
    instanceBinding: Readonly<Record<string, unknown>>;
    lifecycle: ProviderLifecycleV2;
    evidence: Readonly<Record<string, unknown>>;
    secretRef: Readonly<{ scheme: 'env'; name: 'OPENAI_API_KEY' | 'ANTHROPIC_API_KEY' }>;
    workspaceAuthority: Readonly<Record<string, unknown>> | null;
}>;
export type OfficialProviderExecution = Readonly<{ outputText: string; receipt: ProviderOperationReceiptV2 }>;

export const OFFICIAL_PROVIDER_IDS = Object.freeze({
    openai: Object.freeze({ instance: 'pvi_11111111111111111111111111111111', workspace: 'pws_11111111111111111111111111111111', auth: 'par_11111111111111111111111111111111', secret: 'OPENAI_API_KEY' }),
    anthropic: Object.freeze({ instance: 'pvi_22222222222222222222222222222222', workspace: 'pws_22222222222222222222222222222222', auth: 'par_22222222222222222222222222222222', secret: 'ANTHROPIC_API_KEY' }),
} as const);
const MAX_BYTES = 262_144;

const TITLE: object = Object.freeze(Object.create(null));

/** True only for the title this module holds. Adapters, transports and the secret broker refuse to act without it. */
export function isOfficialProviderTitle(value: unknown): boolean {
    return value === TITLE;
}

export function createOfficialProviderSecretBroker(sources: unknown) {
    return createProviderSecretBrokerV2(TITLE, sources);
}

export function createOfficialProviderTransport(provider: 'openai', factory: unknown): OpenAIResponsesTransportV2;
export function createOfficialProviderTransport(provider: 'anthropic', factory: unknown): AnthropicMessagesTransportV2;
export function createOfficialProviderTransport(provider: QualifiedCloudProvider, factory: unknown) {
    return provider === 'openai' ? createOpenAIResponsesOfficialHttpsTransport(TITLE, factory) : createAnthropicMessagesOfficialHttpsTransport(TITLE, factory);
}

export function executeOfficialProviderAdapter(provider: 'openai', input: OpenAIResponsesExecutionInputV2): Promise<OfficialProviderExecution>;
export function executeOfficialProviderAdapter(provider: 'anthropic', input: AnthropicMessagesExecutionInputV2): Promise<OfficialProviderExecution>;
export function executeOfficialProviderAdapter(provider: QualifiedCloudProvider, input: OpenAIResponsesExecutionInputV2 | AnthropicMessagesExecutionInputV2) {
    return provider === 'openai' ? executeOpenAIResponsesV2(TITLE, input as OpenAIResponsesExecutionInputV2)
        : executeAnthropicMessagesV2(TITLE, input as AnthropicMessagesExecutionInputV2);
}

/** The one place that turns a host composition into an official provider request. */
export async function executeOfficialProviderComposition(
    composition: OfficialProviderComposition, sources: OfficialProviderSources, input: string,
    outputSchema?: Readonly<Record<string, unknown>>, signal?: AbortSignal,
): Promise<OfficialProviderExecution> {
    const broker = createOfficialProviderSecretBroker(Object.freeze({ now: sources.now, readEnv: sources.readEnv }));
    const common = { lifecycle: composition.lifecycle, evidence: composition.evidence, secretRef: composition.secretRef, broker, input,
        now: sources.now, ...(signal ? { signal } : {}), ...(outputSchema ? { outputSchema } : {}) };
    return composition.provider === 'openai'
        ? executeOfficialProviderAdapter('openai', { ...common, transport: createOfficialProviderTransport('openai',
            Object.freeze({ instanceBinding: composition.instanceBinding, fetch: sources.fetch })) } as OpenAIResponsesExecutionInputV2)
        : executeOfficialProviderAdapter('anthropic', { ...common, transport: createOfficialProviderTransport('anthropic',
            Object.freeze({ instanceBinding: composition.instanceBinding, workspaceAuthority: composition.workspaceAuthority, fetch: sources.fetch })) } as AnthropicMessagesExecutionInputV2);
}

export type OfficialProviderConfiguration = 'ready' | 'credential_missing' | 'configuration_incomplete';

/** Whether the host can compose a request for this provider: the key through the broker, and for Anthropic a valid workspace authority. */
export function officialProviderConfiguration(provider: QualifiedCloudProvider, operation: QualifiedCloudOperation, sources: OfficialProviderSources): OfficialProviderConfiguration {
    const broker = createOfficialProviderSecretBroker(Object.freeze({ now: sources.now, readEnv: sources.readEnv }));
    try {
        broker.revoke(broker.issue({ providerId: provider, operation, generation: 1,
            secretRef: Object.freeze({ scheme: 'env', name: OFFICIAL_PROVIDER_IDS[provider].secret }) }));
    } catch { return 'credential_missing'; }
    if (provider === 'anthropic' && !anthropicWorkspaceAuthorityValid(anthropicWorkspaceAuthority((name) => sources.readEnv(name)), OFFICIAL_PROVIDER_IDS.anthropic.workspace)) {
        return 'configuration_incomplete';
    }
    return 'ready';
}

function anthropicWorkspaceAuthority(readEnv: (name: string) => unknown): Readonly<Record<string, unknown>> {
    return Object.freeze({ schemaVersion: ANTHROPIC_WORKSPACE_AUTHORITY_V1_SCHEMA, workspaceRef: OFFICIAL_PROVIDER_IDS.anthropic.workspace,
        keyScope: readEnv('MEDIFLOW_ANTHROPIC_KEY_SCOPE'), workspaceId: readEnv('MEDIFLOW_ANTHROPIC_WORKSPACE_ID') });
}

export type OfficialProviderCall = Readonly<{
    provider: QualifiedCloudProvider; operation: QualifiedCloudOperation; dataClass: QualifiedCloudDataUse;
    consentRef: string; redactionReceiptSha256: string;
}>;

export function officialProviderComposition(call: OfficialProviderCall, readEnv: (name: string) => unknown): OfficialProviderComposition | null {
    const qualified = qualifiedOperationModel(call.provider, call.operation);
    if (!qualified || !qualified.dataUses.includes(call.dataClass)) return null;
    const identity = OFFICIAL_PROVIDER_IDS[call.provider];
    const profiles = CLOUD_DATA_USE_PROFILES[call.dataClass];
    const clinical = call.dataClass === 'redacted_clinical';
    const binding = Object.freeze({ schemaVersion: 'mediflow.ai.provider-binding.v2', operation: call.operation, providerId: call.provider,
        kind: 'cloud', venue: 'cloud', model: qualified.model, dataClass: call.dataClass,
        egressProfileRef: profiles.egressProfileRef, retentionProfileRef: profiles.retentionProfileRef, consentRef: call.consentRef,
        timeoutMs: qualified.timeoutMs, maxInputBytes: MAX_BYTES, maxOutputBytes: MAX_BYTES, fallback: 'none' });
    const configured = transitionProviderLifecycleV2(createAbsentProviderLifecycleV2(), { type: 'configure', binding });
    const lifecycle = transitionProviderLifecycleV2(transitionProviderLifecycleV2(configured, { type: 'validate' }), { type: 'enable' });
    const profile = Object.freeze({ schemaVersion: 'mediflow.ai.provider-instance-profile.v2', providerType: call.provider,
        providerInstance: Object.freeze({ instanceRef: identity.instance, workspaceRef: identity.workspace }),
        auth: Object.freeze({ schemaVersion: 'mediflow.ai.provider-auth-policy.v2', credentialClass: 'api_key', authRef: identity.auth }),
        model: qualified.model, capabilities: Object.freeze([call.operation]), groups: Object.freeze(['group.review-only.v1']),
        bindings: Object.freeze([Object.freeze({ operation: call.operation, groupRef: 'group.review-only.v1' })]),
        functionAllowlist: Object.freeze([]), venue: 'cloud', egress: 'official_provider_api',
        egressProfileRef: profiles.egressProfileRef, residency: 'provider_managed', residencyProfileRef: 'residency.provider-managed.v1',
        retention: 'provider_declared', retentionProfileRef: profiles.retentionProfileRef, dataUse: call.dataClass,
        dataUseProfileRef: profiles.dataUseProfileRef });
    const workspaceAuthority = call.provider === 'openai' ? null : anthropicWorkspaceAuthority(readEnv);
    return Object.freeze({
        provider: call.provider,
        instanceBinding: Object.freeze({ schemaVersion: 'mediflow.ai.provider-instance-lifecycle-binding.v2',
            providerInstanceRef: identity.instance, profile, lifecycle }),
        lifecycle,
        evidence: Object.freeze({ schemaVersion: 'mediflow.ai.provider-policy-evidence.v2', egressProfileRef: profiles.egressProfileRef,
            retentionProfileRef: profiles.retentionProfileRef, consentRef: call.consentRef, egressPromoted: clinical,
            retentionEligible: clinical, consentCurrent: true, redactionReceiptSha256: call.redactionReceiptSha256 }),
        secretRef: Object.freeze({ scheme: 'env' as const, name: identity.secret }),
        workspaceAuthority,
    });
}
