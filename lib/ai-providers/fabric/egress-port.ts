import { isRecord } from '../../is-record';
import type { FabricCapabilityId, GenerativeCapabilityId } from './contract';

export const PROVIDER_EGRESS_DENIALS = Object.freeze([
    'input_invalid', 'provider_disabled', 'identifiers_in_clear', 'redaction_unproven', 'redaction_not_promoted',
    'capability_unsupported', 'raw_media_forbidden', 'declaration_missing', 'model_unmeasured',
] as const);
export const PROVIDER_EGRESS_FAILURES = Object.freeze([
    'input_invalid', 'egress_changed', 'credential_missing', 'provider_failed', 'response_invalid',
] as const);
export const PROVIDER_EGRESS_PROVIDERS = Object.freeze(['openai', 'anthropic'] as const);
const EGRESS_CAPABILITIES = Object.freeze(['dossier_step_entries'] as const);
const EGRESS_PAYLOADS = Object.freeze(['redacted_text', 'synthetic_trial'] as const);
const RAW_MEDIA = Object.freeze(['raw_audio', 'raw_pdf', 'raw_image'] as const);
const SHA256_PATTERN = /^[0-9a-f]{64}$/;

export type ProviderEgressProvider = typeof PROVIDER_EGRESS_PROVIDERS[number];
export type ProviderEgressCapability = Extract<GenerativeCapabilityId, typeof EGRESS_CAPABILITIES[number]>;
export type ProviderEgressDenial = typeof PROVIDER_EGRESS_DENIALS[number];
export type ProviderEgressFailure = typeof PROVIDER_EGRESS_FAILURES[number];
export type CloudEgressPortRequest = Readonly<{
    capability: GenerativeCapabilityId;
    provider: ProviderEgressProvider;
    payloadKind: typeof EGRESS_PAYLOADS[number];
    preparedHandle: unknown;
    syntheticInput?: string;
}>;
export type CloudEgressPortOutcome =
    | Readonly<{
        kind: 'admitted'; capability: ProviderEgressCapability; provider: ProviderEgressProvider; model: string; bodySha256: string;
        redactionProof: Readonly<{ engineId: string; promotionEvidenceRef: string | null }>;
        execute(confirmedSha256: string, signal?: AbortSignal): Promise<Readonly<{ content: string; latencyMs: number }>>;
    }>
    | Readonly<{ kind: 'denied'; reason: ProviderEgressDenial }>;
export type ProviderEgressStatusView = Readonly<{
    declaration: unknown;
    providers: readonly Readonly<{ provider: ProviderEgressProvider; model: string; enabled: boolean; clinicalMeasure?: string | null }>[];
}>;
export type CloudEgressGate = Readonly<{
    providerEgressStatus(): ProviderEgressStatusView;
    evaluateCloudEgressPort(request: CloudEgressPortRequest): CloudEgressPortOutcome;
}>;
export type FabricCloudEgressRequest = Omit<CloudEgressPortRequest, 'provider' | 'payloadKind'> & Readonly<{
    provider: string;
    payloadKind: CloudEgressPortRequest['payloadKind'] | typeof RAW_MEDIA[number];
}>;
export type FabricCloudEgressPort = Readonly<{
    status(): ProviderEgressStatusView;
    evaluate(request: FabricCloudEgressRequest): CloudEgressPortOutcome;
}>;

export class ProviderEgressPortError extends Error {
    constructor(readonly code: ProviderEgressFailure) {
        super(`Provider egress failed: ${code}`);
        this.name = 'ProviderEgressPortError';
    }
}

const member = <T extends string>(values: readonly T[], value: unknown): T | undefined => values.find(item => item === value);
const errorCode = <T extends string>(codes: readonly T[], error: unknown, fallback: T): T =>
    member(codes, isRecord(error) ? error.code : undefined) ?? fallback;
const denied = (reason: ProviderEgressDenial): CloudEgressPortOutcome => Object.freeze({ kind: 'denied', reason });

const nonBlank = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
const isSha256 = (value: unknown): value is string => typeof value === 'string' && SHA256_PATTERN.test(value);
const all = (...checks: readonly boolean[]) => checks.every(Boolean);

export const isEgressProvider = (provider: string): boolean => member(PROVIDER_EGRESS_PROVIDERS, provider) !== undefined;

export function isCloudEgressOpen(status: ProviderEgressStatusView | null, capability: FabricCapabilityId,
    route: Readonly<{ provider: string; model: string }>): boolean {
    return all(Boolean(status?.declaration), member(EGRESS_CAPABILITIES, capability) !== undefined, Boolean(status?.providers.some(row =>
        all(row.provider === route.provider, row.model === route.model, row.enabled, nonBlank(row.clinicalMeasure)))));
}

export function createFabricCloudEgressPort(gate: CloudEgressGate): FabricCloudEgressPort {
    function evaluate(request: FabricCloudEgressRequest): CloudEgressPortOutcome {
        const input = { ...request };
        const capability = member(EGRESS_CAPABILITIES, input.capability);
        const provider = member(PROVIDER_EGRESS_PROVIDERS, input.provider);
        const payloadKind = member(EGRESS_PAYLOADS, input.payloadKind);
        if (member(RAW_MEDIA, input.payloadKind)) return denied('raw_media_forbidden');
        if (!capability) return denied('capability_unsupported');
        if (!provider || !payloadKind) return denied('input_invalid');
        const clinical = payloadKind === 'redacted_text';
        if (clinical && !isRecord(input.preparedHandle)) return denied('redaction_unproven');
        try {
            const outcome = gate.evaluateCloudEgressPort(Object.freeze({ ...input, capability, provider, payloadKind }));
            if (!isRecord(outcome)) return denied('input_invalid');
            if (outcome.kind === 'denied') return denied(member(PROVIDER_EGRESS_DENIALS, outcome.reason) ?? 'input_invalid');
            const { bodySha256, redactionProof, model } = outcome;
            if (!all(outcome.kind === 'admitted', outcome.capability === capability, outcome.provider === provider, nonBlank(model),
                isSha256(bodySha256), typeof outcome.execute === 'function', isRecord(redactionProof))) return denied('input_invalid');
            if (!nonBlank(redactionProof.engineId)) return denied('input_invalid');
            if (clinical && !nonBlank(redactionProof.promotionEvidenceRef)) return denied('redaction_not_promoted');
            if (clinical && !isCloudEgressOpen(gate.providerEgressStatus(), capability, { provider, model })) return denied('model_unmeasured');
            return Object.freeze({
                ...outcome,
                async execute(confirmedSha256: string, signal?: AbortSignal) {
                    if (confirmedSha256 !== bodySha256) throw new ProviderEgressPortError('egress_changed');
                    try {
                        const response = await outcome.execute(confirmedSha256, signal);
                        if (!isRecord(response) || !all(typeof response.content === 'string', typeof response.latencyMs === 'number', Number.isFinite(response.latencyMs))) {
                            throw new ProviderEgressPortError('response_invalid');
                        }
                        return Object.freeze({ content: response.content, latencyMs: response.latencyMs });
                    } catch (error) { throw new ProviderEgressPortError(errorCode(PROVIDER_EGRESS_FAILURES, error, 'provider_failed')); }
                },
            });
        } catch (error) { return denied(errorCode(PROVIDER_EGRESS_DENIALS, error, 'input_invalid')); }
    }
    return Object.freeze({ status: () => gate.providerEgressStatus(), evaluate });
}
