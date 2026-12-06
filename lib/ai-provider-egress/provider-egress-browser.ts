export type ProviderEgressDeclarationView = Readonly<{ legalBasis: string; processorAgreement: string; retention: string; declaredAt: string }>;
export type ProviderEgressStatus = Readonly<{
    revision: string;
    origin: 'default' | 'confirmed' | 'to_reconfirm';
    controllerDeclaration: ProviderEgressDeclarationView | null;
    pending: Readonly<{ revision: string; controllerDeclaration: ProviderEgressDeclarationView | null; providers: readonly ('openai' | 'anthropic')[] }> | null;
    functions: readonly Readonly<{ functionId: 'dossier_step_entries'; documents: 'synthetic_only'; providers: readonly Readonly<{
        provider: 'openai' | 'anthropic'; enabled: boolean; model: string | null; patientDocuments: boolean; credentialConfigured: boolean;
    }>[] }>[];
}>;
export type ProviderEgressDisclosureView = Readonly<{
    consentId: string; revision: string; provider: 'openai' | 'anthropic'; model: string; dataClass: string;
    payloadBytes: number; expiresAt: number; preview: string;
}>;
export type ProviderEgressResultView = Readonly<{
    outcome: string; code?: string; sent?: boolean;
    counts?: Readonly<{ presentable: number; presentableWithDoubts: number; discarded: number }>;
    entries?: readonly Readonly<{ kind: string; concept: string; status: string; result: string; doubts: readonly string[] }>[];
}>;
export type ProviderEgressBrowserState = Readonly<{
    status: ProviderEgressStatus | null; disclosure: ProviderEgressDisclosureView | null; result: ProviderEgressResultView | null;
    busy: boolean; error: string | null;
}>;

const ENDPOINT = '/api/settings/ai/provider-egress';

async function call(url: string, method: 'GET' | 'PUT' | 'POST', body?: unknown): Promise<unknown> {
    const response = await fetch(url, { method, cache: 'no-store', credentials: 'same-origin',
        headers: body === undefined ? undefined : { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const value: unknown = await response.json().catch(() => null);
    if (!response.ok) {
        const message = value && typeof value === 'object' && typeof (value as { error?: unknown }).error === 'string' ? (value as { error: string }).error : 'Operazione non disponibile.';
        throw new Error(message);
    }
    return value;
}

export function createProviderEgressBrowser() {
    let state: ProviderEgressBrowserState = { status: null, disclosure: null, result: null, busy: false, error: null };
    let requested = false;
    const listeners = new Set<() => void>();
    const set = (next: Partial<ProviderEgressBrowserState>) => { state = { ...state, ...next }; listeners.forEach((listener) => listener()); };
    const run = async (work: () => Promise<Partial<ProviderEgressBrowserState>>) => {
        set({ busy: true, error: null });
        try { set({ ...await work(), busy: false }); } catch (error) { set({ busy: false, error: error instanceof Error ? error.message : 'Operazione non disponibile.' }); }
    };
    const read = () => run(async () => ({ status: await call(ENDPOINT, 'GET') as ProviderEgressStatus }));
    const change = (body: Record<string, unknown>) => run(async () => ({
        status: await call(ENDPOINT, 'PUT', { ...body, expectedRevision: state.status?.revision }) as ProviderEgressStatus,
    }));
    return Object.freeze({
        subscribe(listener: () => void) {
            listeners.add(listener);
            if (!requested) { requested = true; void read(); }
            return () => { listeners.delete(listener); };
        },
        snapshot: () => state,
        read,
        setFunction: (provider: 'openai' | 'anthropic', enabled: boolean) => change({ kind: 'function', functionId: 'dossier_step_entries', provider, enabled }),
        declare: (declaration: Readonly<{ legalBasis: string; processorAgreement: string; retention: string }>) => change({ kind: 'declare', ...declaration }),
        withdraw: () => change({ kind: 'withdraw_declaration' }),
        reconfirm: () => change({ kind: 'reconfirm', revision: state.status?.pending?.revision }),
        prepare: (provider: 'openai' | 'anthropic', document: string) => run(async () => ({ result: null,
            disclosure: await call(`${ENDPOINT}/dossier-step-entries`, 'POST', { action: 'prepare', provider, document }) as ProviderEgressDisclosureView })),
        confirm: () => run(async () => {
            const disclosure = state.disclosure;
            if (!disclosure) return {};
            const result = await call(`${ENDPOINT}/dossier-step-entries`, 'POST', { action: 'confirm', consentId: disclosure.consentId, revision: disclosure.revision }) as ProviderEgressResultView;
            return { disclosure: null, result };
        }),
        cancel: () => run(async () => {
            const disclosure = state.disclosure;
            if (disclosure) await call(`${ENDPOINT}/dossier-step-entries`, 'POST', { action: 'cancel', consentId: disclosure.consentId });
            return { disclosure: null };
        }),
    });
}
