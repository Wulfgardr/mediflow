/* content/provenance DTOs only. No DTO authorizes execution. */
import { z } from 'zod';
import { MODEL_EFFORTS } from '../chatgpt-execution/execution-contract';
import { FUNCTION_MODEL_IDS, type FunctionModelId } from '../ai-function-availability';
export type OrdinaryFunction = FunctionModelId;
export function ordinaryWireObject(value: unknown, keys: readonly string[]): Record<string, unknown> | null {
    try {
        if (!value || typeof value !== 'object' || Array.isArray(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value))
            || Reflect.ownKeys(value).length !== keys.length) return null;
        const v: Record<string, unknown> = {};
        for (const k of keys) { const d = Object.getOwnPropertyDescriptor(value, k); if (!d?.enumerable || !('value' in d)) return null; v[k] = d.value; }
        return v;
    } catch { return null; }
}
export const modelEffort = z.enum(MODEL_EFFORTS);
export const modelName = z.string().max(160).regex(/^[^\x00-\x1f\x7f]+$/u).refine(value => !!value.trim());
const preference = z.preprocess(value => ordinaryWireObject(value, ['use', 'model', 'effort']), z.strictObject({
    use: z.enum(['local', 'chatgpt_subscription']), model: modelName.nullable(), effort: modelEffort.nullable(),
}).refine(row => (row.model === null) === (row.effort === null)).readonly());
const settingsShape = {
    schema: z.literal('mediflow.chatgpt-ordinary-settings.v1'), enabled: z.boolean(), retention: z.literal('chatgpt_service_terms_apply'),
    preferences: z.preprocess(value => ordinaryWireObject(value, FUNCTION_MODEL_IDS), z.record(z.enum(FUNCTION_MODEL_IDS), preference).readonly()),
};
export const storedPolicy = z.strictObject(settingsShape).readonly();
export const browserPolicy = z.strictObject({
    ...settingsShape, revision: z.string().regex(/^sha256_[a-f0-9]{64}$/u),
    lanes: z.preprocess(value => ordinaryWireObject(value, FUNCTION_MODEL_IDS.filter(id => Object.hasOwn(value ?? {}, id))),
        z.partialRecord(z.enum(FUNCTION_MODEL_IDS), z.string().optional()).readonly()),
}).readonly();
export const payloadHash = z.string().regex(/^[0-9a-f]{64}$/u);
export const sourceHash = z.string().regex(/^sha256_[0-9a-f]{64}$/u);
export const wireName = z.string().max(256).regex(/^[^\x00-\x1f\x7f]+$/u);
export const openAiDestinations = z.tuple([z.literal('auth.openai.com:443'), z.literal('chatgpt.com:443')]).readonly();
export const disclosureSchema = z.strictObject({
    schema: z.literal('mediflow.chatgpt-ordinary-disclosure.v1'), operation: z.enum(FUNCTION_MODEL_IDS),
    profileVersion: z.literal('mediflow.ordinary-redacted-profile.v1'), revision: wireName, contextRevision: wireName, attemptRevision: wireName,
    qualificationRevision: wireName, sourceSha256: sourceHash, payloadSha256: payloadHash, payloadBytes: z.int().positive(),
    egress: openAiDestinations, proposalOnly: z.literal(true), clinicalWrites: z.literal(0),
});
const remote = { capability: z.enum(FUNCTION_MODEL_IDS), provider: z.literal('chatgpt_subscription'), venue: z.literal('cloud'), model: modelName };
const remoteReceipt = z.strictObject({
    schemaVersion: z.literal('mediflow.ai.chatgpt-receipt.v1'), ...remote, effort: modelEffort,
    egress: z.literal('redacted_explicit_consent'), retention: settingsShape.retention, fallback: z.literal('none'),
    sourceSha256: sourceHash, payloadSha256: payloadHash, outputSha256: payloadHash,
});
const remoteProvenance = z.strictObject({
    schemaVersion: z.literal('mediflow.ai.chatgpt-provenance.v1'), ...remote,
    preprocessing: z.tuple([z.literal('context_minimization'), z.literal('layer1_redaction'), z.literal('layer2_redaction'), z.literal('envelope_validation')]).readonly(),
    receipt: z.preprocess(value => ordinaryWireObject(value, Object.keys(remoteReceipt.shape)), remoteReceipt.readonly()),
});
export type OrdinaryRemoteReceipt = Readonly<z.output<typeof remoteReceipt>>;
export type OrdinaryRemoteProvenance = Readonly<z.output<typeof remoteProvenance>>;
export function parseOrdinaryRemoteReceipt(value: unknown, functionId: OrdinaryFunction): OrdinaryRemoteReceipt | null {
    const result = remoteReceipt.safeParse(ordinaryWireObject(value, Object.keys(remoteReceipt.shape)));
    return result.success && result.data.capability === functionId ? Object.freeze(result.data) : null;
}
export function parseOrdinaryRemoteProvenance(value: unknown, receipt: OrdinaryRemoteReceipt): OrdinaryRemoteProvenance | null {
    const result = remoteProvenance.safeParse(ordinaryWireObject(value, Object.keys(remoteProvenance.shape)));
    if (!result.success || result.data.capability !== receipt.capability || result.data.model !== receipt.model
        || !remoteReceipt.keyof().options.every(key => result.data.receipt[key] === receipt[key])) return null;
    return Object.freeze(result.data);
}
export const ORDINARY_FLOW_SCHEMA = 'mediflow.chatgpt-ordinary-flow.v1' as const;
export const ORDINARY_SELECTION_SCHEMA = 'mediflow.function-model-chatgpt-choice.v1' as const;
export type OrdinaryFlowState = Readonly<{ schema: typeof ORDINARY_FLOW_SCHEMA; attemptId: string; functionId: OrdinaryFunction;
    quota?: import('../chatgpt-execution/quota-view').ExecutionQuotaView | null;
    phase: 'preparing' | 'needs_consent' | 'consented' | 'awaiting_login' | 'connected' | 'ready' | 'generating' | 'closed'; expiresAt: number }>;

export type OrdinaryEmptyFlowStatus = Readonly<{ schema: typeof ORDINARY_FLOW_SCHEMA; attemptId: null } & (
    { phase: 'closed'; cleanupConfirmed: true } | { phase: 'recovery_required'; cleanupConfirmed: false }
)>;
