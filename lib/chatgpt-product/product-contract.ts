/* browser-safe. No host, account secret or caller corpus in these DTOs. */
import { z } from 'zod';
import { EXECUTION_CODES, isSupportedChatGptPlan, parseExecutionDenial, type ExecutionDenial, type SynthesisRequest, type SupportedChatGptPlan } from '../chatgpt-execution/execution-contract';
import { executionQuota } from '../chatgpt-execution/quota-view';
import { disclosureSchema, modelEffort, openAiDestinations, ordinaryWireObject, payloadHash } from './ordinary-wire';
export const PRODUCT_NAMESPACE = '/api/settings/ai/chatgpt/synthesis/' as const;
export const PRODUCT_OPERATION = 'synthetic_synthesis' as const;
export const PRODUCT_DATA_CLASS = 'synthetic_fixture' as const;
export const PRODUCT_MUTATIONS = ['prepare', 'consent', 'login/start', 'login/complete', 'login/cancel', 'read', 'models', 'generate', 'cancel', 'logout'] as const;
export type ProductMutation = typeof PRODUCT_MUTATIONS[number];
export type ProductOperation = ProductMutation | 'status';
export const PRODUCT_CODES = [...EXECUTION_CODES, 'consent_required', 'consent_stale', 'invalid_state', 'login_pending',
    'login_failed', 'login_expired', 'logout_unconfirmed', 'unauthorized', 'forbidden', 'method_not_allowed', 'preparation_unavailable'] as const;
export type ProductCode = typeof PRODUCT_CODES[number];
export class ProductError extends Error {
    constructor(readonly code: ProductCode, readonly denial: ExecutionDenial | null = null) { super(code); this.name = 'ProductError'; }
}
export const loginChallenge = z.strictObject({
    verificationUrl: z.string().min(1).max(2048).regex(/^[^\x00-\x20\x7f]+$/u).transform((value, ctx) => {
        const url = URL.parse(value);
        if (url?.protocol === 'https:' && url.hostname === 'auth.openai.com' && !url.port && !url.username && !url.password && !url.hash) return url.href;
        ctx.addIssue({ code: 'custom', message: 'invalid_response' });
        return z.NEVER;
    }),
    userCode: z.string().regex(/^[A-Za-z0-9-]{1,64}$/u),
}).readonly();
export type ProductLoginChallenge = z.infer<typeof loginChallenge>;
export const productRevision = z.string().regex(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u);
const text = (max: number) => z.string().min(1).max(max);
const deadline = z.int().positive().nullable();
const observation = z.enum(['not_observed', 'confirmed', 'unconfirmed']);
const sources = z.array(z.strictObject({ id: text(128), title: text(256), text: text(32_000), sha256: payloadHash }).readonly()).min(1).max(32)
    .refine(rows => new Set(rows.map(row => row.id)).size === rows.length && rows.reduce((sum, row) => sum + row.text.length, 0) <= 64_000).readonly();
const constraints = { dataClass: z.literal(PRODUCT_DATA_CLASS), proposalOnly: z.literal(true), clinicalWrites: z.literal(0) };
const notClaimed = z.literal('not_claimed');
const receipt = z.strictObject({
    denial: z.unknown().transform(parseExecutionDenial).optional(), localAuthorityWithdrawn: z.boolean(), egressWithdrawalRequested: z.boolean(),
    interruption: z.enum(['not_attempted', 'attempted', 'acknowledged']), remoteLogout: z.enum(['not_attempted', 'confirmed', 'unconfirmed']),
    leaderExit: observation, ownedGroupCessation: observation, cleanup: observation, escapedDescendants: z.literal('not_attested'),
    globalRemoteRevocation: notClaimed, secureErase: notClaimed, quotaRefund: notClaimed,
}).readonly();
const model = { model: text(256), effort: modelEffort };
const catalog = z.strictObject({
    revision: productRevision, choices: z.array(z.strictObject({ ...model, optionId: productRevision }).readonly()).min(1).max(800)
        .refine(rows => new Set(rows.map(row => row.optionId)).size === rows.length).readonly(),
}).readonly();
const synthesis = z.strictObject({
    ...constraints, status: z.literal('completed'), summary: text(4000), explanation: text(2000), sources,
    citations: z.array(z.strictObject({ sourceId: text(128), quote: text(2000), sourceSha256: payloadHash }).readonly()).min(1).max(32).readonly(),
    provenance: z.strictObject({ ...model, provider: z.literal('openai'), channel: z.literal('codex_app_server'),
        authentication: z.literal('chatgpt_subscription'), requestedServiceTier: z.literal('priority'), observedServiceTier: text(80).nullable(),
        fallback: z.literal('none'), fixtureId: text(128), inputSha256: payloadHash, outputSha256: payloadHash }).readonly(),
}).readonly();
const snapshot = z.strictObject({
    schema: z.literal('mediflow.chatgpt-product.v1'), contextRevision: productRevision, notice: z.enum(PRODUCT_CODES).nullable(),
    state: z.enum(['preparing', 'held', 'needs_consent', 'consented', 'starting', 'awaiting_login', 'verifying', 'connected', 'ready', 'generating', 'completed', 'canceled', 'error']),
    qualification: z.strictObject({ platform: text(80), revision: text(256), state: z.enum(['qualified', 'unqualified', 'unsupported']), missing: z.array(text(256)).max(32).readonly() }).readonly(),
    preparation: z.strictObject({ state: z.enum(['not_prepared', 'preparing', 'ready', 'in_use', 'closing', 'closed', 'blocked']), expiresAt: deadline }).readonly(),
    disclosure: z.strictObject({ ...constraints, operation: z.literal(PRODUCT_OPERATION), revision: productRevision, sources,
        egress: openAiDestinations, inputSha256: payloadHash, fixtureId: text(128), maximumDurationMs: z.literal(300_000) }).readonly(),
    authenticatedProcess: z.enum(['none', 'dedicated_execution']), plan: z.custom<SupportedChatGptPlan>(isSupportedChatGptPlan).nullable(),
    consentExpiresAt: deadline, loginExpiresAt: deadline, accountControlAdmitsExecution: z.literal(false),
    clinicalAdmission: z.literal('held'), manualGenerationOnly: z.literal(true), receipt,
    limits: executionQuota.nullable(), catalog: catalog.nullable(), result: synthesis.nullable(),
}).refine(({ state, catalog, disclosure, result }) => {
    if (catalog && state !== 'ready' && state !== 'generating') return false;
    if (!result) return true;
    const sourceById = new Map(disclosure.sources.map(source => [source.id, source]));
    return state === 'completed' && result.provenance.fixtureId === disclosure.fixtureId && result.provenance.inputSha256 === disclosure.inputSha256
        && JSON.stringify(result.sources) === JSON.stringify(disclosure.sources)
        && result.citations.every(item => {
            const source = sourceById.get(item.sourceId);
            return source?.sha256 === item.sourceSha256 && source.text.includes(item.quote);
        });
}).readonly();
export const productResponse = z.strictObject({ snapshot, login: loginChallenge.optional() }).readonly();
export type ProductResponse = z.output<typeof productResponse>;
export type ProductSnapshot = ProductResponse['snapshot'];
export type ProductState = ProductSnapshot['state'];
export type QualificationSnapshot = ProductSnapshot['qualification'];
export type ProductDisclosure = ProductSnapshot['disclosure'];
export type ProductPreparation = ProductSnapshot['preparation'];
export type ProductLimits = z.output<typeof executionQuota>;
export type ProductReceipt = ProductSnapshot['receipt'];
export type Observation = ProductReceipt['cleanup'];
const consent = z.strictObject({ operation: z.literal(PRODUCT_OPERATION), dataClass: z.literal(PRODUCT_DATA_CLASS), expectedDisclosureRevision: productRevision });
const generate = z.strictObject({ modelOptionId: productRevision, expectedCatalogRevision: productRevision });
const empty = z.strictObject({});
export type ConsentRequest = Readonly<z.infer<typeof consent>>;
export type ProductRequest = ConsentRequest | SynthesisRequest | Readonly<Record<string, never>>;
export function parseProductRequest(operation: ProductOperation, raw: unknown): ProductRequest {
    if (operation !== 'status' && !(PRODUCT_MUTATIONS as readonly string[]).includes(operation)) throw new ProductError('invalid_request');
    const request = operation === 'consent' ? consent : operation === 'generate' ? generate : empty;
    const parsed = request.safeParse(ordinaryWireObject(raw, Object.keys(request.shape)));
    if (!parsed.success) throw new ProductError('invalid_request');
    return Object.freeze(parsed.data);
}
export function emptyReceipt(): ProductReceipt {
    return Object.freeze({ denial: null, localAuthorityWithdrawn: false, interruption: 'not_attempted', egressWithdrawalRequested: false,
        leaderExit: 'not_observed', ownedGroupCessation: 'not_observed', escapedDescendants: 'not_attested', cleanup: 'not_observed',
        remoteLogout: 'not_attempted', globalRemoteRevocation: 'not_claimed', secureErase: 'not_claimed', quotaRefund: 'not_claimed' });
}

/** Separate ordinary disclosure. Never placed in the account/DEMO snapshot. */
export type OrdinaryContentDisclosure = Readonly<z.output<typeof disclosureSchema>>;
const ordinaryConsent = z.strictObject({ operation: disclosureSchema.shape.operation, expectedDisclosureRevision: productRevision }).readonly();
export type OrdinaryConsentRequest = z.output<typeof ordinaryConsent>;
export function parseOrdinaryConsentRequest(raw: unknown): OrdinaryConsentRequest {
    const parsed = ordinaryConsent.safeParse(ordinaryWireObject(raw, ['operation', 'expectedDisclosureRevision']));
    if (!parsed.success) throw new ProductError('invalid_request');
    return parsed.data;
}
