import 'server-only';
import { createHash } from 'node:crypto';
import { appendProviderEgressAudit } from '../ai-egress-audit';
import { ANTHROPIC_MESSAGES_OFFICIAL_URL } from '../ai-providers/v2/anthropic-messages-official-transport';
import { OPENAI_RESPONSES_OFFICIAL_URL } from '../ai-providers/v2/openai-responses-official-transport';
import { egressIdentifierSpans, type EvaluateEgressInput } from '../ai-egress-gate';
import { createContentPreparation, readPreparedContent, type PreparationRunnerConfiguration, type PreparedContent, type PreparedContentRead } from '../ai-preparation/preparation-core';
import type { GenerativeCapabilityId } from '../ai-providers/fabric/contract';
import { buildDossierStepEntriesRequest, DOSSIER_STEP_ENTRIES_JSON_SCHEMA, type DossierStepEntriesRequest } from '../domain/documents/dossier-step-entries-contract';
import { dossierStepEntriesPlan, dossierStepEntriesPrompt } from '../domain/documents/dossier-step-entries-prompt';
import type { DossierStepMap } from '../domain/documents/dossier-step-map';
import { fixtureStepMap } from '../domain/documents/fixtures/dossier-step-entries-fixture';

export type ProviderEgressProvider = 'openai' | 'anthropic';
export const PROVIDER_EGRESS_PROVIDERS: readonly ProviderEgressProvider[] = ['openai', 'anthropic'];
export type SyntheticTrialDocument = 'referto-endocrinologia' | 'dimissione-cardiologia' | 'consulenza-pneumologia';
export const SYNTHETIC_TRIAL_DOCUMENTS: readonly SyntheticTrialDocument[] = ['referto-endocrinologia', 'dimissione-cardiologia', 'consulenza-pneumologia'];
export type ProviderEgressCapability = Extract<GenerativeCapabilityId, 'dossier_step_entries'>;
export type ProviderEgressRoute = Readonly<{ model: string; clinicalMeasure: string | null }>;
export const PROVIDER_EGRESS_ROUTES: Readonly<Record<ProviderEgressCapability, Readonly<Record<ProviderEgressProvider, ProviderEgressRoute>>>> = {
    dossier_step_entries: {
        openai: { model: 'gpt-6.2-astra', clinicalMeasure: null },
        anthropic: { model: 'claude-opus-5-5', clinicalMeasure: null },
    },
};
const SYNTHETIC_TRIAL_CAPABILITY: ProviderEgressCapability = 'dossier_step_entries';
const PROVIDER_TIMEOUT_MS = 120_000;

export type OwnerDeclaration = Readonly<{ legalBasis: string; processorAgreement: string; retention: string }>;
export type ProviderEgressSettings = Readonly<{ enabled: Readonly<Record<ProviderEgressProvider, boolean>>; declaration: OwnerDeclaration | null }>;
export type ProviderEgressSettingsChange =
    | Readonly<{ kind: 'provider'; provider: ProviderEgressProvider; enabled: boolean }>
    | Readonly<{ kind: 'declare'; declaration: OwnerDeclaration }>
    | Readonly<{ kind: 'withdraw' }>;

type KnownIdentifiers = NonNullable<EvaluateEgressInput['knownIdentifiers']>;
type Outgoing = Readonly<{ capability: ProviderEgressCapability; provider: ProviderEgressProvider; model: string; body: string }>;
export type ProviderEgressDenial = 'input_invalid' | 'provider_disabled' | 'identifiers_in_clear' | 'redaction_unproven' | 'declaration_missing' | 'model_unmeasured';
export type ProviderEgress =
    | (Outgoing & Readonly<{ kind: 'synthetic' }>)
    | (Outgoing & Readonly<{ kind: 'pseudonymized'; measure: string; prepared: PreparedContent }>)
    | Readonly<{ kind: 'denied'; reason: ProviderEgressDenial }>;
export type ProviderEgressFailure = 'egress_changed' | 'credential_missing' | 'provider_failed' | 'response_invalid';
export class ProviderEgressError extends Error {
    constructor(readonly code: ProviderEgressFailure) {
        super(`Provider egress failed: ${code}`);
        this.name = 'ProviderEgressError';
    }
}

const OFF: ProviderEgressSettings = { enabled: { openai: false, anthropic: false }, declaration: null };
const SETTINGS_KEY = Symbol.for('mediflow.provider-egress.settings.v1');
const sha256 = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');
const denied = (reason: ProviderEgressDenial): ProviderEgress => ({ kind: 'denied', reason });

function processSettings(): Map<'current', ProviderEgressSettings> {
    const existing: unknown = Reflect.get(globalThis, SETTINGS_KEY);
    if (existing instanceof Map) return existing;
    const created = new Map<'current', ProviderEgressSettings>();
    Reflect.set(globalThis, SETTINGS_KEY, created);
    return created;
}

export function readProviderEgressSettings(): ProviderEgressSettings {
    return processSettings().get('current') ?? OFF;
}

export function providerEgressStatus() {
    const settings = readProviderEgressSettings();
    return { declaration: settings.declaration,
        providers: PROVIDER_EGRESS_PROVIDERS.map((provider) => ({ provider, model: PROVIDER_EGRESS_ROUTES[SYNTHETIC_TRIAL_CAPABILITY][provider].model, enabled: settings.enabled[provider] })) };
}
export type ProviderEgressStatus = ReturnType<typeof providerEgressStatus>;

export function changeProviderEgressSettings(change: ProviderEgressSettingsChange): ProviderEgressSettings {
    const before = readProviderEgressSettings();
    const next = ((): ProviderEgressSettings => {
        switch (change.kind) {
            case 'provider': return { ...before, enabled: { ...before.enabled, [change.provider]: change.enabled } };
            case 'declare': return { ...before, declaration: { ...change.declaration } };
            case 'withdraw': return { ...before, declaration: null };
        }
    })();
    processSettings().set('current', next);
    return next;
}

function providerSchema(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(providerSchema);
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'minItems' && key !== 'maxItems')
        .map(([key, child]) => [key, providerSchema(child)]));
}
const OUTPUT_SCHEMAS: Readonly<Record<ProviderEgressCapability, unknown>> = { dossier_step_entries: providerSchema(DOSSIER_STEP_ENTRIES_JSON_SCHEMA) };

function requestBody(capability: ProviderEgressCapability, provider: ProviderEgressProvider, input: string): string {
    const { model } = PROVIDER_EGRESS_ROUTES[capability][provider];
    const schema = OUTPUT_SCHEMAS[capability];
    switch (provider) {
        case 'openai': return JSON.stringify({ model, input, store: false,
            text: { format: { type: 'json_schema', name: capability, schema, strict: true } } });
        case 'anthropic': return JSON.stringify({ model, max_tokens: 16_000, messages: [{ role: 'user', content: input }],
            output_config: { format: { type: 'json_schema', schema } } });
    }
}

type ProviderPreparation = Readonly<{ capability: ProviderEgressCapability; input: string; read: PreparedContentRead }>;
const preparations = new WeakMap<PreparedContent, ProviderEgressCapability>();

export function createProviderEgressPreparation(task: Readonly<{ capability: ProviderEgressCapability; request: DossierStepEntriesRequest }>,
    configuration: PreparationRunnerConfiguration, signal?: AbortSignal, known?: KnownIdentifiers): Readonly<{ ready: Promise<PreparedContent>; close(): Promise<void> }> {
    const job = createContentPreparation(dossierStepEntriesPlan(task.request), configuration, (input) => ({ input }), signal, known);
    const ready = job.ready.then((prepared) => { preparations.set(prepared, task.capability); return prepared; });
    void ready.catch(() => {});
    return { ready, close: job.close };
}

function provenPreparation(prepared: PreparedContent): ProviderPreparation | null {
    try {
        const read = readPreparedContent(prepared);
        const capability = preparations.get(prepared);
        const { input } = read.content;
        return capability && read.redactionIdentity && typeof input === 'string' ? { capability, input, read } : null;
    } catch { return null; }
}

export function syntheticTrialInput(document: SyntheticTrialDocument): Readonly<{ input: string; map: DossierStepMap; restore: ReadonlyMap<string, string> }> {
    const map = fixtureStepMap(document);
    const built = buildDossierStepEntriesRequest(map, { documentType: 'Documento sintetico di prova', verifiedDocumentDate: null });
    if (built.kind === 'abstained') throw new Error(`Synthetic trial document unavailable: ${built.reason}`);
    const text = dossierStepEntriesPrompt(built.request);
    const tokens = new Map<string, string>();
    let input = '', cursor = 0;
    for (const span of egressIdentifierSpans({ text })) {
        const value = text.slice(span.start, span.end);
        const token = tokens.get(value) ?? `{{DATA_${tokens.size + 1}}}`;
        tokens.set(value, token);
        input += text.slice(cursor, span.start) + token;
        cursor = span.end;
    }
    return { input: input + text.slice(cursor), map, restore: new Map([...tokens].map(([value, token]) => [token, value])) };
}

let syntheticBodies: ReadonlySet<string> | undefined;
function isSyntheticBody(body: string): boolean {
    syntheticBodies ??= new Set(PROVIDER_EGRESS_PROVIDERS.flatMap((provider) => SYNTHETIC_TRIAL_DOCUMENTS
        .map((document) => sha256(requestBody(SYNTHETIC_TRIAL_CAPABILITY, provider, syntheticTrialInput(document).input)))));
    return syntheticBodies.has(sha256(body));
}

function bodyTexts(value: unknown): string[] {
    if (typeof value === 'string') return [value.normalize('NFKC').replace(/\p{Cf}/gu, '')];
    if (Array.isArray(value)) return value.flatMap(bodyTexts);
    if (!value || typeof value !== 'object') return [];
    return Object.entries(value).flatMap(([key, child]) => [...bodyTexts(key), ...bodyTexts(child)]);
}

type Candidate = Omit<Outgoing, 'model'> & Readonly<{ known?: KnownIdentifiers; prepared?: PreparedContent }>;

function classify({ capability, provider, body, known, prepared }: Candidate): ProviderEgress {
    const settings = readProviderEgressSettings();
    if (!settings.enabled[provider]) return denied('provider_disabled');
    let texts: string[];
    try { texts = bodyTexts(JSON.parse(body)); } catch { return denied('input_invalid'); }
    if (texts.some((text) => egressIdentifierSpans({ text, knownIdentifiers: known }).length > 0)) return denied('identifiers_in_clear');
    const { model, clinicalMeasure } = PROVIDER_EGRESS_ROUTES[capability][provider];
    if (isSyntheticBody(body)) return { kind: 'synthetic', capability, provider, model, body };
    const proof = prepared ? provenPreparation(prepared) : null;
    if (!prepared || !proof || proof.capability !== capability || requestBody(capability, provider, proof.input) !== body) return denied('redaction_unproven');
    try { texts.forEach((text) => proof.read.assertNoClearIdentifiers(text)); } catch { return denied('identifiers_in_clear'); }
    if (!settings.declaration) return denied('declaration_missing');
    if (!clinicalMeasure) return denied('model_unmeasured');
    return { kind: 'pseudonymized', capability, provider, model, body, prepared, measure: clinicalMeasure };
}

export type ProviderEgressRequest = Readonly<{ provider: ProviderEgressProvider }> & (
    | Readonly<{ input: string; known?: KnownIdentifiers }>
    | Readonly<{ prepared: PreparedContent }>);

export function prepareProviderEgress(request: ProviderEgressRequest): ProviderEgress {
    const { provider } = request;
    if (!PROVIDER_EGRESS_PROVIDERS.includes(provider)) return denied('input_invalid');
    if ('prepared' in request) {
        const proof = provenPreparation(request.prepared);
        if (!proof) return denied('redaction_unproven');
        return classify({ capability: proof.capability, provider, body: requestBody(proof.capability, provider, proof.input), prepared: request.prepared });
    }
    if (typeof request.input !== 'string') return denied('input_invalid');
    return classify({ capability: SYNTHETIC_TRIAL_CAPABILITY, provider, body: requestBody(SYNTHETIC_TRIAL_CAPABILITY, provider, request.input), known: request.known });
}

function field(value: unknown, key: string): unknown {
    return value && typeof value === 'object' ? Reflect.get(value, key) : undefined;
}
function list(value: unknown, key: string): unknown[] {
    const found = field(value, key);
    return Array.isArray(found) ? found : [];
}
function textOf(value: unknown, type: string): string[] {
    const text = field(value, 'text');
    return field(value, 'type') === type && typeof text === 'string' ? [text] : [];
}

export async function sendToProvider(egress: Exclude<ProviderEgress, { kind: 'denied' }>, confirmedSha256: string, signal?: AbortSignal): Promise<string> {
    const current = classify(egress);
    if (current.kind === 'denied' || current.kind !== egress.kind || sha256(current.body) !== confirmedSha256) throw new ProviderEgressError('egress_changed');
    const target = ((): Readonly<{ url: string; key: string | undefined }> => {
        switch (current.provider) {
            case 'openai': return { url: OPENAI_RESPONSES_OFFICIAL_URL, key: process.env.OPENAI_API_KEY };
            case 'anthropic': return { url: ANTHROPIC_MESSAGES_OFFICIAL_URL, key: process.env.ANTHROPIC_API_KEY };
        }
    })();
    if (!target.key) throw new ProviderEgressError('credential_missing');
    const headers: Record<string, string> = current.provider === 'openai'
        ? { 'content-type': 'application/json', authorization: `Bearer ${target.key}` }
        : { 'content-type': 'application/json', 'x-api-key': target.key, 'anthropic-version': '2023-06-01' };
    appendProviderEgressAudit({ payload: current.body, provider: current.provider, capability: current.capability, model: current.model, dataClass: current.kind });
    const timeout = AbortSignal.timeout(PROVIDER_TIMEOUT_MS);
    let reply: unknown;
    try {
        const response = await fetch(target.url, { method: 'POST', headers, body: current.body, redirect: 'error',
            signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
        if (!response.ok) throw new ProviderEgressError('provider_failed');
        reply = await response.json();
    } catch { throw new ProviderEgressError('provider_failed'); }
    const texts = current.provider === 'openai'
        ? list(reply, 'output').flatMap((item) => list(item, 'content')).flatMap((part) => textOf(part, 'output_text'))
        : list(reply, 'content').flatMap((part) => textOf(part, 'text'));
    if (texts.length !== 1) throw new ProviderEgressError('response_invalid');
    return texts[0];
}
