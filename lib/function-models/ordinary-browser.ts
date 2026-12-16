import { z } from 'zod';
import { executionQuota } from '../chatgpt-execution/quota-view';
import { FUNCTION_MODEL_IDS } from '../ai-function-availability';
import { isAiLaneEnabledValue } from '../ai-lane-kill-switch';
/* same preview output; no account/clinical material in browser storage. */
import { browserPolicy, modelEffort, modelName, ordinaryWireObject, payloadHash, sourceHash, ORDINARY_FLOW_SCHEMA, ORDINARY_SELECTION_SCHEMA, type OrdinaryFunction, type OrdinaryFlowState } from '../chatgpt-product/ordinary-wire';
import type { SynthesisCatalog } from '../chatgpt-execution/execution-contract';
import { loginChallenge, PRODUCT_CODES, type ProductLoginChallenge, type OrdinaryContentDisclosure } from '../chatgpt-product/product-contract';
const PREFIX = '/api/settings/ai/chatgpt/ordinary/';
export type BrowserOrdinarySettings = Readonly<Omit<z.output<typeof browserPolicy>, 'schema'>>;
export type OrdinaryBrowserView = Readonly<{ loading: boolean; error: string | null; errorReason?: 'public_ca_mismatch' | null; settings: BrowserOrdinarySettings | null;
    state: OrdinaryFlowState | null; disclosure: OrdinaryContentDisclosure | null;
    challenge: ProductLoginChallenge | null; catalog: SynthesisCatalog | null; choice: string; completed: boolean }>;
const text = (v: unknown, n = 256): v is string => typeof v === 'string' && v.length > 0 && v.length <= n && !/[\x00-\x1f\x7f]/u.test(v);
const errorCode = z.enum(PRODUCT_CODES).catch('upstream_error');
const failure = (code?: unknown) => Object.assign(new Error('Operazione OpenAI non disponibile.'), { code: errorCode.parse(code) });
const steps = {
    consent: ['needs_consent', 'consented'], 'login/start': ['consented', 'awaiting_login'], 'login/complete': ['awaiting_login', 'connected'],
    models: ['connected', 'ready'], preference: ['ready', 'ready'], generate: ['ready', 'generating'],
} as const satisfies Record<string, readonly [OrdinaryFlowState['phase'], OrdinaryFlowState['phase']]>;
export function parseOrdinaryBrowserSettings(v: unknown): BrowserOrdinarySettings {
    const x = ordinaryWireObject(v, ['schema', 'revision', 'enabled', 'retention', 'preferences', 'lanes']);
    const parsed = browserPolicy.safeParse(x);
    if (!parsed.success) throw failure();
    const { revision, enabled, retention, preferences, lanes } = parsed.data;
    return Object.freeze({ revision, enabled, retention, preferences, lanes });
}
const name = z.string().refine(value => text(value));
const choice = z.preprocess(raw => ordinaryWireObject(raw, ['optionId', 'model', 'effort']),
    z.strictObject({ optionId: name, model: modelName, effort: modelEffort }).readonly());
const catalog = z.strictObject({
    revision: name, choices: z.array(choice).max(512).refine(items => new Set(items.map(item => item.optionId)).size === items.length).readonly(),
}).readonly();
export function parseOrdinaryCatalog(value: unknown): SynthesisCatalog {
    const parsed = catalog.safeParse(ordinaryWireObject(value, ['revision', 'choices']));
    if (!parsed.success) throw failure();
    return parsed.data;
}
const flow = z.object({
    schema: z.literal(ORDINARY_FLOW_SCHEMA), functionId: z.enum(FUNCTION_MODEL_IDS), attemptId: name,
    phase: z.enum(['preparing','needs_consent','consented','awaiting_login','connected','ready','generating','closed']),
    expiresAt: z.int().refine(value => value > Date.now()), quota: executionQuota.nullish().transform(value => value ?? null),
}).readonly();
function parseState(value: unknown, functionId: OrdinaryFunction): OrdinaryFlowState {
    const result = flow.safeParse(value);
    if (!result.success || result.data.functionId !== functionId) throw failure();
    return result.data;
}
const disclosureSchema = z.strictObject({
    schema: z.literal('mediflow.chatgpt-ordinary-disclosure.v1'), operation: z.enum(FUNCTION_MODEL_IDS),
    profileVersion: z.literal('mediflow.ordinary-redacted-profile.v1'), revision: name, contextRevision: name, attemptRevision: name,
    qualificationRevision: name, sourceSha256: sourceHash, payloadSha256: payloadHash, payloadBytes: z.int().positive(),
    egress: z.tuple([z.literal('auth.openai.com:443'), z.literal('chatgpt.com:443')]).readonly(), proposalOnly: z.literal(true), clinicalWrites: z.literal(0),
});
function parseDisclosure(value: unknown, state: OrdinaryFlowState): OrdinaryContentDisclosure | null {
    const result = disclosureSchema.safeParse(ordinaryWireObject(value, Object.keys(disclosureSchema.shape)));
    return result.success && result.data.operation === state.functionId ? Object.freeze(result.data) : null;
}
const preparationErrors: Readonly<Record<string, string>> = Object.freeze({
    quota_exhausted: 'La quota OpenAI è esaurita. Controlla la disponibilità sul tuo account prima di riprovare.',
    limits_unavailable: 'OpenAI non ha confermato la quota disponibile. Riprova più tardi.',
    login_expired: 'Il codice di accesso è scaduto.',
    login_failed: 'OpenAI non ha confermato l’accesso. Controlla il tuo account.',
    busy: 'Una richiesta a OpenAI è ancora in corso. Attendi la chiusura prima di riprovare.',
    revoked: 'La preparazione OpenAI è stata ritirata. Verifica sessione e contesto prima di preparare di nuovo.',
    catalog_stale: 'Il catalogo OpenAI è cambiato. Verifica il catalogo corrente prima di scegliere di nuovo.',
    model_unavailable: 'Il modello OpenAI scelto non è disponibile.',
    session_expired: 'La sessione MediFlow non è disponibile. Sblocca MediFlow prima di una nuova preparazione.',
});
// Fixed labels for the Mac container checks; unknown names are ignored, never shown.
const boundaryChecks: Readonly<Record<string, string>> = Object.freeze({
    nproc: 'avvio di altri processi', fork: 'avvio di altri processi', spawn: 'avvio di altri processi',
    thread: 'funzionamento minimo del processo', descriptors: 'canali ereditati dal sistema',
    owned_read: 'cartella di lavoro dedicata', owned_write: 'cartella di lavoro dedicata',
    protected_write: 'protezione della configurazione', protected_rename: 'protezione della configurazione',
    outside_read: 'lettura fuori dalla cartella dedicata', outside_write: 'scrittura fuori dalla cartella dedicata',
    home_read: 'lettura della cartella personale', data_read: 'lettura dell’archivio MediFlow', database_read: 'lettura dell’archivio MediFlow',
    proxy_connect: 'collegamento al servizio ufficiale', loopback_other: 'servizi locali', unix_socket: 'servizi locali',
    mach_lookup: 'servizi di sistema', external_network: 'rete fuori dalle destinazioni ufficiali',
});
export function publicCaPreparationReason(value: unknown): 'public_ca_mismatch' | null {
    const boundary = value && typeof value === 'object' ? (value as Record<string, unknown>).boundary : null;
    return boundary && typeof boundary === 'object' && (boundary as Record<string, unknown>).reason === 'public_ca_mismatch'
        ? 'public_ca_mismatch' : null;
}
const NOTHING_SENT = 'Nessun dato è stato inviato a ChatGPT.';
/** Honest refusal on the Mac: what is missing, and that nothing left the station. */
export function boundaryPreparationError(value: unknown): string {
    const boundary = value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>).boundary : null;
    const notice = boundary && typeof boundary === 'object' && !Array.isArray(boundary) ? boundary as Record<string, unknown> : null;
    if (publicCaPreparationReason(value)) return `Le autorità di certificazione non corrispondono al fascio verificato. ${NOTHING_SENT}`;
    const build = typeof notice?.osBuild === 'string' && /^[0-9]{2}[A-Z][0-9]{1,5}[a-z]?$/u.test(notice.osBuild) ? ` ${notice.osBuild}` : '';
    const failed = Array.isArray(notice?.failed) ? [...new Set(notice.failed.filter((name): name is string => typeof name === 'string' && Object.hasOwn(boundaryChecks, name)).map(name => boundaryChecks[name]))] : [];
    if (notice?.stage === 'probe' && notice.probe === 'failed' && failed.length)
        return `Il contenitore di sicurezza non supera il controllo su macOS${build}: ${failed.join(', ')}. ${NOTHING_SENT}`;
    if (notice?.stage === 'probe') return `Il controllo del contenitore di sicurezza non si è concluso su macOS${build}. ${NOTHING_SENT}`;
    if (notice?.stage === 'sources') return `Il programma ChatGPT o il profilo di sistema non corrispondono alle versioni verificate. ${NOTHING_SENT}`;
    if (notice?.stage === 'build') return `Il custode di sicurezza non si compila: servono gli strumenti da riga di comando di Xcode. ${NOTHING_SENT}`;
    return `Questa postazione non ha superato le verifiche di sicurezza per ChatGPT. ${NOTHING_SENT}`;
}
async function preparationError(response: Response): Promise<Pick<OrdinaryBrowserView, 'error' | 'errorReason'>> {
    if (response.status === 401) return { error: preparationErrors.session_expired };
    try {
        const value = await response.clone().json();
        const code = value && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype
            ? Object.getOwnPropertyDescriptor(value, 'code') : undefined;
        if (code && 'value' in code && code.value === 'unqualified_boundary') return { error: boundaryPreparationError(value), errorReason: publicCaPreparationReason(value) };
        if (code && 'value' in code && typeof code.value === 'string' && Object.hasOwn(preparationErrors, code.value)) return { error: preparationErrors[code.value] };
    } catch { /* Unknown responses cannot supply UI prose or authority. */ }
    return { error: 'Preparazione OpenAI non riuscita. Verifica la chiusura del tentativo prima di riprovare.' };
}
export function createOrdinaryBrowser(functionId: OrdinaryFunction, transport: typeof fetch, changed: (view: OrdinaryBrowserView) => void) {
    const empty = (): OrdinaryBrowserView => ({ loading: false, error: null, settings: null, state: null, disclosure: null, challenge: null, catalog: null, choice: '', completed: false });
    let view = empty(), generation = 0, pending: { resolve(value: Response): void; reject(error: Error): void } | undefined;
    let lifetime: ReturnType<typeof setTimeout> | undefined;
    let retirement: Promise<void> = Promise.resolve();
    const emit = (patch: Partial<OrdinaryBrowserView>) => { view = Object.freeze({ ...view, ...(patch.error === null ? { errorReason: null } : {}), ...patch }); changed(view); };
    async function fetchValue(operation: string, value?: unknown, signal?: AbortSignal): Promise<unknown> {
        const response = await transport(PREFIX + operation, { method: value === undefined ? 'GET' : 'POST', credentials: 'same-origin', cache: 'no-store',
            ...(value === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value) }), signal });
        const json = await response.json() as { code?: string };
        if (!response.ok) throw failure(typeof json?.code === 'string' ? json.code : 'upstream_error');
        return json;
    }
    function retire(id: string) {
        retirement = transport(PREFIX + 'cancel', { method: 'POST', credentials: 'same-origin', cache: 'no-store', keepalive: true,
            headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ attemptId: id }), signal: AbortSignal.timeout(15000) }).then(() => {}, () => {});
    }
    function cancel() {
        generation++; clearTimeout(lifetime);
        pending?.reject(failure('revoked')); pending = undefined;
        if (view.state) retire(view.state.attemptId);
        view = empty(); changed(view);
    }
    async function read() {
        const token = generation; emit({ loading: true, error: null });
        try { const value = parseOrdinaryBrowserSettings(await fetchValue('settings', undefined, AbortSignal.timeout(15000)));
            if (token !== generation) return; emit({ settings: value, loading: false }); }
        catch { if (token === generation) emit({ loading: false, error: 'Configurazione OpenAI non verificata. Rileggi prima di procedere.' }); }
    }
    return Object.freeze({ getSnapshot: () => view, read, cancel,
        async reprepare() {
            cancel(); const token = generation; emit({ loading: true });
            try {
                await retirement;
                if (token !== generation) throw failure('revoked');
                const status = ordinaryWireObject(await fetchValue('status', undefined, AbortSignal.timeout(15000)), ['schema', 'phase', 'attemptId', 'cleanupConfirmed']);
                if (token !== generation) throw failure('revoked');
                if (!status || status.schema !== ORDINARY_FLOW_SCHEMA || status.phase !== 'closed' || status.attemptId !== null || status.cleanupConfirmed !== true) throw failure('cleanup_unconfirmed');
                const settings = parseOrdinaryBrowserSettings(await fetchValue('settings', undefined, AbortSignal.timeout(15000)));
                if (token !== generation) throw failure('revoked');
                emit({ settings, loading: false });
            } catch (error) {
                if (token === generation) emit({ loading: false, settings: null, error: 'Nuova preparazione non verificata. Riprova dopo la chiusura del tentativo precedente e la verifica della sessione.' });
                throw error;
            }
        },
        async policy(enabled: boolean) {
            if (!view.settings || view.loading || view.state) throw failure('invalid_state');
            const token = generation; emit({ loading: true, error: null });
            try { const settings = parseOrdinaryBrowserSettings(await fetchValue('policy', { expectedRevision: view.settings.revision, enabled, retention: 'chatgpt_service_terms_apply' }));
                if (token === generation) emit({ settings, loading: false }); }
            catch { if (token === generation) emit({ loading: false, error: 'Modifica non verificata. Rileggi; nessuna ripetizione automatica.' }); }
        },
        choose(optionId: string) { if (!view.catalog?.choices.some(c => c.optionId === optionId) || view.loading) throw failure('catalog_stale'); emit({ choice: optionId, error: null }); },
        async execute(input: RequestInfo | URL, init: RequestInit, signal: AbortSignal): Promise<Response> {
            if (signal.aborted) throw failure('revoked');
            if (!view.settings?.enabled || view.loading || view.state || view.completed || !isAiLaneEnabledValue(view.settings.lanes[functionId])) throw failure('invalid_state');
            const token = generation; emit({ loading: true, error: null });
            const abort = () => cancel(); signal.addEventListener('abort', abort, { once: true });
            try {
                const headers = new Headers(init.headers); headers.set('x-mediflow-function-model', JSON.stringify({ schema: ORDINARY_SELECTION_SCHEMA, expectedPreferenceRevision: view.settings.revision }));
                const response = await transport(input, { ...init, headers, signal });
                if (generation !== token || signal.aborted) throw failure('revoked');
                if (response.status !== 202) {
                    const outcome = response.ok ? { error: null } : await preparationError(response);
                    if (generation !== token || signal.aborted) throw failure('revoked');
                    emit({ loading: false, ...outcome }); return response;
                }
                const value = await response.json(), state = parseState(value, functionId);
                if (generation !== token || signal.aborted) { retire(state.attemptId); throw failure('revoked'); }
                const disclosure = state.phase === 'needs_consent' && parseDisclosure(value.disclosure, state);
                if (!disclosure) { retire(state.attemptId); throw failure(); }
                const waiting = new Promise<Response>((resolve, reject) => { pending = { resolve, reject }; });
                lifetime = setTimeout(cancel, Math.max(0, state.expiresAt - Date.now()));
                emit({ loading: false, state, disclosure });
                const final = await waiting;
                if (generation !== token || signal.aborted) throw failure('revoked');
                return final;
            } catch (error) { if (token === generation) { emit({ loading: false, error: 'Operazione interrotta; nessun fallback.' }); cancel(); } throw error; }
            finally { signal.removeEventListener('abort', abort); }
        },
        async action(operation: keyof typeof steps) {
            if (!view.state || view.loading || view.state.phase !== steps[operation][0]) return;
            const token = generation, attemptId = view.state.attemptId;
            const body = { attemptId, ...(operation === 'consent' ? { expectedDisclosureRevision: view.disclosure?.revision } : {}),
                ...(['generate','preference'].includes(operation) ? { modelOptionId: view.choice, expectedCatalogRevision: view.catalog?.revision } : {}),
                ...(operation === 'preference' ? { expectedRevision: view.settings?.revision } : {}) };
            emit({ loading: true, error: null });
            try {
                const response = await transport(PREFIX + operation, { method: 'POST', credentials: 'same-origin', cache: 'no-store',
                    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
                if (token !== generation) return;
                if (!response.ok) { const e = await response.json(); throw failure(e?.code); }
                if (operation === 'generate') {
                    clearTimeout(lifetime); emit({ loading: false, completed: true, catalog: null, state: null, challenge: null });
                    pending?.resolve(response); pending = undefined; return;
                }
                const value = await response.json();
                if (token !== generation) return;
                const state = parseState(value, functionId);
                if (state.attemptId !== attemptId || state.phase !== steps[operation][1]) throw failure();
                const challenge = operation === 'login/start' ? loginChallenge.parse(ordinaryWireObject(value.challenge, ['verificationUrl', 'userCode'])) : null;
                let patch: Partial<OrdinaryBrowserView> = { state, challenge, loading: false };
                if (operation === 'models') { const catalog = parseOrdinaryCatalog(value.catalog); const saved = view.settings?.preferences[functionId];
                    const choice = saved?.use === 'chatgpt_subscription' ? catalog.choices.find(c => c.model === saved.model && c.effort === saved.effort)?.optionId ?? '' : '';
                    patch = { ...patch, catalog, choice, ...(saved?.model && !choice ? { error: 'Il modello preferito non è nel catalogo corrente. Scegli esplicitamente; nessuna sostituzione.' } : {}) }; }
                if (operation === 'preference') patch = { ...patch, settings: parseOrdinaryBrowserSettings(value.settings) };
                emit(patch);
            } catch (error) {
                if (token !== generation) return;
                const code = errorCode.parse((error as { code?: unknown })?.code);
                if (operation === 'login/complete' && code === 'login_pending') { emit({ loading: false, error: 'Completa l’accesso nella pagina ufficiale, poi verifica di nuovo.' }); return; }
                pending?.reject(failure(code)); pending = undefined; cancel();
                const reason = preparationErrors[code] ?? 'Non è stato possibile verificare l’esito della richiesta a OpenAI.';
                emit({ loading: false, error: reason + ' Nessun altro modello è stato usato. Per riprovare, avvia una nuova preparazione.' });
            }
        },
    });
}
