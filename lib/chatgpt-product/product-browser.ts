import { z } from 'zod';
import { modelEffort } from './ordinary-wire';
import { parseExecutionDenial, isSupportedChatGptPlan, type SupportedChatGptPlan, type SynthesisRequest } from '../chatgpt-execution/execution-contract';
import { executionQuota } from '../chatgpt-execution/quota-view';
/* browser-only controller; no authority, automatic inference or storage. */
import { loginChallenge, productRevision as uuid, PRODUCT_CODES, PRODUCT_NAMESPACE, PRODUCT_OPERATION, PRODUCT_DATA_CLASS, ProductError,
    type ProductResponse, type ProductSnapshot, type ProductLoginChallenge, type ProductOperation, type ProductRequest } from './product-contract';
import { selectProductOption } from './product-dispatch-seam';
export type ProductBrowserView = Readonly<{
    active: boolean; snapshot: ProductSnapshot | null; login: ProductLoginChallenge | null;
    selection: SynthesisRequest | null; busy: ProductOperation | null; error: string | null;
}>;
const initial: ProductBrowserView = Object.freeze({ active: false, snapshot: null, login: null, selection: null, busy: null, error: null });
class PublicMessage extends Error {}
const LOGIN_PENDING_MESSAGE = 'Completa prima l’accesso ufficiale, poi premi Verifica accesso.';
const isLoginPhase = (snapshot: ProductSnapshot | null) => snapshot !== null && ['awaiting_login', 'verifying'].includes(snapshot.state);
/** A local challenge is never copied into another consent/login context. */
function sameLoginContext(previous: ProductSnapshot | null, next: ProductSnapshot): boolean {
    return previous !== null && isLoginPhase(previous) && isLoginPhase(next) && previous?.contextRevision === next.contextRevision
        && previous.disclosure.revision === next.disclosure.revision
        && previous.qualification.revision === next.qualification.revision && next.qualification.state === 'qualified'
        && previous.consentExpiresAt === next.consentExpiresAt && previous.loginExpiresAt === next.loginExpiresAt
        && next.consentExpiresAt !== null && next.consentExpiresAt > Date.now()
        && next.loginExpiresAt !== null && next.loginExpiresAt > Date.now();
}
const text = (max: number) => z.string().min(1).max(max);
const sha = z.string().regex(/^[a-f0-9]{64}$/u);
const deadline = z.int().positive().nullable();
const observation = z.enum(['not_observed', 'confirmed', 'unconfirmed']);
const sources = z.array(z.strictObject({ id: text(128), title: text(256), text: text(32_000), sha256: sha })).min(1).max(32)
    .refine(rows => new Set(rows.map(row => row.id)).size === rows.length && rows.reduce((sum, row) => sum + row.text.length, 0) <= 64_000);
const constraints = { dataClass: z.literal(PRODUCT_DATA_CLASS), proposalOnly: z.literal(true), clinicalWrites: z.literal(0) };
const notClaimed = z.literal('not_claimed');
const receipt = z.strictObject({
    denial: z.unknown().transform(parseExecutionDenial), localAuthorityWithdrawn: z.boolean(), egressWithdrawalRequested: z.boolean(),
    interruption: z.enum(['not_attempted', 'attempted', 'acknowledged']), remoteLogout: z.enum(['not_attempted', 'confirmed', 'unconfirmed']),
    leaderExit: observation, ownedGroupCessation: observation, cleanup: observation, escapedDescendants: z.literal('not_attested'),
    globalRemoteRevocation: notClaimed, secureErase: notClaimed, quotaRefund: notClaimed,
});
const model = { model: text(256), effort: modelEffort };
const catalog = z.strictObject({
    revision: uuid, choices: z.array(z.strictObject({ ...model, optionId: uuid })).min(1).max(800)
        .refine(rows => new Set(rows.map(row => row.optionId)).size === rows.length),
});
const synthesis = z.strictObject({
    ...constraints, status: z.literal('completed'), summary: text(4000), explanation: text(2000), sources,
    citations: z.array(z.strictObject({ sourceId: text(128), quote: text(2000), sourceSha256: sha })).min(1).max(32),
    provenance: z.strictObject({ ...model, provider: z.literal('openai'), channel: z.literal('codex_app_server'),
        authentication: z.literal('chatgpt_subscription'), requestedServiceTier: z.literal('priority'), observedServiceTier: text(80).nullable(),
        fallback: z.literal('none'), fixtureId: text(128), inputSha256: sha, outputSha256: sha }),
});
const snapshot = z.strictObject({
    schema: z.literal('mediflow.chatgpt-product.v1'), contextRevision: uuid, notice: z.enum(PRODUCT_CODES).nullable(),
    state: z.enum(['preparing', 'held', 'needs_consent', 'consented', 'starting', 'awaiting_login', 'verifying', 'connected', 'ready', 'generating', 'completed', 'canceled', 'error']),
    qualification: z.strictObject({ platform: text(80), revision: text(256), state: z.enum(['qualified', 'unqualified', 'unsupported']), missing: z.array(text(256)).max(32) }),
    preparation: z.strictObject({ state: z.enum(['not_prepared', 'preparing', 'ready', 'in_use', 'closing', 'closed', 'blocked']), expiresAt: deadline }),
    disclosure: z.strictObject({ ...constraints, operation: z.literal(PRODUCT_OPERATION), revision: uuid, sources,
        egress: z.tuple([z.literal('auth.openai.com:443'), z.literal('chatgpt.com:443')]), inputSha256: sha, fixtureId: text(128), maximumDurationMs: z.literal(300_000) }),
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
});
const productResponse = z.strictObject({ snapshot, login: loginChallenge.optional() });
function parse(value: unknown, operation: ProductOperation): ProductResponse {
    const { snapshot, login } = productResponse.parse(value);
    if (!login) return { snapshot };
    if (operation !== 'login/start' || !isLoginPhase(snapshot)) throw new Error('invalid_response');
    return { snapshot, login };
}
async function readResponse(response: Response, signal: AbortSignal): Promise<unknown> {
    const reader = response.body?.getReader(); if (!reader) throw new Error('invalid_response');
    let length = 0; const chunks: Uint8Array[] = [];
    const abort = () => { void reader.cancel().catch(() => {}); };
    signal.addEventListener('abort', abort, { once: true });
    try {
        for (;;) {
            if (signal.aborted) throw new Error('canceled');
            const next = await reader.read(); if (next.done) break;
            length += next.value.byteLength;
            if (length > 262144) throw new Error('invalid_response');
            chunks.push(next.value);
        }
        if (signal.aborted) throw new Error('canceled');
        const bytes = new Uint8Array(length); let offset = 0;
        for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
        return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    } finally { signal.removeEventListener('abort', abort); void reader.cancel().catch(() => {}); }
}
export function createProductBrowser(fetcher: typeof fetch = fetch) {
    let view = initial, generation = 0;
    let pending: AbortController | undefined;
    let expiry: ReturnType<typeof setTimeout> | undefined;
    const listeners = new Set<() => void>();
    function publish(next: ProductBrowserView) {
        view = Object.freeze(next); clearTimeout(expiry); expiry = undefined;
        const deadlines = [view.snapshot?.consentExpiresAt, view.snapshot?.loginExpiresAt, view.snapshot && ['preparing', 'ready', 'in_use'].includes(view.snapshot.preparation.state) ? view.snapshot.preparation.expiresAt : null]
            .filter((value): value is number => typeof value === 'number');
        if (view.active && deadlines.length) {
            const remaining = Math.min(...deadlines) - Date.now();
            const expire = () => {
                generation++; pending?.abort(); pending = undefined;
                publish({ ...initial, active: view.active, error: 'Consenso o accesso scaduto. Rileggi lo stato e autorizza nuovamente.' });
            };
            // A late HTTP response cannot reinstall an already-expired challenge.
            if (remaining <= 0) { expire(); return; }
            expiry = setTimeout(expire, remaining);
        }
        for (const listener of listeners) listener();
    }
    function setActive(active: boolean) {
        const mustCancel = !active && view.active && (!!view.snapshot?.consentExpiresAt || view.busy === 'prepare' || !!view.snapshot && ['preparing', 'ready', 'in_use'].includes(view.snapshot.preparation.state) || view.busy === 'login/start' || view.busy === 'generate');
        generation++; pending?.abort(); pending = undefined; clearTimeout(expiry);
        publish({ ...initial, active });
        if (mustCancel) {
            const cleanup = new AbortController();
            const timer = setTimeout(() => cleanup.abort(), 3000);
            // Explicit deactivation only. Never a login, catalog or turn. Server
            // authority decides whether the cancellation is still authorized.
            void Promise.resolve().then(() => fetcher(PRODUCT_NAMESPACE + 'cancel', { method: 'POST', cache: 'no-store',
                credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: '{}',
                signal: cleanup.signal, keepalive: true })).then(response => response.body?.cancel()).catch(() => {}).finally(() => clearTimeout(timer));
        }
    }
    async function run(operation: ProductOperation): Promise<void> {
        if (!view.active) return;
        if (view.busy && !['cancel', 'login/cancel', 'logout'].includes(operation)) return;
        let payload: ProductRequest = {};
        if (operation === 'consent') {
            if (!view.snapshot) return;
            payload = { operation: PRODUCT_OPERATION, dataClass: PRODUCT_DATA_CLASS, expectedDisclosureRevision: view.snapshot.disclosure.revision };
        }
        if (operation === 'generate') {
            if (!view.snapshot || !view.selection) return;
            try { payload = selectProductOption(view.snapshot, view.selection.modelOptionId); } catch { return; }
            if ((payload as SynthesisRequest).expectedCatalogRevision !== view.selection.expectedCatalogRevision) return;
        }
        generation++; pending?.abort(); const epoch = generation;
        const controller = new AbortController(); pending = controller;
        const clear = ['prepare', 'consent', 'login/start', 'login/complete', 'login/cancel', 'cancel', 'logout', 'read', 'models'].includes(operation);
        const loginSnapshot = view.snapshot;
        const keepLogin = (operation === 'status' || operation === 'login/complete') && view.login !== null
            && loginSnapshot !== null && sameLoginContext(loginSnapshot, loginSnapshot);
        publish({ ...view, busy: operation,
            error: keepLogin && view.error === LOGIN_PENDING_MESSAGE ? LOGIN_PENDING_MESSAGE : null,
            login: keepLogin ? view.login : null,
            ...(clear ? { selection: null, snapshot: view.snapshot ? { ...view.snapshot, result: null, catalog: null } : null } : {}) });
        if (epoch !== generation || controller.signal.aborted) return;
        const deadline = setTimeout(() => controller.abort(), operation === 'generate' ? 120000 : ['prepare', 'login/start'].includes(operation) ? 120000 : 20000);
        try {
            const response = await fetcher(PRODUCT_NAMESPACE + operation, { method: operation === 'status' ? 'GET' : 'POST',
                cache: 'no-store', credentials: 'same-origin', signal: controller.signal,
                ...(operation === 'status' ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) }) });
            if (!view.active || epoch !== generation) return;
            if (response.status === 401) { setActive(false); return; }
            const raw = await readResponse(response, controller.signal);
            if (!view.active || epoch !== generation || controller.signal.aborted) return;
            if (!response.ok) {
                const code = z.object({ error: z.enum(PRODUCT_CODES) }).parse(raw).error;
                if (response.status === 409 && operation === 'login/complete' && code === 'login_pending'
                    && keepLogin && view.login !== null && view.snapshot !== null && sameLoginContext(loginSnapshot, view.snapshot)) {
                    // No new login/process/RPC. The owner keeps the pending login;
                    // subsequent local polls preserve its challenge and notice.
                    publish({ ...view, busy: null, error: LOGIN_PENDING_MESSAGE });
                    return;
                }
                throw new PublicMessage(code === 'unqualified_boundary' ? 'Esecuzione non qualificata su questa piattaforma o versione.'
                        : code === 'quota_exhausted' ? 'Quota esaurita. Nessun ripiego o riavvio automatico.'
                            : code === 'limits_unavailable' ? 'Quota non verificabile: generazione negata.'
                                : code === 'catalog_stale' ? 'Catalogo cambiato. Nuovo consenso e nuova scelta richiesti.'
                                    : 'Operazione non riuscita. Rileggi lo stato prima di un nuovo tentativo manuale.');
            }
            const parsed = parse(raw, operation), snapshot = parsed.snapshot;
            const sameContext = view.snapshot?.contextRevision === snapshot.contextRevision;
            const selection = sameContext && snapshot.catalog && view.selection && snapshot.catalog.revision === view.selection.expectedCatalogRevision
                && snapshot.catalog.choices.some(choice => choice.optionId === view.selection?.modelOptionId) ? view.selection : null;
            const continuingLogin = keepLogin && view.login !== null && sameLoginContext(loginSnapshot, snapshot);
            publish({ active: true, snapshot, selection, busy: null,
                error: continuingLogin && view.error === LOGIN_PENDING_MESSAGE ? LOGIN_PENDING_MESSAGE : null,
                login: isLoginPhase(snapshot) ? parsed.login ?? (continuingLogin ? view.login : null) : null });
        } catch (error) {
            if (!view.active || epoch !== generation) return;
            publish({ ...view, snapshot: null, login: null, selection: null, busy: null,
                error: controller.signal.aborted ? 'Richiesta annullata o scaduta. Rileggi lo stato.' : error instanceof PublicMessage ? error.message : 'Risposta non valida o servizio non disponibile. Rileggi lo stato.' });
        } finally { clearTimeout(deadline); if (epoch === generation) pending = undefined; }
    }
    async function select(optionId: string) {
        if (!view.active || !view.snapshot) return;
        if ((view.busy && view.busy !== 'status') || view.snapshot.state === 'generating') {
            publish({ ...view, selection: null, snapshot: { ...view.snapshot, result: null } });
            await run('cancel'); return;
        }
        generation++; pending?.abort(); pending = undefined;
        let selection: SynthesisRequest | null = null;
        try { selection = optionId ? selectProductOption(view.snapshot, optionId) : null; }
        catch (error) { if (!(error instanceof ProductError)) throw error; }
        publish({ ...view, busy: null, selection, snapshot: { ...view.snapshot, result: null } });
    }
    return Object.freeze({ snapshot: () => view, subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
        setActive, run, select,
        dispose() { setActive(false); listeners.clear(); },
    });
}
