/* browser-safe. No host, account secret or caller corpus in these DTOs. */
import { z } from 'zod';
import { EXECUTION_CODES, type SynthesisCatalog, type SynthesisRequest, type SynthesisResult, type SynthesisSource, type ExecutionDenial, type SupportedChatGptPlan } from '../chatgpt-execution/execution-contract';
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
export type ProductState = 'preparing' | 'held' | 'needs_consent' | 'consented' | 'starting' | 'awaiting_login' | 'verifying'
    | 'connected' | 'ready' | 'generating' | 'completed' | 'canceled' | 'error';
export type QualificationSnapshot = Readonly<{
    platform: string; state: 'unqualified' | 'unsupported' | 'qualified'; revision: string;
    missing: readonly string[];
}>;
export type ProductDisclosure = Readonly<{
    revision: string; operation: typeof PRODUCT_OPERATION; dataClass: typeof PRODUCT_DATA_CLASS;
    fixtureId: string; inputSha256: string; sources: readonly SynthesisSource[];
    egress: readonly ['auth.openai.com:443', 'chatgpt.com:443'];
    maximumDurationMs: 300000; proposalOnly: true; clinicalWrites: 0;
}>;
export type ConsentRequest = Readonly<{
    operation: typeof PRODUCT_OPERATION; dataClass: typeof PRODUCT_DATA_CLASS; expectedDisclosureRevision: string;
}>;
export type ProductRequest = ConsentRequest | SynthesisRequest | Readonly<Record<string, never>>;
export type Observation = 'not_observed' | 'confirmed' | 'unconfirmed';
export type ProductReceipt = Readonly<{
    denial?: ExecutionDenial | null; localAuthorityWithdrawn: boolean; interruption: 'not_attempted' | 'attempted' | 'acknowledged';
    egressWithdrawalRequested: boolean; leaderExit: Observation; ownedGroupCessation: Observation;
    escapedDescendants: 'not_attested'; cleanup: Observation;
    remoteLogout: 'not_attempted' | 'confirmed' | 'unconfirmed';
    globalRemoteRevocation: 'not_claimed'; secureErase: 'not_claimed'; quotaRefund: 'not_claimed';
}>;
export type ProductLimits = import('../chatgpt-execution/quota-view').ExecutionQuotaView;
export type ProductPreparation = Readonly<{
    state: 'not_prepared' | 'preparing' | 'ready' | 'in_use' | 'closing' | 'closed' | 'blocked';
    expiresAt: number | null;
}>;
export type ProductSnapshot = Readonly<{
    schema: 'mediflow.chatgpt-product.v1'; state: ProductState; notice: ProductCode | null;
    preparation: ProductPreparation;
    contextRevision: string; qualification: QualificationSnapshot; disclosure: ProductDisclosure;
    authenticatedProcess: 'none' | 'dedicated_execution'; accountControlAdmitsExecution: false;
    plan: SupportedChatGptPlan | null; consentExpiresAt: number | null; loginExpiresAt: number | null;
    catalog: SynthesisCatalog | null; limits: ProductLimits | null; result: SynthesisResult | null;
    receipt: ProductReceipt; clinicalAdmission: 'held'; manualGenerationOnly: true;
}>;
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
export type ProductResponse = Readonly<{ snapshot: ProductSnapshot; login?: ProductLoginChallenge }>;
export const productRevision = z.string().regex(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u);
const consent = z.strictObject({ operation: z.literal(PRODUCT_OPERATION), dataClass: z.literal(PRODUCT_DATA_CLASS), expectedDisclosureRevision: productRevision });
const generate = z.strictObject({ modelOptionId: productRevision, expectedCatalogRevision: productRevision });
const empty = z.strictObject({});
export function parseProductRequest(operation: ProductOperation, raw: unknown): ProductRequest {
    if (operation !== 'status' && !(PRODUCT_MUTATIONS as readonly string[]).includes(operation)) throw new ProductError('invalid_request');
    const request = operation === 'consent' ? consent : operation === 'generate' ? generate : empty;
    const parsed = request.safeParse(raw);
    if (!parsed.success) throw new ProductError('invalid_request');
    return Object.freeze(parsed.data);
}
export function emptyReceipt(): ProductReceipt {
    return Object.freeze({ denial: null, localAuthorityWithdrawn: false, interruption: 'not_attempted', egressWithdrawalRequested: false,
        leaderExit: 'not_observed', ownedGroupCessation: 'not_observed', escapedDescendants: 'not_attested', cleanup: 'not_observed',
        remoteLogout: 'not_attempted', globalRemoteRevocation: 'not_claimed', secureErase: 'not_claimed', quotaRefund: 'not_claimed' });
}

/** Separate ordinary disclosure. Never placed in the account/DEMO snapshot. */
export type OrdinaryContentDisclosure = Readonly<{
    schema: 'mediflow.chatgpt-ordinary-disclosure.v1'; revision: string;
    operation: 'patient_insight' | 'smart_import' | 'document_synthesis' | 'treatment_reasoning';
    profileVersion: 'mediflow.ordinary-redacted-profile.v1';
    contextRevision: string; attemptRevision: string; qualificationRevision: string;
    sourceSha256: string; payloadSha256: string; payloadBytes: number;
    egress: readonly ['auth.openai.com:443', 'chatgpt.com:443'];
    proposalOnly: true; clinicalWrites: 0;
}>;
export type OrdinaryConsentRequest = Readonly<{ operation: OrdinaryContentDisclosure['operation']; expectedDisclosureRevision: string }>;
export function parseOrdinaryConsentRequest(raw: unknown): OrdinaryConsentRequest {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new ProductError('invalid_request');
    const descriptors = Object.getOwnPropertyDescriptors(raw);
    if (Reflect.ownKeys(descriptors).length !== 2) throw new ProductError('invalid_request');
    const operation = descriptors.operation, revision = descriptors.expectedDisclosureRevision;
    if (!operation || !revision || !('value' in operation) || !('value' in revision) || !productRevision.safeParse(revision.value).success
        || !['patient_insight', 'smart_import', 'document_synthesis', 'treatment_reasoning'].includes(operation.value)) throw new ProductError('invalid_request');
    return Object.freeze({ operation: operation.value, expectedDisclosureRevision: revision.value });
}
